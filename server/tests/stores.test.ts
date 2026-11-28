import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

/*
 * AuMeet's data split across clusters: core (accounts, meetings), conversation (transcripts, notes) and memory
 * (search, knowledge) on three separate MongoDB servers; "files" is not configured and stays in core.
 * The env must be set before any app module loads, so everything is imported dynamically.
 */
const core = await MongoMemoryServer.create();
const conversation = await MongoMemoryServer.create();
const memory = await MongoMemoryServer.create();
process.env.MONGODB_URL_2 = `${conversation.getUri()}conv_db`;
process.env.MONGODB_URL_3 = memory.getUri();
process.env.MONGODB_STORE_DB_NAME = 'aumeet_mem';

vi.mock('../src/services/livekit.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/livekit.js')>()),
  setRoomSettings: vi.fn(async () => {}),
  ensureAgent: vi.fn(async () => {}),
  notifyRoom: vi.fn(async () => {}),
}));

const { connectStores, closeStores, storeConnection, storeOf, COLLECTION_STORE, col, storeUrls } = await import('../src/db/stores.js');
const { createApp } = await import('../src/app.js');
const { TranscriptLineModel, MeetingInsightModel } = await import('../src/models/Insights.js');
const { KnowledgeModel } = await import('../src/models/Knowledge.js');
const { visibleThreads } = await import('../src/memory/knowledge.js');
const { accessScope } = await import('../src/memory/access.js');
const { migrateStores } = await import('../src/scripts/migrate-stores.js');
const { tokenFrom } = await import('./session.js');

const app = createApp();
const raw = (srv: MongoMemoryServer, db: string) => new mongoose.mongo.MongoClient(srv.getUri()).db(db);

beforeAll(async () => {
  await mongoose.connect(`${core.getUri()}core_db`);
  await connectStores();
});
afterAll(async () => {
  await closeStores();
  await mongoose.disconnect();
  await Promise.all([core.stop(), conversation.stop(), memory.stop()]);
});

describe('data split across MongoDB clusters by purpose', () => {
  it('maps collections to stores and stores to URLs (unset stores live in core)', () => {
    expect(storeOf('transcripts')).toBe('conversation');
    expect(storeOf('knowledge')).toBe('memory');
    expect(storeOf('users')).toBe('core');
    const urls = storeUrls();
    expect(urls.files).toBeNull();
    expect(storeConnection('files')).toBe(storeConnection('core'));
    expect(storeConnection('conversation').name).toBe('conv_db'); // name from the URL path
    expect(storeConnection('memory').name).toBe('aumeet_mem'); // no path: MONGODB_STORE_DB_NAME
    expect(storeUrls({ MONGODB_URI: 'a', MONGODB_URL_2: 'b', MONGODB_URL_3: 'c', MONGODB_STORES: 'memory:2,conversation:1' })).toEqual({ core: null, conversation: null, memory: 'b', files: null });
  });

  it('writes each kind of data to its own cluster and still answers across them', async () => {
    const reg = await request(app).post('/api/auth/register').send({ email: 'h@test.dev', name: 'Hana', password: 'password123' });
    const uid = reg.body.user.id as string;
    const auth = { Authorization: `Bearer ${tokenFrom(reg)}` };
    const code = (await request(app).post('/api/meetings').set(auth).send({ title: 'Split' })).body.meeting.code as string;

    await MeetingInsightModel.create({ sessionId: 's1', meetingCode: code, title: 'Split', startedAt: new Date(), endedAt: new Date(), participantUserIds: [uid] });
    await TranscriptLineModel.create({ sessionId: 's1', meetingCode: code, seq: 1, speakerName: 'Hana', text: 'We pick Postgres.', at: new Date() });
    await KnowledgeModel.create({
      threadId: 'k1', kind: 'decision', title: 'Database', statement: 'Postgres', state: 'agreed', validFrom: new Date(),
      source: { sessionId: 's1', meetingCode: code, meetingTitle: 'Split', date: new Date(), evidence: [{ seq: 1, speaker: 'Hana', quote: 'We pick Postgres.' }] },
    });
    await col('ai_usage').insertOne({ day: 'x', calls: 1 });

    const coreDb = raw(core, 'core_db');
    const convDb = raw(conversation, 'conv_db');
    const memDb = raw(memory, 'aumeet_mem');
    expect(await coreDb.collection('users').countDocuments()).toBe(1);
    expect(await coreDb.collection('meetings').countDocuments()).toBe(1);
    expect(await coreDb.collection('transcripts').countDocuments()).toBe(0);
    expect(await convDb.collection('transcripts').countDocuments()).toBe(1);
    expect(await convDb.collection('meeting_insights').countDocuments()).toBe(1);
    expect(await memDb.collection('knowledge').countDocuments()).toBe(1);
    expect(await coreDb.collection('ai_usage').countDocuments()).toBe(1); // files store not configured

    // Access (meetings in core, sessions in conversation) + knowledge (memory) in one answer.
    const [t] = await visibleThreads(await accessScope(uid));
    expect(t).toMatchObject({ title: 'Database', current: { statement: 'Postgres' } });
    const lines = await request(app).get(`/api/meetings/${code}/insights/s1/transcript`).set(auth);
    expect(lines.status).toBe(200);
    expect(JSON.stringify(lines.body)).toContain('We pick Postgres.');
    await coreDb.client.close();
    await convDb.client.close();
    await memDb.client.close();
  });

  it('moves existing data from core into its store, idempotently, and drops originals only when asked', async () => {
    const coreDb = mongoose.connection.db!;
    await coreDb.collection('memory_chunks').insertMany([{ _id: 'a' as never, text: 'one' }, { _id: 'b' as never, text: 'two' }]);
    await coreDb.collection('memory_chunks').createIndex({ text: 1 }, { name: 'text_1' });
    const first = await migrateStores();
    expect(first.find((r) => r.collection === 'memory_chunks')).toMatchObject({ source: 2, target: 2, dropped: false });
    const again = await migrateStores();
    expect(again.find((r) => r.collection === 'memory_chunks')).toMatchObject({ target: 2 });
    const memDb = storeConnection('memory').db!;
    expect((await memDb.collection('memory_chunks').indexes()).map((i) => i.name)).toContain('text_1');
    await migrateStores({ dropSource: true });
    expect((await coreDb.listCollections({ name: 'memory_chunks' }).toArray()).length).toBe(0);
    expect(await memDb.collection('memory_chunks').countDocuments()).toBe(2);
  });

  it('reports an unavailable cluster in the health check', async () => {
    expect((await request(app).get('/api/health')).body).toMatchObject({ ok: true, stores: { core: true, conversation: true, memory: true, files: true } });
    await storeConnection('memory').close();
    const h = await request(app).get('/api/health');
    expect(h.status).toBe(503);
    expect(h.body.stores).toMatchObject({ memory: false, core: true });
    expect(JSON.stringify(h.body)).not.toMatch(/mongodb:|127\.0\.0\.1/);
  });

  it('agent and server route collections identically', () => {
    const agent = readFileSync('../agent/src/stores.ts', 'utf8');
    const block = /COLLECTION_STORE: Readonly<Record<string, Store>> = \{([^}]*)\}/.exec(agent)![1]!;
    const parsed = Object.fromEntries([...block.matchAll(/(\w+): '(\w+)'/g)].map((m) => [m[1], m[2]]));
    expect(parsed).toEqual(COLLECTION_STORE);
  });
});
