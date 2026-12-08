import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ProviderError, ProviderRouter, type StructuredFn } from '../src/ai/providers.js';

/* The meeting's chosen provider goes first; the others take over when it fails. */

const Out = z.object({ ok: z.boolean() });
const answering = (name: string, calls: string[]): StructuredFn => (async () => {
  calls.push(name);
  return { ok: true };
}) as unknown as StructuredFn;
const failing = (name: string, calls: string[]): StructuredFn => (async () => {
  calls.push(name);
  throw new ProviderError(`${name} answered 429: rate limit`, 429);
}) as unknown as StructuredFn;

const router = (env: Record<string, string> = {}, fns?: Partial<Record<string, StructuredFn>>, calls: string[] = []) =>
  new ProviderRouter(
    new Map<string, StructuredFn>([
      ['gemini', fns?.['gemini'] ?? answering('gemini', calls)],
      ['groq', fns?.['groq'] ?? answering('groq', calls)],
      ['openai', fns?.['openai'] ?? answering('openai', calls)],
    ]),
    env,
    Date.now,
    undefined,
    { gemini: 'Gemini', groq: 'Groq', openai: 'OpenAI' },
  );

describe('preferred provider', () => {
  it('preference goes first', () => {
    const r = router();
    expect(r.route('notes', 'openai')).toEqual(['openai', 'gemini', 'groq']);
    expect(r.route('notes')).toEqual(['gemini', 'groq', 'openai']);
  });

  it('per-task route kept after the preference', () => {
    const r = router({ AI_ROUTE_ROUTER: ' Groq, Gemini' });
    expect(r.route('router')).toEqual(['groq', 'gemini', 'openai']);
    expect(r.route('router', 'openai')).toEqual(['openai', 'groq', 'gemini']);
  });

  it('unconfigured preference is ignored', () => {
    const r = router();
    expect(r.route('notes', 'cerebras')).toEqual(r.route('notes'));
    expect(r.has('groq')).toBe(true);
    expect(r.has('cerebras')).toBe(false);
    expect(r.labels).toEqual([{ id: 'gemini', label: 'Gemini' }, { id: 'groq', label: 'Groq' }, { id: 'openai', label: 'OpenAI' }]);
  });

  it('failing preferred provider hands over', async () => {
    const calls: string[] = [];
    const r = router({}, { groq: failing('groq', calls), gemini: answering('gemini', calls) }, calls);
    await expect(r.structured(Out, { system: '', prompt: '', provider: 'groq' })).resolves.toEqual({ ok: true });
    expect(calls).toEqual(['groq', 'gemini']);
  });

  it('open circuit skipped even when preferred', async () => {
    const calls: string[] = [];
    const r = router({}, { groq: failing('groq', calls), gemini: answering('gemini', calls) }, calls);
    for (let i = 0; i < 3; i++) await r.structured(Out, { system: '', prompt: '', provider: 'groq' });
    calls.length = 0;
    await r.structured(Out, { system: '', prompt: '', provider: 'groq' });
    expect(calls[0]).toBe('gemini');
  });
});
