/*
 * The security store's guarantees, for both implementations: the in-memory one always, and Redis when
 * SECURITY_TEST_REDIS_URL points at a Redis that may be emptied (never the production one).
 *
 *   SECURITY_TEST_REDIS_URL=redis://localhost:6390 npx vitest run tests/security-store.test.ts
 */
import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { MemorySecurityStore, RedisSecurityStore, type SecurityStore } from '../src/security/store.js';

const redisUrl = process.env['SECURITY_TEST_REDIS_URL'];
const redis = redisUrl ? RedisSecurityStore.connect(redisUrl) : null;
afterAll(async () => {
  await redis?.close();
});

const stores: Array<[string, () => SecurityStore]> = [['memory', () => new MemorySecurityStore()]];
if (redis) stores.push(['redis', () => redis]);

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const k = (name: string) => `test:${name}:${randomBytes(6).toString('hex')}`;

describe.each(stores)('security store (%s)', (_name, make) => {
  it('never lets more than the limit through, however many requests arrive at once', async () => {
    const s = make();
    const key = k('limit');
    const results = await Promise.all(Array.from({ length: 200 }, () => s.hit(key, 60_000, 10)));
    expect(results.filter((r) => r.allowed).length).toBe(10);
    const denied = results.find((r) => !r.allowed)!;
    expect(denied.retryAfterMs).toBeGreaterThan(55_000);
    expect(denied.retryAfterMs).toBeLessThanOrEqual(60_000);
    expect(await s.count(key, 60_000)).toBe(10);
  });

  it('slides: old hits leave the window', async () => {
    const s = make();
    const key = k('slide');
    for (let i = 0; i < 3; i++) await s.hit(key, 300, 3);
    expect((await s.hit(key, 300, 3)).allowed).toBe(false);
    await wait(350);
    expect((await s.hit(key, 300, 3)).allowed).toBe(true);
  });

  it('weighs hits (suspicion points)', async () => {
    const s = make();
    const key = k('weight');
    await s.hit(key, 60_000, Number.MAX_SAFE_INTEGER, 3);
    const r = await s.hit(key, 60_000, Number.MAX_SAFE_INTEGER, 2);
    expect(r.count).toBe(5);
  });

  it('counts concurrent increments exactly', async () => {
    const s = make();
    const key = k('incr');
    const values = await Promise.all(Array.from({ length: 100 }, () => s.incr(key, 60_000)));
    expect(new Set(values).size).toBe(100);
    expect(Math.max(...values)).toBe(100);
  });

  it('a single-use value is taken by exactly one of many simultaneous takers', async () => {
    const s = make();
    const key = k('take');
    await s.set(key, 'challenge', 60_000);
    const got = await Promise.all(Array.from({ length: 50 }, () => s.take(key)));
    expect(got.filter((v) => v === 'challenge').length).toBe(1);
  });

  it('values expire, with their remaining time', async () => {
    const s = make();
    const key = k('ttl');
    await s.set(key, 'x', 300);
    const v = await s.get(key);
    expect(v!.value).toBe('x');
    expect(v!.ttlMs).toBeGreaterThan(0);
    expect(v!.ttlMs).toBeLessThanOrEqual(300);
    await wait(350);
    expect(await s.get(key)).toBeNull();
  });

  it('restriction listings drop what has expired', async () => {
    const s = make();
    const index = k('index');
    await s.indexAdd(index, 'a', Date.now() + 60_000);
    await s.indexAdd(index, 'b', Date.now() + 100);
    await wait(150);
    expect((await s.indexList(index)).map((x) => x.member)).toEqual(['a']);
    await s.indexRemove(index, 'a');
    expect(await s.indexList(index)).toEqual([]);
  });
});
