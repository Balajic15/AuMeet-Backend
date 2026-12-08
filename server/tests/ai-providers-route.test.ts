import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { z } from 'zod';
import { tokenFrom } from './session.js';

/* The providers the dropdown offers (no secrets), and live lookups that follow the meeting's chosen provider. */

vi.mock('../src/services/livekit.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/livekit.js')>()),
  setRoomSettings: vi.fn(async () => {}),
  ensureAgent: vi.fn(async () => {}),
  notifyRoom: vi.fn(async () => {}),
  roomPresence: vi.fn(async () => []),
}));

const { createApp } = await import('../src/app.js');
const { setAiForTests } = await import('../src/ai/gemini.js');
const { signInternal } = await import('../src/routes/internal.js');

const SECRET = 'secret-key-123';
const calls: Array<{ task?: string; provider?: string }> = [];
setAiForTests({
  async structured<T>(schema: z.ZodType<T>, opts: { prompt: string; task?: string; provider?: string }) {
    calls.push({ task: opts.task, provider: opts.provider });
    if (opts.prompt.includes('CATALOG (oldest first)')) return schema.parse({ meetings: [] });
    throw new Error('no scripted answer');
  },
  async embed(texts: string[]) {
    return texts.map(() => [1, 0, 0]);
  },
});

const app = createApp();
let mongo: MongoMemoryServer;
const keep = { GROQ_API_KEY: process.env['GROQ_API_KEY'], GOOGLE_API_KEY: process.env['GOOGLE_API_KEY'] };
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  setAiForTests(null);
  for (const [k, v] of Object.entries(keep)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  await mongoose.connection.syncIndexes();
  process.env['GOOGLE_API_KEY'] = 'test-gemini-key';
  process.env['GROQ_API_KEY'] = SECRET;
  calls.length = 0;
});

async function user(email: string) {
  const res = await request(app).post('/api/auth/register').send({ email, name: email.split('@')[0], password: 'password123' });
  return { id: res.body.user.id as string, auth: { Authorization: `Bearer ${tokenFrom(res)}` } };
}

describe('GET /api/ai/providers', () => {
  it('lists only configured providers, without secrets', async () => {
    const u = await user('l@test.dev');
    expect((await request(app).get('/api/ai/providers')).status).toBe(401);
    const r = await request(app).get('/api/ai/providers').set(u.auth);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ providers: [{ id: 'gemini', label: 'Gemini' }, { id: 'groq', label: 'Groq' }], liveVoice: 'gemini' });
    expect(r.text).not.toContain(SECRET);
  });
});

describe("live lookups follow the meeting's provider", () => {
  const ask = (code: string, userId: string, question: string) => {
    const raw = JSON.stringify({ meetingCode: code, sessionId: 'now', userIds: [userId], guests: false, question });
    return request(app).post('/api/internal/memory/ask').set('content-type', 'application/json').set('x-aumeet-signature', signInternal(raw)).send(raw);
  };

  it('memory ask uses the meeting provider', async () => {
    const h = await user('h@test.dev');
    const code = (await request(app).post('/api/meetings').set(h.auth).send({ title: 'Sync' })).body.meeting.code as string;
    // An earlier session of this meeting, so the lookup has something to ask the AI about.
    const db = mongoose.connection.db!;
    await db.collection('meeting_insights').insertOne({
      sessionId: 's1', meetingCode: code, title: 'Session s1', startedAt: new Date('2026-03-02T10:00:00Z'), endedAt: new Date('2026-03-02T11:00:00Z'),
      participantUserIds: [h.id], insights: { decisions: [{ id: 'd1', statement: 'Use Postgres', status: 'agreed', evidence: [1] }] }, memoryIndexedAt: new Date(),
    });
    await db.collection('transcripts').insertOne({ meetingCode: code, sessionId: 's1', seq: 1, speakerName: 'Hana', isAgent: false, text: "Let's use Postgres.", at: new Date('2026-03-02T10:00:00Z') });
    await request(app).patch(`/api/meetings/${code}`).set(h.auth).send({ aiBehaviour: { provider: 'groq' } });
    await ask(code, h.id, 'What did we decide about the database?');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.provider === 'groq')).toBe(true);

    calls.length = 0;
    await request(app).patch(`/api/meetings/${code}`).set(h.auth).send({ aiBehaviour: { provider: 'auto' } });
    await ask(code, h.id, 'Who set up the database?');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.provider === undefined)).toBe(true);
  });
});
