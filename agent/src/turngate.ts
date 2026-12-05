/*
 * Don't answer half a sentence. Speech-to-text ends an utterance at short pauses ("Maaya," … "can you hear me?"),
 * so answering the first piece makes the AI talk over the person – measured: replies starting with "Ya," and
 * being cut off, and a reply language guessed from the lone name. A requested reply therefore waits until the
 * person has finished their turn:
 *  - while their voice is active, it waits – but only while WORDS keep coming: voice activity without any new words
 *    for the configured time (AI settings → voice.noWordsPauseMs) is background noise, typing or breathing, not a
 *    turn still going on (measured: replies waiting the full maxTurnWaitMs because a noisy microphone never went
 *    quiet);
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
  /** Voice activity without new words for this long no longer counts as speaking (0 = always trust it). */
  noWordsMs?: () => number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

interface Person {
  speaking: boolean;
  /** When the last words (partial or final transcript) arrived. */
  wordsAt: number;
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

  private readonly now: () => number;

  constructor(private readonly o: TurnGateOptions) {
    this.now = o.now ?? Date.now;
    this.setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = o.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
  }

  private get(id: string): Person {
    let p = this.people.get(id);
    if (!p) {
      p = { speaking: false, wordsAt: 0, lastText: '', pending: null, timer: null, deadline: null };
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
    if (p.speaking) {
      // Sound, but are there words? Re-check once no words have come for noWordsMs (speechEnd also re-evaluates).
      const quiet = this.o.noWordsMs?.() ?? 0;
      if (quiet <= 0) return;
      const left = p.wordsAt + quiet - this.now();
      if (left > 0) {
        p.timer = this.setTimer(() => {
          p.timer = null;
          this.evaluate(id);
        }, left);
        return;
      }
      // Only noise since the last words: the turn is over (a finished sentence at once, else after the pause).
    }
    if (finishedSentence(p.lastText)) return this.run(id);
    p.timer = this.setTimer(() => {
      p.timer = null;
      if (!p.speaking || this.wordless(p)) this.run(id);
    }, Math.max(0, this.o.pauseMs()));
  }

  private wordless(p: Person): boolean {
    const quiet = this.o.noWordsMs?.() ?? 0;
    return quiet > 0 && this.now() - p.wordsAt >= quiet;
  }

  speechStart(id: string): void {
    const p = this.get(id);
    p.speaking = true;
    // Words may follow; until then this counts from now (noise only would end the wait after noWordsMs).
    p.wordsAt = Math.max(p.wordsAt, this.now());
    this.evaluate(id);
  }

  /** Words are being recognised (a partial transcript): the person is really talking. */
  words(id: string): void {
    const p = this.get(id);
    p.wordsAt = this.now();
    if (p.pending) this.evaluate(id);
  }

  speechEnd(id: string): void {
    this.get(id).speaking = false;
    this.evaluate(id);
  }

  /** A transcribed piece of what they said (call before request()). */
  utterance(id: string, text: string): void {
    const p = this.get(id);
    p.lastText = text;
    p.wordsAt = this.now();
    this.evaluate(id);
  }

  /**
   * Someone is really talking right now: voice activity WITH words recently (noise, typing or breathing alone –
   * no words for noWordsMs – does not count). A reply must not start over them.
   */
  someoneTalking(): boolean {
    for (const p of this.people.values()) if (p.speaking && !this.wordless(p)) return true;
    return false;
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
