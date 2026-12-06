/*
 * Counters, cooling periods and bans for the security layer – in Redis, so every API process shares them and they
 * survive a restart. Each operation is one atomic Redis call (Lua scripts or single commands), so concurrent
 * requests can never both slip under a limit. Redis's own clock (TIME) is used inside scripts, so several API
 * processes agree on time.
 *
 * Without Redis (local development, tests) the same operations run in memory, in this process only.
 */
import { randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';
import { logger } from '../logger.js';

export interface HitResult {
  allowed: boolean;
  /** Hits in the window, this one included when allowed. */
  count: number;
  /** When denied: how long until one more would be allowed. */
  retryAfterMs: number;
}

export interface SecurityStore {
  /** Sliding window: counts this hit (weighted by `cost`) unless that would pass `limit`. */
  hit(key: string, windowMs: number, limit: number, cost?: number): Promise<HitResult>;
  /** Hits currently in the window, without adding one. */
  count(key: string, windowMs: number): Promise<number>;
  /** +1 on a counter whose lifetime is set when it is created (and extended on each increment). */
  incr(key: string, ttlMs: number): Promise<number>;
  get(key: string): Promise<{ value: string; ttlMs: number } | null>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
  /** Read and delete in one step (single-use values). */
  take(key: string): Promise<string | null>;
  del(...keys: string[]): Promise<void>;
  /** A listing of current restrictions for the admin page: member → until (epoch ms). Expired members are dropped. */
  indexAdd(index: string, member: string, untilMs: number): Promise<void>;
  indexList(index: string): Promise<Array<{ member: string; untilMs: number }>>;
  indexRemove(index: string, member: string): Promise<void>;
  /** Redis reachable (or in memory). */
  healthy(): boolean;
  readonly kind: 'redis' | 'memory';
}

const PREFIX = 'aumeet:sec:';

// KEYS[1] window key; ARGV: window ms, limit, cost, unique id. Returns {allowed, count, retryAfterMs}.
const SLIDE = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local win = tonumber(ARGV[1]); local limit = tonumber(ARGV[2]); local cost = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - win)
local n = redis.call('ZCARD', KEYS[1])
if n + cost > limit then
  local first = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  local retry = win
  if first[2] then retry = tonumber(first[2]) + win - now end
  if retry < 1 then retry = 1 end
  return {0, n, retry}
end
for i = 1, cost do redis.call('ZADD', KEYS[1], now, ARGV[4] .. ':' .. i) end
redis.call('PEXPIRE', KEYS[1], win)
return {1, n + cost, 0}
`;

// KEYS[1] window key; ARGV: window ms. Returns the count.
const COUNT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - tonumber(ARGV[1]))
return redis.call('ZCARD', KEYS[1])
`;

// KEYS[1] counter; ARGV: ttl ms.
const INCR = `
local n = redis.call('INCR', KEYS[1])
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[1]))
return n
`;

// KEYS[1] index; returns live members with their scores (expired ones removed).
const INDEX_LIST = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
return redis.call('ZRANGE', KEYS[1], 0, -1, 'WITHSCORES')
`;

export class RedisSecurityStore implements SecurityStore {
  readonly kind = 'redis' as const;
  private ok = false;

  constructor(private readonly r: Redis) {
    r.on('ready', () => (this.ok = true));
    r.on('end', () => (this.ok = false));
    r.on('error', (err) => {
      if (this.ok) logger.warn({ err: err.message }, 'security store: Redis connection problem');
      this.ok = false;
    });
    if (r.status === 'ready') this.ok = true;
  }

  static connect(url: string): RedisSecurityStore {
    // No offline queue: when Redis is down a check fails at once (and the caller decides) instead of hanging.
    // Commands wait while the connection is being (re)made – the first request after a start must not fail – but
    // never longer than commandTimeout: an unreachable Redis is an error within 2 s (the gate then fails closed).
    return new RedisSecurityStore(new Redis(url, { keyPrefix: PREFIX, maxRetriesPerRequest: 1, enableOfflineQueue: true, commandTimeout: 2000, connectTimeout: 5000 }));
  }

  healthy(): boolean {
    return this.ok;
  }

  async hit(key: string, windowMs: number, limit: number, cost = 1): Promise<HitResult> {
    const [allowed, count, retry] = (await this.r.eval(SLIDE, 1, key, windowMs, limit, cost, randomBytes(8).toString('hex'))) as number[];
    return { allowed: allowed === 1, count: count!, retryAfterMs: retry! };
  }

  async count(key: string, windowMs: number): Promise<number> {
    return Number(await this.r.eval(COUNT, 1, key, windowMs));
  }

  async incr(key: string, ttlMs: number): Promise<number> {
    return Number(await this.r.eval(INCR, 1, key, ttlMs));
  }

  async get(key: string): Promise<{ value: string; ttlMs: number } | null> {
    const [[, value], [, ttl]] = (await this.r.multi().get(key).pttl(key).exec()) as [[unknown, string | null], [unknown, number]];
    return value === null ? null : { value, ttlMs: Math.max(0, ttl) };
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    await this.r.set(key, value, 'PX', Math.max(1, Math.round(ttlMs)));
  }

  async take(key: string): Promise<string | null> {
    return this.r.getdel(key);
  }

  async del(...keys: string[]): Promise<void> {
    if (keys.length) await this.r.del(...keys);
  }

  async indexAdd(index: string, member: string, untilMs: number): Promise<void> {
    await this.r.zadd(index, untilMs, member);
  }

  async indexList(index: string): Promise<Array<{ member: string; untilMs: number }>> {
    const flat = (await this.r.eval(INDEX_LIST, 1, index)) as string[];
    const out: Array<{ member: string; untilMs: number }> = [];
    for (let i = 0; i < flat.length; i += 2) out.push({ member: flat[i]!, untilMs: Number(flat[i + 1]) });
    return out;
  }

  async indexRemove(index: string, member: string): Promise<void> {
    await this.r.zrem(index, member);
  }

  async close(): Promise<void> {
    await this.r.quit().catch(() => {});
  }
}

/** The same operations in this process's memory (development and tests). Bounded, so it cannot grow without end. */
export class MemorySecurityStore implements SecurityStore {
  readonly kind = 'memory' as const;
  private readonly windows = new Map<string, number[]>();
  private readonly values = new Map<string, { value: string; until: number }>();
  private readonly indexes = new Map<string, Map<string, number>>();
  private static readonly MAX_KEYS = 100_000;

  constructor(private readonly now: () => number = () => Date.now()) {}

  healthy(): boolean {
    return true;
  }

  private trim(map: Map<string, unknown>): void {
    // Oldest-inserted first: under a flood the newest activity is what matters.
    while (map.size > MemorySecurityStore.MAX_KEYS) map.delete(map.keys().next().value!);
  }

  private live(key: string, windowMs: number): number[] {
    const cutoff = this.now() - windowMs;
    const hits = (this.windows.get(key) ?? []).filter((t) => t > cutoff);
    if (hits.length) this.windows.set(key, hits);
    else this.windows.delete(key);
    return hits;
  }

  async hit(key: string, windowMs: number, limit: number, cost = 1): Promise<HitResult> {
    const hits = this.live(key, windowMs);
    if (hits.length + cost > limit) return { allowed: false, count: hits.length, retryAfterMs: Math.max(1, (hits[0] ?? this.now()) + windowMs - this.now()) };
    for (let i = 0; i < cost; i++) hits.push(this.now());
    this.windows.set(key, hits);
    this.trim(this.windows);
    return { allowed: true, count: hits.length, retryAfterMs: 0 };
  }

  async count(key: string, windowMs: number): Promise<number> {
    return this.live(key, windowMs).length;
  }

  private value(key: string) {
    const v = this.values.get(key);
    if (v && v.until <= this.now()) {
      this.values.delete(key);
      return undefined;
    }
    return v;
  }

  async incr(key: string, ttlMs: number): Promise<number> {
    const n = Number(this.value(key)?.value ?? 0) + 1;
    this.values.set(key, { value: String(n), until: this.now() + ttlMs });
    this.trim(this.values);
    return n;
  }

  async get(key: string): Promise<{ value: string; ttlMs: number } | null> {
    const v = this.value(key);
    return v ? { value: v.value, ttlMs: v.until - this.now() } : null;
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    this.values.set(key, { value, until: this.now() + ttlMs });
    this.trim(this.values);
  }

  async take(key: string): Promise<string | null> {
    const v = this.value(key);
    this.values.delete(key);
    return v?.value ?? null;
  }

  async del(...keys: string[]): Promise<void> {
    for (const k of keys) {
      this.values.delete(k);
      this.windows.delete(k);
    }
  }

  async indexAdd(index: string, member: string, untilMs: number): Promise<void> {
    if (!this.indexes.has(index)) this.indexes.set(index, new Map());
    this.indexes.get(index)!.set(member, untilMs);
  }

  async indexList(index: string): Promise<Array<{ member: string; untilMs: number }>> {
    const m = this.indexes.get(index) ?? new Map<string, number>();
    for (const [k, until] of m) if (until <= this.now()) m.delete(k);
    return [...m.entries()].map(([member, untilMs]) => ({ member, untilMs }));
  }

  async indexRemove(index: string, member: string): Promise<void> {
    this.indexes.get(index)?.delete(member);
  }
}

let store: SecurityStore | null = null;

/** The process-wide store: Redis when SECURITY_REDIS_URL or REDIS_URL is set, else memory (never in production). */
export function securityStore(): SecurityStore {
  if (store) return store;
  const url = process.env['SECURITY_REDIS_URL'] || process.env['REDIS_URL'];
  if (url) store = RedisSecurityStore.connect(url);
  else {
    if (process.env['NODE_ENV'] === 'production') logger.error('security store: no Redis configured – limits are per process and reset on restart');
    store = new MemorySecurityStore();
  }
  return store;
}

/** Tests: use this store (a fresh memory store by default). */
export function setSecurityStore(s: SecurityStore | null): void {
  store = s;
}
