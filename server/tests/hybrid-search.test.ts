import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { AiClient } from '../src/ai/gemini.js';
import { fuseRanks, keywordScores, tokens } from '../src/memory/keyword.js';
import { searchMemory } from '../src/memory/search.js';
import { relatedThreads } from '../src/memory/knowledge.js';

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

describe('hybrid search with an Atlas vector index', () => {
  it('still adds exact keyword matches to what the index finds', async () => {
    const { env } = await import('../src/config/env.js');
    const { MemoryChunkModel } = await import('../src/models/MemoryChunk.js');
    const chunk = (text: string) => ({ meetingCode: 'm1', sessionId: 's1', title: 'Ops weekly', startedAt: new Date('2026-10-05'), kind: 'transcript', text, embedding: embedText(text) });
    await db().collection('memory_chunks').insertMany([chunk('Asha: ticket 4711 went out on Friday.'), chunk('Ben: the warehouse contract needs sign-off.')]);
    // Atlas (not available in tests) answers with the meaning-based hit only
    const atlas = vi.spyOn(MemoryChunkModel, 'aggregate').mockResolvedValue([
      { _id: 'x', meetingCode: 'm1', sessionId: 's1', title: 'Ops weekly', startedAt: new Date('2026-10-05'), kind: 'transcript', text: 'Ben: the warehouse contract needs sign-off.', score: 0.9 },
    ] as never);
    const saved = env.MEMORY_VECTOR_INDEX;
    (env as { MEMORY_VECTOR_INDEX?: string }).MEMORY_VECTOR_INDEX = 'memory_vectors';
    try {
      const hits = await searchMemory(ai, scope, 'warehouse contract and 4711', 6);
      expect(atlas).toHaveBeenCalled();
      expect(hits.map((h) => h.text).sort()).toEqual(['Asha: ticket 4711 went out on Friday.', 'Ben: the warehouse contract needs sign-off.']);
    } finally {
      (env as { MEMORY_VECTOR_INDEX?: string }).MEMORY_VECTOR_INDEX = saved;
      atlas.mockRestore();
    }
  });
});
