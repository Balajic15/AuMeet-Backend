import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { providerId, providersFromEnv } from '../src/ai/registry.js';

/* Providers from .env: known ones by their key name, custom ones by list, today's OPENAI_* kept working. */

const SECRET = 'secret-key-123';

describe('provider registry', () => {
  it('known provider from its key alone', () => {
    const p = providersFromEnv({ GROQ_API_KEY: SECRET });
    expect(p.map((x) => ({ id: x.id, label: x.label }))).toEqual([{ id: 'groq', label: 'Groq' }]);
    expect(p[0]!.voice.baseUrl).toBe('https://api.groq.com/openai/v1');
    expect(p[0]!.voice.models).toEqual(['qwen/qwen3.8-27b', 'openai/gpt-oss-20b']);
    expect(p[0]!.voice.apiKey).toBe(SECRET);
  });

  it('known provider without verified defaults needs MODELS', () => {
    const warn = vi.fn();
    expect(providersFromEnv({ OPENAI_API_KEY: SECRET }, undefined, warn)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('OPENAI_MODELS');
    expect(providersFromEnv({ OPENAI_API_KEY: SECRET, OPENAI_MODELS: 'gpt-x' }).map((x) => x.id)).toEqual(['openai']);
  });

  it('overrides', () => {
    const [g] = providersFromEnv({ GROQ_API_KEY: SECRET, GROQ_MODELS: 'a, b', GROQ_BASE_URL: 'https://proxy/v1' });
    expect(g!.voice.models).toEqual(['a', 'b']);
    expect(g!.voice.baseUrl).toBe('https://proxy/v1');
  });

  it('custom provider', () => {
    const env = { AI_CUSTOM_PROVIDERS: ' Acme ', ACME_API_KEY: SECRET, ACME_BASE_URL: 'https://acme/v1', ACME_MODELS: 'm1', ACME_LABEL: 'Acme AI' };
    expect(providersFromEnv(env).map((x) => ({ id: x.id, label: x.label }))).toEqual([{ id: 'acme', label: 'Acme AI' }]);
    const warn = vi.fn();
    expect(providersFromEnv({ ...env, ACME_MODELS: '' }, undefined, warn)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    const warn2 = vi.fn();
    expect(providersFromEnv({ AI_CUSTOM_PROVIDERS: 'groq' }, undefined, warn2)).toEqual([]);
    expect(warn2).toHaveBeenCalledTimes(1);
  });

  it('legacy OPENAI_* keeps working, and GROQ_* wins over it', () => {
    const legacy = { OPENAI_API_KEY: SECRET, OPENAI_BASE_URL: 'https://api.groq.com/openai/v1', OPENAI_PROVIDER_NAME: 'groq', OPENAI_MODELS: 'x' };
    const p = providersFromEnv(legacy);
    expect(p.map((x) => x.id)).toEqual(['groq']);
    expect(p[0]!.voice.models).toEqual(['x']);
    const warn = vi.fn();
    const both = providersFromEnv({ ...legacy, GROQ_API_KEY: 'other-key' }, undefined, warn);
    expect(both.map((x) => x.id)).toEqual(['groq']);
    expect(both[0]!.voice.apiKey).toBe('other-key');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('keys are never serialised or put in a warning', () => {
    const warn = vi.fn();
    const p = providersFromEnv(
      { GROQ_API_KEY: SECRET, OPENAI_API_KEY: SECRET, AI_CUSTOM_PROVIDERS: 'acme', ACME_API_KEY: SECRET, ACME_BASE_URL: 'https://a/v1' },
      undefined,
      warn,
    );
    expect(JSON.stringify(p)).not.toContain(SECRET);
    for (const [m] of warn.mock.calls) expect(String(m)).not.toContain(SECRET);
  });

  it('Groq request carries built-in tuning', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_u: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }], usage: {} }), { status: 200 });
    }) as unknown as typeof fetch;
    const [g] = providersFromEnv({ GROQ_API_KEY: SECRET }, undefined, undefined, fetchImpl);
    await g!.structured(z.object({ ok: z.boolean() }), { system: 's', prompt: 'p', task: 'router' });
    expect(bodies[0]).toMatchObject({ model: 'qwen/qwen3.8-27b', reasoning_effort: 'none', max_completion_tokens: 300 });
  });

  it('provider ids are normalised', () => {
    expect(providerId(' Groq ')).toBe('groq');
    expect(providerId('my_ai2')).toBe('my_ai2');
    expect(providerId('9x')).toBeNull();
    expect(providerId('a b')).toBeNull();
  });
});

import { ProviderRouter, type StructuredFn } from '../src/ai/providers.js';
import { routerAliases } from '../src/ai/registry.js';

describe("today's production settings", () => {
  it('AI_ROUTE_ROUTER=openai still means the legacy provider (Groq)', () => {
    const env = { OPENAI_API_KEY: SECRET, OPENAI_BASE_URL: 'https://api.groq.com/openai/v1', OPENAI_PROVIDER_NAME: 'groq', OPENAI_MODELS: 'x', AI_ROUTE_ROUTER: 'openai,gemini' };
    const reg = providersFromEnv(env);
    const map = new Map<string, StructuredFn>([['gemini', reg[0]!.structured], ...reg.map((p) => [p.id, p.structured] as [string, StructuredFn])]);
    const r = new ProviderRouter(map, env, Date.now, undefined, {}, routerAliases(reg));
    expect(r.route('router')).toEqual(['groq', 'gemini']);
    expect(r.route('router', 'openai')).toEqual(['groq', 'gemini']);
    expect(r.route('notes')).toEqual(['gemini', 'groq']);
  });
});
