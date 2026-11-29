/*
 * Don't answer half a sentence. Speech-to-text ends an utterance at short pauses ("Maaya," … "can you hear me?"),
 * so answering the first piece makes the AI talk over the person – measured: replies starting with "Ya," and
 * being cut off, and a reply language guessed from the lone name. A requested reply therefore waits until the
 * person has finished their turn:
 *  - while their voice is active, it waits;
 *  - when the latest text is a finished sentence (. ? ! …) and they are silent, it runs at once (no added delay);
 *  - when the text trails off ("Maaya," / no closing punctuation), it waits up to the configured pause
 *    (AI settings → limits.pauseMs) for them to continue; more speech restarts the wait.
 * The reply then answers everything they said (it is all in the conversation by then).
 */

export interface TurnGateOptions {
  /** How long a trailing-off silence lasts before it counts as the end of the turn. */
  pauseMs: () => number;
  /** The longest a reply waits in total (e.g. voice activity never reports the end): then it goes ahead. */
  maxWaitMs?: () => number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

interface Person {
  speaking: boolean;
  lastText: string;
  pending: (() => void) | null;
  timer: unknown;
  deadline: unknown;
}

/** A finished sentence: ends in . ? ! … (also full-width / Devanagari forms), optionally followed by quotes. */
export const finishedSentence = (text: string): boolean => /[.?!…。？！।॥]["'”’)\]]*\s*$/u.test(text.trim());

export class TurnGate {
  private people = new Map<string, Person>();
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;

  constructor(private readonly o: TurnGateOptions) {
    this.setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = o.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
  }

  private get(id: string): Person {
    let p = this.people.get(id);
    if (!p) {
      p = { speaking: false, lastText: '', pending: null, timer: null, deadline: null };
      this.people.set(id, p);
    }
    return p;
  }

  private cancelTimer(p: Person): void {
    if (p.timer !== null) this.clearTimer(p.timer);
    p.timer = null;
  }

  private run(id: string): void {
    const p = this.get(id);
    this.cancelTimer(p);
    if (p.deadline !== null) this.clearTimer(p.deadline);
    p.deadline = null;
    const fn = p.pending;
    p.pending = null;
    fn?.();
  }

  private evaluate(id: string): void {
    const p = this.get(id);
    if (!p.pending) return;
    this.cancelTimer(p);
    if (p.speaking) return; // speechEnd re-evaluates
    if (finishedSentence(p.lastText)) return this.run(id);
    p.timer = this.setTimer(() => {
      p.timer = null;
      if (!p.speaking) this.run(id);
    }, Math.max(0, this.o.pauseMs()));
  }

  speechStart(id: string): void {
    const p = this.get(id);
    p.speaking = true;
    this.cancelTimer(p);
  }

  speechEnd(id: string): void {
    this.get(id).speaking = false;
    this.evaluate(id);
  }

  /** A transcribed piece of what they said (call before request()). */
  utterance(id: string, text: string): void {
    this.get(id).lastText = text;
    this.evaluate(id);
  }

  /** A reply is waiting for this person to finish. */
  pending(id: string): boolean {
    return !!this.people.get(id)?.pending;
  }

  /** Answer this person once their turn is over (a newer request replaces an older one). */
  request(id: string, fn: () => void): void {
    const p = this.get(id);
    p.pending = fn;
    const max = this.o.maxWaitMs?.() ?? 0;
    if (max > 0 && p.deadline === null) {
      p.deadline = this.setTimer(() => {
        p.deadline = null;
        if (p.pending) this.run(id);
      }, max);
    }
    this.evaluate(id);
  }

  /** They left: drop what was waiting. */
  forget(id: string): void {
    const p = this.people.get(id);
    if (p) {
      this.cancelTimer(p);
      if (p.deadline !== null) this.clearTimer(p.deadline);
    }
    this.people.delete(id);
  }
}
