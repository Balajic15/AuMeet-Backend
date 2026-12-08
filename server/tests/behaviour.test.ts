import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { tokenFrom } from './session.js';

vi.mock('../src/services/livekit.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/livekit.js')>()),
  setRoomSettings: vi.fn(async () => {}),
}));

const { createApp } = await import('../src/app.js');
const { setRoomSettings } = await import('../src/services/livekit.js');
const { ensureDefaultProfile } = await import('../src/services/aiBehaviour.js');

const app = createApp();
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
  await mongoose.connection.syncIndexes();
  vi.mocked(setRoomSettings).mockClear();
});

async function user(email: string) {
  const res = await request(app).post('/api/auth/register').send({ email, name: email.split('@')[0], password: 'password123' });
  return { id: res.body.user.id as string, auth: { Authorization: `Bearer ${tokenFrom(res)}` } };
}
const profiles = () => mongoose.connection.collection<{ _id: string }>('ai_profiles');

describe('AI behaviour profiles', () => {
  it('seeds the system default once and never overwrites an edited one', async () => {
    await ensureDefaultProfile();
    await profiles().updateOne({ _id: 'default' }, { $set: { name: 'Nova' } });
    await ensureDefaultProfile();
    const u = await user('a@test.dev');
    const res = await request(app).get('/api/ai/behaviour').set(u.auth);
    expect(res.body.defaults.name).toBe('Nova');
    expect(res.body.account).toEqual({});
    expect(res.body.effective.name).toBe('Nova');
  });

  it('restores a missing default instead of running without one', async () => {
    const u = await user('a@test.dev');
    const res = await request(app).get('/api/ai/behaviour').set(u.auth);
    expect(res.status).toBe(200);
    expect(res.body.defaults.limits.minGapSeconds).toBeGreaterThan(0);
    expect(await profiles().countDocuments()).toBe(1);
  });

  it('saves, validates and resets my account default', async () => {
    const u = await user('a@test.dev');
    const put = (account: unknown) => request(app).put('/api/ai/behaviour').set(u.auth).send({ account });
    const ok = await put({ tone: 'casual', talkativeness: 0.2, limits: { minGapSeconds: 180 }, customInstructions: 'Speak Hindi mostly' });
    expect(ok.status).toBe(200);
    expect(ok.body.effective).toMatchObject({ tone: 'casual', talkativeness: 0.2, customInstructions: 'Speak Hindi mostly' });
    expect(ok.body.effective.limits.minGapSeconds).toBe(180);
    expect(ok.body.effective.limits.maxPerTenMinutes).toBe(ok.body.defaults.limits.maxPerTenMinutes);

    expect((await put({ talkativeness: 3 })).status).toBe(400);
    expect((await put({ engine: { contextLines: 5 } })).status).toBe(400); // engine tuning is system-wide
    expect((await put({ somethingElse: true })).status).toBe(400);

    const reset = await put(null);
    expect(reset.body.account).toEqual({});
    expect(reset.body.effective.tone).toBe(reset.body.defaults.tone);
  });

  it('per meeting: host-only, layered on the host default, merged on edit, pushed live, resettable', async () => {
    const host = await user('host@test.dev');
    const other = await user('other@test.dev');
    await request(app).put('/api/ai/behaviour').set(host.auth).send({ account: { tone: 'formal' } });
    const m = (await request(app).post('/api/meetings').set(host.auth).send({ title: 'Sync' })).body.meeting;

    expect((await request(app).get(`/api/meetings/${m.code}/ai-behaviour`).set(other.auth)).status).toBe(403);
    expect((await request(app).patch(`/api/meetings/${m.code}`).set(other.auth).send({ aiBehaviour: { talkativeness: 1 } })).status).toBe(403);

    await request(app).patch(`/api/meetings/${m.code}`).set(host.auth).send({ aiBehaviour: { talkativeness: 0.9 } });
    await request(app).patch(`/api/meetings/${m.code}`).set(host.auth).send({ aiBehaviour: { watchFor: { time: false } } });
    expect(setRoomSettings).toHaveBeenCalledWith(m.code, expect.objectContaining({ prepVersion: expect.any(Number) }));

    const view = (await request(app).get(`/api/meetings/${m.code}/ai-behaviour`).set(host.auth)).body;
    expect(view.meeting).toEqual({ talkativeness: 0.9, watchFor: { time: false } });
    expect(view.account.tone).toBe('formal');
    expect(view.effective).toMatchObject({ tone: 'formal', talkativeness: 0.9 });
    expect(view.effective.watchFor).toMatchObject({ time: false, decisions: true });

    expect((await request(app).patch(`/api/meetings/${m.code}`).set(host.auth).send({ aiBehaviour: { limits: { pauseMs: 1 } } })).status).toBe(400);
    const replaced = await request(app).patch(`/api/meetings/${m.code}`).set(host.auth).send({ aiBehaviour: { tone: 'casual' }, aiBehaviourMode: 'replace' });
    expect(replaced.status).toBe(200);
    expect((await request(app).get(`/api/meetings/${m.code}/ai-behaviour`).set(host.auth)).body.meeting).toEqual({ tone: 'casual' });
    await request(app).patch(`/api/meetings/${m.code}`).set(host.auth).send({ aiBehaviour: null });
    expect((await request(app).get(`/api/meetings/${m.code}/ai-behaviour`).set(host.auth)).body.meeting).toBeNull();
  });

  it('shows what the AI learned from my meetings, lets me reset it, and deletes it with my account', async () => {
    const host = await user('host@test.dev');
    const other = await user('other@test.dev');
    const rows = (hostId: string) => [
      { hostId, intent: 'confirm_decision', reaction: 'engaged' },
      { hostId, intent: 'confirm_decision', reaction: 'engaged' },
      { hostId, intent: 'time_check', reaction: 'ignored' },
    ];
    await mongoose.connection.collection('ai_reactions').insertMany([...rows(host.id), ...rows(other.id)]);
    const learned = (await request(app).get('/api/ai/learning').set(host.auth)).body;
    expect(learned.total).toBe(3);
    expect(learned.stats[0]).toEqual({ intent: 'confirm_decision', engaged: 2, ignored: 0, rejected: 0 });

    expect((await request(app).delete('/api/ai/learning').set(host.auth)).body.deleted).toBe(3);
    expect((await request(app).get('/api/ai/learning').set(other.auth)).body.total).toBe(3);

    await request(app).delete('/api/auth/me').set(other.auth).send({ password: 'password123', confirmEmail: 'other@test.dev' });
    expect(await mongoose.connection.collection('ai_reactions').countDocuments()).toBe(0);
  });
});

describe('settings added in a newer version', () => {
  it('are filled into an existing default profile without changing what was stored', async () => {
    const { ensureDefaultProfile } = await import('../src/services/aiBehaviour.js');
    const db = (await import('mongoose')).default.connection.db!;
    await ensureDefaultProfile();
    const doc = (await db.collection('ai_profiles').findOne({ _id: 'default' as never }))!;
    // An older stored profile: a changed value, and no newer optional settings.
    const { noWordsPauseMs: _a, interruptMinWords: _b, greet: _c, ...oldVoice } = doc['voice'];
    await db.collection('ai_profiles').updateOne({ _id: 'default' as never }, { $set: { voice: { ...oldVoice, slowReplyMs: 4000 } } });
    await ensureDefaultProfile();
    const after = (await db.collection('ai_profiles').findOne({ _id: 'default' as never }))!;
    expect(after['voice']).toMatchObject({ slowReplyMs: 4000, noWordsPauseMs: 1500, interruptMinWords: 2, greet: true });
  });
});

describe('AI provider choice', () => {
  const keep = { GROQ_API_KEY: process.env['GROQ_API_KEY'], GOOGLE_API_KEY: process.env['GOOGLE_API_KEY'] };
  beforeEach(() => {
    process.env['GROQ_API_KEY'] = 'test-groq-key';
    process.env['GOOGLE_API_KEY'] = 'test-gemini-key';
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(keep)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const unavailable = 'That AI provider is not available on this server';

  it('provider defaults to auto from the seed', async () => {
    const u = await user('p1@test.dev');
    expect((await request(app).get('/api/ai/behaviour').set(u.auth)).body.effective.provider).toBe('auto');
  });

  it('layering: the meeting overrides the host default', async () => {
    const host = await user('p2@test.dev');
    expect((await request(app).put('/api/ai/behaviour').set(host.auth).send({ account: { provider: 'groq' } })).status).toBe(200);
    const m = (await request(app).post('/api/meetings').set(host.auth).send({ title: 'Sync' })).body.meeting;
    expect((await request(app).patch(`/api/meetings/${m.code}`).set(host.auth).send({ aiBehaviour: { provider: 'gemini' } })).status).toBe(200);
    expect((await request(app).get(`/api/meetings/${m.code}/ai-behaviour`).set(host.auth)).body.effective.provider).toBe('gemini');
    await request(app).patch(`/api/meetings/${m.code}`).set(host.auth).send({ aiBehaviour: null });
    expect((await request(app).get(`/api/meetings/${m.code}/ai-behaviour`).set(host.auth)).body.effective.provider).toBe('groq');
  });

  it('save accepts configured ids and auto, rejects the rest', async () => {
    const u = await user('p3@test.dev');
    const put = (provider: string) => request(app).put('/api/ai/behaviour').set(u.auth).send({ account: { provider } });
    expect((await put('groq')).status).toBe(200);
    expect((await put('auto')).status).toBe(200);
    const no = await put('cerebras');
    expect(no.status).toBe(400);
    expect(no.body.error).toBe(unavailable);
    expect((await put('Not An Id!')).status).toBe(400);
    const m = (await request(app).post('/api/meetings').set(u.auth).send({ title: 'Sync' })).body.meeting;
    const pm = await request(app).patch(`/api/meetings/${m.code}`).set(u.auth).send({ aiBehaviour: { provider: 'cerebras' } });
    expect(pm.status).toBe(400);
    expect(pm.body.error).toBe(unavailable);
  });

  it('a stored choice whose key was removed does not block other edits', async () => {
    const u = await user('p4@test.dev');
    await request(app).put('/api/ai/behaviour').set(u.auth).send({ account: { provider: 'groq' } });
    const m = (await request(app).post('/api/meetings').set(u.auth).send({ title: 'Sync' })).body.meeting;
    await request(app).patch(`/api/meetings/${m.code}`).set(u.auth).send({ aiBehaviour: { provider: 'groq' } });
    delete process.env['GROQ_API_KEY'];
    expect((await request(app).put('/api/ai/behaviour').set(u.auth).send({ account: { provider: 'groq', tone: 'casual' } })).status).toBe(200);
    expect((await request(app).patch(`/api/meetings/${m.code}`).set(u.auth).send({ aiBehaviour: { tone: 'casual' } })).status).toBe(200);
    expect((await request(app).put('/api/ai/behaviour').set(u.auth).send({ account: { provider: 'gemini' } })).status).toBe(200);
    expect((await request(app).put('/api/ai/behaviour').set(u.auth).send({ account: { provider: 'groq' } })).status).toBe(400);
  });
});

describe('account settings reach meetings that are running', () => {
  const meetings = () => mongoose.connection.collection('meetings');
  const hourAgo = () => new Date(Date.now() - 60 * 60_000);
  /** A meeting of this host in the given state, last edited an hour ago. */
  async function meeting(u: { auth: Record<string, string> }, status: 'live' | 'idle') {
    const m = (await request(app).post('/api/meetings').set(u.auth).send({ title: 'Sync' })).body.meeting;
    await meetings().updateOne({ code: m.code }, { $set: { status, updatedAt: hourAgo() } });
    vi.mocked(setRoomSettings).mockClear();
    return m.code as string;
  }
  const editedAt = async (code: string) => ((await meetings().findOne({ code }))!['updatedAt'] as Date).getTime();
  const pushedTo = () => vi.mocked(setRoomSettings).mock.calls.map((c) => c[0]);

  it('an account change during a live meeting gives that meeting a new prepVersion and pushes it', async () => {
    const host = await user('host@test.dev');
    const code = await meeting(host, 'live');
    const before = await editedAt(code);
    expect((await request(app).put('/api/ai/behaviour').set(host.auth).send({ account: { tone: 'casual' } })).status).toBe(200);
    // the meeting's updatedAt is its prepVersion – the Zoom bot reads it on its next status report
    const after = await editedAt(code);
    expect(after).toBeGreaterThan(before);
    expect(setRoomSettings).toHaveBeenCalledWith(code, expect.objectContaining({ prepVersion: after }));
  });

  it('resetting the account default reaches live meetings too', async () => {
    const host = await user('host@test.dev');
    await request(app).put('/api/ai/behaviour').set(host.auth).send({ account: { tone: 'casual' } });
    const code = await meeting(host, 'live');
    expect((await request(app).put('/api/ai/behaviour').set(host.auth).send({ account: null })).status).toBe(200);
    expect(pushedTo()).toEqual([code]);
  });

  it('leaves meetings that are not running, and other hosts’ meetings, untouched', async () => {
    const host = await user('host@test.dev');
    const other = await user('other@test.dev');
    const idle = await meeting(host, 'idle');
    const othersLive = await meeting(other, 'live');
    const before = [await editedAt(idle), await editedAt(othersLive)];
    await request(app).put('/api/ai/behaviour').set(host.auth).send({ account: { tone: 'casual' } });
    expect(pushedTo()).toEqual([]);
    expect([await editedAt(idle), await editedAt(othersLive)]).toEqual(before);
  });

  it('a rejected change pushes nothing', async () => {
    const host = await user('host@test.dev');
    const code = await meeting(host, 'live');
    const before = await editedAt(code);
    expect((await request(app).put('/api/ai/behaviour').set(host.auth).send({ account: { talkativeness: 3 } })).status).toBe(400);
    expect(pushedTo()).toEqual([]);
    expect(await editedAt(code)).toBe(before);
  });

  it('the setting is saved even when the room cannot be updated', async () => {
    const host = await user('host@test.dev');
    await meeting(host, 'live');
    vi.mocked(setRoomSettings).mockRejectedValueOnce(new Error('livekit down'));
    const res = await request(app).put('/api/ai/behaviour').set(host.auth).send({ account: { tone: 'casual' } });
    expect(res.status).toBe(200);
    expect(res.body.effective.tone).toBe('casual');
  });
});
