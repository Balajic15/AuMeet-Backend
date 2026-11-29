import { createHash } from 'node:crypto';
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
 */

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

class VersionedLru {
  private readonly map = new Map<string, Entry<unknown>>();
  private readonly s = { hits: 0, misses: 0, stale: 0, versionChecks: 0, hitMs: 0, missMs: 0, byKind: {} as Record<string, { hits: number; misses: number; stale: number }> };

  constructor(private readonly now: () => number = Date.now) {}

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
    this.s.misses++;
    this.kind(kind).misses++;
    const value = await build();
    this.map.set(full, { value, version, at: this.now() });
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
      hitRate: total ? Number((this.s.hits / total).toFixed(3)) : 0,
      avgHitMs: this.s.hits ? Number((this.s.hitMs / this.s.hits).toFixed(2)) : 0,
      avgMissMs: this.s.misses ? Number((this.s.missMs / this.s.misses).toFixed(1)) : 0,
      byKind: JSON.parse(JSON.stringify(this.s.byKind)),
    };
  }

  clear(): void {
    this.map.clear();
    Object.assign(this.s, { hits: 0, misses: 0, stale: 0, versionChecks: 0, hitMs: 0, missMs: 0, byKind: {} });
  }
}

export const memoryCache = new VersionedLru();

/** Stable key for exactly these sessions (order-independent). */
export function scopeKey(scope: AccessScope): string {
  return createHash('sha256').update([...scope.sessionIds].sort().join('|')).digest('hex').slice(0, 32);
}

const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : d ? String(d) : '-');

/** The data version of a set of sessions: newest change (notes, server-side edits, knowledge) and counts. */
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
