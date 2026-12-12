import { z } from 'zod';
import { classify, KeyPool, retryAfterMs, type ErrorKind, type UsageEvent } from './pool.js';
import { telemetry } from '../telemetry/telemetry.js';

/*
 * Several AI providers behind one structured-call interface.
 *
 *  - Providers: Gemini (geminiClient / geminiStructured) and any OpenAI-compatible Chat Completions API – OpenAI,
 *    Groq, OpenRouter, Together, Mistral, a local Ollama … – configured with OPENAI_API_KEY(S), OPENAI_BASE_URL and
 *    OPENAI_MODELS (+ OPENAI_MODELS_<TASK> per task). Real HTTP calls, own key rotation, rate-limit cool-down,
 *    timeouts and JSON-schema output (falling back to JSON mode for APIs without json_schema support).
 *  - Routing: per task, the providers are tried in order AI_ROUTE_<TASK> (e.g. AI_ROUTE_VISION=openai,gemini), else
 *    AI_PROVIDERS (default "gemini,openai"), using only configured ones. A provider that fails (after its own
 *    models and keys) hands the call to the next one.
 *  - Health: every call updates a provider's record (calls, failures, latency, last error). Three failures in a row
 *    open a circuit for a minute – the provider is skipped unless nothing else is left – so a provider outage costs
 *    one slow call, not every call.
 */

export type Images = Array<{ mimeType: string; data: string }>;
export interface StructuredOpts {
  system: string;
  prompt: string;
  temperature?: number;
  timeoutMs?: number;
  task?: string;
  images?: Images;
  /** The provider to try first (the meeting's choice); the others stay as fallback. */
  provider?: string;
  /** Start further down the provider's model list (a parallel second attempt). */
  modelOffset?: number;
}
export type StructuredFn = <T>(schema: z.ZodType<T>, opts: StructuredOpts) => Promise<T>;

export interface ProviderUsage extends UsageEvent {
  provider: string;
}

export interface ProviderHealth {
  provider: string;
  calls: number;
  failures: number;
  consecutiveFailures: number;
  /** Circuit open (skipped) until this time, or 0. */
  openUntil: number;
  avgMs: number;
  lastOkAt: string | null;
  lastError: { at: string; kind: ErrorKind; message: string } | null;
  /** Calls this provider took over from another one that failed. */
  fallbacksServed: number;
}

const AUTH_COOLDOWN_MS = 60 * 60_000;
const OPEN_AFTER = 3;
const OPEN_MS = 60_000;

const schemaJson = new WeakMap<object, Record<string, unknown>>();
export function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  let j = schemaJson.get(schema);
  if (!j) {
    j = z.toJSONSchema(schema, { target: 'draft-7' }) as Record<string, unknown>;
    delete j['$schema'];
    schemaJson.set(schema, j);
  }
  return j;
}

/** JSON out of a model reply (tolerates ```json fences and text around the object). */
export function parseJsonReply(text: string): unknown {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(t);
  } catch {
    const a = t.indexOf('{');
    const b = t.lastIndexOf('}');
    if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
    throw new SyntaxError('The model did not return JSON');
  }
}

export class ProviderError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterMs?: number) {
    super(message);
  }
}

/** Same categories as pool.ts classify(), from an HTTP status. */
export function classifyStatus(status: number, body: string): ErrorKind {
  if (status === 429) return 'quota';
  if (status === 401 || status === 403) return 'auth';
  if (status >= 500 || status === 408) return 'overload';
  if (/insufficient_quota|rate.?limit/i.test(body)) return 'quota';
  if (/invalid[_ ]api[_ ]key|pass a valid api key|incorrect api key|invalid authentication/i.test(body)) return 'auth';
  // Some APIs answer 400 for a bad key ("API key not valid"): the same message rules as pool.ts.
  return classify(new Error(body));
}

export interface OpenAiCompatOptions {
  /** Label for logs/usage ("openai", "groq" …). */
  name: string;
  baseUrl: string;
  apiKeys: string[];
  models: string[];
  /** For OPENAI_MODELS_<TASK>. */
  env?: Record<string, string | undefined>;
  envPrefix?: string;
  timeoutMs?: number;
  onUsage?: (u: ProviderUsage) => void;
  fetchImpl?: typeof fetch;
}

/**
 * Per-model / per-task request settings for OpenAI-compatible APIs (all optional, from the environment):
 *  - <PREFIX>_REASONING_EFFORT: how much a reasoning model thinks before answering – one value for every model
 *    ("low") or per model ("qwen/qwen3.8-27b=none,openai/gpt-oss-20b=low"). A yes/no decision needs none: measured
 *    on Groq, Qwen answered in ~0.15 s with it off, and with default thinking used the wrong field names.
 *  - <PREFIX>_MAX_TOKENS_<TASK>, else <PREFIX>_MAX_TOKENS: the longest answer. Some APIs (Groq) count the maximum
 *    answer against the per-minute token limit, so an unset maximum got a short request refused as "too large".
 */
export function requestTuning(env: Record<string, string | undefined>, prefix: string, model: string, task?: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const effortSpec = env[`${prefix}_REASONING_EFFORT`]?.trim();
  if (effortSpec) {
    const pairs = effortSpec.split(',').map((x) => x.trim()).filter(Boolean);
    const perModel = pairs.filter((x) => x.includes('='));
    const effort = perModel.length ? perModel.map((x) => x.split('=')).find(([m]) => m!.trim() === model)?.[1]?.trim() : pairs[0];
    if (effort) out['reasoning_effort'] = effort;
  }
  const max = Number((task && env[`${prefix}_MAX_TOKENS_${task.toUpperCase()}`]) || env[`${prefix}_MAX_TOKENS`]);
  if (Number.isInteger(max) && max > 0) out['max_completion_tokens'] = max;
  return out;
}

/** Structured calls against an OpenAI-compatible /chat/completions endpoint. */
export function openAiCompatStructured(o: OpenAiCompatOptions): StructuredFn {
  const pool = new KeyPool(o.apiKeys, (k) => k);
  const doFetch = o.fetchImpl ?? fetch;
  const base = o.baseUrl.replace(/\/+$/, '');
  const prefix = o.envPrefix ?? 'OPENAI';
  /** Models whose API rejected json_schema: use JSON mode with the schema in the instructions. */
  const jsonMode = new Set<string>();

  const modelsFor = (task?: string) => {
    const custom = task ? o.env?.[`${prefix}_MODELS_${task.toUpperCase()}`] : undefined;
    const list = custom ? custom.split(',').map((m) => m.trim()).filter(Boolean) : [];
    return list.length ? [...new Set(list)] : o.models;
  };

  async function once(model: string, key: { id: number; client: string }, schema: z.ZodType, opts: StructuredOpts): Promise<{ data: unknown; inputTokens: number; outputTokens: number }> {
    const json = jsonSchemaOf(schema);
    const simple = jsonMode.has(model);
    const system = simple ? `${opts.system}\n\nReply with ONE JSON object that matches this JSON Schema exactly (no prose):\n${JSON.stringify(json)}` : opts.system;
    const user = opts.images?.length
      ? [{ type: 'text', text: opts.prompt }, ...opts.images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mimeType};base64,${i.data}` } }))]
      : opts.prompt;
    const res = await doFetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key.client}` },
      body: JSON.stringify({
        model,
        temperature: opts.temperature ?? 0.2,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        response_format: simple ? { type: 'json_object' } : { type: 'json_schema', json_schema: { name: 'answer', schema: json, strict: false } },
        ...requestTuning(o.env ?? {}, prefix, model, opts.task),
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? o.timeoutMs ?? 45_000),
    });
    const text = await res.text();
    if (!res.ok) {
      const retry = Number(res.headers.get('retry-after'));
      throw new ProviderError(`${o.name} answered ${res.status}: ${text.slice(0, 300)}`, res.status, Number.isFinite(retry) && retry > 0 ? retry * 1000 : undefined);
    }
    const body = JSON.parse(text) as { choices?: Array<{ message?: { content?: string | null; refusal?: string | null } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    const msg = body.choices?.[0]?.message;
    if (msg?.refusal) throw new ProviderError(`${o.name} refused: ${msg.refusal.slice(0, 200)}`, 422);
    if (!msg?.content) throw new Error(`Empty response from ${o.name}`);
    return { data: schema.parse(parseJsonReply(msg.content)), inputTokens: body.usage?.prompt_tokens ?? 0, outputTokens: body.usage?.completion_tokens ?? 0 };
  }

  return async <T>(schema: z.ZodType<T>, opts: StructuredOpts): Promise<T> => {
    const task = opts.task ?? 'default';
    let last: unknown;
    // A parallel second attempt (modelOffset) starts at the next model rather than queueing at the same one.
    const listed = modelsFor(opts.task);
    const k = listed.length ? (opts.modelOffset ?? 0) % listed.length : 0;
    for (const model of [...listed.slice(k), ...listed.slice(0, k)]) {
      for (let attempt = 0; attempt < 2; attempt++) {
        let next = false;
        for (const key of pool.order()) {
          const t = Date.now();
          try {
            const r = await once(model, key, schema, opts);
            o.onUsage?.({ provider: o.name, task, model, keyId: key.id, ok: true, ms: Date.now() - t, inputTokens: r.inputTokens, outputTokens: r.outputTokens });
            return r.data as T;
          } catch (err) {
            last = err;
            const kind = err instanceof ProviderError ? classifyStatus(err.status, err.message) : classify(err);
            o.onUsage?.({ provider: o.name, task, model, keyId: key.id, ok: false, ms: Date.now() - t, inputTokens: 0, outputTokens: 0, error: kind });
            // This API has no json_schema response format: same model again in JSON mode.
            if (err instanceof ProviderError && err.status === 400 && !jsonMode.has(model) && /response_format|json_schema|json schema/i.test(err.message)) {
              jsonMode.add(model);
              next = true;
              break;
            }
            if (kind === 'quota') pool.cool(key, (err as ProviderError).retryAfterMs ?? retryAfterMs(err));
            else if (kind === 'auth') pool.cool(key, AUTH_COOLDOWN_MS);
            else break; // overload / bad output / fatal: next model
          }
        }
        if (!next) break;
      }
    }
    throw last ?? new Error(`${o.name}: no model configured`);
  };
}

/** The OpenAI-compatible provider from the environment, or null when it is not configured. */
export function openAiFromEnv(env: Record<string, string | undefined>, onUsage?: (u: ProviderUsage) => void): StructuredFn | null {
  const keys = [...new Set([env['OPENAI_API_KEY'] ?? '', ...(env['OPENAI_API_KEYS'] ?? '').split(',')].map((k) => k.trim()).filter(Boolean))];
  const models = (env['OPENAI_MODELS'] ?? env['OPENAI_MODEL'] ?? '').split(',').map((m) => m.trim()).filter(Boolean);
  if (!keys.length || !models.length) return null;
  return openAiCompatStructured({
    name: env['OPENAI_PROVIDER_NAME']?.trim() || 'openai',
    baseUrl: env['OPENAI_BASE_URL']?.trim() || 'https://api.openai.com/v1',
    apiKeys: keys,
    models,
    env,
    timeoutMs: Number(env['OPENAI_TIMEOUT_MS']) || undefined,
    onUsage,
  });
}

/**
 * Provider order for a task (configured ones only): AI_ROUTE_<TASK>, else AI_PROVIDERS, else Gemini then the others in
 * the order they were configured. `prefer` (the meeting's chosen provider) goes first when it is configured.
 */
export function routeFor(configured: string[], env: Record<string, string | undefined>, aliases: Record<string, string>, task?: string, prefer?: string): string[] {
  const spec = (task && env[`AI_ROUTE_${task.toUpperCase()}`]) || env['AI_PROVIDERS'] || 'gemini';
  const canon = (n: string) => aliases[n] ?? n;
  const has = new Set(configured);
  const wanted = spec.split(',').map((s) => canon(s.trim().toLowerCase())).filter(Boolean);
  const order = [...new Set([...wanted.filter((n) => has.has(n)), ...configured.filter((n) => !wanted.includes(n))])];
  const first = prefer ? canon(prefer.trim().toLowerCase()) : undefined;
  return first && has.has(first) ? [first, ...order.filter((n) => n !== first)] : order;
}

/** Routes each call to the providers configured for its task, with fallback and a per-provider circuit breaker. */
export class ProviderRouter {
  private readonly health = new Map<string, ProviderHealth>();

  constructor(
    private readonly providers: Map<string, StructuredFn>,
    private readonly env: Record<string, string | undefined>,
    private readonly now: () => number = Date.now,
    private readonly log?: (msg: string, data: Record<string, unknown>) => void,
    /** Display names by provider id ("groq" → "Groq"); default: the id. */
    private readonly labelsById: Record<string, string> = {},
    /** Other names routes may use for a provider ("openai" → "groq" for the OPENAI_* setup), see ai/registry.ts. */
    private readonly aliases: Record<string, string> = {},
  ) {
    for (const name of providers.keys()) this.health.set(name, { provider: name, calls: 0, failures: 0, consecutiveFailures: 0, openUntil: 0, avgMs: 0, lastOkAt: null, lastError: null, fallbacksServed: 0 });
  }

  get names(): string[] {
    return [...this.providers.keys()];
  }

  /** The configured providers with their display names (no secrets). */
  get labels(): Array<{ id: string; label: string }> {
    return this.names.map((id) => ({ id, label: this.labelsById[id] ?? id }));
  }

  has(id: string): boolean {
    return this.providers.has(id);
  }

  /**
   * Provider order for a task (configured ones only): AI_ROUTE_<TASK>, else AI_PROVIDERS, else Gemini then the others
   * in the order they were configured. `prefer` (the meeting's chosen provider) goes first when it is configured.
   */
  route(task?: string, prefer?: string): string[] {
    return routeFor(this.names, this.env, this.aliases, task, prefer);
  }

  status(): ProviderHealth[] {
    return [...this.health.values()].map((h) => ({ ...h, openUntil: h.openUntil > this.now() ? h.openUntil : 0 }));
  }

  readonly structured: StructuredFn = async <T>(schema: z.ZodType<T>, opts: StructuredOpts): Promise<T> => {
    const order = this.route(opts.task, opts.provider);
    const t = this.now();
    const usable = order.filter((n) => this.health.get(n)!.openUntil <= t);
    const tryList = usable.length ? [...usable, ...order.filter((n) => !usable.includes(n))] : order;
    let last: unknown;
    for (let i = 0; i < tryList.length; i++) {
      const name = tryList[i]!;
      const h = this.health.get(name)!;
      // An open circuit is only tried when everything before it failed.
      if (h.openUntil > this.now() && i < usable.length) continue;
      const started = this.now();
      try {
        const out = await this.providers.get(name)!(schema, opts);
        const ms = this.now() - started;
        h.calls++;
        h.avgMs = Math.round(h.avgMs + (ms - h.avgMs) / h.calls);
        h.consecutiveFailures = 0;
        h.openUntil = 0;
        h.lastOkAt = new Date(this.now()).toISOString();
        telemetry().count('ai_calls_total', { provider: name, task: opts.task ?? 'default', outcome: i > 0 ? 'ok_fallback' : 'ok' });
        telemetry().observe('ai_call_seconds', ms / 1000, { provider: name, task: opts.task ?? 'default' });
        if (i > 0) {
          h.fallbacksServed++;
          this.log?.('AI call served by a fallback provider', { task: opts.task ?? 'default', provider: name, failed: tryList.slice(0, i) });
        }
        return out;
      } catch (err) {
        last = err;
        h.calls++;
        h.failures++;
        h.consecutiveFailures++;
        h.lastError = { at: new Date(this.now()).toISOString(), kind: err instanceof ProviderError ? classifyStatus(err.status, err.message) : classify(err), message: String((err as Error)?.message ?? err).slice(0, 300) };
        if (h.consecutiveFailures >= OPEN_AFTER) h.openUntil = this.now() + OPEN_MS;
        telemetry().count('ai_calls_total', { provider: name, task: opts.task ?? 'default', outcome: h.lastError.kind });
        this.log?.('AI provider failed', { task: opts.task ?? 'default', provider: name, kind: h.lastError.kind, next: tryList[i + 1] ?? null });
      }
    }
    throw last;
  };
}
