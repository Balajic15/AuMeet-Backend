import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { tokenFrom } from './session.js';

/*
 * The AI speaks to the whole room. What it may say about earlier meetings is limited by the server to what EVERY
 * person present may see – with presence taken from LiveKit itself, guests / phones / shared devices counting as
 * people without access, and the host's explicit "share this meeting's history" as the only way to widen it.
 */

/** LiveKit's participant list for the room (null = LiveKit unreachable). */
let present: Array<{ identity: string; kind: number; shared: boolean }> | null = [];
vi.mock('../src/services/livekit.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/livekit.js')>()),
  setRoomSettings: vi.fn(async () => {}),
  ensureAgent: vi.fn(async () => {}),
  notifyRoom: vi.fn(async () => {}),
  roomPresence: vi.fn(async () => present),
}));

const { createApp } = await import('../src/app.js');
const { signInternal } = await import('../src/routes/internal.js');
const { roomScope } = await import('../src/memory/roomScope.js');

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
  present = [];
});
const db = () => mongoose.connection.db!;

async function user(email: string, name: string) {
  const res = await request(app).post('/api/auth/register').send({ email, name, password: 'password123' });
  return { id: res.body.user.id as string, auth: { Authorization: `Bearer ${tokenFrom(res)}` } };
}
const sess = (code: string, sessionId: string, day: string, people: string[]) =>
  db().collection('meeting_insights').insertOne({ sessionId, meetingCode: code, title: sessionId, startedAt: new Date(day), endedAt: new Date(day), participantUserIds: people, insights: {} });
const lk = (identity: string, kind = 0, shared = false) => ({ identity, kind, shared });

/**
 * Hana hosts a weekly meeting W: w1 with Uma, w2 alone. She also has a private meeting P (p1, alone).
 * The live session of W is "now".
 */
async function world() {
  const h = await user('h@test.dev', 'Hana');
  const u = await user('u@test.dev', 'Uma');
  const w = (await request(app).post('/api/meetings').set(h.auth).send({ title: 'Weekly' })).body.meeting.code as string;
  const p = (await request(app).post('/api/meetings').set(h.auth).send({ title: 'Private' })).body.meeting.code as string;
  await sess(w, 'w1', '2026-10-01T10:00:00Z', [h.id, u.id]);
  await sess(w, 'w2', '2026-10-08T10:00:00Z', [h.id]);
  await sess(p, 'p1', '2026-10-09T10:00:00Z', [h.id]);
  return { h, u, w, p };
}
const ids = (s: { sessionIds: string[] }) => [...s.sessionIds].sort();

describe('what the AI may say in a live room', () => {
  it('the host alone: everything the host may see; with Uma: only what both may see', async () => {
    const { h, u, w } = await world();
    present = [lk(`user:${h.id}`)];
    expect(ids(await roomScope(w, 'now', { userIds: [h.id], guests: false }))).toEqual(['p1', 'w1', 'w2']);
    present = [lk(`user:${h.id}`), lk(`user:${u.id}`)];
    const both = await roomScope(w, 'now', { userIds: [h.id, u.id], guests: false });
    expect(ids(both)).toEqual(['w1']);
    expect(both.withheld).toBe(1); // w2 of this meeting is left out (Uma wasn't there)
  });

  it("presence comes from LiveKit, not only from the agent: someone the agent hasn't noticed still narrows it", async () => {
    const { h, u, w } = await world();
    present = [lk(`user:${h.id}`), lk(`user:${u.id}`)];
    expect(ids(await roomScope(w, 'now', { userIds: [h.id], guests: false }))).toEqual(['w1']);
    // A guest LiveKit sees but the agent did not report: nothing from earlier meetings.
    present = [lk(`user:${h.id}`), lk('guest:abc')];
    const g = await roomScope(w, 'now', { userIds: [h.id], guests: false });
    expect(ids(g)).toEqual([]);
    expect(g.withheld).toBe(2);
    // Phone dial-in (SIP) counts as someone without access; the agent itself and recorders do not count.
    present = [lk(`user:${h.id}`), lk('sip:+4930123', 3)];
    expect(ids(await roomScope(w, 'now', { userIds: [h.id], guests: false }))).toEqual([]);
    present = [lk(`user:${h.id}`), lk('agent-1', 4), lk('EG_rec', 2)];
    expect(ids(await roomScope(w, 'now', { userIds: [h.id], guests: false }))).toEqual(['p1', 'w1', 'w2']);
  });

  it('a shared device never grants access: the account behind it may have others sitting next to it', async () => {
    const { h, w } = await world();
    present = [lk(`user:${h.id}`, 0, true)];
    expect(ids(await roomScope(w, 'now', { userIds: [h.id], guests: false }))).toEqual([]);
    // Also when only the agent knows it is a shared device.
    present = null;
    expect(ids(await roomScope(w, 'now', { userIds: [h.id], guests: false, sharedDevice: true }))).toEqual([]);
  });

  it("the host can explicitly share this meeting's own history with everyone – never other meetings", async () => {
    const { h, w } = await world();
    present = [lk(`user:${h.id}`), lk('guest:abc')];
    expect((await request(app).patch(`/api/meetings/${w}`).set(h.auth).send({ settings: { shareHistoryInRoom: true } })).status).toBe(200);
    const s = await roomScope(w, 'now', { userIds: [h.id], guests: true });
    expect(ids(s)).toEqual(['w1', 'w2']);
    expect(s.policy).toBe('series');
    expect(s.withheld).toBe(0);
  });

  it('only the host may change that setting', async () => {
    const { u, w } = await world();
    const r = await request(app).patch(`/api/meetings/${w}`).set(u.auth).send({ settings: { shareHistoryInRoom: true } });
    expect(r.status).toBeGreaterThanOrEqual(403);
    expect((await db().collection('meetings').findOne({ code: w }))!['settings']['shareHistoryInRoom']).toBe(false);
  });

  it('LiveKit unreachable: nothing private is shared (presence cannot be confirmed)', async () => {
    const { h, u, w } = await world();
    present = null;
    const s = await roomScope(w, 'now', { userIds: [h.id, u.id], guests: false });
    expect(ids(s)).toEqual([]);
    expect(s.audience.verified).toBe(false);
    expect(s.withheld).toBe(2);
  });

  it('the agent loads its background only from the sessions the server allows (signed internal API)', async () => {
    const { h, u, w } = await world();
    present = [lk(`user:${h.id}`), lk(`user:${u.id}`)];
    const body = JSON.stringify({ meetingCode: w, sessionId: 'now', userIds: [h.id], guests: false });
    const r = await request(app).post('/api/internal/memory/scope').set('content-type', 'application/json').set('x-aumeet-signature', signInternal(body)).send(body);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ sessionIds: ['w1'], withheld: 1, policy: 'attendees', verified: true });
    expect((await request(app).post('/api/internal/memory/scope').set('content-type', 'application/json').send(body)).status).toBe(401);
  });
});

describe('what the AI said from other meetings, read later', () => {
  it('a reader who may not see the source sessions gets the AI line and the link redacted; the host sees them', async () => {
    const { h, u, w } = await world();
    // Session w3: Hana alone at first (the AI answered from her private meeting p1), then Uma joined.
    await db().collection('meeting_insights').insertOne({
      sessionId: 'w3', meetingCode: w, title: 'w3', startedAt: new Date('2026-10-15T10:00:00Z'), endedAt: new Date('2026-10-15T11:00:00Z'),
      participantUserIds: [h.id, u.id],
      insights: {
        decisions: [{ id: 'd1', statement: 'Ship in May', status: 'agreed', contradicts: { ref: 'P1', sessionIds: ['p1'], statement: 'Ship in June (private)', date: '2026-10-09', title: 'Private' } }],
        risks: [{ id: 'r1', description: 'Late', earlier: { ref: 'E1', statement: 'x', text: 'old blocker', sessionIds: ['w1'] } }],
      },
    });
    await db().collection('transcripts').insertMany([
      { meetingCode: w, sessionId: 'w3', seq: 1, speakerName: 'Hana', isAgent: false, text: 'What did we decide privately?', at: new Date() },
      { meetingCode: w, sessionId: 'w3', seq: 2, speakerName: 'Maaya', isAgent: true, text: 'In Private you chose June.', sources: ['p1'], at: new Date() },
      { meetingCode: w, sessionId: 'w3', seq: 3, speakerName: 'Maaya', isAgent: true, text: 'Welcome, Uma.', at: new Date() },
    ]);
    const asUma = await request(app).get(`/api/meetings/${w}/insights/w3/transcript`).set(u.auth);
    expect(asUma.body.lines.map((l: { text: string }) => l.text)).toEqual(['What did we decide privately?', '(The AI referred to an earlier meeting you do not have access to.)', 'Welcome, Uma.']);
    expect(JSON.stringify(asUma.body)).not.toContain('June');
    const notesUma = (await request(app).get(`/api/meetings/${w}/insights`).set(u.auth)).body.sessions.find((s: { sessionId: string }) => s.sessionId === 'w3');
    expect(notesUma.insights.decisions[0].contradicts).toBeNull();
    expect(notesUma.insights.risks[0].earlier).toMatchObject({ text: 'old blocker' }); // w1: Uma was there
    const asHana = await request(app).get(`/api/meetings/${w}/insights/w3/transcript`).set(h.auth);
    expect(asHana.body.lines[1].text).toBe('In Private you chose June.');
    expect(asHana.body.lines[1].sources).toBeUndefined(); // tags are not sent to the browser
  });

  it("recaps, search and knowledge are built only from the session's own content", async () => {
    const { ownInsights, ownLines } = await import('../src/memory/provenance.js');
    expect(ownLines([{ isAgent: true, sources: ['p1'], text: 'private' }, { isAgent: true, text: 'hi' }, { isAgent: false, text: 'human' }]).map((l) => l.text)).toEqual(['hi', 'human']);
    const own = ownInsights({ decisions: [{ contradicts: { sessionIds: ['w1'] } }], carryover: { sessionIds: ['w1'] }, copilot: { suggestions: [{ kind: 'from_history' }, { kind: 'question' }] } }) as Record<string, any>;
    expect(own['decisions'][0].contradicts).toBeNull();
    expect(own['carryover']).toBeNull();
    expect(own['copilot'].suggestions).toEqual([{ kind: 'question' }]);
  });
});

describe('the internal API is only reachable directly (not through the web proxy)', () => {
  it('refuses proxied requests and other spellings of the path, even with a valid signature', async () => {
    const { h, w } = await world();
    const body = JSON.stringify({ meetingCode: w, sessionId: 'now', userIds: [h.id], guests: false });
    const signed = (path: string) => request(app).post(path).set('content-type', 'application/json').set('x-aumeet-signature', signInternal(body));
    expect((await signed('/api/internal/memory/scope').send(body)).status).toBe(200);
    expect((await signed('/api/internal/memory/scope').set('X-Forwarded-For', '203.0.113.9').send(body)).status).toBe(404);
    expect((await signed('/api/internal/memory/scope').set('X-Real-IP', '203.0.113.9').send(body)).status).toBe(404);
    expect((await signed('/api/Internal/memory/scope').send(body)).status).toBe(404);
    expect((await signed('/API/INTERNAL/memory/scope').send(body)).status).toBe(404);
  });
});
