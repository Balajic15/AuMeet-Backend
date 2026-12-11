import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { AiClient } from '../src/ai/gemini.js';
import { fuseRanks, keywordScores, tokens } from '../src/memory/keyword.js';
import { searchMemory } from '../src/memory/search.js';
import { relatedThreads } from '../src/memory/knowledge.js';
import { ensureMemoryIndexes } from '../src/memory/indexes.js';

/** Bag-of-words embedding over letters only: ticket numbers, ids and figures are invisible to it (as they often are to real embeddings). */
const embedText = (t: string) => {
  const v = new Array(64).fill(0);
  for (const w of t.toLowerCase().match(/[a-z]{3,}/g) ?? []) {
    let h = 0;
    for (const c of w) h = (h * 31 + c.charCodeAt(0)) % 64;
    v[h] += 1;
  }
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / n);
};
const ai = { embed: async (texts: string[]) => texts.map(embedText) } as unknown as AiClient;

describe('keyword scoring', () => {
  it('splits identifiers both whole and in parts, case- and accent-aware', () => {
    expect(tokens('Fix PAY-142 for the Café')).toEqual(expect.arrayContaining(['pay-142', 'pay', '142', 'café', 'fix']));
  });

  it('ranks the document with the rare query term first; a term in most documents carries no weight', () => {
    const docs = ['ticket PAY-142 is done', 'the meeting talked about the meeting', 'the meeting about the budget', 'the meeting on hiring'];
    const s = keywordScores('meeting PAY-142', docs);
    expect(s[0]).toBeGreaterThan(0);
    expect(s.indexOf(Math.max(...s))).toBe(0);
    // "meeting" is in 3 of 4 documents: matching only it is not a keyword hit
    expect(s.slice(1)).toEqual([0, 0, 0]);
  });

  it('gives nothing for an empty query or no documents', () => {
    expect(keywordScores('', ['a b c'])).toEqual([0]);
    expect(keywordScores('budget', [])).toEqual([]);
  });

  it('fuses rankings: what both lists found comes before what only one found', () => {
    expect(fuseRanks([[3, 1, 2], [1, 4]])).toEqual([1, 3, 4, 2]);
    expect(fuseRanks([[], []])).toEqual([]);
  });
});

let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  await ensureMemoryIndexes(); // as the server does at start
});
const db = () => mongoose.connection.db!;
const scope = { meetingCodes: ['m1'], sessionIds: ['s1', 's2'] };

describe('hybrid search', () => {
  it('finds a meeting excerpt by an exact identifier the embedding cannot see, and still not unrelated ones', async () => {
    const chunk = (sessionId: string, meetingCode: string, text: string) => ({ meetingCode, sessionId, title: 'Ops weekly', startedAt: new Date('2026-10-05'), kind: 'transcript', text, embedding: embedText(text) });
    await db().collection('memory_chunks').insertMany([
      chunk('s1', 'm1', 'Asha: ticket 4711 went out on Friday, the login timeout is fixed.'),
      chunk('s1', 'm1', 'Ben: the warehouse contract still needs finance sign-off.'),
      chunk('s2', 'm1', 'Lea: lunch options for the offsite.'),
      chunk('s9', 'm9', 'Secret: ticket 4711 is also mentioned in a meeting you were not in.'),
    ]);
    const hits = await searchMemory(ai, scope, 'what about 4711?', 6);
    expect(hits.map((h) => h.text)).toEqual(['Asha: ticket 4711 went out on Friday, the login timeout is fixed.']);
    // vector-only behaviour is kept
    expect((await searchMemory(ai, scope, 'warehouse contract finance', 6))[0]!.text).toContain('warehouse contract');
  });

  it('links knowledge by an exact identifier, only within the scope', async () => {
    const version = (threadId: string, sessionId: string, title: string, statement: string) => ({
      threadId, kind: 'commitment', project: '', projectKey: '', title, statement, state: 'open', change: 'new', changeNote: '', people: [], dependsOn: [],
      source: { sessionId, meetingCode: sessionId === 's9' ? 'm9' : 'm1', meetingTitle: 'Ops weekly', date: new Date('2026-10-05'), evidence: [] },
      origin: 'meeting', validFrom: new Date('2026-10-05'), embedding: embedText(`${title}. ${statement}`),
    });
    await db().collection('knowledge').insertMany([
      version('t1', 's1', 'Admin login timeout', 'Asha fixes the admin portal login timeout (4711) by October 12.'),
      version('t2', 's1', 'Billing exports', 'Ben migrates the billing exports to the new warehouse.'),
      version('t9', 's9', 'Secret 4711', 'Ticket 4711 in a meeting outside the scope.'),
    ]);
    const found = await relatedThreads(ai, scope, '4711', 5, new Date('2026-11-01'));
    expect(found.map((t) => t.threadId)).toEqual(['t1']);
  });
});

describe('excerpt search in the database', () => {
  const chunk = (text: string, over: Record<string, unknown> = {}) => ({ meetingCode: 'm1', sessionId: 's1', title: 'Ops weekly', startedAt: new Date('2026-10-05'), kind: 'transcript', text, embedding: embedText(text), ...over });
  const setEnv = async (vals: Record<string, unknown>) => {
    const { env } = await import('../src/config/env.js');
    const saved = Object.fromEntries(Object.keys(vals).map((k) => [k, (env as Record<string, unknown>)[k]]));
    Object.assign(env, vals);
    return () => Object.assign(env, saved);
  };

  it('with an Atlas vector index: the scope is inside the index filter, word matches are added, one row counts once', async () => {
    const { MemoryChunkModel } = await import('../src/models/MemoryChunk.js');
    await db().collection('memory_chunks').insertMany([chunk('Asha: ticket 4711 went out on Friday.'), chunk('Ben: the warehouse contract needs sign-off.')]);
    const stored = await db().collection('memory_chunks').findOne({ text: /warehouse/ });
    // Atlas (not available in tests) answers with the meaning-based hit only – the stored row, as Atlas would
    const atlas = vi.spyOn(MemoryChunkModel, 'aggregate').mockResolvedValue([{ ...stored, embedding: undefined, score: 0.9 }] as never);
    const restore = await setEnv({ MEMORY_VECTOR_INDEX: 'memory_vectors' });
    try {
      const hits = await searchMemory(ai, scope, 'warehouse contract and 4711', 6);
      const stage = (atlas.mock.calls[0]![0] as Array<{ $vectorSearch: { filter: unknown } }>)[0]!.$vectorSearch;
      expect(stage.filter).toEqual({ $and: [{ meetingCode: { $in: ['m1'] } }, { $or: [{ sessionId: { $in: ['s1', 's2'] } }, { kind: 'document' }] }] });
      expect(hits.map((h) => h.text).sort()).toEqual(['Asha: ticket 4711 went out on Friday.', 'Ben: the warehouse contract needs sign-off.']);
    } finally {
      restore();
      atlas.mockRestore();
    }
  });

  it('drops anything the index returns from outside the scope (the app checks again)', async () => {
    const { MemoryChunkModel } = await import('../src/models/MemoryChunk.js');
    const atlas = vi.spyOn(MemoryChunkModel, 'aggregate').mockResolvedValue([
      { _id: 'a', meetingCode: 'm1', sessionId: 's9', title: 'Board', startedAt: null, kind: 'transcript', text: 'Kim: the warehouse acquisition is confidential.', score: 0.99 },
      { _id: 'b', meetingCode: 'm7', sessionId: 's1', title: 'Other', startedAt: null, kind: 'document', text: 'warehouse plan of another meeting', score: 0.98 },
    ] as never);
    const restore = await setEnv({ MEMORY_VECTOR_INDEX: 'memory_vectors' });
    try {
      expect(await searchMemory(ai, scope, 'warehouse', 6)).toEqual([]);
    } finally {
      restore();
      atlas.mockRestore();
    }
  });

  it('when the vector index fails, search goes on in the app – within the scope', async () => {
    const { MemoryChunkModel } = await import('../src/models/MemoryChunk.js');
    await db().collection('memory_chunks').insertMany([
      chunk('Ben: the warehouse contract needs sign-off.'),
      chunk('Kim: the warehouse acquisition is confidential.', { sessionId: 's9' }),
    ]);
    const atlas = vi.spyOn(MemoryChunkModel, 'aggregate').mockRejectedValue(new Error('index not found'));
    const restore = await setEnv({ MEMORY_VECTOR_INDEX: 'memory_vectors' });
    try {
      const hits = await searchMemory(ai, scope, 'warehouse contract', 6);
      expect(hits.map((h) => h.text)).toEqual(['Ben: the warehouse contract needs sign-off.']);
    } finally {
      restore();
      atlas.mockRestore();
    }
  });

  it('finds old rows by their words beyond the fallback window (only the 2 newest rows are scored by meaning)', async () => {
    const old = new Date('2024-01-01');
    await db().collection('memory_chunks').insertMany([
      chunk('Asha: ZX-9931 rollback plan is ready.', { startedAt: old, createdAt: old }),
      chunk('Ben: we finished the agreement with the supplier.', { startedAt: old, createdAt: old }),
      ...[1, 2, 3].map((i) => chunk(`Line ${i}: hiring budget review`, { startedAt: new Date(`2026-10-0${i}`), createdAt: new Date(`2026-10-0${i}`) })),
    ]);
    const restore = await setEnv({ MEMORY_FALLBACK_WINDOW: 2 });
    try {
      expect((await searchMemory(ai, scope, 'what about ZX-9931?', 3)).map((h) => h.text)).toContain('Asha: ZX-9931 rollback plan is ready.');
      expect((await searchMemory(ai, scope, 'supplier agreement finished', 3)).map((h) => h.text)).toContain('Ben: we finished the agreement with the supplier.');
    } finally {
      restore();
    }
  });

  it('documents: those of meetings in scope only', async () => {
    await db().collection('memory_chunks').insertMany([
      chunk('Roadmap document: warehouse rollout in Q3.', { kind: 'document', sessionId: 'doc:1' }),
      chunk('Roadmap document: warehouse closure plan.', { kind: 'document', sessionId: 'doc:2', meetingCode: 'm7' }),
    ]);
    expect((await searchMemory(ai, scope, 'warehouse roadmap', 6)).map((h) => h.text)).toEqual(['Roadmap document: warehouse rollout in Q3.']);
  });

  it('without a text index (fresh database, index building) exact words are still found', async () => {
    await db().collection('memory_chunks').insertMany([chunk('Asha: ticket 4711 went out on Friday.'), chunk('Ben: the warehouse contract needs sign-off.')]);
    await db().collection('memory_chunks').dropIndex('chunks_text');
    expect((await searchMemory(ai, scope, 'what happened to 4711?', 1)).map((h) => h.text)).toEqual(['Asha: ticket 4711 went out on Friday.']);
  });

  it('question text cannot use text-search syntax', async () => {
    const { textSearchString } = await import('../src/memory/keyword.js');
    expect(textSearchString('"rollback" -warehouse PAY-142 and ZX_9')).toBe('rollback warehouse pay 142 and zx 9');
  });
});

describe('knowledge search in the database', () => {
  const version = (threadId: string, sessionId: string, title: string, statement: string, over: Record<string, unknown> = {}) => ({
    threadId, kind: 'commitment', project: '', projectKey: '', title, statement, state: 'open', change: 'new', changeNote: '', people: [], dependsOn: [],
    source: { sessionId, meetingCode: 'm1', meetingTitle: 'Ops weekly', date: new Date('2026-10-05'), evidence: [] },
    origin: 'meeting', validFrom: new Date('2026-10-05'), embedding: embedText(`${title}. ${statement}`), hidden: null, ...over,
  });
  const withIndex = async <T>(fn: (atlas: ReturnType<typeof vi.spyOn>) => Promise<T>, result: unknown) => {
    const { env } = await import('../src/config/env.js');
    const { KnowledgeModel } = await import('../src/models/Knowledge.js');
    const atlas = result instanceof Error ? vi.spyOn(KnowledgeModel, 'aggregate').mockRejectedValue(result) : vi.spyOn(KnowledgeModel, 'aggregate').mockResolvedValue(result as never);
    const saved = env.KNOWLEDGE_VECTOR_INDEX;
    (env as { KNOWLEDGE_VECTOR_INDEX?: string }).KNOWLEDGE_VECTOR_INDEX = 'knowledge_vectors';
    try {
      return await fn(atlas);
    } finally {
      (env as { KNOWLEDGE_VECTOR_INDEX?: string }).KNOWLEDGE_VECTOR_INDEX = saved;
      atlas.mockRestore();
    }
  };

  it('with an Atlas vector index: the sessions in scope are its filter; hidden and out-of-scope versions never count', async () => {
    await db().collection('knowledge').insertMany([
      version('t1', 's1', 'Warehouse contract', 'Ben gets the warehouse contract signed.'),
      version('t2', 's1', 'Warehouse budget', 'The warehouse budget was approved.', { hidden: { at: new Date(), by: 'u', reason: 'wrong' } }),
    ]);
    const rows = await db().collection('knowledge').find().toArray();
    const [t1, t2] = [rows.find((r) => r.threadId === 't1')!, rows.find((r) => r.threadId === 't2')!];
    const found = await withIndex(async (atlas) => {
      const out = await relatedThreads(ai, scope, 'warehouse', 5, new Date('2026-11-01'));
      expect((atlas.mock.calls[0]![0] as Array<{ $vectorSearch: { filter: unknown } }>)[0]!.$vectorSearch.filter).toEqual({ 'source.sessionId': { $in: ['s1', 's2'] } });
      return out;
    }, [
      { ...t2, embedding: undefined, score: 0.99 },
      { _id: 'x', threadId: 't9', title: 'Secret', statement: 'warehouse acquisition', source: { sessionId: 's9' }, hidden: null, score: 0.98 },
      { ...t1, embedding: undefined, score: 0.9 },
    ]);
    expect(found.map((t) => t.threadId)).toEqual(['t1']);
  });

  it('when the vector index fails, knowledge is still found (in the app, within the scope)', async () => {
    await db().collection('knowledge').insertMany([
      version('t1', 's1', 'Warehouse contract', 'Ben gets the warehouse contract signed.'),
      version('t9', 's9', 'Warehouse acquisition', 'The warehouse acquisition is confidential.'),
    ]);
    const found = await withIndex(() => relatedThreads(ai, scope, 'warehouse contract', 5, new Date('2026-11-01')), new Error('index not found'));
    expect(found.map((t) => t.threadId)).toEqual(['t1']);
  });
});

describe('Atlas index definitions match the queries', () => {
  const paths = (f: unknown): string[] =>
    Array.isArray(f) ? f.flatMap(paths)
      : f && typeof f === 'object' ? Object.entries(f).flatMap(([k, v]) => (k.startsWith('$') ? paths(v) : [k])) : [];

  it('every field a vector query filters on is declared as a filter field of its index', async () => {
    const { SEARCH_INDEXES } = await import('../src/scripts/search-indexes.js');
    const { env } = await import('../src/config/env.js');
    const { MemoryChunkModel } = await import('../src/models/MemoryChunk.js');
    const { KnowledgeModel } = await import('../src/models/Knowledge.js');
    const a = vi.spyOn(MemoryChunkModel, 'aggregate').mockResolvedValue([] as never);
    const b = vi.spyOn(KnowledgeModel, 'aggregate').mockResolvedValue([] as never);
    const saved = { m: env.MEMORY_VECTOR_INDEX, k: env.KNOWLEDGE_VECTOR_INDEX };
    Object.assign(env, { MEMORY_VECTOR_INDEX: 'memory_chunks_vectors', KNOWLEDGE_VECTOR_INDEX: 'knowledge_vectors' });
    try {
      await searchMemory(ai, scope, 'warehouse', 3);
      await relatedThreads(ai, scope, 'warehouse', 3);
      for (const [spy, name] of [[a, 'memory_chunks_vectors'], [b, 'knowledge_vectors']] as const) {
        const stage = (spy.mock.calls[0]![0] as Array<{ $vectorSearch: { index: string; path: string; filter: unknown } }>)[0]!.$vectorSearch;
        const def = SEARCH_INDEXES.find((x) => x.name === name)!.definition.fields;
        expect(stage.index).toBe(name);
        expect(def.find((f) => f.type === 'vector')!.path).toBe(stage.path);
        const declared = def.filter((f) => f.type === 'filter').map((f) => f.path);
        expect(paths(stage.filter).every((p) => (declared as readonly string[]).includes(p))).toBe(true);
      }
    } finally {
      Object.assign(env, { MEMORY_VECTOR_INDEX: saved.m, KNOWLEDGE_VECTOR_INDEX: saved.k });
      a.mockRestore();
      b.mockRestore();
    }
  });
});

describe('bounding the database work', () => {
  it('leaves words out of the database search that most recent rows contain (they would make it read everything)', async () => {
    const { distinctiveSearch } = await import('../src/memory/keyword.js');
    const recent = ['hiring budget review', 'the hiring budget again', 'budget for hiring', 'release notes'];
    expect(distinctiveSearch('what about the hiring budget and ZX-9931?', recent)).toBe('what about the and zx 9931'); // 'the': in 1 of 4 (the English text index drops it itself)
    expect(distinctiveSearch('hiring budget', [])).toBe('hiring budget');
  });

  it('takes the newest sessions of a large scope (MongoDB merges at most 200 index ranges in order)', async () => {
    const { newestSessions } = await import('../src/memory/search.js');
    await db().collection('meeting_insights').insertMany(Array.from({ length: 250 }, (_, i) => ({ sessionId: `x${i}`, meetingCode: 'm1', startedAt: new Date(Date.UTC(2026, 0, 1) + i * 3600_000) })));
    const ids = Array.from({ length: 250 }, (_, i) => `x${i}`);
    const newest = await newestSessions(ids);
    expect(newest).toHaveLength(200);
    expect(newest[0]).toBe('x249');
    expect(newest).not.toContain('x49');
    expect(await newestSessions(ids.slice(0, 10))).toEqual(ids.slice(0, 10));
  });
});
