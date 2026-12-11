import { aiConfigFingerprint, checkAiEnv, geminiModelList, type AiConfigFingerprint, type AiSetup } from '../../../shared/ai/config.js';
import { geminiKeysFromEnv } from '../../../shared/ai/pool.js';
import { providersFromEnv, routerAliases } from '../../../shared/ai/registry.js';

/** The agent's AI configuration as its router sees it (ids and model names, no keys); as the server's aiSetup(). */
export function agentAiSetup(cfg: { GEMINI_MODEL: string; GEMINI_FALLBACK_MODELS: string; GEMINI_THINKING: string }, env: Record<string, string | undefined> = process.env): AiSetup {
  const gemini = geminiKeysFromEnv(env).length ? [{ id: 'gemini', models: geminiModelList(cfg.GEMINI_MODEL, cfg.GEMINI_FALLBACK_MODELS) }] : [];
  const registry = providersFromEnv(env);
  return {
    providers: [...gemini, ...registry.map((p) => ({ id: p.id, models: p.voice.models }))],
    aliases: routerAliases(registry),
    thinking: cfg.GEMINI_THINKING,
    env,
  };
}

/** Checked once at start: mistakes to log (variable names only) and the fingerprint the heartbeat carries. */
export function agentAiConfig(cfg: Parameters<typeof agentAiSetup>[0]): { problems: string[]; fingerprint: AiConfigFingerprint } {
  const setup = agentAiSetup(cfg);
  return { problems: checkAiEnv(setup), fingerprint: aiConfigFingerprint(setup) };
}
