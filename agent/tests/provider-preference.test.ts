import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ProviderError, ProviderRouter, type StructuredFn } from '../../shared/ai/providers.js';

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

import { orderVoice, preferring } from '../src/ai/preference.js';

describe("the agent's calls follow the meeting's choice", () => {
  const recorder = () => {
    const seen: Array<string | undefined> = [];
    const fn = (async (_s: unknown, opts: { provider?: string }) => {
      seen.push(opts.provider);
      return { ok: true };
    }) as unknown as StructuredFn;
    return { seen, fn };
  };
  const opts = { system: '', prompt: '' };

  it('preference read at call time', async () => {
    const { seen, fn } = recorder();
    let choice = 'groq';
    const s = preferring(fn, () => choice, () => true, () => {});
    await s(Out, opts);
    choice = 'gemini';
    await s(Out, opts);
    expect(seen).toEqual(['groq', 'gemini']);
  });

  it('auto adds nothing', async () => {
    const { seen, fn } = recorder();
    for (const c of ['auto', undefined, null, '']) await preferring(fn, () => c, () => true, () => {})(Out, opts);
    expect(seen).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('a choice the agent has no key for adds nothing and is reported', async () => {
    const { seen, fn } = recorder();
    const reported: string[] = [];
    const s = preferring(fn, () => 'cerebras', (id) => id !== 'cerebras', (id) => reported.push(id));
    for (let i = 0; i < 3; i++) await s(Out, opts);
    expect(seen).toEqual([undefined, undefined, undefined]);
    expect(reported).toEqual(['cerebras', 'cerebras', 'cerebras']);
  });
});

describe('spoken-reply fallback order', () => {
  const groups = new Map([
    ['gemini', ['g1', 'g2']],
    ['groq', ['q1']],
    ['openai', ['o1']],
  ]);
  it('Gemini first, then the others as configured', () => {
    expect(orderVoice(groups, null, undefined)).toEqual(['g1', 'g2', 'q1', 'o1']);
  });
  it("the meeting's choice first", () => {
    expect(orderVoice(groups, 'openai', undefined)).toEqual(['o1', 'g1', 'g2', 'q1']);
  });
  it('AI_ROUTE_VOICE when there is no choice; the choice wins over it', () => {
    expect(orderVoice(groups, 'auto', ' Groq, gemini')).toEqual(['q1', 'g1', 'g2', 'o1']);
    expect(orderVoice(groups, 'openai', 'groq')).toEqual(['o1', 'q1', 'g1', 'g2']);
  });
  it('an unknown choice or route name is ignored', () => {
    expect(orderVoice(groups, 'cerebras', 'mistral')).toEqual(['g1', 'g2', 'q1', 'o1']);
  });
});
