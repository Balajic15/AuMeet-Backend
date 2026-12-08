/*
 * Answers that can take a while (the past-meetings lookup: measured 14 s while the model was busy). The spoken reply
 * that asked for one used to wait in silence for it; the person said "Hello?" meanwhile, that interrupted the waiting
 * reply, the library cancelled it after 5 s – and the answer, found 9 s later, was thrown away. Maaya then said she
 * had found nothing.
 *
 * Now the reply waits only a short time (AI settings → voice.slowLookupMs). A quick answer is used as before. A slow
 * one is left running: the reply says in a few words that she is checking, and the answer is delivered on its own
 * reply once it arrives – nothing that is said meanwhile can lose it. The same person asking again while it runs
 * starts no second lookup.
 */

export type Quick<T> = { value: T } | null;

export class SlowAnswers {
  private readonly running = new Set<string>();

  /** A lookup for `key` (usually the person who asked) is still running. */
  busy(key: string): boolean {
    return this.running.has(key);
  }

  /**
   * Waits up to `quickMs` for `work`. Settled by then: its result (`{ value }`, or the error is thrown). Otherwise
   * null – `later` gets the result when it comes (`failed` the error, if it fails), and `key` is busy until then.
   */
  async within<T>(
    key: string,
    work: Promise<T>,
    quickMs: number,
    later: (value: T) => void,
    failed: (err: unknown) => void,
    setTimer: (fn: () => void, ms: number) => unknown = (fn, ms) => setTimeout(fn, ms),
    clearTimer: (t: unknown) => void = (t) => clearTimeout(t as NodeJS.Timeout),
  ): Promise<Quick<T>> {
    let timer: unknown = null;
    const slow = Symbol('slow');
    const first = await Promise.race([
      work.then((value) => ({ value })),
      new Promise<typeof slow>((r) => (timer = setTimer(() => r(slow), Math.max(0, quickMs)))),
    ]).finally(() => clearTimer(timer));
    if (first !== slow) return first;
    this.running.add(key);
    work
      .then(
        (v) => later(v),
        (err) => failed(err),
      )
      .finally(() => this.running.delete(key))
      .catch(() => {}); // a failing delivery must not become an unhandled rejection
    return null;
  }
}
