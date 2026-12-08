import { afterAll, describe, expect, it } from 'vitest';

/* Production before the registry: Groq on OPENAI_* with AI_ROUTE_ROUTER=openai,gemini – Groq must stay first. */

const { aiProviderStatus, setAiForTests } = await import('../src/ai/gemini.js');

const production = {
  GOOGLE_API_KEY: 'test-gemini-key',
  OPENAI_API_KEY: 'test-groq-key',
  OPENAI_BASE_URL: 'https://api.groq.com/openai/v1',
  OPENAI_PROVIDER_NAME: 'groq',
  OPENAI_MODELS: 'qwen/qwen3.8-27b,openai/gpt-oss-20b',
  OPENAI_REASONING_EFFORT: 'qwen/qwen3.8-27b=none,openai/gpt-oss-20b=low',
  OPENAI_MAX_TOKENS_ROUTER: '300',
  OPENAI_MAX_TOKENS: '4096',
  AI_ROUTE_ROUTER: 'openai,gemini',
};
const keep = Object.fromEntries(Object.keys(production).map((k) => [k, process.env[k]]));
afterAll(() => {
  for (const [k, v] of Object.entries(keep)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  setAiForTests(null);
});

describe("today's production settings", () => {
  it('keep Groq first for the should-I-answer check', () => {
    Object.assign(process.env, production);
    setAiForTests(null);
    const s = aiProviderStatus();
    expect(s.configured).toEqual(['gemini', 'groq']);
    expect(s.routes['router']).toEqual(['groq', 'gemini']);
    expect(s.routes['default']).toEqual(['gemini', 'groq']);
  });
});
