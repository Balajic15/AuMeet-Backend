import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Readable } from 'node:stream';

process.env.ALERT_EMAILS = 'ops@example.dev';
process.env.ALERT_WEBHOOK_URL = 'https://hooks.example.dev/aumeet';
process.env.ALERT_AFTER_FAILURES = '2';
process.env.ALERT_REPEAT_MINUTES = '60';

const { createApp } = await import('../src/app.js');
const { tokenFrom } = await import('./session.js');
const { captureMailForTests } = await import('../src/services/mailer.js');
const { raiseAlert, resolveAlert, runChecks, resetCheckCounters, standardChecks } = await import('../src/services/alerts.js');
const { runBackup, pruneBackups, restoreBackup, readManifest, backupDays } = await import('../src/services/backup.js');
const { checkBudgets, priceOf, pricing, spendFor } = await import('../src/services/aiBudget.js');
const { withUsageHost, currentUsageHost } = await import('../src/ai/usageContext.js');
const { voiceSummary } = await import('../src/services/analytics.js');
const { col, storeHealth } = await import('../src/db/stores.js');
const { UserModel } = await import('../src/models/User.js');

const app = createApp();
let mongo: MongoMemoryServer;
let mails: ReturnType<typeof captureMailForTests>;
const hooks: string[] = [];
const realFetch = globalThis.fetch;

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
  mails = captureMailForTests();
  mails.length = 0;
  hooks.length = 0;
  resetCheckCounters();
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url.startsWith('https://hooks.example.dev')) {
      hooks.push(String(init.body));
      return new Response('ok');
    }
    return realFetch(input, init);
  });
});
afterEach(() => vi.unstubAllGlobals());

/** In-memory stand-in for S3. */
function memoryStorage() {
  const files = new Map<string, Buffer>();
  return {
    files,
    async put(key: string, body: Readable | Buffer) {
      if (Buffer.isBuffer(body)) return void files.set(key, body);
      const chunks: Buffer[] = [];
      for await (const c of body) chunks.push(Buffer.from(c as Buffer));
      files.set(key, Buffer.concat(chunks));
    },
    async get(key: string) {
      const b = files.get(key);
      return b ? Readable.from([b]) : null;
    },
    async list(prefix: string) {
      return [...files.keys()].filter((k) => k.startsWith(prefix));
    },
    async remove(keys: string[]) {
      for (const k of keys) files.delete(k);
    },
  };
}

describe('backups', () => {
  it('backs up every collection with its types, restores into a separate database, and prunes old days', async () => {
    const db = mongoose.connection.db!;
    const id = new mongoose.Types.ObjectId();
    await db.collection('meetings').insertOne({ _id: id, code: 'abc', at: new Date('2026-11-01T10:00:00Z'), blob: new mongoose.mongo.Binary(Buffer.from([1, 2, 3])) });
    await db.collection('transcripts').insertMany([{ seq: 1, text: 'hi' }, { seq: 2, text: 'there' }]);
    const storage = memoryStorage();
    const manifest = await runBackup(storage, new Date('2026-11-28T02:30:00Z'));
    expect(manifest.stores['core']!.collections).toMatchObject({ meetings: 1, transcripts: 2 });
    expect([...storage.files.keys()]).toContain('backups/2026-11-28/core/transcripts.ndjson.gz');
    expect((await readManifest(storage, '2026-11-28'))!.day).toBe('2026-11-28');

    const restored = await restoreBackup(storage, '2026-11-28');
    expect(restored).toMatchObject({ 'core/meetings': 1, 'core/transcripts': 2 });
    const copy = mongoose.connection.getClient().db(`${db.databaseName}_restore_20261128`);
    const m = await copy.collection('meetings').findOne({ _id: id });
    expect(m!['at']).toBeInstanceOf(Date);
    expect(Buffer.from((m!['blob'] as mongoose.mongo.Binary).buffer)).toEqual(Buffer.from([1, 2, 3]));
    // Live data untouched by a default restore.
    expect(await db.collection('transcripts').countDocuments()).toBe(2);

    // An older day, then pruning – without ever listing the bucket.
    await runBackup(storage, new Date('2026-11-01T02:30:00Z'));
    expect(await backupDays(storage)).toEqual(['2026-11-01', '2026-11-28']);
    storage.list = async () => {
      throw new Error('AccessDenied: list');
    };
    expect(await pruneBackups(storage, 14, new Date('2026-11-28'))).toEqual(['2026-11-01']);
    expect([...storage.files.keys()].some((k) => k.includes('2026-11-01'))).toBe(false);
    expect(await backupDays(storage)).toEqual(['2026-11-28']);
  });
});

describe('alerts and the watchdog', () => {
  it('notifies once, reminds after the repeat interval, and announces recovery', async () => {
    const t0 = new Date('2026-11-28T10:00:00Z');
    expect(await raiseAlert('api', 'The AuMeet API is unhealthy', 'answered 503 mongodb+srv://u:secretpw@x.net')).toBe('sent');
    expect(mails.at(-1)).toMatchObject({ to: 'ops@example.dev', subject: '[AuMeet] The AuMeet API is unhealthy' });
    expect(mails.at(-1)!.text).not.toContain('secretpw');
    expect(hooks).toHaveLength(1);
    expect(await raiseAlert('api', 'The AuMeet API is unhealthy', 'still 503', new Date(t0.getTime() + 60_000 * 10))).toBe('suppressed');
    expect(await raiseAlert('api', 'The AuMeet API is unhealthy', 'still 503', new Date(Date.now() + 61 * 60_000))).toBe('sent');
    expect(mails.at(-1)!.subject).toContain('Still failing');
    expect(await resolveAlert('api')).toBe(true);
    expect(mails.at(-1)!.subject).toContain('Recovered');
    expect(await resolveAlert('api')).toBe(false);
  });

  it('alerts after repeated failures only, and checks stores and the agent heartbeat', async () => {
    let healthy = false;
    const flaky = { key: 'x', subject: 'X is down', run: async () => (healthy ? null : 'boom') };
    await runChecks([flaky]);
    expect(mails).toHaveLength(0); // one failure is not an alert yet
    await runChecks([flaky]);
    expect(mails).toHaveLength(1);
    healthy = true;
    await runChecks([flaky]);
    expect(mails.at(-1)!.subject).toContain('Recovered');

    const checks = standardChecks({ storeHealth, agentName: 'aumeet', healthUrl: null, heartbeatMinutes: 5 });
    await col('service_heartbeats').insertOne({ _id: 'agent:aumeet' as never, at: new Date(Date.now() - 20 * 60_000) });
    const r = await runChecks(checks);
    expect(r.find((x) => x.key === 'agent')).toMatchObject({ ok: false, detail: expect.stringContaining('20 minutes') });
    expect(r.find((x) => x.key === 'stores')).toMatchObject({ ok: true });
    await col('service_heartbeats').updateOne({ _id: 'agent:aumeet' as never }, { $set: { at: new Date() } });
    expect((await runChecks(checks)).find((x) => x.key === 'agent')!.ok).toBe(true);

    // The agent's AI configuration (fingerprint in its heartbeat) is compared with the server's: an agent from before
    // fingerprints or one configured alike is fine; a difference names the setting, never its value.
    const aiCheck = async () => (await runChecks(checks)).find((x) => x.key === 'ai-config')!;
    expect((await aiCheck()).ok).toBe(true);
    const { serverAiFingerprint } = await import('../src/ai/gemini.js');
    const fp = serverAiFingerprint();
    await col('service_heartbeats').updateOne({ _id: 'agent:aumeet' as never }, { $set: { aiConfig: fp } });
    expect((await aiCheck()).ok).toBe(true);
    await col('service_heartbeats').updateOne({ _id: 'agent:aumeet' as never }, { $set: { aiConfig: { ...fp, routing: 'x', parts: { ...fp.parts, AI_ROUTE_VISION: 'abc' } } } });
    expect(await aiCheck()).toMatchObject({ ok: false, detail: expect.stringMatching(/^aumeet: AI_ROUTE_VISION\. The server reads server\/\.env/) });
    const reg = await request(app).post('/api/auth/register').send({ email: 'ops@test.dev', name: 'Ops', password: 'password123' });
    const r2 = await request(app).get('/api/health/details').set({ Authorization: `Bearer ${tokenFrom(reg)}` });
    expect(r2.body.ai.agents).toEqual([expect.objectContaining({ agent: 'aumeet', differs: ['AI_ROUTE_VISION'] })]);
  });
});

describe('AI budgets', () => {
  it('prices usage per host from the stored table and emails once per threshold', async () => {
    const reg = await request(app).post('/api/auth/register').send({ email: 'h@test.dev', name: 'Hana', password: 'password123' });
    const uid = reg.body.user.id as string;
    const auth = { Authorization: `Bearer ${tokenFrom(reg)}` };
    const month = new Date().toISOString().slice(0, 7);
    const day = `${month}-02`;
    const p = await pricing();
    expect(priceOf(p, 'gemini-2.5-flash-lite-preview-09-2025')).toEqual(p.models['gemini-2.5-flash-lite']);
    // 2M input + 1M output tokens on flash-lite = 2 × 0.10 + 1 × 0.40 = $0.60; another host's usage doesn't count.
    await col('ai_usage').insertMany([
      { day, source: 'agent', task: 'notes', model: 'gemini-2.5-flash-lite', keyId: 0, hostId: uid, calls: 10, inputTokens: 2_000_000, outputTokens: 1_000_000, ms: 5000 },
      { day, source: 'agent', task: 'voice', model: 'gemini-2.5-flash-lite', keyId: 0, hostId: 'someone-else', calls: 5, inputTokens: 9_000_000, outputTokens: 9_000_000, ms: 1000 },
    ]);
    expect((await spendFor(uid, month)).usd).toBeCloseTo(0.6, 5);
    // Calls on a free-tier key slot cost nothing in the estimate; the list-price value is still shown.
    await col('ai_usage').insertOne({ day, source: 'server', provider: 'gemini', task: 'memory', model: 'gemini-2.5-flash-lite', keyId: 3, hostId: uid, calls: 4, inputTokens: 1_000_000, outputTokens: 0, ms: 100 });
    const { freeSlots } = await import('../src/services/aiBudget.js');
    expect([...freeSlots({ ...p, freeKeySlots: { gemini: [2] } }, 'gemini:3;openai:1').get('gemini')!]).toEqual([2, 3]);
    process.env['AI_FREE_KEY_SLOTS'] = 'gemini:3';
    const s2 = await spendFor(uid, month);
    expect(s2.usd).toBeCloseTo(0.6, 5);
    expect(s2.listUsd).toBeCloseTo(0.7, 5);
    expect(s2.freeCalls).toBe(4);
    delete process.env['AI_FREE_KEY_SLOTS'];
    await col('ai_usage').deleteOne({ keyId: 3 });

    expect((await request(app).put('/api/ai/budget').set(auth).send({ monthlyUsd: 0.7, alertAt: [0.8, 1], onExceed: 'essential_only' })).status).toBe(200);
    expect(mails.filter((m) => m.to === 'h@test.dev' && m.subject.includes('AI budget')).map((m) => m.subject)).toEqual(['AuMeet: 80% of your AI budget used this month']);
    await checkBudgets();
    expect(mails.filter((m) => m.to === 'h@test.dev' && m.subject.includes('AI budget'))).toHaveLength(1); // not again
    await col('ai_usage').insertOne({ day, source: 'server', task: 'memory', model: 'gemini-2.5-flash-lite', keyId: 1, hostId: uid, calls: 1, inputTokens: 1_000_000, outputTokens: 0, ms: 100 });
    await checkBudgets();
    expect(mails.at(-1)!.subject).toContain('100%');
    expect(mails.at(-1)!.text).toContain('paused');
    const u = await UserModel.findById(uid).lean();
    expect((u as { aiBudgetState?: { over: boolean } }).aiBudgetState!.over).toBe(true);
    const usage = await request(app).get('/api/ai/usage').set(auth);
    expect(usage.body).toMatchObject({ over: true, limited: true, spend: { usd: 0.7 }, budget: { monthlyUsd: 0.7 } });
    expect(usage.body.spend.byTask.map((t: { task: string }) => t.task).sort()).toEqual(['memory', 'notes']);
  });

  it('attributes model calls to the host whose work it is', async () => {
    expect(currentUsageHost()).toBeNull();
    expect(await withUsageHost('h1', async () => currentUsageHost())).toBe('h1');
  });
});

describe('slow voice replies', () => {
  it('emails the host once per meeting with where the time went', async () => {
    const { signInternal } = await import('../src/routes/internal.js');
    const reg = await request(app).post('/api/auth/register').send({ email: 'v@test.dev', name: 'Vik', password: 'password123' });
    const auth = { Authorization: `Bearer ${tokenFrom(reg)}` };
    const code = (await request(app).post('/api/meetings').set(auth).send({ title: 'Standup' })).body.meeting.code as string;
    await col('meeting_insights').insertOne({ sessionId: 'sv', meetingCode: code, startedAt: new Date() });
    const raw = JSON.stringify({ meetingCode: code, sessionId: 'sv', sample: { totalMs: 3400, decideMs: 300, speakMs: 3100, llmMs: 2600, ttsMs: 200, trigger: 'answer', at: 1 } });
    const post = () => request(app).post('/api/internal/voice/slow').set('content-type', 'application/json').set('x-aumeet-signature', signInternal(raw)).send(raw);
    expect((await post()).body.emailed).toBe(true);
    const mail = mails.filter((m) => m.to === 'v@test.dev' && m.subject.includes('slow AI reply'));
    expect(mail).toHaveLength(1);
    expect(mail[0]!.text).toContain('Model – first words: 2.60 s');
    expect(mail[0]!.text).toContain('Most time: Model');
    expect((await post()).body.emailed).toBe(false);
  });
});

describe('voice feel across meetings', () => {
  it('summarises response times and interruptions', () => {
    const v = (p50: number, p90: number, extra = {}) => ({ voice: { replies: 4, p50Ms: p50, p90Ms: p90, maxMs: p90, decideP50Ms: 300, speakP50Ms: p50 - 300, interrupted: 1, interruptedAfterP50Ms: 900, talkedOver: 0, abandoned: 0, agentSpeakingMs: 9000, ...extra } });
    const s = voiceSummary([v(1200, 2000), v(1800, 4100, { talkedOver: 2 }), { voice: null }]);
    expect(s).toMatchObject({ meetings: 2, replies: 8, p50Ms: 1800, p90Ms: 4100, interrupted: 2, talkedOver: 2 });
  });
});
