import { createHash } from 'node:crypto';
import { logger } from '../logger.js';
import { decryptSecret, encryptSecret } from '../services/secrets.js';
import { MeetingInsightModel } from '../models/Insights.js';
import { KnowledgeModel } from '../models/Knowledge.js';
import type { AccessScope } from './access.js';

/*
 * Cache for answers about earlier meetings (memory/answer.ts): the meeting catalog, a meeting's evidence and whole
 * answers.
 *
 * Safety rules:
 *  - Keys contain a hash of the EXACT set of sessions the asker may see. Another organisation, another person with
 *    different access, or the same person after a permission change gets a different key – nothing crosses over.
 *  - Every entry carries the data VERSION it was built from: the newest change of those sessions (live notes
 *    `updatedAt`, plus `cacheStamp`, which every server-side write of meeting_insights sets – models/Insights.ts) and of
 *    their knowledge (versions, corrections, marks: `updatedAt`), and the counts. Before an entry is used the version
 *    is read again (one cheap aggregate); if anything changed, the entry is discarded. A cached answer can therefore
 *    never hide a newer meeting, correction or decision.
 *  - Bounded (LRU) with a TTL as a second line of defence.
 *  - Two levels: this process (L1) and, with REDIS_URL, a shared Redis level (L2) so every server process and the
 *    worker reuse each other's work. L2 keys are hashes (no question text), values are encrypted with the server's
 *    secret key, and they carry the same data version – a stale shared entry is ignored like a local one.
 */

/** Shared second level (Redis in production; tests pass their own). */
export interface SharedStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
}

interface Entry<T> {
  value: T;
  version: string;
  at: number;
}

export interface CacheStats {
  hits: number;
  misses: number;
  /** Entries found but discarded because the underlying data changed. */
  stale: number;
  /** Hits served by the shared (Redis) level, failed shared reads/writes, and whether it is on. */
  sharedHits: number;
  sharedErrors: number;
  shared: boolean;
  /** Version reads (the only DB work on a hit). */
  versionChecks: number;
  entries: number;
  hitRate: number;
  avgHitMs: number;
  avgMissMs: number;
  byKind: Record<string, { hits: number; misses: number; stale: number }>;
}

const MAX_ENTRIES = 2000;
const TTL_MS = 15 * 60_000;
/** Largest value written to the shared level when it shares the queue's Redis. */
const MAX_SHARED_VALUE = 64 * 1024;

class VersionedLru {
  private readonly map = new Map<string, Entry<unknown>>();
  private readonly s = { hits: 0, misses: 0, stale: 0, versionChecks: 0, hitMs: 0, missMs: 0, sharedHits: 0, sharedErrors: 0, byKind: {} as Record<string, { hits: number; misses: number; stale: number }> };
  private shared: SharedStore | null | undefined = undefined;

  constructor(private readonly now: () => number = Date.now) {}

  /** null = no shared level; undefined = decide from the environment on first use. */
  setShared(store: SharedStore | null | undefined): void {
    this.shared = store;
  }

  /**
   * The shared level lives in its own Redis (MEMORY_CACHE_REDIS_URL, evicting old keys: allkeys-lru), never competing
   * with the job queue, which must not lose keys (noeviction). Only if that is not configured is the queue's Redis
   * used – with every entry expiring (TTL) and large values kept out, so cache growth cannot fill the queue's memory.
   */
  private sharedStore(): SharedStore | null {
    if (this.shared !== undefined) return this.shared;
    this.shared = null;
    const own = process.env['MEMORY_CACHE_REDIS_URL'];
    const url = own || process.env['REDIS_URL'];
    if (!url || process.env['NODE_ENV'] === 'test' || process.env['MEMORY_CACHE_SHARED'] === 'off') return null;
    if (!own) logger.warn('shared memory cache uses the job queue Redis (set MEMORY_CACHE_REDIS_URL to a separate instance)');
    void import('ioredis')
      .then(({ Redis }) => {
        const r = new Redis(url, { keyPrefix: 'aumeet:memcache:', maxRetriesPerRequest: 1, enableOfflineQueue: false, lazyConnect: false });
        r.on('error', () => {});
        this.shared = {
          get: (k) => r.get(k),
          set: async (k, v, ttl) => {
            if (!own && v.length > MAX_SHARED_VALUE) return;
            await r.set(k, v, 'PX', ttl);
          },
        };
      })
      .catch((err) => logger.warn({ err }, 'shared memory cache unavailable'));
    return null;
  }

  private sharedKey(full: string) {
    return createHash('sha256').update(full).digest('hex');
  }

  private kind(k: string) {
    return (this.s.byKind[k] ??= { hits: 0, misses: 0, stale: 0 });
  }

  /** The cached value if it was built from `version` (and is not expired); else build, store and return it. */
  async get<T>(kind: string, key: string, version: string, build: () => Promise<T>): Promise<T> {
    const t = this.now();
    const full = `${kind}:${key}`;
    const e = this.map.get(full) as Entry<T> | undefined;
    if (e && e.version === version && t - e.at < TTL_MS) {
      this.map.delete(full);
      this.map.set(full, e); // most recently used
      this.s.hits++;
      this.kind(kind).hits++;
      this.s.hitMs += this.now() - t;
      return e.value;
    }
    if (e) {
      this.map.delete(full);
      if (e.version !== version) {
        this.s.stale++;
        this.kind(kind).stale++;
      }
    }
    // Second level: another process may already have built it from the same data.
    const shared = this.sharedStore();
    if (shared) {
      try {
        const raw = await shared.get(this.sharedKey(full));
        if (raw) {
          const got = decryptSecret<{ version: string; value: T }>(raw);
          if (got.version === version) {
            this.map.set(full, { value: got.value, version, at: this.now() });
            this.s.hits++;
            this.s.sharedHits++;
            this.kind(kind).hits++;
            this.s.hitMs += this.now() - t;
            return got.value;
          }
        }
      } catch {
        this.s.sharedErrors++;
      }
    }
    this.s.misses++;
    this.kind(kind).misses++;
    const value = await build();
    this.map.set(full, { value, version, at: this.now() });
    if (shared) {
      shared.set(this.sharedKey(full), encryptSecret({ version, value }), TTL_MS).catch(() => void this.s.sharedErrors++);
    }
    while (this.map.size > MAX_ENTRIES) this.map.delete(this.map.keys().next().value!);
    this.s.missMs += this.now() - t;
    return value;
  }

  noteVersionCheck(): void {
    this.s.versionChecks++;
  }

  stats(): CacheStats {
    const total = this.s.hits + this.s.misses;
    return {
      hits: this.s.hits, misses: this.s.misses, stale: this.s.stale, versionChecks: this.s.versionChecks, entries: this.map.size,
      sharedHits: this.s.sharedHits, sharedErrors: this.s.sharedErrors, shared: !!this.shared,
      hitRate: total ? Number((this.s.hits / total).toFixed(3)) : 0,
      avgHitMs: this.s.hits ? Number((this.s.hitMs / this.s.hits).toFixed(2)) : 0,
      avgMissMs: this.s.misses ? Number((this.s.missMs / this.s.misses).toFixed(1)) : 0,
      byKind: JSON.parse(JSON.stringify(this.s.byKind)),
    };
  }

  clear(): void {
    this.map.clear();
    Object.assign(this.s, { hits: 0, misses: 0, stale: 0, versionChecks: 0, hitMs: 0, missMs: 0, sharedHits: 0, sharedErrors: 0, byKind: {} });
  }
}

export const memoryCache = new VersionedLru();
/** Another process's view (tests: two "servers" sharing one store). */
export const newMemoryCache = () => new VersionedLru();

/** Stable key for exactly these sessions (order-independent). */
export function scopeKey(scope: AccessScope): string {
  return createHash('sha256').update([...scope.sessionIds].sort().join('|')).digest('hex').slice(0, 32);
}

const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : d ? String(d) : '-');

/** The data version of a set of sessions: newest change (notes, server-side edits, knowledge) and counts. */
/**
 * A meeting's searchable content changed outside its sessions (a document indexed or deleted): stamp its sessions so
 * cached answers that may have used (or missed) it are rebuilt. Session writes are stamped by the model hooks.
 */
export async function touchMeetingMemory(meetingCode: string): Promise<void> {
  await MeetingInsightModel.collection.updateMany({ meetingCode }, { $set: { cacheStamp: new Date() } });
}

export async function dataVersion(sessionIds: string[]): Promise<string> {
  memoryCache.noteVersionCheck();
  if (!sessionIds.length) return 'empty';
  const [ins, kn] = await Promise.all([
    MeetingInsightModel.aggregate<{ u: Date | null; c: Date | null; n: number }>([
      { $match: { sessionId: { $in: sessionIds } } },
      { $group: { _id: null, u: { $max: '$updatedAt' }, c: { $max: '$cacheStamp' }, n: { $sum: 1 } } },
    ]),
    KnowledgeModel.aggregate<{ u: Date | null; n: number }>([
      { $match: { 'source.sessionId': { $in: sessionIds } } },
      { $group: { _id: null, u: { $max: '$updatedAt' }, n: { $sum: 1 } } },
    ]),
  ]);
  const a = ins[0];
  const b = kn[0];
  return `${iso(a?.u)}|${iso(a?.c)}|${a?.n ?? 0}|${iso(b?.u)}|${b?.n ?? 0}`;
}
