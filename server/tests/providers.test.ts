import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { z } from 'zod';
import { openAiCompatStructured, ProviderRouter, type ProviderUsage, type StructuredFn } from '../../shared/ai/providers.js';

/*
 * MOCKED (protocol) tests for the multi-provider layer (server/src/ai/providers.ts). The OpenAI-compatible client
 * talks real HTTP to a local server that speaks the Chat Completions protocol – this verifies request format, key
 * rotation, rate limits, JSON-mode fallback and routing, NOT a live provider. The live check is
 * server/eval/providers-live.ts (needs OPENAI_API_KEY).
 */

type Reply = (req: { body: Record<string, unknown>; auth: string }) => { status: number; body: unknown; headers?: Record<string, string> };
let reply: Reply;
const seen: Array<{ body: Record<string, unknown>; auth: string }> = [];
let server: Server;
let base = '';

beforeAll(async () => {
  server = createServer(async (req: IncomingMessage, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const r = { body: JSON.parse(raw || '{}') as Record<string, unknown>, auth: String(req.headers.authorization ?? '') };
    seen.push(r);
    const out = reply(r);
    res.writeHead(out.status, { 'content-type': 'application/json', ...(out.headers ?? {}) });
    res.end(JSON.stringify(out.body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  seen.length = 0;
});

const Out = z.object({ answer: z.string(), score: z.number() });
const ok = (content: string, usage = { prompt_tokens: 12, completion_tokens: 5 }) => ({ status: 200, body: { choices: [{ message: { content } }], usage } });

describe('OpenAI-compatible provider (protocol, local server)', () => {
  it('sends a json_schema request with system + user (+ image) and parses the reply; reports tokens', async () => {
    reply = () => ok('{"answer":"yes","score":0.9}');
    const usage: ProviderUsage[] = [];
    const call = openAiCompatStructured({ name: 'openai', baseUrl: base, apiKeys: ['k1'], models: ['gpt-test'], onUsage: (u) => usage.push(u) });
    const out = await call(Out, { system: 'SYS', prompt: 'Q', task: 'vision', images: [{ mimeType: 'image/png', data: 'AAAA' }] });
    expect(out).toEqual({ answer: 'yes', score: 0.9 });
    const b = seen[0]!.body as { model: string; messages: Array<{ role: string; content: unknown }>; response_format: { type: string; json_schema: { schema: unknown } } };
    expect(seen[0]!.auth).toBe('Bearer k1');
    expect(b.model).toBe('gpt-test');
    expect(b.messages[0]).toEqual({ role: 'system', content: 'SYS' });
    expect(b.messages[1]!.content).toEqual([{ type: 'text', text: 'Q' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }]);
    expect(b.response_format.type).toBe('json_schema');
    expect(JSON.stringify(b.response_format.json_schema.schema)).toContain('"score"');
    expect(usage).toEqual([expect.objectContaining({ provider: 'openai', task: 'vision', model: 'gpt-test', ok: true, inputTokens: 12, outputTokens: 5 })]);
  });

  it('a rate-limited key cools down (Retry-After) and the next key is used', async () => {
    reply = (r) => (r.auth === 'Bearer k1' ? { status: 429, body: { error: { message: 'Rate limit reached' } }, headers: { 'retry-after': '20' } } : ok('{"answer":"k2","score":1}'));
    const call = openAiCompatStructured({ name: 'openai', baseUrl: base, apiKeys: ['k1', 'k2'], models: ['m'] });
    expect((await call(Out, { system: 's', prompt: 'p' })).answer).toBe('k2');
    seen.length = 0;
    await call(Out, { system: 's', prompt: 'p' });
    expect(seen.map((x) => x.auth)).toEqual(['Bearer k2']); // k1 still cooling
  });

  it('an API without json_schema support is retried in JSON mode with the schema in the instructions', async () => {
    reply = (r) => ((r.body['response_format'] as { type: string }).type === 'json_schema' ? { status: 400, body: { error: { message: "response_format 'json_schema' is not supported" } } } : ok('```json\n{"answer":"ok","score":2}\n```'));
    const call = openAiCompatStructured({ name: 'groq', baseUrl: base, apiKeys: ['k'], models: ['llama'] });
    expect(await call(Out, { system: 's', prompt: 'p' })).toEqual({ answer: 'ok', score: 2 });
    expect((seen[1]!.body['messages'] as Array<{ content: string }>)[0]!.content).toContain('JSON Schema');
  });

  it('per-task models (OPENAI_MODELS_<TASK>), and an overloaded model hands over to the next one', async () => {
    reply = (r) => (r.body['model'] === 'big' ? { status: 503, body: { error: { message: 'overloaded' } } } : ok('{"answer":"small","score":0}'));
    const call = openAiCompatStructured({ name: 'openai', baseUrl: base, apiKeys: ['k'], models: ['default'], env: { OPENAI_MODELS_MEMORY: 'big,small' } });
    expect((await call(Out, { system: 's', prompt: 'p', task: 'memory' })).answer).toBe('small');
    expect(seen.map((x) => x.body['model'])).toEqual(['big', 'small']);
  });

  it('a reply that does not match the schema is an error, not a made-up result', async () => {
    reply = () => ok('{"answer": 5}');
    const call = openAiCompatStructured({ name: 'openai', baseUrl: base, apiKeys: ['k'], models: ['m'] });
    await expect(call(Out, { system: 's', prompt: 'p' })).rejects.toThrow();
  });
});

describe('provider routing and fallback', () => {
  const ok2 = (label: string): StructuredFn => (async () => ({ answer: label, score: 1 })) as never;
  const failing = (): StructuredFn => (async () => {
    throw new Error('503 UNAVAILABLE');
  }) as never;

  it('routes per task (AI_ROUTE_<TASK>, AI_PROVIDERS) and falls back when the first provider fails', async () => {
    const r = new ProviderRouter(new Map([['gemini', failing()], ['openai', ok2('openai')]]), { AI_ROUTE_VISION: 'openai,gemini' });
    expect(r.route('vision')).toEqual(['openai', 'gemini']);
    expect(r.route('memory')).toEqual(['gemini', 'openai']);
    expect((await r.structured(Out, { system: 's', prompt: 'p', task: 'memory' })).answer).toBe('openai');
    const h = r.status();
    expect(h.find((x) => x.provider === 'gemini')).toMatchObject({ failures: 1, consecutiveFailures: 1 });
    expect(h.find((x) => x.provider === 'openai')).toMatchObject({ calls: 1, fallbacksServed: 1 });
  });

  it('opens a circuit after three failures in a row (skipped for a minute), then tries it again', async () => {
    let t = 0;
    let geminiCalls = 0;
    const gemini: StructuredFn = (async () => {
      geminiCalls++;
      throw new Error('503 UNAVAILABLE');
    }) as never;
    const r = new ProviderRouter(new Map([['gemini', gemini], ['openai', ok2('openai')]]), {}, () => t);
    for (let i = 0; i < 3; i++) await r.structured(Out, { system: 's', prompt: 'p' });
    expect(geminiCalls).toBe(3);
    expect(r.status().find((x) => x.provider === 'gemini')!.openUntil).toBeGreaterThan(0);
    await r.structured(Out, { system: 's', prompt: 'p' });
    expect(geminiCalls).toBe(3); // skipped while open
    t += 61_000;
    await r.structured(Out, { system: 's', prompt: 'p' });
    expect(geminiCalls).toBe(4);
  });

  it('when every provider fails, the error is reported (never a fake answer)', async () => {
    const r = new ProviderRouter(new Map([['gemini', failing()], ['openai', failing()]]), {});
    await expect(r.structured(Out, { system: 's', prompt: 'p' })).rejects.toThrow('503');
  });
});
