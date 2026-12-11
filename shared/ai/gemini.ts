import { z } from 'zod';
import { classify, KeyPool, modelsForTask, retryAfterMs, type UsageEvent } from './pool.js';

/*
 * Structured Gemini calls (a JSON schema in, the reply validated with the same zod schema), for the server and the
 * agent alike: keys rotate and skip rate-limited ones (pool.ts), `task` picks the models (GEMINI_MODELS_<TASK>), a model
 * that answered "overloaded" can be tried last for a while, and a model that rejects the thinking setting is retried
 * without it. Each app passes its own defaults (temperature, timeout) and the client factory (@google/genai stays in
 * the apps).
 */

/** The part of @google/genai's client these calls use. */
export interface GenerateClient {
  models: {
    generateContent(req: {
      model: string;
      contents: unknown;
      config?: object;
    }): Promise<{ text?: string | undefined; usageMetadata?: { promptTokenCount?: number | undefined; candidatesTokenCount?: number | undefined } | undefined }>;
  };
}

export interface StructuredCallOptions {
  system: string;
  prompt: string;
  temperature?: number;
  timeoutMs?: number;
  task?: string;
  images?: Array<{ mimeType: string; data: string }>;
  /** Start this many models further down the list (a second, parallel attempt should not queue at the same model). */
  modelOffset?: number;
}

export type StructuredCall = <T>(schema: z.ZodType<T>, opts: StructuredCallOptions) => Promise<T>;

export interface GeminiStructuredOptions<C extends GenerateClient> {
  /** Every configured key; calls rotate over them and skip keys that are rate-limited. Ignored when `pool` is given. */
  apiKeys: string[];
  /** Makes a client for a key (new GoogleGenAI({ apiKey })). Ignored when `pool` is given. */
  makeClient: (key: string) => C;
  /** A key pool the app also uses for other calls (the server's embeddings), so a cooling key is skipped by both. */
  pool?: KeyPool<C>;
  /** Default models, tried in order: primary first, then fallbacks. */
  models: string[];
  /** 'minimal' keeps latency low; 'off' sends no thinking setting at all. */
  thinking: 'minimal' | 'low' | 'off';
  /** When a call names none. */
  defaultTemperature: number;
  defaultTimeoutMs: number;
  /** Per-task model lists (GEMINI_MODELS_<TASK>). */
  env?: Record<string, string | undefined>;
  /** Every attempt, for usage tracking and cost control. */
  onUsage?: (u: UsageEvent) => void;
  /**
   * A model that answered "overloaded" (503, high demand, timeout) is tried last for this long, so the next calls go
   * straight to one that answers instead of each waiting for the same failure first. 0 = off.
   */
  overloadCooldownMs?: number;
  now?: () => number;
}

/** An invalid or revoked key is set aside this long. */
export const AUTH_COOLDOWN_MS = 60 * 60_000;

/** Overload, quota, timeout or server errors – worth trying the next model or key. */
export function isRetryable(err: unknown): boolean {
  const k = classify(err);
  return k === 'quota' || k === 'overload';
}

/** Some models reject a given thinking level or thinking at all – retry that model without the setting. */
export function isThinkingUnsupported(err: unknown): boolean {
  return /thinking[^"]*not supported/i.test(String((err as Error)?.message ?? err));
}

export function geminiStructured<C extends GenerateClient>(o: GeminiStructuredOptions<C>): StructuredCall {
  const pool = o.pool ?? new KeyPool(o.apiKeys, o.makeClient);
  const schemas = new WeakMap<object, Record<string, unknown>>();
  const noThinking = new Set<string>();
  const now = o.now ?? Date.now;
  /** Model → until when it counts as overloaded. */
  const overloadedUntil = new Map<string, number>();
  /** The task's models, rotated by `offset`, with models that were just overloaded moved to the end. */
  const modelOrder = (list: string[], offset: number): string[] => {
    const k = list.length ? ((offset % list.length) + list.length) % list.length : 0;
    const rotated = [...list.slice(k), ...list.slice(0, k)];
    const t = now();
    const cool = (m: string) => (overloadedUntil.get(m) ?? 0) > t;
    return [...rotated.filter((m) => !cool(m)), ...rotated.filter(cool)];
  };

  const jsonSchemaFor = (schema: z.ZodType): Record<string, unknown> => {
    let s = schemas.get(schema);
    if (!s) {
      s = z.toJSONSchema(schema, { target: 'draft-7' }) as Record<string, unknown>;
      delete s['$schema'];
      schemas.set(schema, s);
    }
    return s;
  };

  return async (schema, { system, prompt, temperature = o.defaultTemperature, timeoutMs, task = 'default', images, modelOffset = 0 }) => {
    const models = modelOrder(modelsForTask(task, o.models, o.env ?? {}), modelOffset);
    const contents = images?.length
      ? [{ role: 'user', parts: [{ text: prompt }, ...images.map((i) => ({ inlineData: { mimeType: i.mimeType, data: i.data } }))] }]
      : prompt;
    let lastErr: unknown;
    for (const model of models) {
      // Each model gets every available key; a rate-limited key is skipped, not fatal.
      for (const key of pool.order()) {
        let tryAgain = true;
        while (tryAgain) {
          tryAgain = false;
          const thinking = o.thinking !== 'off' && !noThinking.has(model);
          const t = Date.now();
          try {
            const res = await key.client.models.generateContent({
              model,
              contents,
              config: {
                systemInstruction: system,
                temperature,
                responseMimeType: 'application/json',
                responseJsonSchema: jsonSchemaFor(schema),
                abortSignal: AbortSignal.timeout(timeoutMs ?? o.defaultTimeoutMs),
                ...(thinking ? { thinkingConfig: { thinkingLevel: o.thinking.toUpperCase() } } : {}),
              },
            });
            if (!res.text) throw new Error('Empty response from Gemini');
            const out = schema.parse(JSON.parse(res.text));
            o.onUsage?.({
              task, model, keyId: key.id, ok: true, ms: Date.now() - t,
              inputTokens: res.usageMetadata?.promptTokenCount ?? 0, outputTokens: res.usageMetadata?.candidatesTokenCount ?? 0,
            });
            return out;
          } catch (err) {
            lastErr = err;
            if (thinking && isThinkingUnsupported(err)) {
              noThinking.add(model); // remember, and retry this model without it
              tryAgain = true;
              continue;
            }
            const kind = classify(err);
            o.onUsage?.({ task, model, keyId: key.id, ok: false, ms: Date.now() - t, inputTokens: 0, outputTokens: 0, error: kind });
            if (kind === 'quota') pool.cool(key, retryAfterMs(err));
            else if (kind === 'auth') pool.cool(key, AUTH_COOLDOWN_MS);
            else if (kind === 'overload' && (o.overloadCooldownMs ?? 0) > 0) overloadedUntil.set(model, now() + o.overloadCooldownMs!);
          }
        }
        const kind = classify(lastErr);
        // Quota or a bad key: the next key may work for the same model. Anything else: next model.
        if (kind !== 'quota' && kind !== 'auth') break;
      }
      if (classify(lastErr) === 'fatal') throw lastErr;
    }
    throw lastErr;
  };
}
