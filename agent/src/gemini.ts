import { GoogleGenAI } from '@google/genai';
import type { UsageEvent } from '../../shared/ai/pool.js';
import { geminiStructured as sharedGeminiStructured, type GenerateClient, type StructuredCall } from '../../shared/ai/gemini.js';

export { isRetryable, type StructuredCall } from '../../shared/ai/gemini.js';

/**
 * The agent's structured Gemini calls (shared/ai/gemini.ts, also used by the server) with the agent's defaults: a low
 * temperature and a short timeout, because these calls run during a live conversation.
 */
export interface GeminiOptions {
  /** Every configured key; calls rotate over them and skip keys that are rate-limited. */
  apiKeys: string[];
  /** Default models, tried in order: primary first, then fallbacks. */
  models: string[];
  /** 'minimal' keeps latency low; 'off' sends no thinking setting at all. */
  thinking: 'minimal' | 'low' | 'off';
  defaultTimeoutMs?: number;
  /** Per-task model lists (GEMINI_MODELS_<TASK>). */
  env?: Record<string, string | undefined>;
  /** Every attempt, for usage tracking and cost control. */
  onUsage?: (u: UsageEvent) => void;
  /** A model that answered "overloaded" is tried last for this long (0 = off). */
  overloadCooldownMs?: number;
  now?: () => number;
  /** Tests only. */
  makeClient?: (key: string) => GenerateClient;
}

export const AGENT_GEMINI_DEFAULTS = { temperature: 0.1, timeoutMs: 20_000 } as const;

export function parseModels(primary: string, fallbacks: string | undefined): string[] {
  return [...new Set([primary, ...(fallbacks ?? '').split(',')].map((m) => m.trim()).filter(Boolean))];
}

export function geminiStructured(o: GeminiOptions): StructuredCall {
  return sharedGeminiStructured({
    ...o,
    makeClient: o.makeClient ?? ((apiKey: string) => new GoogleGenAI({ apiKey })),
    defaultTemperature: AGENT_GEMINI_DEFAULTS.temperature,
    defaultTimeoutMs: o.defaultTimeoutMs ?? AGENT_GEMINI_DEFAULTS.timeoutMs,
  });
}
