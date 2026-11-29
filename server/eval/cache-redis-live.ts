/**
 * LIVE check of the shared memory cache against the real Redis in REDIS_URL: two cache instances (as two server
 * processes) share entries; versions guard staleness; values are encrypted; latency of a shared hit.
 *   npx tsx eval/cache-redis-live.ts      → eval-results/cache-redis-live.json
 * Keys are hashed under the prefix aumeet:memcache: and expire after 15 minutes (test values only).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { Redis } from 'ioredis';
import { env } from '../src/config/env.js';
import { newMemoryCache, type SharedStore } from '../src/memory/cache.js';

const rows: Array<{ check: string; status: 'PASS' | 'FAIL' | 'BLOCKED'; detail?: unknown }> = [];
const save = () => {
  mkdirSync('../eval-results', { recursive: true });
  writeFileSync('../eval-results/cache-redis-live.json', JSON.stringify({ at: new Date().toISOString(), kind: 'LIVE Redis', rows }, null, 2));
  for (const r of rows) console.log(`${r.status.padEnd(8)} ${r.check}${r.detail !== undefined ? ` – ${JSON.stringify(r.detail)}` : ''}`);
};
if (!env.REDIS_URL) {
  rows.push({ check: 'shared cache over Redis', status: 'BLOCKED', detail: 'REDIS_URL not set' });
  save();
  process.exit(0);
}
const redis = new Redis(env.REDIS_URL, { keyPrefix: 'aumeet:memcache:', maxRetriesPerRequest: 2 });
const store: SharedStore = { get: (k) => redis.get(k), set: async (k, v, ttl) => void (await redis.set(k, v, 'PX', ttl)) };
const a = newMemoryCache();
const b = newMemoryCache();
a.setShared(store);
b.setShared(store);
const key = `eval|${Date.now()}`;
let builds = 0;
const build = async () => (builds++, { answer: 'Support moved to Freshdesk [M10]', marker: 'live-redis-check' });

let t = performance.now();
await a.get('answer', key, 'v1', build);
const missMs = performance.now() - t;
await new Promise((r) => setTimeout(r, 300)); // the shared write is asynchronous
t = performance.now();
const got = await b.get('answer', key, 'v1', build);
const sharedHitMs = performance.now() - t;
t = performance.now();
await b.get('answer', key, 'v1', build);
const localHitMs = performance.now() - t;
rows.push({ check: 'process B reuses process A\'s entry (one build)', status: builds === 1 && got.answer.includes('Freshdesk') ? 'PASS' : 'FAIL', detail: { builds } });
const raw = [...(await redis.keys('aumeet:memcache:*'))].length;
const stored = await new Redis(env.REDIS_URL).get(`aumeet:memcache:${(await import('node:crypto')).createHash('sha256').update(`answer:${key}`).digest('hex')}`);
rows.push({ check: 'value in Redis is encrypted (no plaintext)', status: stored && !stored.includes('Freshdesk') && !stored.includes('live-redis-check') ? 'PASS' : 'FAIL', detail: { keysUnderPrefix: raw } });
const c = newMemoryCache();
c.setShared(store);
const fresh = await c.get('answer', key, 'v2', async () => ({ answer: 'rebuilt from newer data', marker: '' }));
rows.push({ check: 'an entry from an older data version is not used', status: fresh.answer === 'rebuilt from newer data' ? 'PASS' : 'FAIL' });
rows.push({ check: 'latency', status: 'PASS', detail: { buildMs: Math.round(missMs), sharedHitMs: Number(sharedHitMs.toFixed(1)), localHitMs: Number(localHitMs.toFixed(2)) } });
save();
redis.disconnect();
process.exit(rows.some((r) => r.status === 'FAIL') ? 1 : 0);
