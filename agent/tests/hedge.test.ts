import { describe, expect, it, vi } from 'vitest';
import { hedged } from '../src/router.js';

/** A call that answers (or fails) when the test says so. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('hedged routing decision', () => {
  it('a fast answer needs no second attempt', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => 'yes');
    const onHedge = vi.fn();
    await expect(hedged(run, 1500, onHedge)).resolves.toBe('yes');
    await vi.advanceTimersByTimeAsync(5000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(onHedge).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('a slow first attempt gets a second one after the delay, and the first answer wins', async () => {
    vi.useFakeTimers();
    const slow = deferred<string>();
    const fast = deferred<string>();
    const calls = [slow, fast];
    const run = vi.fn(() => calls.shift()!.promise);
    const onHedge = vi.fn();
    const out = hedged(run, 1500, onHedge);
    await vi.advanceTimersByTimeAsync(1499);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    expect(onHedge).toHaveBeenCalledTimes(1);
    fast.resolve('second');
    await expect(out).resolves.toBe('second');
    slow.resolve('first'); // too late: ignored
    vi.useRealTimers();
  });

  it('a failed attempt starts the other at once; both failing rejects', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => {
      throw new Error('overloaded');
    });
    await expect(hedged(run, 1500)).rejects.toThrow('overloaded');
    expect(run).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('a failure then a success answers with the success', async () => {
    let n = 0;
    const run = vi.fn(async () => {
      if (n++ === 0) throw new Error('503');
      return 'ok';
    });
    await expect(hedged(run, 1500)).resolves.toBe('ok');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('0 means no second attempt for a slow call', async () => {
    vi.useFakeTimers();
    const slow = deferred<string>();
    const run = vi.fn(() => slow.promise);
    const out = hedged(run, 0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(1);
    slow.resolve('late');
    await expect(out).resolves.toBe('late');
    vi.useRealTimers();
  });
});
