import { telemetry } from './telemetry.js';

/** Tokens of one AI call, from the usage event both apps already record (agent UsageMeter, server recordUsage). */
export function countAiTokens(u: { provider?: string; task: string; inputTokens: number; outputTokens: number }): void {
  const labels = { provider: u.provider ?? 'gemini', task: u.task || 'default' };
  if (u.inputTokens > 0) telemetry().count('ai_tokens_total', { ...labels, direction: 'input' }, u.inputTokens);
  if (u.outputTokens > 0) telemetry().count('ai_tokens_total', { ...labels, direction: 'output' }, u.outputTokens);
}
