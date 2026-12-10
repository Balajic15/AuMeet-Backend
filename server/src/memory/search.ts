import { z } from 'zod';
import { fence, UNTRUSTED_RULES } from '../ai/untrusted.js';
import type { AiClient } from '../ai/gemini.js';
import { MemoryChunkModel } from '../models/MemoryChunk.js';
import { env } from '../config/env.js';
import { logger } from '../logger.js';
import { distinctiveSearch, fuseRanks, keywordRanking } from './keyword.js';
import { MeetingInsightModel } from '../models/Insights.js';
import type { AccessScope } from './access.js';

export interface MemoryHit {
  meetingCode: string;
  sessionId: string;
  title: string;
  startedAt: Date | null;
  kind: string;
  text: string;
  score: number;
}

/** Below this similarity a chunk is noise, not a match. */
const MIN_SCORE = 0.35;

export function dot(a: number[], b: number[]): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i]! * b[i]!;
  return s;
}

/** Session chunks only from sessions the scope may see; documents from its meetings. */
const scopeFilter = (scope: AccessScope) => ({
  meetingCode: { $in: scope.meetingCodes },
  $or: [{ sessionId: { $in: scope.sessionIds } }, { kind: 'document' }],
});
/** The same rule in the app: every row is checked again before it leaves this module (an index filter is never the only check). */
const inScope = (scope: AccessScope) => {
  const sessions = new Set(scope.sessionIds);
  const codes = new Set(scope.meetingCodes);
  return (h: { meetingCode: string; sessionId: string; kind: string }) => codes.has(h.meetingCode) && (sessions.has(h.sessionId) || h.kind === 'document');
};

const HIT_FIELDS = { meetingCode: 1, sessionId: 1, title: 1, startedAt: 1, kind: 1, text: 1, createdAt: 1 } as const;
type Row = Omit<MemoryHit, 'score'> & { _id: unknown; createdAt?: Date; embedding?: number[] };
const hitOf = (r: Row, score: number): MemoryHit => ({
  meetingCode: r.meetingCode, sessionId: r.sessionId, title: r.title, startedAt: r.startedAt ?? null, kind: r.kind, text: r.text, score,
});

/**
 * Hybrid search over the meetings in scope, done by the database (docs/superpowers/specs/2026-12-10-memory-search-scale-design.md):
 *  - recent: the newest MEMORY_FALLBACK_WINDOW rows in scope (`recentChunks`) – with embeddings only when no vector
 *    index answers; they tell which question words are too common to search for, and are the fallback's pool;
 *  - words: the text index (`chunks_text`) with the question's distinctive words, best MEMORY_KEYWORD_LIMIT matches,
 *    at most MEMORY_KEYWORD_TIMEOUT_MS (else matched in the app over the recent rows);
 *  - meaning: Atlas Vector Search with the scope inside its filter when MEMORY_VECTOR_INDEX is set; otherwise (or if
 *    it fails) the recent rows and the word matches, scored here.
 * Fused by reciprocal rank. Embeddings are unit-length, so dot = cosine.
 */
export async function searchMemory(ai: AiClient, scope: AccessScope, query: string, k = 8): Promise<MemoryHit[]> {
  if (scope.meetingCodes.length === 0 || !query.trim()) return [];
  const [q] = await ai.embed([query], 'query');
  if (!q) return [];
  const allowed = inScope(scope);
  const vectorIndex = env.MEMORY_VECTOR_INDEX;
  let recent = (await recentChunks(scope, env.MEMORY_FALLBACK_WINDOW, !vectorIndex)).filter(allowed);
  const search = distinctiveSearch(query, recent.map((r) => `${r.title} ${r.text}`));
  const [indexed, atlas] = await Promise.all([
    keywordChunks(scope, search),
    vectorIndex
      ? atlasVectorSearch(vectorIndex, q, scope, k * 4).catch((err: unknown) => {
        indexFailed('memory_chunks vector', err);
        return null;
      })
      : Promise.resolve(null),
  ]);
  // No usable text index (fresh database, still building, too slow): words matched in the app over the recent rows.
  const byWords = indexed ? indexed.filter(allowed) : keywordRanking(query, recent.map((r) => `${r.title} ${r.text}`)).map((i) => recent[i]!);
  let byMeaning = atlas?.filter((m) => allowed(m.row)) ?? null;
  if (!byMeaning) {
    if (vectorIndex) recent = (await recentChunks(scope, env.MEMORY_FALLBACK_WINDOW, true)).filter(allowed); // index failed: now with embeddings
    byMeaning = await scoreByMeaning(q, recent, byWords, allowed);
  }
  const rows = new Map<string, Row>();
  for (const r of [...byWords, ...byMeaning.map((m) => m.row)]) rows.set(String(r._id), r);
  const scores = new Map(byMeaning.map((m) => [String(m.row._id), m.score]));
  const ranked = fuseRanks([byMeaning.filter((m) => m.score >= MIN_SCORE).map((m) => String(m.row._id)), byWords.map((r) => String(r._id))]);
  return ranked.slice(0, k).map((id) => hitOf(rows.get(id)!, scores.get(id) ?? 0));
}

/**
 * MongoDB sorts an `$in` over an index by merging the ranges only up to 200 of them (internalQueryMaxScansToExplode);
 * beyond that it reads and sorts everything. "Newest rows in scope" therefore starts from the scope's newest sessions.
 */
const MERGEABLE_RANGES = 200;

/** The newest of these sessions (by start), at most MERGEABLE_RANGES – answered from an index (memory/indexes.ts). */
export async function newestSessions(sessionIds: string[]): Promise<string[]> {
  if (sessionIds.length <= MERGEABLE_RANGES) return sessionIds;
  const rows = (await MeetingInsightModel.find({ sessionId: { $in: sessionIds } }, { _id: 0, sessionId: 1, startedAt: 1 })
    .sort({ startedAt: -1 })
    .limit(MERGEABLE_RANGES)
    .lean()) as Array<{ sessionId: string }>;
  return rows.map((r) => r.sessionId);
}

/** The most recently indexed rows in scope (createdAt – documents have no meeting date): session rows of the newest sessions, and documents. */
async function recentChunks(scope: AccessScope, limit: number, withEmbeddings: boolean): Promise<Row[]> {
  if (!limit) return [];
  const fields = withEmbeddings ? { ...HIT_FIELDS, embedding: 1 } : HIT_FIELDS;
  const [sessions, docs] = await Promise.all([
    newestSessions(scope.sessionIds).then((ids) =>
      MemoryChunkModel.find({ sessionId: { $in: ids }, meetingCode: { $in: scope.meetingCodes } }).sort({ createdAt: -1 }).limit(limit).select(fields).lean()),
    MemoryChunkModel.find({ kind: 'document', meetingCode: { $in: scope.meetingCodes } }).sort({ createdAt: -1 }).limit(limit).select(fields).lean(),
  ]);
  return ([...sessions, ...docs] as unknown as Row[])
    .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0))
    .slice(0, limit);
}

/** Best word matches in scope, from the text index (no embeddings transferred). null = no usable text index or too slow. */
async function keywordChunks(scope: AccessScope, search: string): Promise<Row[] | null> {
  if (!search) return [];
  try {
    return (await MemoryChunkModel.find({ ...scopeFilter(scope), $text: { $search: search } } as never, { score: { $meta: 'textScore' } })
      .sort({ score: { $meta: 'textScore' } })
      .limit(env.MEMORY_KEYWORD_LIMIT)
      .maxTimeMS(env.MEMORY_KEYWORD_TIMEOUT_MS)
      .select(HIT_FIELDS)
      .lean()) as unknown as Row[];
  } catch (err) {
    indexFailed('memory_chunks text', err);
    return null;
  }
}

/** Meaning over the recent rows and the word matches (their embeddings fetched if not loaded) – a bounded set. */
async function scoreByMeaning(q: number[], recent: Row[], byWords: Row[], allowed: (r: Row) => boolean): Promise<Array<{ row: Row; score: number }>> {
  const seen = new Set(recent.map((r) => String(r._id)));
  const missing = byWords.filter((r) => !seen.has(String(r._id))).map((r) => r._id);
  const extra = missing.length ? ((await MemoryChunkModel.find({ _id: { $in: missing } }).select({ ...HIT_FIELDS, embedding: 1 }).lean()) as unknown as Row[]) : [];
  return [...recent, ...extra]
    .filter(allowed)
    .map((row) => ({ row, score: dot(q, row.embedding ?? []) }))
    .sort((a, b) => b.score - a.score);
}

const lastWarning = new Map<string, number>();
/** An index is missing, still building, or (vector) this is not Atlas: search goes on without it. Logged at most once a minute per index. */
export function indexFailed(index: string, err: unknown): void {
  if (Date.now() - (lastWarning.get(index) ?? 0) < 60_000) return;
  lastWarning.set(index, Date.now());
  logger.warn({ err, index }, 'memory search index unavailable – using the bounded in-app fallback (server/README.md → Retrieval)');
}

/**
 * MongoDB Atlas Vector Search with the access scope inside the index filter (so the nearest neighbours are searched
 * only among rows the scope may see – no recall lost to filtering afterwards). Index on `memory_chunks`
 * (src/scripts/search-indexes.ts creates it):
 *   { "fields": [ { "type": "vector", "path": "embedding", "numDimensions": 768, "similarity": "cosine" },
 *                 { "type": "filter", "path": "sessionId" }, { "type": "filter", "path": "meetingCode" },
 *                 { "type": "filter", "path": "kind" } ] }
 */
async function atlasVectorSearch(index: string, q: number[], scope: AccessScope, k: number): Promise<Array<{ row: Row; score: number }>> {
  const rows = await MemoryChunkModel.aggregate<Row & { score: number }>([
    {
      $vectorSearch: {
        index,
        path: 'embedding',
        queryVector: q,
        numCandidates: Math.max(100, k * 20),
        limit: k,
        filter: {
          $and: [
            { meetingCode: { $in: scope.meetingCodes } },
            { $or: [{ sessionId: { $in: scope.sessionIds } }, { kind: 'document' }] },
          ],
        },
      },
    },
    { $project: { ...HIT_FIELDS, score: { $meta: 'vectorSearchScore' } } },
  ]);
  // Atlas cosine scores are normalised to 0..1 ((1 + cos) / 2); convert back for one threshold.
  return rows.map(({ score, ...row }) => ({ row: row as Row, score: score * 2 - 1 }));
}

export const AnswerOutput = z.object({
  answer: z.string().describe('Direct answer in 1-4 sentences, or say the meetings do not cover it'),
  sources: z.array(z.number().int()).describe('Numbers of the excerpts the answer relies on'),
});

export const ANSWER_SYSTEM = `You answer questions about a team's past meetings using ONLY the numbered excerpts and the STATUS LEDGER.
- The STATUS LEDGER is the current, authoritative record of tasks (owner, due date, open/done/overdue), decisions
  (agreed/proposed/disputed/rejected) and open risks. Use it for who owns what, deadlines, progress and what is pending;
  use the excerpts for context and wording. Later meetings supersede earlier ones.
- If neither contains the answer, say you couldn't find it in their meetings. Don't guess.
- Be precise about status: say whether something was agreed, only proposed, or still unresolved.
- Mention which meeting and date the answer comes from when useful.
- Answer in the language of the question. Plain text, no markdown.

${UNTRUSTED_RULES}`;

export function answerPrompt(question: string, hits: MemoryHit[], ledger = ''): string {
  const excerpts = hits.map((h, i) => `[${i + 1}] ${h.text}`).join('\n\n');
  return [
    `QUESTION: ${question}`,
    '',
    fence('EXCERPTS', excerpts || '(none)'),
    ledger ? `\n${fence('STATUS LEDGER (newest meetings first)', ledger)}` : '',
  ].join('\n');
}
