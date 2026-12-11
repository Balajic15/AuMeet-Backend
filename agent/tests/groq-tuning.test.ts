import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { openAiCompatStructured, requestTuning } from '../../shared/ai/providers.js';

/* Groq (an OpenAI-compatible API) as the fast "should I answer?" provider: thinking level and answer length. */

describe('request tuning for OpenAI-compatible APIs', () => {
  it('reasoning effort: one value for every model, or per model', () => {
    expect(requestTuning({ OPENAI_REASONING_EFFORT: 'low' }, 'OPENAI', 'any')).toEqual({ reasoning_effort: 'low' });
    const env = { OPENAI_REASONING_EFFORT: 'qwen/qwen3.8-27b=none, openai/gpt-oss-20b=low' };
    expect(requestTuning(env, 'OPENAI', 'qwen/qwen3.8-27b')).toEqual({ reasoning_effort: 'none' });
    expect(requestTuning(env, 'OPENAI', 'openai/gpt-oss-20b')).toEqual({ reasoning_effort: 'low' });
    // A model not in the list gets the API's default (no field sent).
    expect(requestTuning(env, 'OPENAI', 'other')).toEqual({});
    expect(requestTuning({}, 'OPENAI', 'any')).toEqual({});
  });

  it('answer length: per task, else for every task', () => {
    const env = { OPENAI_MAX_TOKENS: '2048', OPENAI_MAX_TOKENS_ROUTER: '300' };
    expect(requestTuning(env, 'OPENAI', 'm', 'router')).toEqual({ max_completion_tokens: 300 });
    expect(requestTuning(env, 'OPENAI', 'm', 'notes')).toEqual({ max_completion_tokens: 2048 });
    expect(requestTuning({ OPENAI_MAX_TOKENS: 'lots' }, 'OPENAI', 'm')).toEqual({});
  });

  it('the request to the API carries them', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }], usage: {} }), { status: 200 });
    }) as unknown as typeof fetch;
    const call = openAiCompatStructured({
      name: 'groq', baseUrl: 'https://api.groq.com/openai/v1', apiKeys: ['k'], models: ['qwen/qwen3.8-27b'], fetchImpl,
      env: { OPENAI_REASONING_EFFORT: 'qwen/qwen3.8-27b=none', OPENAI_MAX_TOKENS_ROUTER: '300' },
    });
    await call(z.object({ ok: z.boolean() }), { system: 's', prompt: 'p', task: 'router' });
    expect(bodies[0]).toMatchObject({ model: 'qwen/qwen3.8-27b', reasoning_effort: 'none', max_completion_tokens: 300 });
  });
});

describe('the hedged second attempt on an OpenAI-compatible provider', () => {
  it('starts at the next model', async () => {
    const models: string[] = [];
    const fetchImpl = (async (_url: string, init: { body: string }) => {
      models.push(JSON.parse(init.body).model);
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }], usage: {} }), { status: 200 });
    }) as unknown as typeof fetch;
    const call = openAiCompatStructured({ name: 'groq', baseUrl: 'https://x', apiKeys: ['k'], models: ['qwen', 'gpt-oss-20b'], fetchImpl });
    await call(z.object({ ok: z.boolean() }), { system: 's', prompt: 'p' });
    await call(z.object({ ok: z.boolean() }), { system: 's', prompt: 'p', modelOffset: 1 });
    expect(models).toEqual(['qwen', 'gpt-oss-20b']);
  });
});
