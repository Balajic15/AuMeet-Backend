import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { geminiClient, SERVER_GEMINI_DEFAULTS } from '../src/ai/gemini.js';

/** Fake Gemini client per key: generateContent per the outcome, embedContent always answers; records the calls. */
function fake(generate: (key: string) => 'ok' | Error) {
  const calls: Array<{ key: string; kind: 'generate' | 'embed'; config: Record<string, unknown> }> = [];
  const make = (key: string) => ({
    models: {
      generateContent: async (req: { config?: Record<string, unknown> }) => {
        calls.push({ key, kind: 'generate', config: req.config ?? {} });
        const r = generate(key);
        if (r instanceof Error) throw r;
        return { text: '{"ok":true}', usageMetadata: {} };
      },
      embedContent: async (req: { contents: string[] }) => {
        calls.push({ key, kind: 'embed', config: {} });
        return { embeddings: req.contents.map(() => ({ values: [3, 4] })) };
      },
    },
  });
  return { calls, make: make as never };
}

const quota = () => new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"60s"}]}}');
const base = { models: ['lite'], thinking: 'off' as const, embeddingModel: 'emb', dims: 2 };

describe("server's Gemini client (structured calls from shared/ai/gemini.ts)", () => {
  it("uses the server's defaults: temperature and timeout", async () => {
    const f = fake(() => 'ok');
    const ai = geminiClient({ ...base, apiKeys: ['k'], makeClient: f.make });
    await ai.structured(z.object({ ok: z.boolean() }), { system: '', prompt: '' });
    expect(f.calls[0]!.config['temperature']).toBe(SERVER_GEMINI_DEFAULTS.temperature);
    expect(SERVER_GEMINI_DEFAULTS).toEqual({ temperature: 0.2, timeoutMs: 45_000 });
  });

  it('a key that hit its rate limit in a structured call is skipped by embeddings too (one key pool)', async () => {
    const f = fake((key) => (key === 'k1' ? quota() : 'ok'));
    const ai = geminiClient({ ...base, apiKeys: ['k1', 'k2'], makeClient: f.make });
    await expect(ai.structured(z.object({ ok: z.boolean() }), { system: '', prompt: '' })).resolves.toEqual({ ok: true });
    // Rotation would start the next call at k2 anyway; make it two more calls so k1's turn comes round.
    await ai.embed(['a'], 'query');
    await ai.embed(['b'], 'query');
    expect(f.calls.filter((c) => c.kind === 'embed').map((c) => c.key)).toEqual(['k2', 'k2']);
  });
});
