import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { AccessToken } from 'livekit-server-sdk';
import type { z } from 'zod';
import type { Queue } from 'bullmq';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { setAiForTests, type AiClient } from '../src/ai/gemini.js';
import { closeAbandonedSessions, findSessionsToProcess, INACTIVE_MS, processSession, TRANSCRIPT_GRACE_MS } from '../src/memory/process.js';
import { MemoryChunkModel } from '../src/models/MemoryChunk.js';
import { enqueueSession } from '../src/queue.js';

/*
 * Turning a meeting into memory must not depend on one signal arriving:
 *  - no "room finished" webhook + the agent died → the sweep finds the session (LiveKit says the room is gone, or a
 *    newer session replaced it) and processes it after the grace period;
 *  - the agent's "transcript complete" marker gates processing, so the worker never starts before the last lines are
 *    in; without it (agent died while finishing) the grace period decides;
 *  - jobs are de-duplicated per session and every step is safe to re-run.
 */

const fakeAi: AiClient = {
  async structured<T>(schema: z.ZodType<T>) {
    return schema.parse({ headline: 'H', overview: 'O', highlights: [], nextSteps: [] });
  },
  async embed(texts) {
    return texts.map(() => [1, 0, 0]);
  },
};

const app = createApp();
let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  setAiForTests(fakeAi);
});
afterAll(async () => {
  setAiForTests(null);
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
});
const db = () => mongoose.connection.db!;
const ago = (ms: number, now = Date.now()) => new Date(now - ms);
const MIN = 60_000;

async function session(sessionId: string, fields: Record<string, unknown>, code = 'abc-defg-hij', lines = 3) {
  await db().collection('meeting_insights').insertOne({
    sessionId, meetingCode: code, title: 'Weekly', startedAt: ago(60 * MIN), updatedAt: new Date(), insights: { summary: 'Talked.' }, participantUserIds: [], ...fields,
  });
  if (lines) {
    await db().collection('transcripts').insertMany(Array.from({ length: lines }, (_, i) => ({ meetingCode: code, sessionId, seq: i + 1, speakerName: 'Asha', isAgent: false, text: `line ${i + 1}`, at: new Date() })));
  }
}

async function webhook(event: Record<string, unknown>) {
  const body = JSON.stringify(event);
  const t = new AccessToken(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);
  t.sha256 = createHash('sha256').update(body).digest('base64');
  return request(app).post('/api/livekit/webhook').set('Authorization', await t.toJwt()).set('Content-Type', 'application/webhook+json').send(body);
}

describe('the "room finished" webhook never arrives and the agent died', () => {
  it('the sweep closes the session once LiveKit says the room is gone, and it is processed after the grace period', async () => {
    const now = Date.now();
    await session('died', { updatedAt: ago(INACTIVE_MS + MIN, now) });
    // Not yet: no end signal of any kind.
    expect(await findSessionsToProcess(new Date(now))).toEqual([]);
    // LiveKit still has the room (a quiet meeting): left alone.
    expect(await closeAbandonedSessions(new Date(now), async () => true)).toEqual([]);
    // LiveKit cannot be asked: left for the next sweep (never closed on a guess).
    expect(await closeAbandonedSessions(new Date(now), async () => null)).toEqual([]);
    // The room is gone.
    expect(await closeAbandonedSessions(new Date(now), async () => false)).toEqual(['died']);
    expect((await db().collection('meeting_insights').findOne({ sessionId: 'died' }))!['closedBy']).toBe('room no longer running');
    // Lines may still be arriving from a dying agent: wait for the grace period, then process.
    expect(await findSessionsToProcess(new Date(now))).toEqual([]);
    expect(await findSessionsToProcess(new Date(now + TRANSCRIPT_GRACE_MS + MIN))).toEqual(['died']);
    await processSession('died', fakeAi);
    const s = (await db().collection('meeting_insights').findOne({ sessionId: 'died' }))!;
    expect(s['memoryIndexedAt']).toBeTruthy();
    expect(s['transcriptIncomplete']).toBe(true); // the notes say the end may be missing
  });

  it('an agent restarted mid-meeting: the old session is closed because a newer one replaced it (room still live)', async () => {
    const now = Date.now();
    await session('old', { updatedAt: ago(INACTIVE_MS + 5 * MIN, now) });
    await session('new', { startedAt: ago(INACTIVE_MS, now), updatedAt: new Date(now) });
    expect(await closeAbandonedSessions(new Date(now), async () => true)).toEqual(['old']);
    expect((await db().collection('meeting_insights').findOne({ sessionId: 'old' }))!['closedBy']).toBe('replaced by a newer session');
  });

  it('when the webhook does arrive, it marks the open sessions of that room', async () => {
    await session('open', {});
    const r = await webhook({ event: 'room_finished', id: 'EV_1', room: { name: 'abc-defg-hij' }, createdAt: Math.floor(Date.now() / 1000) });
    expect(r.status).toBe(200);
    expect((await db().collection('meeting_insights').findOne({ sessionId: 'open' }))!['roomClosedAt']).toBeTruthy();
  });
});

describe('"transcript complete": the worker never starts before the last lines are in', () => {
  it('ended but no marker yet → waits; marker → processed at once; no marker ever → processed after the grace period', async () => {
    const now = Date.now();
    await session('finishing', { endedAt: new Date(now) });
    await session('complete', { endedAt: new Date(now), transcriptCompleteAt: new Date(now), transcriptLines: 3 });
    await session('agent-died-while-finishing', { endedAt: ago(TRANSCRIPT_GRACE_MS + MIN, now) });
    expect((await findSessionsToProcess(new Date(now))).sort()).toEqual(['agent-died-while-finishing', 'complete']);
    await processSession('complete', fakeAi);
    expect((await db().collection('meeting_insights').findOne({ sessionId: 'complete' }))!['transcriptIncomplete']).toBe(false);
  });

  it('lines recovered after processing (agent spool) put the session back in the queue', async () => {
    await session('s', { endedAt: new Date(), transcriptCompleteAt: new Date() });
    await processSession('s', fakeAi);
    expect(await findSessionsToProcess()).toEqual([]);
    // What agent/src/transcript.ts recoverSpool does after uploading spooled lines.
    await db().collection('transcripts').insertOne({ meetingCode: 'abc-defg-hij', sessionId: 's', seq: 4, speakerName: 'Ben', isAgent: false, text: 'late line', at: new Date() });
    await db().collection('meeting_insights').updateOne({ sessionId: 's' }, { $set: { transcriptRecoveredAt: new Date() }, $unset: { memoryIndexedAt: 1, knowledgeAt: 1, memoryAttempts: 1 } });
    expect(await findSessionsToProcess()).toEqual(['s']);
  });
});

describe('re-running is safe', () => {
  it('processing the same session twice gives the same memory (no duplicate chunks)', async () => {
    await session('twice', { endedAt: new Date(), transcriptCompleteAt: new Date() }, 'abc-defg-hij', 30);
    const a = await processSession('twice', fakeAi);
    const b = await processSession('twice', fakeAi);
    expect(b.chunks).toBe(a.chunks);
    expect(await MemoryChunkModel.countDocuments({ sessionId: 'twice' })).toBe(a.chunks);
  });

  it('one job per session: a waiting job is not duplicated, a finished or failed one does not block a new run', async () => {
    const jobs = new Map<string, { state: 'waiting' | 'completed' | 'failed' }>();
    const added: string[] = [];
    const queue = {
      async getJob(id: string) {
        const j = jobs.get(id);
        return j && { isCompleted: async () => j.state === 'completed', isFailed: async () => j.state === 'failed', remove: async () => void jobs.delete(id) };
      },
      async add(_name: string, _data: unknown, opts: { jobId: string }) {
        if (jobs.has(opts.jobId)) return; // BullMQ ignores a duplicate job id
        jobs.set(opts.jobId, { state: 'waiting' });
        added.push(opts.jobId);
      },
    } as unknown as Queue;
    await enqueueSession(queue, 's1');
    await enqueueSession(queue, 's1');
    expect(added).toEqual(['session-s1']);
    jobs.get('session-s1')!.state = 'failed';
    await enqueueSession(queue, 's1');
    expect(added).toEqual(['session-s1', 'session-s1']);
  });
});
