import { describe, expect, it } from 'vitest';
import { ReplyQueue } from '../src/replyqueue.js';

describe('replies to several people', () => {
  it('are said one after another, each to its person, and a waiting person is not queued twice', async () => {
    const said: string[] = [];
    let busy = false;
    const idleWaiters: Array<() => void> = [];
    const q = new ReplyQueue({
      idle: () => !busy,
      waitUntilIdle: () => new Promise((r) => idleWaiters.push(() => r(true))),
    });
    const speak = (who: string) => () => {
      busy = true;
      said.push(`start ${who}`);
      return { waitForPlayout: () => new Promise<void>((r) => setTimeout(() => { said.push(`end ${who}`); busy = false; r(); }, 30)) };
    };
    expect(q.add('balaji', speak('Balaji'))).toBe(true);
    expect(q.add('bhanu', speak('Bhanu'))).toBe(true);
    expect(q.add('bhanu', speak('Bhanu again'))).toBe(false); // same turn: one reply
    await q.drained();
    expect(said).toEqual(['start Balaji', 'end Balaji', 'start Bhanu', 'end Bhanu']);
  });

  it('a reply that became pointless while waiting is skipped, and the next one still runs', async () => {
    const q = new ReplyQueue({ idle: () => true, waitUntilIdle: async () => true });
    const said: string[] = [];
    q.add('greet:a', () => null);
    q.add('b', () => (said.push('b'), { waitForPlayout: async () => {} }));
    await q.drained();
    expect(said).toEqual(['b']);
  });

  it('never starts a reply while someone is talking: it waits for the room to be quiet', async () => {
    const said: string[] = [];
    let quiet!: () => void;
    const q = new ReplyQueue({ idle: () => true, waitUntilIdle: async () => true, waitForQuiet: () => new Promise<void>((r) => (quiet = r)) });
    q.add('ravi', () => (said.push('ravi'), { waitForPlayout: async () => {} }));
    await new Promise((r) => setTimeout(r, 10));
    expect(said).toEqual([]); // someone else is still talking
    quiet();
    await q.drained();
    expect(said).toEqual(['ravi']);
  });
});
