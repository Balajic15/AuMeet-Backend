/**
 * Spoken replies, one at a time. When two people talk to the AI, each is answered (by name) after the other – never two
 * replies started at once (measured in a live meeting: the second reply cut the first off mid-word). Someone already
 * waiting is not queued twice: their whole turn is one reply.
 */

export interface Playable {
  waitForPlayout(): Promise<void>;
}

export interface ReplyQueueOptions {
  /** The AI is not speaking or preparing a reply. */
  idle: () => boolean;
  /** Resolves once idle (true) or after `ms` (false). */
  waitUntilIdle: (ms: number) => Promise<boolean>;
  /**
   * Resolves when nobody in the room is talking (or after its own limit): a reply never starts over someone's
   * speech – also not over a person other than the one it answers.
   */
  waitForQuiet?: () => Promise<void>;
  /** The longest one reply may take to be heard before the next one starts anyway. */
  maxPlayoutMs?: number;
  onError?: (err: unknown) => void;
}

export class ReplyQueue {
  private chain: Promise<void> = Promise.resolve();
  private readonly waiting = new Set<string>();

  constructor(private readonly o: ReplyQueueOptions) {}

  /** Who is waiting for a reply right now. */
  pending(key: string): boolean {
    return this.waiting.has(key);
  }

  /** Queue a reply for `key` (a person); `start` begins it and returns its speech (null = nothing to say any more). */
  add(key: string, start: () => Playable | null | undefined): boolean {
    if (this.waiting.has(key)) return false;
    this.waiting.add(key);
    this.chain = this.chain
      .then(async () => {
        if (!this.o.idle()) await this.o.waitUntilIdle(30_000);
        await this.o.waitForQuiet?.();
        this.waiting.delete(key);
        const h = start();
        if (h) await Promise.race([h.waitForPlayout(), new Promise((r) => setTimeout(r, this.o.maxPlayoutMs ?? 60_000))]).catch(() => {});
      })
      .catch((err) => {
        this.waiting.delete(key);
        this.o.onError?.(err);
      });
    return true;
  }

  /** Resolves when everything queued so far has been said. */
  drained(): Promise<void> {
    return this.chain;
  }
}
