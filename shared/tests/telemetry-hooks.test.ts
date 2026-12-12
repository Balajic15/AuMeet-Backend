import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ProviderRouter, type StructuredFn } from '../ai/providers.js';
import { countAiTokens } from '../telemetry/ai.js';
import { recordTelemetry } from '../telemetry/testing.js';
import { setTelemetry } from '../telemetry/telemetry.js';

afterEach(() => setTelemetry(null));

describe('AI calls in telemetry (one place: the shared router, used by server and agent)', () => {
  it('counts each provider attempt with its outcome and times the successful one', async () => {
    const t = recordTelemetry();
    const failing: StructuredFn = async () => {
      throw Object.assign(new Error('429 Too Many Requests'), { status: 429 });
    };
    const ok: StructuredFn = async () => ({ answer: 'x' }) as never;
    const router = new ProviderRouter(new Map([['groq', failing], ['gemini', ok]]), { AI_PROVIDERS: 'groq,gemini' });
    await router.structured(z.object({ answer: z.string() }), { task: 'router', system: 's', prompt: 'p' } as never);
    expect(t.sum('ai_calls_total', { provider: 'groq', task: 'router' })).toBe(1);
    expect(t.points.find((p) => p.name === 'ai_calls_total' && p.labels.provider === 'groq')!.labels.outcome).not.toMatch(/ok/);
    expect(t.sum('ai_calls_total', { provider: 'gemini', task: 'router', outcome: 'ok_fallback' })).toBe(1);
    expect(t.points.filter((p) => p.name === 'ai_call_seconds').map((p) => p.labels)).toEqual([{ provider: 'gemini', task: 'router' }]);
  });

  it('tokens by provider, task and direction; no points for zero', () => {
    const t = recordTelemetry();
    countAiTokens({ provider: 'groq', task: 'notes', inputTokens: 1200, outputTokens: 300 });
    countAiTokens({ task: 'memory', inputTokens: 0, outputTokens: 0 });
    expect(t.sum('ai_tokens_total', { provider: 'groq', task: 'notes', direction: 'input' })).toBe(1200);
    expect(t.sum('ai_tokens_total', { provider: 'groq', direction: 'output' })).toBe(300);
    expect(t.points.filter((p) => p.labels.task === 'memory')).toEqual([]);
  });
});
