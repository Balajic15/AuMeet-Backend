import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { geminiStructured, isThinkingUnsupported, type GenerateClient } from '../ai/gemini.js';
import { KeyPool, type UsageEvent } from '../ai/pool.js';

const Out = z.object({ ok: z.boolean() });

type Outcome = 'ok' | 'bad' | Error;
/** Fake Gemini: an outcome per (key, model, config); records every request. */
function fake(outcome: (key: string, model: string, config: Record<string, unknown>) => Outcome) {
  const calls: Array<{ key: string; model: string; config: Record<string, unknown> }> = [];
  const make = (key: string): GenerateClient => ({
    models: {
      generateContent: async (req) => {
        const config = req.config as Record<string, unknown>;
        calls.push({ key, model: req.model, config });
        const r = outcome(key, req.model, config);
        if (r instanceof Error) throw r;
        return { text: r === 'ok' ? '{"ok":true}' : '{"nope":1}', usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1 } };
      },
    },
  });
  return { calls, make };
}

const quota = () => new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"30s"}]}}');
const overload = () => new Error('{"error":{"code":503,"message":"The model is overloaded.","status":"UNAVAILABLE"}}');
const fatal = () => new Error('{"error":{"code":400,"message":"Invalid argument","status":"INVALID_ARGUMENT"}}');

const base = { thinking: 'off' as const, defaultTemperature: 0.3, defaultTimeoutMs: 12_345 };

describe('shared Gemini structured calls (server and agent)', () => {
  it("uses the app's default temperature unless the call names one", async () => {
    const f = fake(() => 'ok');
    const call = geminiStructured({ ...base, apiKeys: ['k'], makeClient: f.make, models: ['lite'] });
    await call(Out, { system: 's', prompt: 'p' });
    await call(Out, { system: 's', prompt: 'p', temperature: 0.9 });
    expect(f.calls.map((c) => c.config['temperature'])).toEqual([0.3, 0.9]);
  });

  it('a rate-limited key falls through to the next key and cools on the shared pool (skipped by other calls)', async () => {
    const f = fake((key) => (key === 'k1' ? quota() : 'ok'));
    const pool = new KeyPool(['k1', 'k2'], f.make);
    const call = geminiStructured({ ...base, apiKeys: [], makeClient: f.make, pool, models: ['lite'] });
    await expect(call(Out, { system: '', prompt: '' })).resolves.toEqual({ ok: true });
    expect(f.calls.map((c) => c.key)).toEqual(['k1', 'k2']);
    expect(pool.status()[0]!.coolingForMs).toBeGreaterThan(0);
    expect(pool.order().map((k) => k.id)).toEqual([2]);
  });

  it('overload and a reply that does not fit the schema move on to the next model', async () => {
    const f = fake((_k, model) => (model === 'lite' ? overload() : model === 'flash' ? 'bad' : 'ok'));
    const usage: UsageEvent[] = [];
    const call = geminiStructured({ ...base, apiKeys: ['k'], makeClient: f.make, models: ['lite', 'flash', 'pro'], onUsage: (u) => usage.push(u) });
    await expect(call(Out, { system: '', prompt: '' })).resolves.toEqual({ ok: true });
    expect(f.calls.map((c) => c.model)).toEqual(['lite', 'flash', 'pro']);
    expect(usage.map((u) => [u.model, u.ok, u.error ?? null])).toEqual([
      ['lite', false, 'overload'],
      ['flash', false, 'bad_output'],
      ['pro', true, null],
    ]);
  });

  it('a fatal error stops at once (no other model or key)', async () => {
    const f = fake(() => fatal());
    const call = geminiStructured({ ...base, apiKeys: ['k1', 'k2'], makeClient: f.make, models: ['lite', 'flash'] });
    await expect(call(Out, { system: '', prompt: '' })).rejects.toThrow(/INVALID_ARGUMENT/);
    expect(f.calls).toHaveLength(1);
  });

  it('every model failing throws the last error', async () => {
    const f = fake(() => overload());
    const call = geminiStructured({ ...base, apiKeys: ['k'], makeClient: f.make, models: ['lite', 'flash'] });
    await expect(call(Out, { system: '', prompt: '' })).rejects.toThrow(/overloaded/);
    expect(f.calls.map((c) => c.model)).toEqual(['lite', 'flash']);
  });

  it('a model that rejects the thinking setting is retried without it, and remembered', async () => {
    const f = fake((_k, _m, config) => (config['thinkingConfig'] ? new Error('Thinking level MINIMAL is not supported for this model.') : 'ok'));
    const call = geminiStructured({ ...base, thinking: 'minimal', apiKeys: ['k'], makeClient: f.make, models: ['lite'] });
    await call(Out, { system: '', prompt: '' });
    await call(Out, { system: '', prompt: '' });
    expect(f.calls.map((c) => !!c.config['thinkingConfig'])).toEqual([true, false, false]);
  });

  it('recognises both ways Gemini says thinking is not supported (the server and the agent each knew one)', () => {
    expect(isThinkingUnsupported(new Error('thinking budget is not supported by this model'))).toBe(true);
    expect(isThinkingUnsupported(new Error('Thinking is not supported for this model.'))).toBe(true);
    expect(isThinkingUnsupported(new Error('{"error":{"message":"thinking_config.thinking_level not supported"}}'))).toBe(true);
    expect(isThinkingUnsupported(new Error('The model is overloaded.'))).toBe(false);
  });

  it('task models come from GEMINI_MODELS_<TASK>; modelOffset starts further down that list', async () => {
    const f = fake(() => 'ok');
    const call = geminiStructured({ ...base, apiKeys: ['k'], makeClient: f.make, models: ['lite'], env: { GEMINI_MODELS_VISION: 'v1,v2' } });
    await call(Out, { system: '', prompt: '', task: 'vision' });
    await call(Out, { system: '', prompt: '', task: 'vision', modelOffset: 1 });
    await call(Out, { system: '', prompt: '' });
    expect(f.calls.map((c) => c.model)).toEqual(['v1', 'v2', 'lite']);
  });
});
