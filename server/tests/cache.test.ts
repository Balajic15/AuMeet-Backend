import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { z } from 'zod';
import { normalizeVector, type AiClient } from '../src/ai/gemini.js';
import { answerFromMeetings } from '../src/memory/answer.js';
import { recordTelemetry } from '../../shared/telemetry/testing.js';
import { setTelemetry } from '../../shared/telemetry/telemetry.js';
import { dataVersion, memoryCache, newMemoryCache, scopeKey, type SharedStore } from '../src/memory/cache.js';
import { MeetingInsightModel } from '../src/models/Insights.js';
import { KnowledgeModel } from '../src/models/Knowledge.js';

/*
 * The memory cache (server/src/memory/cache.ts): repeated questions are answered without the model or the heavy
 * queries; any change to the meetings or knowledge behind an answer (a correction, a new decision version) makes
 * the cached entry unusable; organisations and permission sets never share entries. (Mocked model, real MongoDB.)
 */

let modelCalls = 0;
let answerText = 'The kickoff chose Stripe [M1].';
const ai: AiClient = {
  async structured<T>(schema: z.ZodType<T>, opts: { prompt: string }) {
    modelCalls++;
    if (opts.prompt.includes('CATALOG (oldest first)')) return schema.parse({ meetings: ['M1'] });
    if (opts.prompt.includes('QUESTION:')) return schema.parse({ found: true, answer: answerText, citations: ['M1'] });
    return schema.parse({});
  },
  async embed(texts) {
    return texts.map((t) => normalizeVector(Array.from({ length: 16 }, (_, i) => (t.charCodeAt(i % t.length) % 7) + 1)));
  },
};

let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
const db = () => mongoose.connection.db!;
beforeEach(async () => {
  await db().dropDatabase();
  memoryCache.clear();
  modelCalls = 0;
  answerText = 'The kickoff chose Stripe [M1].';
  for (const [sid, code, title] of [['a1', 'org-a', 'Kickoff A'], ['a2', 'org-a', 'Weekly A'], ['b1', 'org-b', 'Board B']] as const) {
    await db().collection('meeting_insights').insertOne({ sessionId: sid, meetingCode: code, title, startedAt: new Date(`2026-11-0${sid.endsWith('1') ? 2 : 9}T10:00:00Z`), endedAt: new Date('2026-11-10T00:00:00Z'), updatedAt: new Date('2026-11-10T00:00:00Z'), insights: { decisions: [{ statement: `${title} decision`, status: 'agreed' }] } });
    await db().collection('transcripts').insertOne({ sessionId: sid, meetingCode: code, seq: 1, speakerName: 'Hana', text: `${title}: we go with Stripe.`, isAgent: false, at: new Date() });
  }
});
const orgA = { meetingCodes: ['org-a'], sessionIds: ['a1', 'a2'] };
const orgB = { meetingCodes: ['org-b'], sessionIds: ['b1'] };
const now = new Date('2026-11-29T10:00:00Z');

describe('memory cache', () => {
  it('a repeated question is served from the cache: no model calls, far less database work', async () => {
    const tel = recordTelemetry();
    const first = await answerFromMeetings(ai, orgA, 'What did we decide in the kickoff?', { now });
    const callsAfterFirst = modelCalls;
    expect(first.cached).toBeUndefined();
    let ops = 0;
    mongoose.set('debug', (_coll: string, method: string) => void (method !== 'createIndex' && ops++)); // index builds are startup work, not the hit
    const t = performance.now();
    const second = await answerFromMeetings(ai, orgA, '  what did we decide in the KICKOFF? ', { now });
    const hitMs = performance.now() - t;
    mongoose.set('debug', false);
    expect(second.cached).toBe(true);
    expect(second.answer).toBe(first.answer);
    expect(modelCalls).toBe(callsAfterFirst);
    expect(ops).toBeLessThanOrEqual(2); // only the version check (two aggregates)
    expect(memoryCache.stats()).toMatchObject({ hits: 1, misses: 3 }); // answer + catalog + evidence built once
    console.log(`cache hit: ${hitMs.toFixed(1)} ms, ${ops} DB operations`);
    // Telemetry: both answers counted, timed by path (computed, then cache); nothing about the question or meeting.
    expect(tel.points.filter((p) => p.name === 'memory_answer_seconds').map((p) => p.labels.path)).toEqual(['computed', 'cache']);
    expect(tel.sum('memory_answers_total')).toBe(2);
    setTelemetry(null);
  });

  it('a correction of the meeting notes invalidates the cached answer', async () => {
    await answerFromMeetings(ai, orgA, 'What did we decide in the kickoff?', { now });
    // The notes are corrected (any server-side write stamps the session).
    await MeetingInsightModel.updateOne({ sessionId: 'a1' }, { $set: { 'insights.decisions.0.statement': 'Use Adyen, not Stripe' } });
    answerText = 'The kickoff chose Adyen [M1].';
    const after = await answerFromMeetings(ai, orgA, 'What did we decide in the kickoff?', { now });
    expect(after.cached).toBeUndefined();
    expect(after.answer).toContain('Adyen');
    expect(memoryCache.stats().stale).toBeGreaterThanOrEqual(1);
  });

  it('a new knowledge version (a changed decision) invalidates it too', async () => {
    const v1 = await dataVersion(orgA.sessionIds);
    await KnowledgeModel.create({
      threadId: 't1', kind: 'decision', project: '', projectKey: '', title: 'Payments provider', statement: 'Adyen replaces Stripe', state: 'agreed', change: 'changed',
      source: { sessionId: 'a2', meetingCode: 'org-a', meetingTitle: 'Weekly A', date: new Date(), evidence: [] }, validFrom: new Date(), origin: 'meeting',
    } as never);
    expect(await dataVersion(orgA.sessionIds)).not.toBe(v1);
  });

  it('hiding or restoring a knowledge version invalidates it (the way setVersionHidden writes)', async () => {
    const k = await KnowledgeModel.create({
      threadId: 't2', kind: 'decision', project: '', projectKey: '', title: 'Hosting', statement: 'EU only', state: 'agreed', change: 'new',
      source: { sessionId: 'a1', meetingCode: 'org-a', meetingTitle: 'Weekly A', date: new Date(), evidence: [] }, validFrom: new Date(), origin: 'meeting',
    } as never);
    const v1 = await dataVersion(orgA.sessionIds);
    await new Promise((r) => setTimeout(r, 5));
    await KnowledgeModel.updateOne({ _id: k._id }, { $set: { hidden: { at: new Date(), by: 'host', reason: 'wrong' } } });
    const v2 = await dataVersion(orgA.sessionIds);
    expect(v2).not.toBe(v1);
    await new Promise((r) => setTimeout(r, 5));
    await KnowledgeModel.updateOne({ _id: k._id }, { $unset: { hidden: 1 } });
    expect(await dataVersion(orgA.sessionIds)).not.toBe(v2);
  });

  it('a meeting document indexed or deleted invalidates answers of that meeting only', async () => {
    const { touchMeetingMemory } = await import('../src/memory/cache.js');
    const v1 = await dataVersion(orgA.sessionIds);
    const b1 = await dataVersion(orgB.sessionIds);
    await new Promise((r) => setTimeout(r, 5));
    await touchMeetingMemory('org-a');
    expect(await dataVersion(orgA.sessionIds)).not.toBe(v1);
    expect(await dataVersion(orgB.sessionIds)).toBe(b1);
  });

  it('never serves one organisation\'s cached answer to another, nor after access changed', async () => {
    await answerFromMeetings(ai, orgA, 'What did we decide in the kickoff?', { now });
    answerText = 'Board B decided on Stripe [M1].';
    const b = await answerFromMeetings(ai, orgB, 'What did we decide in the kickoff?', { now });
    expect(b.cached).toBeUndefined();
    expect(b.answer).toContain('Board B');
    expect(scopeKey(orgA)).not.toBe(scopeKey(orgB));
    // Someone loses access to a2: a different key, rebuilt from what they may see now.
    const narrowed = await answerFromMeetings(ai, { meetingCodes: ['org-a'], sessionIds: ['a1'] }, 'What did we decide in the kickoff?', { now });
    expect(narrowed.cached).toBeUndefined();
  });
});

describe('shared (second-level) cache between processes', () => {
  const store = () => {
    const m = new Map<string, string>();
    const s: SharedStore & { m: Map<string, string> } = { m, get: async (k) => m.get(k) ?? null, set: async (k, v) => void m.set(k, v) };
    return s;
  };

  it('a second process reuses what the first built from the same data, encrypted and under hashed keys', async () => {
    const shared = store();
    const a = newMemoryCache();
    const b = newMemoryCache();
    a.setShared(shared);
    b.setShared(shared);
    let builds = 0;
    const build = async () => (builds++, { answer: 'The kickoff chose Stripe [M1]', secret: 'payment-plan-42' });
    await a.get('answer', 'scope|what did we decide', 'v1', build);
    await new Promise((r) => setTimeout(r, 10));
    const fromB = await b.get('answer', 'scope|what did we decide', 'v1', build);
    expect(fromB.answer).toBe('The kickoff chose Stripe [M1]');
    expect(builds).toBe(1);
    expect(b.stats()).toMatchObject({ sharedHits: 1, misses: 0 });
    const [key, value] = [...shared.m.entries()][0]!;
    expect(key).toMatch(/^[0-9a-f]{64}$/); // no question text in the key
    expect(value).not.toContain('payment-plan-42'); // encrypted
    expect(value).not.toContain('Stripe');
  });

  it('a shared entry built from older data is ignored and rebuilt', async () => {
    const shared = store();
    const a = newMemoryCache();
    const b = newMemoryCache();
    a.setShared(shared);
    b.setShared(shared);
    await a.get('answer', 'k', 'v1', async () => 'old');
    await new Promise((r) => setTimeout(r, 10));
    expect(await b.get('answer', 'k', 'v2', async () => 'new')).toBe('new');
    expect(b.stats().sharedHits).toBe(0);
  });

  it('a failing shared store never breaks answers', async () => {
    const c = newMemoryCache();
    c.setShared({ get: async () => { throw new Error('redis down'); }, set: async () => { throw new Error('redis down'); } });
    expect(await c.get('answer', 'k', 'v1', async () => 'built')).toBe('built');
    await new Promise((r) => setTimeout(r, 10));
    expect(c.stats().sharedErrors).toBe(2);
  });
});
