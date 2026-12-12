import { GoogleGenAI } from '@google/genai';
import { col, connectionFor } from '../db/stores.js';
import { currentUsageHost } from './usageContext.js';
import { countAiTokens } from '../../../shared/telemetry/ai.js';
import { z } from 'zod';
import { env } from '../config/env.js';
import { logger } from '../logger.js';
import { HttpError } from '../utils/httpError.js';
import { classify, geminiKeysFromEnv, KeyPool, retryAfterMs, type UsageEvent } from '../../../shared/ai/pool.js';
import { AUTH_COOLDOWN_MS, geminiStructured } from '../../../shared/ai/gemini.js';
import { AI_TASKS, aiConfigFingerprint, checkAiEnv, geminiModelList, type AiSetup } from '../../../shared/ai/config.js';
import { providersFromEnv, routerAliases } from '../../../shared/ai/registry.js';
import { ProviderRouter, type ProviderHealth, type StructuredFn } from '../../../shared/ai/providers.js';

/** The things the server needs from a model. Injected so tests can fake it. */
export interface AiClient {
  structured<T>(
    schema: z.ZodType<T>,
    opts: { system: string; prompt: string; temperature?: number; task?: string; images?: Array<{ mimeType: string; data: string }>; provider?: string },
  ): Promise<T>;
  /** Unit-length vectors, one per text. */
  embed(texts: string[], kind: 'document' | 'query'): Promise<number[][]>;
}

const EMBED_BATCH = 100;
/** Background work (notes, summaries, memory) can wait longer and be a little less literal than the live agent's calls. */
export const SERVER_GEMINI_DEFAULTS = { temperature: 0.2, timeoutMs: 45_000 } as const;

export function normalizeVector(v: number[]): number[] {
  const len = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return len > 0 ? v.map((x) => x / len) : v;
}

export { isRetryable } from '../../../shared/ai/gemini.js';

export function geminiClient(opts: {
  /** Every configured key (rotated; rate-limited keys are skipped). */
  apiKeys: string[];
  /** Default models, primary first, then fallbacks; GEMINI_MODELS_<TASK> overrides per task. */
  models: string[];
  thinking: 'minimal' | 'low' | 'off';
  embeddingModel: string;
  dims: number;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  onUsage?: (u: UsageEvent) => void;
  makeClient?: (key: string) => Pick<GoogleGenAI, 'models'>;
}): AiClient {
  const make = opts.makeClient ?? ((apiKey: string) => new GoogleGenAI({ apiKey }));
  const pool = new KeyPool(opts.apiKeys, make);

  /** Run with the next usable key; quota / bad keys move on to the next key. */
  async function withKey<T>(fn: (client: Pick<GoogleGenAI, 'models'>, keyId: number) => Promise<T>): Promise<T> {
    let last: unknown;
    for (const key of pool.order()) {
      try {
        return await fn(key.client, key.id);
      } catch (err) {
        last = err;
        const kind = classify(err);
        if (kind === 'quota') pool.cool(key, retryAfterMs(err));
        else if (kind === 'auth') pool.cool(key, AUTH_COOLDOWN_MS);
        else throw err;
      }
    }
    throw last;
  }

  // Structured calls: shared/ai/gemini.ts (the agent uses the same client), on the same key pool as the embeddings.
  const structured = geminiStructured({
    apiKeys: opts.apiKeys,
    makeClient: make,
    pool,
    models: opts.models,
    thinking: opts.thinking,
    defaultTemperature: SERVER_GEMINI_DEFAULTS.temperature,
    defaultTimeoutMs: opts.timeoutMs ?? SERVER_GEMINI_DEFAULTS.timeoutMs,
    env: opts.env ?? {},
    ...(opts.onUsage ? { onUsage: opts.onUsage } : {}),
  });

  return {
    structured: (schema, { provider: _provider, ...rest }) => structured(schema, rest),

    async embed(texts, kind) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += EMBED_BATCH) {
        const batch = texts.slice(i, i + EMBED_BATCH);
        const res = await withKey((client) =>
          client.models.embedContent({
            model: opts.embeddingModel,
            contents: batch,
            config: {
              taskType: kind === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT',
              outputDimensionality: opts.dims,
            },
          }),
        );
        const vectors = res.embeddings?.map((e) => e.values ?? []) ?? [];
        if (vectors.length !== batch.length) throw new Error('Embedding count mismatch');
        // Truncated (Matryoshka) embeddings must be re-normalised before cosine/dot-product search.
        out.push(...vectors.map(normalizeVector));
      }
      return out;
    },
  };
}

// ---------- usage (cost control) ----------

/** Same collection and shape as the agent's (agent/src/ai/usage.ts), source "server". */
function recordUsage(u: UsageEvent & { provider?: string }): void {
  countAiTokens(u);
  if (connectionFor('ai_usage').readyState !== 1) return;
  const day = new Date().toISOString().slice(0, 10);
  void col('ai_usage')
    .updateOne(
      { day, source: 'server', provider: u.provider ?? 'gemini', task: u.task, model: u.model, keyId: u.keyId, hostId: currentUsageHost() },
      {
        $inc: { calls: 1, failures: u.ok ? 0 : 1, inputTokens: u.inputTokens, outputTokens: u.outputTokens, ms: u.ms, ...(u.error ? { [`errors.${u.error}`]: 1 } : {}) },
        $set: { updatedAt: new Date() },
      },
      { upsert: true },
    )
    .catch((err) => logger.warn({ err }, 'could not save AI usage'));
}

let client: AiClient | null = null;
let override: AiClient | null = null;
let router: ProviderRouter | null = null;

/**
 * The server's AI: structured calls routed over the configured providers (Gemini, an OpenAI-compatible API) with
 * fallback (ai/providers.ts); embeddings always from Gemini, because stored vectors must stay comparable.
 * Throws 503 when no provider is configured.
 */
export function getAi(): AiClient {
  if (override) return override;
  if (client) return client;
  const apiKeys = geminiKeysFromEnv(process.env);
  const gemini = apiKeys.length
    ? geminiClient({
        apiKeys,
        models: geminiModelList(env.GEMINI_MODEL, env.GEMINI_FALLBACK_MODELS),
        thinking: env.GEMINI_THINKING,
        embeddingModel: env.EMBEDDING_MODEL,
        dims: env.EMBEDDING_DIMS,
        env: process.env,
        onUsage: (u) => recordUsage({ ...u, provider: 'gemini' }),
      })
    : null;
  const providers = new Map<string, StructuredFn>();
  const labels: Record<string, string> = { gemini: 'Gemini' };
  if (gemini) providers.set('gemini', gemini.structured.bind(gemini) as StructuredFn);
  const registry = providersFromEnv(process.env, recordUsage, (m) => logger.warn(m));
  for (const p of registry) {
    providers.set(p.id, p.structured);
    labels[p.id] = p.label;
  }
  if (!providers.size) throw new HttpError(503, 'AI features are not configured on this server (GOOGLE_API_KEY, or a provider key such as GROQ_API_KEY)');
  router = new ProviderRouter(providers, process.env, Date.now, (msg, data) => logger.warn(data, msg), labels, routerAliases(registry));
  const r = router;
  client = {
    structured: (schema, opts) => r.structured(schema, opts),
    embed: (texts, kind) => {
      if (!gemini) throw new HttpError(503, 'Search embeddings need a Gemini key (GOOGLE_API_KEY)');
      return gemini.embed(texts, kind);
    },
  };
  return client;
}

/** Health of each AI provider (calls, failures, latency, open circuit, last error), for diagnostics. */
export function aiProviderStatus(): { configured: string[]; routes: Record<string, string[]>; providers: ProviderHealth[]; problems: string[] } {
  if (!router && !override && aiConfigured()) getAi();
  const tasks = AI_TASKS.filter((t) => t !== 'voice');
  return {
    configured: router?.names ?? [],
    routes: Object.fromEntries(tasks.map((t) => [t, router?.route(t) ?? []])),
    providers: router?.status() ?? [],
    problems: checkAiEnv(aiSetup()),
  };
}

/** This server's AI configuration as the router sees it (ids and model names, no keys). */
export function aiSetup(e: Record<string, string | undefined> = process.env): AiSetup {
  const gemini = geminiKeysFromEnv(e).length ? [{ id: 'gemini', models: geminiModelList(env.GEMINI_MODEL, env.GEMINI_FALLBACK_MODELS) }] : [];
  const registry = providersFromEnv(e);
  return {
    providers: [...gemini, ...registry.map((p) => ({ id: p.id, models: p.voice.models }))],
    aliases: routerAliases(registry),
    thinking: env.GEMINI_THINKING,
    env: e,
  };
}

/** This server's AI configuration fingerprint (compared with the agent's heartbeat). */
export const serverAiFingerprint = () => aiConfigFingerprint(aiSetup());

/** The AI providers this server has keys for, Gemini first: ids and display names only, never keys. */
export function availableProviders(): Array<{ id: string; label: string }> {
  const gemini = geminiKeysFromEnv(process.env).length ? [{ id: 'gemini', label: 'Gemini' }] : [];
  return [...gemini, ...providersFromEnv(process.env).map((p) => ({ id: p.id, label: p.label }))];
}

export function aiConfigured(): boolean {
  return !!override || availableProviders().length > 0;
}

/**
 * The same AI, trying `provider` first (the meeting's choice) with the others as fallback. "auto", empty or null
 * leave the usual order.
 */
export function withProvider(ai: AiClient, provider: string | null | undefined): AiClient {
  if (!provider || provider === 'auto') return ai;
  return { structured: (schema, opts) => ai.structured(schema, { ...opts, provider }), embed: (texts, kind) => ai.embed(texts, kind) };
}

/** Tests only. */
export function setAiForTests(ai: AiClient | null): void {
  override = ai;
  client = null;
  router = null;
}
