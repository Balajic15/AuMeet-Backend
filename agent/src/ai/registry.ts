import { openAiCompatStructured, type ProviderUsage, type StructuredFn } from './providers.js';

/*
 * The AI providers this server has keys for, read from the environment (kept in sync with server/src/ai/registry.ts).
 *
 *  - Known providers are switched on by their key alone: GROQ_API_KEY, OPENAI_API_KEY, CEREBRAS_API_KEY,
 *    OPENROUTER_API_KEY, MISTRAL_API_KEY, TOGETHER_API_KEY (or <ID>_API_KEYS=a,b). Their address is built in; models
 *    are built in only where they were checked against the provider's live list (Groq) – the others need
 *    <ID>_MODELS. <ID>_BASE_URL, <ID>_MODELS[_<TASK>], <ID>_REASONING_EFFORT, <ID>_MAX_TOKENS[_<TASK>],
 *    <ID>_TIMEOUT_MS override.
 *  - Any other OpenAI-compatible service: AI_CUSTOM_PROVIDERS=acme plus ACME_API_KEY, ACME_BASE_URL, ACME_MODELS
 *    (optional ACME_LABEL).
 *  - Earlier setups keep working: OPENAI_API_KEY with an OPENAI_BASE_URL that is not OpenAI's registers that service
 *    under OPENAI_PROVIDER_NAME (as before this registry existed).
 * Gemini is not in here: each app builds it from its own GOOGLE_API_KEY / GEMINI_* settings.
 * Keys never leave this module in anything that is logged or serialised (the voice key is non-enumerable).
 */

export interface ConfiguredProvider {
  id: string;
  label: string;
  structured: StructuredFn;
  /** For the spoken-reply fallback (an OpenAI-compatible chat model); `apiKey` is not enumerable. */
  voice: { baseUrl: string; models: string[]; apiKey: string };
  /** Another name routes may use for it: "openai" for a provider set up with OPENAI_* before this registry. */
  alias?: string;
}

export const KNOWN_PROVIDERS: Record<string, { label: string; baseUrl: string; models?: string[]; reasoningEffort?: string; routerMaxTokens?: number }> = {
  // Models, thinking levels and the router's answer cap checked on Groq on 2026-12-08.
  groq: {
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    models: ['qwen/qwen3.8-27b', 'openai/gpt-oss-20b'],
    reasoningEffort: 'qwen/qwen3.8-27b=none,openai/gpt-oss-20b=low',
    routerMaxTokens: 300,
  },
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  cerebras: { label: 'Cerebras', baseUrl: 'https://api.cerebras.ai/v1' },
  openrouter: { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  mistral: { label: 'Mistral', baseUrl: 'https://api.mistral.ai/v1' },
  together: { label: 'Together', baseUrl: 'https://api.together.xyz/v1' },
};

/** A provider id: lowercase letter first, then letters, digits or _, 2–30 characters. null when not valid. */
export const providerId = (raw: string): string | null => {
  const id = raw.trim().toLowerCase();
  return /^[a-z][a-z0-9_]{1,29}$/.test(id) ? id : null;
};

const list = (v: string | undefined): string[] => [...new Set((v ?? '').split(',').map((x) => x.trim()).filter(Boolean))];
const keysOf = (env: Record<string, string | undefined>, p: string): string[] => list([env[`${p}_API_KEY`] ?? '', env[`${p}_API_KEYS`] ?? ''].join(','));

export function providersFromEnv(
  env: Record<string, string | undefined>,
  onUsage?: (u: ProviderUsage) => void,
  warn: (msg: string) => void = () => {},
  fetchImpl?: typeof fetch,
): ConfiguredProvider[] {
  const out: ConfiguredProvider[] = [];

  const make = (id: string, label: string, prefix: string, baseUrl: string, apiKeys: string[], models: string[], defaults: { reasoningEffort?: string; routerMaxTokens?: number } = {}) => {
    // Built-in tuning only where the environment does not say otherwise.
    const view: Record<string, string | undefined> = { ...env };
    if (defaults.reasoningEffort && !env[`${prefix}_REASONING_EFFORT`]) view[`${prefix}_REASONING_EFFORT`] = defaults.reasoningEffort;
    if (defaults.routerMaxTokens && !env[`${prefix}_MAX_TOKENS_ROUTER`]) view[`${prefix}_MAX_TOKENS_ROUTER`] = String(defaults.routerMaxTokens);
    const structured = openAiCompatStructured({
      name: id,
      baseUrl,
      apiKeys,
      models,
      env: view,
      envPrefix: prefix,
      timeoutMs: Number(env[`${prefix}_TIMEOUT_MS`]) || undefined,
      ...(onUsage ? { onUsage } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    });
    const voice = { baseUrl, models } as ConfiguredProvider['voice'];
    Object.defineProperty(voice, 'apiKey', { value: apiKeys[0]!, enumerable: false });
    out.push({ id, label, structured, voice });
  };

  // Known providers, switched on by their key.
  const legacyBase = env['OPENAI_BASE_URL']?.trim();
  const legacy = !!legacyBase && !/^https:\/\/api\.openai\.com\b/i.test(legacyBase);
  for (const [id, k] of Object.entries(KNOWN_PROVIDERS)) {
    const prefix = id.toUpperCase();
    // OPENAI_API_KEY pointed at another service is that service's key (legacy setup below), not OpenAI's.
    if (id === 'openai' && legacy) continue;
    const apiKeys = keysOf(env, prefix);
    if (!apiKeys.length) continue;
    const models = list(env[`${prefix}_MODELS`]).length ? list(env[`${prefix}_MODELS`]) : (k.models ?? []);
    if (!models.length) {
      warn(`AI provider ${k.label} not available: set ${prefix}_MODELS (no default models are known for it)`);
      continue;
    }
    make(id, k.label, prefix, env[`${prefix}_BASE_URL`]?.trim() || k.baseUrl, apiKeys, models, k);
  }

  // Custom providers.
  for (const raw of list(env['AI_CUSTOM_PROVIDERS'])) {
    const id = providerId(raw);
    if (!id) {
      warn(`AI_CUSTOM_PROVIDERS: "${raw}" is not a valid provider id (letters, digits, _)`);
      continue;
    }
    if (KNOWN_PROVIDERS[id]) {
      warn(`AI_CUSTOM_PROVIDERS: ${id} is a built-in provider – set ${id.toUpperCase()}_API_KEY instead`);
      continue;
    }
    const prefix = id.toUpperCase();
    const apiKeys = keysOf(env, prefix);
    const baseUrl = env[`${prefix}_BASE_URL`]?.trim() ?? '';
    const models = list(env[`${prefix}_MODELS`]);
    const missing = [!apiKeys.length && `${prefix}_API_KEY`, !baseUrl && `${prefix}_BASE_URL`, !models.length && `${prefix}_MODELS`].filter(Boolean);
    if (missing.length) {
      warn(`AI provider ${id} not available: set ${missing.join(', ')}`);
      continue;
    }
    make(id, env[`${prefix}_LABEL`]?.trim() || id, prefix, baseUrl, apiKeys, models);
  }

  // The setup before this registry: OPENAI_API_KEY + OPENAI_BASE_URL of another service.
  if (legacy) {
    const id = providerId(env['OPENAI_PROVIDER_NAME'] ?? '') ?? 'openai';
    const apiKeys = keysOf(env, 'OPENAI');
    const models = list(env['OPENAI_MODELS'] ?? env['OPENAI_MODEL']);
    if (out.some((p) => p.id === id)) warn(`OPENAI_API_KEY / OPENAI_BASE_URL ignored: ${id.toUpperCase()}_API_KEY is set for ${id}`);
    else if (apiKeys.length && models.length) {
      make(id, KNOWN_PROVIDERS[id]?.label ?? id, 'OPENAI', legacyBase!, apiKeys, models, KNOWN_PROVIDERS[id] ?? {});
      // AI_ROUTE_* / AI_PROVIDERS written for that setup name it "openai".
      if (id !== 'openai') out[out.length - 1]!.alias = 'openai';
    }
    else if (apiKeys.length) warn(`AI provider ${id} not available: set OPENAI_MODELS`);
  }
  return out;
}

/** Route names that mean a configured provider under another id (alias → id), for ProviderRouter. */
export function routerAliases(providers: ConfiguredProvider[]): Record<string, string> {
  const ids = new Set(providers.map((p) => p.id));
  return Object.fromEntries(providers.filter((p) => p.alias && !ids.has(p.alias)).map((p) => [p.alias!, p.id]));
}
