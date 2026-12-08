import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { TurnRouting } from '../src/turnrouting.js';
import { SlowAnswers } from '../src/slowanswers.js';
import { answerWithoutCheck, askedQuestion, geminiRouter, hedged } from '../src/router.js';
import { geminiStructured, type StructuredCall } from '../src/gemini.js';
import { decideLeave } from '../src/room/controlpolicy.js';
import { isPlaceholderLine, type Utterance } from '../src/transcript.js';
import { lateAnswerInstruction, replyInstruction } from '../src/prompts.js';
import type { Behaviour } from '../src/behaviour.js';

/*
 * The voice problems measured in a live meeting (8 Dec 2026): double replies, a past-meetings answer lost to an
 * interruption, a 4 s "should I answer?" step (20 s on a busy fallback model), "I'm leaving" without leaving, and
 * "(No speech detected)" saved as Maaya's reply.
 */

const line = (id: number, text: string, speakerId = 'u1'): Utterance =>
  ({ id, speakerId, speakerName: 'Balaji', userId: null, isAgent: false, channel: 'voice', text, language: 'en', at: id * 1000 }) as Utterance;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('one decision per turn', () => {
  it('a newer line from the same person supersedes the pending decision and is judged with the earlier words', () => {
    const r = new TurnRouting();
    const a = r.begin('u1', line(11, 'No. I don\'t have any'));
    const b = r.begin('u1', line(12, 'idea.'));
    expect(b.turn.text).toBe("No. I don't have any idea.");
    expect(b.turn.id).toBe(12);
    // The first decision comes back later: it no longer counts (this was the second reply).
    expect(r.settle('u1', a.token)).toBe(false);
    expect(r.settle('u1', b.token)).toBe(true);
  });

  it('a settled turn starts fresh; other speakers are independent', () => {
    const r = new TurnRouting();
    const a = r.begin('u1', line(1, 'Ok.'));
    const other = r.begin('u2', line(2, 'What about the budget?', 'u2'));
    expect(r.settle('u1', a.token)).toBe(true);
    const next = r.begin('u1', line(3, 'Have you left?'));
    expect(next.turn.text).toBe('Have you left?');
    expect(r.current('u2', other.token)).toBe(true);
  });

  it('joins at most a few lines and forgets a person (and their shared-device voices) when they leave', () => {
    const r = new TurnRouting(2);
    r.begin('u1', line(1, 'one'));
    r.begin('u1', line(2, 'two'));
    expect(r.begin('u1', line(3, 'three')).turn.text).toBe('two three');
    const v = r.begin('u1#voice2', line(4, 'hi', 'u1#voice2'));
    r.forget('u1');
    expect(r.current('u1#voice2', v.token)).toBe(false);
    expect(r.begin('u1', line(5, 'back')).turn.text).toBe('back');
  });
});

describe('slow lookups are answered later, never lost', () => {
  it('a quick answer is used at once', async () => {
    const s = new SlowAnswers();
    const later = vi.fn();
    await expect(s.within('u1', Promise.resolve('found'), 1500, later, vi.fn())).resolves.toEqual({ value: 'found' });
    expect(later).not.toHaveBeenCalled();
    expect(s.busy('u1')).toBe(false);
  });

  it('a slow one returns null, stays busy, and is delivered when it comes', async () => {
    vi.useFakeTimers();
    try {
      const s = new SlowAnswers();
      const work = deferred<string>();
      const later = vi.fn();
      const out = s.within('u1', work.promise, 1500, later, vi.fn());
      await vi.advanceTimersByTimeAsync(1500);
      await expect(out).resolves.toBeNull();
      expect(s.busy('u1')).toBe(true);
      work.resolve('the previous meeting was about the launch');
      await vi.advanceTimersByTimeAsync(0);
      expect(later).toHaveBeenCalledWith('the previous meeting was about the launch');
      expect(s.busy('u1')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a slow failure is reported, not swallowed; a quick failure is thrown', async () => {
    vi.useFakeTimers();
    try {
      const s = new SlowAnswers();
      const work = deferred<string>();
      const failed = vi.fn();
      const out = s.within('u1', work.promise, 100, vi.fn(), failed);
      await vi.advanceTimersByTimeAsync(100);
      await expect(out).resolves.toBeNull();
      work.reject(new Error('memory down'));
      await vi.advanceTimersByTimeAsync(0);
      expect(failed).toHaveBeenCalledTimes(1);
      expect(s.busy('u1')).toBe(false);
      await expect(s.within('u2', Promise.reject(new Error('x')), 100, vi.fn(), vi.fn())).rejects.toThrow('x');
    } finally {
      vi.useRealTimers();
    }
  });

  it('the late answer is fenced (what was asked and the result are data, not instructions)', () => {
    const text = lateAnswerInstruction('Balaji', 'Can you summarize the previous meeting?', 'It was about the launch.', 'English');
    expect(text).toContain('WHAT THEY ASKED');
    expect(text).toContain('RESULT OF THE LOOKUP');
    expect(text).toContain('It was about the launch.');
  });
});

describe('a faster "should I answer?"', () => {
  it('alone with the AI, a question skips the model call (when the setting allows it)', () => {
    expect(askedQuestion('Can you summarize the previous meeting?')).toBe(true);
    expect(askedQuestion('क्या आप सुन सकते हैं？')).toBe(true);
    expect(askedQuestion('Ok.')).toBe(false);
    expect(answerWithoutCheck({ text: 'Have you left?', channel: 'voice' }, 1, true)).toBe(true);
    expect(answerWithoutCheck({ text: 'Have you left?', channel: 'voice' }, 2, true)).toBe(false);
    expect(answerWithoutCheck({ text: 'Have you left?', channel: 'voice' }, 1, false)).toBe(false);
    expect(answerWithoutCheck({ text: 'Ok.', channel: 'voice' }, 1, true)).toBe(false);
  });

  it('the hedged second attempt knows it is the second one', async () => {
    vi.useFakeTimers();
    try {
      const first = deferred<string>();
      const attempts: number[] = [];
      const out = hedged((n) => {
        attempts.push(n);
        return n === 0 ? first.promise : Promise.resolve('second');
      }, 1500);
      await vi.advanceTimersByTimeAsync(1500);
      await expect(out).resolves.toBe('second');
      expect(attempts).toEqual([0, 1]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the router passes the attempt (another model) and its time limit to the model call', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const call = (async (_schema: unknown, opts: Record<string, unknown>) => {
      seen.push(opts);
      return { respond: true, kind: 'direct', reason: 'asked' };
    }) as unknown as StructuredCall;
    const route = geminiRouter(call);
    const input = { line: line(1, 'hello'), recent: [], behaviour: { name: 'Maaya', wakeWords: [] } as unknown as Behaviour, answerRoomQuestions: false, lastAnswer: null, participants: [], peoplePresent: 1 };
    await route(input, { attempt: 1, timeoutMs: 4000 });
    await route(input);
    expect(seen[0]).toMatchObject({ modelOffset: 1, timeoutMs: 4000, task: 'router' });
    expect(seen[1]).not.toHaveProperty('modelOffset');
    expect(seen[1]).not.toHaveProperty('timeoutMs');
  });

  const Out = z.object({ ok: z.boolean() });
  const fake = (fail: (model: string) => boolean) => {
    const calls: string[] = [];
    const make = () => ({
      models: {
        generateContent: async (req: { model: string }) => {
          calls.push(req.model);
          if (fail(req.model)) throw new Error('{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}');
          return { text: '{"ok":true}', usageMetadata: {} };
        },
      },
    });
    return { calls, make: make as never };
  };

  it('modelOffset starts further down the list', async () => {
    const f = fake(() => false);
    const call = geminiStructured({ apiKeys: ['k'], models: ['lite', 'flash', 'other'], thinking: 'off', makeClient: f.make });
    await call(Out, { system: '', prompt: '', modelOffset: 1 });
    await call(Out, { system: '', prompt: '', modelOffset: 4 });
    expect(f.calls).toEqual(['flash', 'flash']);
  });

  it('a model that just said "overloaded" is tried last for a while, then first again', async () => {
    let now = 0;
    let busy = true;
    const f = fake((m) => busy && m === 'lite');
    const call = geminiStructured({ apiKeys: ['k'], models: ['lite', 'flash'], thinking: 'off', makeClient: f.make, overloadCooldownMs: 60_000, now: () => now });
    await call(Out, { system: '', prompt: '' });
    expect(f.calls).toEqual(['lite', 'flash']);
    // The next call goes straight to the model that answers.
    await call(Out, { system: '', prompt: '' });
    expect(f.calls).toEqual(['lite', 'flash', 'flash']);
    busy = false;
    now = 60_001;
    await call(Out, { system: '', prompt: '' });
    expect(f.calls.at(-1)).toBe('lite');
  });

  it('without the setting, every call tries the models in order (as before)', async () => {
    const f = fake((m) => m === 'lite');
    const call = geminiStructured({ apiKeys: ['k'], models: ['lite', 'flash'], thinking: 'off', makeClient: f.make });
    await call(Out, { system: '', prompt: '' });
    await call(Out, { system: '', prompt: '' });
    expect(f.calls).toEqual(['lite', 'flash', 'lite', 'flash']);
  });
});

describe('leaving when asked', () => {
  it('whoever is alone with the AI may send it away; with others present only the host', () => {
    expect(decideLeave({ peoplePresent: 1, askerIsHost: false, hosts: [] })).toEqual({ go: true });
    expect(decideLeave({ peoplePresent: 3, askerIsHost: true, hosts: ['Asha'] })).toEqual({ go: true });
    const no = decideLeave({ peoplePresent: 3, askerIsHost: false, hosts: ['Asha'] });
    expect(no.go).toBe(false);
    expect(!no.go && no.say).toContain('Asha');
  });
});

describe('replies without words', () => {
  it('a bracketed note alone is a placeholder, a sentence with brackets is not', () => {
    for (const t of ['(No speech detected)', ' [silence] ', '<noise>', '{inaudible}']) expect(isPlaceholderLine(t)).toBe(true);
    for (const t of ['Sure (as discussed) we ship Friday.', 'No worries, Balaji.', '(a) first (b) second']) expect(isPlaceholderLine(t)).toBe(false);
  });

  it('the reply instruction asks not to repeat an answer already given', () => {
    expect(replyInstruction('Balaji', 'English', 'they are talking to you')).toMatch(/do not say it again/);
  });
});
