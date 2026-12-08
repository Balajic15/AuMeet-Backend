import { z } from 'zod';
import { fence, UNTRUSTED_RULES } from './untrusted.js';
import type { Behaviour } from './behaviour.js';
import type { StructuredCall } from './gemini.js';
import { formatUtterances, type Utterance } from './transcript.js';

/*
 * Is this line meant for the AI? Judged by the model from context, in any language: follow-ups to
 * its last answer, its name misheard by speech-to-text, and (when the host allows it) questions to the
 * room. Lines that contain the configured name skip this and are answered straight away.
 */

export const RouteDecision = z.object({
  respond: z.boolean().describe('true if the AI should answer this line now'),
  kind: z.enum(['direct', 'follow_up', 'room_question', 'none']),
  reason: z.string().describe('One short sentence'),
});
export type RouteDecision = z.infer<typeof RouteDecision>;

export interface RouteInput {
  line: Utterance;
  recent: readonly Utterance[];
  behaviour: Behaviour;
  /** Host allows answering questions asked to the whole room. */
  answerRoomQuestions: boolean;
  /**
   * What the AI said last: to whom ("everyone" for the room), what, how long ago; `unprompted` when it spoke up on its
   * own (a question it asked) rather than answering someone.
   */
  lastAnswer: { to: string; text: string; secondsAgo: number; unprompted?: boolean } | null;
  participants: string[];
  /** How many people (not counting the AI) are in the room right now. */
  peoplePresent: number;
}

const SYSTEM = `You route lines of a live meeting transcript. Decide whether the AI participant should answer
the LATEST line now.
- "direct": the line speaks to the AI (its name may be misheard, e.g. similar-sounding words), or asks it to do
  something.
- "follow_up": the person the AI just answered speaks again shortly after, with a question or request that
  continues that exchange ("and who owns that?", "what about the deadline?") – even without saying the name.
  Follow-ups are always allowed; the ROOM QUESTIONS setting does not apply to them. Thanks, "okay" or remarks
  clearly aimed at colleagues are not follow-ups.
  When the AI spoke up on its own and asked something, the answer to that question is a follow-up too – even a
  bare "yes" or "no" – from the person it asked, or from anyone when it asked the whole room. Talk between
  colleagues that merely continues after the AI's remark is not.
- "room_question": a genuine question to the whole group that the AI could usefully answer from the meeting,
  its notes or documents – only counts when ROOM QUESTIONS are allowed. Questions to a named colleague,
  rhetorical questions and small talk never count.
- Alone with the AI: when nobody else is in the room, the person can only be talking to the AI. Their questions,
  greetings ("hello?", "hi") and requests – spoken or typed in chat – are "direct". Only obvious self-talk or
  thinking aloud ("hmm, let me see") is "none".
- "none": everything else. When others are present and in doubt, "none" – people talk to each other far more than to the AI.

${UNTRUSTED_RULES}`;

export function routePrompt(i: RouteInput): string {
  return [
    `AI name: ${i.behaviour.name}${i.behaviour.wakeWords.length ? ` (also heard as: ${i.behaviour.wakeWords.join(', ')})` : ''}`,
    `Participants: ${i.participants.join(', ') || 'unknown'}`,
    `People in the room right now besides the AI: ${i.peoplePresent}${i.peoplePresent <= 1 ? ' – they are alone with the AI, so questions and greetings are almost certainly meant for it ("direct")' : ''}`,
    `Channel of the latest line: ${i.line.channel === 'chat' ? 'typed in the meeting chat' : 'spoken'}`,
    `ROOM QUESTIONS: ${i.answerRoomQuestions ? 'allowed' : 'not allowed'}`,
    !i.lastAnswer
      ? 'The AI has not answered anyone yet.'
      : i.lastAnswer.unprompted
        ? `The AI spoke up on its own ${i.lastAnswer.secondsAgo}s ago, to ${i.lastAnswer.to}: "${i.lastAnswer.text.slice(0, 300)}"`
        : `The AI last answered ${i.lastAnswer.to} ${i.lastAnswer.secondsAgo}s ago: "${i.lastAnswer.text.slice(0, 300)}"`,
    '',
    fence('RECENT TRANSCRIPT', formatUtterances(i.recent, 'UTC') || '(empty)'),
    '',
    fence('LATEST LINE', `${i.line.speakerName}: ${i.line.text}`),
    !i.lastAnswer
      ? ''
      : i.lastAnswer.to === i.line.speakerName
        ? `(${i.line.speakerName} is the person the AI ${i.lastAnswer.unprompted ? 'spoke to' : 'answered'} ${i.lastAnswer.secondsAgo}s ago.)`
        : i.lastAnswer.unprompted && i.lastAnswer.to === 'everyone'
          ? `(The AI spoke to everyone ${i.lastAnswer.secondsAgo}s ago – ${i.line.speakerName} may be answering it.)`
          : '',
  ].join('\n');
}

/**
 * RouteInput.lastAnswer from what the meeting tracks: whom the AI last addressed (`to`: a person it answered, or the
 * addressee of a remark it made on its own – "" or none meaning the room), what it said and when it finished.
 */
export function lastSpoken(
  addressed: { to: string | null; unprompted: boolean },
  text: string,
  finishedAt: number | null,
  now: number,
): RouteInput['lastAnswer'] {
  if (finishedAt === null || addressed.to === null) return null;
  return {
    to: addressed.to.trim() || 'everyone',
    text,
    secondsAgo: Math.round((now - finishedAt) / 1000),
    unprompted: addressed.unprompted,
  };
}

/**
 * Whom a remark the AI made on its own is for: a person present (as they are named in the room), else everyone – the
 * model sometimes names someone from earlier meetings' notes who is not here, and their answer would then be missed.
 */
export function addresseeIn(addressee: string, present: readonly string[]): string {
  const want = addressee.trim().toLowerCase();
  return present.find((p) => p.trim().toLowerCase() === want) ?? 'everyone';
}

/** `attempt`: 0 first, 1 the hedged second one (starts at another model); `timeoutMs`: per model call. */
export interface RouteCallOptions {
  attempt?: number;
  timeoutMs?: number;
}
export type RouteFn = (input: RouteInput, opts?: RouteCallOptions) => Promise<RouteDecision>;

/** A spoken line that ends as a question (speech-to-text punctuates it), in any script. */
export const askedQuestion = (text: string): boolean => /[?？؟;]["'”’)\]]*\s*$/u.test(text.trim());

/**
 * Alone with the AI and asking a question: there is nobody else it could be meant for, so the "should I answer?"
 * model call (seconds when the model is busy) is skipped. AI settings → voice.aloneQuestionsSkipCheck turns it on/off.
 */
export function answerWithoutCheck(line: Pick<Utterance, 'text' | 'channel'>, peoplePresent: number, enabled: boolean): boolean {
  return enabled && peoplePresent <= 1 && line.channel === 'voice' && askedQuestion(line.text);
}

/**
 * A slow call is usually a slow server, not a slow question: when the first attempt has not answered after
 * `afterMs` (AI settings → voice.routeHedgeMs), a second one starts alongside it and the first answer wins. A failed
 * attempt starts the other at once. Rejects only when both have failed. 0 = never a second attempt.
 */
export function hedged<T>(
  run: (attempt: number) => Promise<T>,
  afterMs: number,
  onHedge: () => void = () => {},
  setTimer: (fn: () => void, ms: number) => unknown = (fn, ms) => setTimeout(fn, ms),
  clearTimer: (t: unknown) => void = (t) => clearTimeout(t as NodeJS.Timeout),
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let started = 0;
    let failed = 0;
    let done = false;
    let lastErr: unknown;
    let timer: unknown = null;
    const attempt = () => {
      started++;
      run(started - 1).then(
        (v) => {
          if (done) return;
          done = true;
          if (timer) clearTimer(timer);
          resolve(v);
        },
        (err) => {
          if (done) return;
          lastErr = err;
          failed++;
          if (started < 2) second();
          else if (failed >= 2) {
            done = true;
            reject(lastErr);
          }
        },
      );
    };
    const second = () => {
      if (started >= 2 || done) return;
      if (timer) clearTimer(timer);
      timer = null;
      onHedge();
      attempt();
    };
    attempt();
    if (afterMs > 0) timer = setTimer(second, afterMs);
  });
}

export function geminiRouter(call: StructuredCall): RouteFn {
  return async (input, opts = {}) => {
    const d = await call(RouteDecision, {
      system: SYSTEM,
      prompt: routePrompt(input),
      temperature: 0,
      task: 'router',
      ...(opts.attempt ? { modelOffset: opts.attempt } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    });
    // A room question only counts when the host allows it.
    if (d.kind === 'room_question' && !input.answerRoomQuestions) return { ...d, respond: false };
    return { ...d, respond: d.respond && d.kind !== 'none' };
  };
}
