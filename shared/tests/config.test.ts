import { describe, expect, it } from 'vitest';
import { aiConfigFingerprint, AI_TASKS, checkAiEnv, fingerprintDifferences, geminiModelList, type AiSetup } from '../ai/config.js';
import { routeFor } from '../ai/providers.js';

const setup = (env: Record<string, string | undefined>, providers: AiSetup['providers'] = [{ id: 'gemini', models: ['lite', 'flash'] }, { id: 'groq', models: ['qwen'] }]): AiSetup => ({
  providers,
  aliases: {},
  thinking: 'minimal',
  env,
});

describe('AI environment check (startup)', () => {
  it('finds routes for tasks that do not exist and providers without a key', () => {
    const problems = checkAiEnv(setup({ AI_ROUTE_VISON: 'gemini', AI_ROUTE_VISION: 'opneai,gemini', GEMINI_MODELS_NOTE: 'x', AI_PROVIDERS: 'groq,gemini' }));
    expect(problems).toEqual([
      expect.stringContaining('AI_ROUTE_VISON: there is no AI task "vison"'),
      'AI_ROUTE_VISION: provider "opneai" has no key in this app\'s .env, so it is skipped.',
      expect.stringContaining('GEMINI_MODELS_NOTE: there is no AI task "note"'),
    ]);
  });

  it('a correct setup has no problems; no provider at all is one', () => {
    expect(checkAiEnv(setup({ AI_ROUTE_VISION: 'groq,gemini', GEMINI_MODELS_ROUTER: 'lite' }))).toEqual([]);
    expect(checkAiEnv(setup({}, []))).toEqual([expect.stringContaining('No AI provider is configured')]);
  });

  it('every task a model call names is known (so its routes are checked)', () => {
    expect([...AI_TASKS].sort()).toEqual(['agents', 'brain', 'copilot', 'default', 'jira', 'memory', 'notes', 'router', 'vision', 'voice']);
  });
});

describe('routing order (ProviderRouter and the fingerprint use the same rule)', () => {
  it('AI_ROUTE_<TASK>, else AI_PROVIDERS, else Gemini first; the chosen provider goes first; aliases count', () => {
    const ids = ['gemini', 'groq', 'mistral'];
    expect(routeFor(ids, {}, {}, 'vision')).toEqual(['gemini', 'groq', 'mistral']);
    expect(routeFor(ids, { AI_PROVIDERS: 'groq' }, {}, 'vision')).toEqual(['groq', 'gemini', 'mistral']);
    expect(routeFor(ids, { AI_PROVIDERS: 'groq', AI_ROUTE_VISION: 'mistral,gemini' }, {}, 'vision')).toEqual(['mistral', 'gemini', 'groq']);
    expect(routeFor(ids, {}, {}, 'vision', 'mistral')).toEqual(['mistral', 'gemini', 'groq']);
    expect(routeFor(ids, { AI_PROVIDERS: 'openai' }, { openai: 'groq' })).toEqual(['groq', 'gemini', 'mistral']);
  });

  it('GEMINI_MODEL then the fallbacks, without repeats', () => {
    expect(geminiModelList('a', 'b, a ,c,')).toEqual(['a', 'b', 'c']);
  });
});

describe('configuration fingerprint (server vs agent)', () => {
  const env = { AI_PROVIDERS: 'groq,gemini', GROQ_API_KEY: 'gsk_secret_value', GROQ_MODELS: 'qwen', GOOGLE_API_KEY: 'AIza_secret', INTERNAL_API_SECRET: 'shh', JIRA_BASE_URL: 'https://x.atlassian.net' };

  it('the same configuration gives the same fingerprint; keys and unrelated settings do not count', () => {
    const a = aiConfigFingerprint(setup(env));
    const b = aiConfigFingerprint(setup({ ...env, GROQ_API_KEY: 'another_key', GOOGLE_API_KEY: 'another', JIRA_BASE_URL: 'https://y', AI_ROUTE_VOICE: 'groq' }));
    expect(fingerprintDifferences(a, b)).toEqual([]);
  });

  it('does not depend on the order the environment lists its variables in (it differs between processes)', () => {
    const more = { ...env, AI_ROUTE_ROUTER: 'groq,gemini', OPENAI_BASE_URL: 'https://api.example/v1', OPENAI_MODELS: 'm1,m2', OPENAI_MAX_TOKENS: '800' };
    const reversed = Object.fromEntries(Object.entries(more).reverse());
    expect(aiConfigFingerprint(setup(reversed))).toEqual(aiConfigFingerprint(setup(more)));
  });

  it('never contains a secret, a key name or a value', () => {
    const text = JSON.stringify(aiConfigFingerprint(setup(env)));
    for (const s of ['gsk_secret_value', 'AIza_secret', 'shh', 'qwen', 'API_KEY', 'INTERNAL', 'JIRA']) expect(text).not.toContain(s);
  });

  it('names what differs: a route, a model list, a provider only one side has', () => {
    const server = aiConfigFingerprint(setup(env));
    expect(fingerprintDifferences(server, aiConfigFingerprint(setup({ ...env, AI_ROUTE_VISION: 'gemini' })))).toEqual(['AI_ROUTE_VISION']);
    expect(fingerprintDifferences(server, aiConfigFingerprint(setup({ ...env, GROQ_MODELS: 'other' })))).toEqual(['GROQ_MODELS']);
    expect(fingerprintDifferences(server, aiConfigFingerprint(setup(env, [{ id: 'gemini', models: ['lite', 'flash'] }])))).toEqual(['(providers)']);
    expect(fingerprintDifferences(server, aiConfigFingerprint(setup(env, [{ id: 'gemini', models: ['pro'] }, { id: 'groq', models: ['qwen'] }])))).toEqual(['(gemini models)']);
  });

  it('a different settings schema is reported as such', () => {
    const server = aiConfigFingerprint(setup(env));
    expect(fingerprintDifferences(server, { ...server, schema: 'v2:abcdef' })[0]).toContain('AI settings schema (v1 vs v2');
  });
});
