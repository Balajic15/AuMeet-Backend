import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { z } from 'zod';
import { tokenFrom } from './session.js';
import type { AiClient } from '../src/ai/gemini.js';
import { memoryCache } from '../src/memory/cache.js';

/** Deterministic stand-ins for the model: bag-of-words embeddings and scripted structured answers. */
const answers: unknown[] = [];
const prompts: string[] = [];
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
const fakeAi: AiClient = {
  async structured<T>(schema: z.ZodType<T>, opts: { prompt: string }) {
    prompts.push(opts.prompt);
    // Which meetings a question is about (memory/answer.ts): none in particular in these scripts.
    if (opts.prompt.includes('CATALOG (oldest first)')) return schema.parse({ meetings: [] });
    const next = answers.shift();
    if (next === undefined) throw new Error('no scripted answer');
    return schema.parse(typeof next === 'function' ? next(opts.prompt) : next);
  },
  async embed(texts: string[]) {
    return texts.map(embedText);
  },
};
vi.mock('../src/ai/gemini.js', async (orig) => ({ ...(await orig<typeof import('../src/ai/gemini.js')>()), getAi: () => fakeAi, aiConfigured: () => true }));
vi.mock('../src/services/livekit.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/livekit.js')>()),
  setRoomSettings: vi.fn(async () => {}),
  ensureAgent: vi.fn(async () => {}),
  notifyRoom: vi.fn(async () => {}),
  roomPresence: vi.fn(async () => []), // LiveKit answered (an unreachable LiveKit shares nothing – room-privacy.test.ts)
}));

const { createApp } = await import('../src/app.js');
const { consolidateSession, visibleThreads, markThread, renderThreads } = await import('../src/memory/knowledge.js');
const { roomScope } = await import('../src/memory/roomScope.js');
const liveScope = async (code: string, sid: string, userIds: string[], guests: boolean) => roomScope(code, sid, { userIds, guests });
const { accessScope } = await import('../src/memory/access.js');
const { signInternal } = await import('../src/routes/internal.js');
const { KnowledgeModel } = await import('../src/models/Knowledge.js');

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
  memoryCache.clear();
  await mongoose.connection.db!.dropDatabase();
  await mongoose.connection.syncIndexes();
  answers.length = 0;
  prompts.length = 0;
});
const db = () => mongoose.connection.db!;

async function user(email: string, name: string) {
  const res = await request(app).post('/api/auth/register').send({ email, name, password: 'password123' });
  return { id: res.body.user.id as string, auth: { Authorization: `Bearer ${tokenFrom(res)}` } };
}

async function session(code: string, sessionId: string, startedAt: string, people: string[], insights: Record<string, unknown>, lines: Array<[string, string]>) {
  await db().collection('meeting_insights').insertOne({
    sessionId, meetingCode: code, title: `Session ${sessionId}`, startedAt: new Date(startedAt), endedAt: new Date(startedAt), participantUserIds: people, insights, memoryIndexedAt: new Date(),
  });
  await db().collection('transcripts').insertMany(lines.map(([who, text], i) => ({ meetingCode: code, sessionId, seq: i + 1, speakerName: who, isAgent: false, text, at: new Date(startedAt) })));
}

/** The ref the prompt gave an existing thread with this title (C1, C2 … follow similarity order). */
const refOf = (prompt: string, title: string) => [...prompt.matchAll(/\[(C\d+)\][^\n]*?"([^"]+)"/g)].find((m) => m[2] === title)?.[1] ?? '';

const entry = (over: Record<string, unknown>) => ({
  item: '', thread: '', kind: 'decision', project: 'Shop rewrite', title: 'Primary database', statement: '', state: 'agreed', change: 'new', changeNote: '',
  owner: '', dueDate: '', people: [], dependsOn: [], evidence: [], reason: '', reasonEvidence: [], ...over,
});

/** Host H runs two meetings: A with Uma (shared) and B alone (private). */
async function world() {
  const h = await user('h@test.dev', 'Hana');
  const u = await user('u@test.dev', 'Uma');
  const a = (await request(app).post('/api/meetings').set(h.auth).send({ title: 'Architecture' })).body.meeting.code as string;
  const b = (await request(app).post('/api/meetings').set(h.auth).send({ title: 'Private planning' })).body.meeting.code as string;
  await session(a, 'sA', '2026-03-02T10:00:00Z', [h.id, u.id], {
    decisions: [{ id: 'd1', statement: 'Use Postgres as the primary database', status: 'agreed', evidence: [2] }],
    actionItems: [{ id: 't1', task: 'Set up the Postgres cluster', owner: 'Uma', ownerUserId: u.id, deadline: null, dueDate: '2026-03-20', status: 'open', evidence: [3] }],
  }, [['Hana', 'Which database?'], ['Hana', "Let's go with Postgres for the shop."], ['Uma', "I'll set up the cluster by March 20."]]);
  await session(b, 'sB', '2026-05-04T10:00:00Z', [h.id], {
    decisions: [{ id: 'd9', statement: 'Move the shop to MongoDB', status: 'agreed', evidence: [1] }],
  }, [['Hana', 'We are moving the shop from Postgres to MongoDB because of the catalogue model.']]);
  return { h, u, a, b };
}

describe('organisational memory', () => {
  it('builds versioned threads with evidence, and each viewer sees only what their meetings support', async () => {
    const { h, u } = await world();
    answers.push({
      entries: [
        entry({ item: 'D1', statement: 'The shop uses Postgres as its primary database.', evidence: [2] }),
        entry({ item: 'T1', kind: 'commitment', title: 'Postgres cluster setup', statement: 'Uma sets up the Postgres cluster.', state: 'open', owner: 'Uma', dueDate: '2026-03-20', evidence: [3] }),
      ],
    });
    expect((await consolidateSession('sA', fakeAi)).versions).toBe(2);
    // B links to A's thread (offered because the host can see A) and records the change.
    answers.push((p: string) => ({ entries: [entry({ item: 'D1', thread: refOf(p, 'Primary database'), statement: 'The shop moves to MongoDB.', change: 'changed', changeNote: 'Moving from Postgres to MongoDB for the catalogue model', evidence: [1] })] }));
    await consolidateSession('sB', fakeAi);
    expect(prompts[1]).toContain('Primary database');

    const host = await visibleThreads(await accessScope(h.id), {}, new Date('2026-05-10'));
    const db1 = host.find((t) => t.title === 'Primary database')!;
    expect(db1.history.map((v) => v.statement)).toEqual(['The shop uses Postgres as its primary database.', 'The shop moves to MongoDB.']);
    expect(db1.current).toMatchObject({ change: 'changed', changeNote: expect.stringContaining('MongoDB') });
    expect(db1.history[0]!.source.evidence[0]).toMatchObject({ seq: 2, speaker: 'Hana', quote: "Let's go with Postgres for the shop." });
    expect(db1.flags.changed).toBe(true);
    // The commitment is overdue on May 10 and belongs to the project.
    expect(host.find((t) => t.kind === 'commitment')!.flags.overdue).toBe(true);

    // Uma was never in B: she sees Postgres as current and no trace of the change.
    const uma = await visibleThreads(await accessScope(u.id), {}, new Date('2026-05-10'));
    const db2 = uma.find((t) => t.title === 'Primary database')!;
    expect(db2.history).toHaveLength(1);
    expect(db2.current).toMatchObject({ statement: 'The shop uses Postgres as its primary database.', change: 'new', changeNote: '' });
    expect(JSON.stringify(uma)).not.toContain('MongoDB');
  });

  it('is idempotent per session and keeps statements from the source meeting only', async () => {
    await world();
    const one = { entries: [entry({ item: 'D1', statement: 'Postgres it is.', evidence: [2, 99] })] };
    answers.push(one, one);
    await consolidateSession('sA', fakeAi);
    await consolidateSession('sA', fakeAi);
    const rows = await KnowledgeModel.find({}).lean();
    expect(rows).toHaveLength(1);
    // Line 99 does not exist: evidence is only real transcript lines.
    expect(rows[0]!.source.evidence.map((e) => e.seq)).toEqual([2]);
  });

  it('flags conflicts, possibly outdated knowledge, and takes people\'s marks', async () => {
    const { h, u } = await world();
    answers.push({ entries: [entry({ item: 'D1', statement: 'Postgres is the primary database.', evidence: [2] })] });
    await consolidateSession('sA', fakeAi);
    // Default review period for decisions is 180 days.
    const later = new Date('2026-10-01');
    let [t] = await visibleThreads(await accessScope(u.id), {}, later);
    expect(t!.flags.stale).toBe(true);
    t = (await markThread(u.id, t!.threadId, 'still_valid', later))!;
    expect(t.flags.stale).toBe(false);
    expect(t.current).toMatchObject({ origin: 'person', change: 'confirmed' });
    // The mark reaches the same audience (the host sees it too).
    const [ht] = await visibleThreads(await accessScope(h.id), {}, later);
    expect(ht!.history).toHaveLength(2);

    answers.push((p: string) => ({ entries: [entry({ item: 'D1', thread: refOf(p, 'Primary database'), statement: 'We plan the reporting service on MySQL.', change: 'conflicts', changeNote: 'Plans MySQL as if nothing changed', evidence: [1] })] }));
    await consolidateSession('sB', fakeAi);
    const [c] = await visibleThreads(await accessScope(h.id), {}, later);
    expect(c!.flags.conflict).toBe(true);
  });

  it('answers with citations to the meeting and transcript line', async () => {
    const { u } = await world();
    answers.push({ entries: [entry({ item: 'D1', statement: 'The shop uses Postgres as its primary database.', evidence: [2] })] });
    await consolidateSession('sA', fakeAi);
    answers.push({ found: true, answer: 'You agreed on Postgres [K1].', citations: ['K1'] });
    const r = await request(app).post('/api/memory/ask').set(u.auth).send({ question: 'Which database does the shop use?' });
    expect(r.body).toMatchObject({ found: true, answer: 'You agreed on Postgres [K1].' });
    expect(r.body.sources[0]).toMatchObject({ ref: 'K1', meetingTitle: 'Session sA', line: 2, speaker: 'Hana', thread: { title: 'Primary database' } });
    // A claimed answer with no valid citation is withheld.
    answers.push({ found: true, answer: 'It is Oracle.', citations: ['K7'] });
    const bad = await request(app).post('/api/memory/ask').set(u.auth).send({ question: 'Which database engine is the shop on?' });
    expect(bad.body.found).toBe(false);
    expect(bad.body.answer).not.toContain('Oracle');
  });

  it('lists projects, people and items needing attention; marks need access', async () => {
    const { u, h } = await world();
    answers.push({
      entries: [
        entry({ item: 'D1', statement: 'Postgres.', evidence: [2] }),
        entry({ item: 'T1', kind: 'commitment', title: 'Postgres cluster setup', statement: 'Uma sets up the cluster.', state: 'open', owner: 'Uma', dueDate: '2026-03-20', evidence: [3] }),
      ],
    });
    await consolidateSession('sA', fakeAi);
    const r = await request(app).get('/api/memory/knowledge?view=attention').set(u.auth);
    expect(r.body.projects[0]).toMatchObject({ project: 'Shop rewrite', threads: 2 });
    expect(r.body.people[0]).toMatchObject({ name: 'Uma', open: 1, overdue: 1 });
    expect(r.body.threads.map((t: { title: string }) => t.title)).toContain('Postgres cluster setup');
    const mine = await request(app).get('/api/memory/knowledge?mine=1').set(u.auth);
    expect(mine.body.threads.map((t: { kind: string }) => t.kind)).toEqual(['commitment']);
    // Pages: same order, the overview always covers everything
    const all = (await request(app).get('/api/memory/knowledge').set(u.auth)).body;
    const p1 = (await request(app).get('/api/memory/knowledge?limit=1').set(u.auth)).body;
    const p2 = (await request(app).get('/api/memory/knowledge?limit=1&offset=1').set(u.auth)).body;
    expect([...p1.threads, ...p2.threads].map((t: { threadId: string }) => t.threadId)).toEqual(all.threads.map((t: { threadId: string }) => t.threadId));
    expect([p1.total, p2.total, p2.offset, p2.projects]).toEqual([all.total, all.total, 1, all.projects]);
    expect((await request(app).get('/api/memory/knowledge?limit=501').set(u.auth)).status).toBe(400);
    // Ticking the task off in the notes updates the memory.
    await request(app).patch('/api/memory/tasks/sA/t1').set(u.auth).send({ status: 'done' });
    await new Promise((x) => setTimeout(x, 300));
    const after = await request(app).get('/api/memory/knowledge?kind=commitment').set(h.auth);
    expect(after.body.threads[0].current.state).toBe('done');
    // A stranger can't mark it.
    const x = await user('x@test.dev', 'Xavi');
    const id = after.body.threads[0].threadId;
    expect((await request(app).post(`/api/memory/knowledge/${id}/mark`).set(x.auth).send({ mark: 'outdated' })).status).toBe(404);
  });

  it('live rooms: only what everyone present may see, nothing past with guests unless the host shares the history', async () => {
    const { h, u, a, b } = await world();
    const c = (await request(app).post('/api/meetings').set(h.auth).send({ title: 'Weekly' })).body.meeting.code as string;
    expect((await liveScope(c, 'now', [h.id], false)).sessionIds.sort()).toEqual(['sA', 'sB']);
    expect((await liveScope(c, 'now', [h.id, u.id], false)).sessionIds).toEqual(['sA']);
    expect((await liveScope(c, 'now', [h.id], true)).sessionIds).toEqual([]);
    // The meeting's own earlier sessions reach guests only when the host explicitly shares them.
    expect((await liveScope(b, 'now', [u.id], true)).sessionIds).toEqual([]);
    expect((await liveScope(b, 'now', [u.id], true)).withheld).toBe(1);
    await request(app).patch(`/api/meetings/${b}`).set(h.auth).send({ settings: { shareHistoryInRoom: true } });
    expect((await liveScope(b, 'now', [u.id], true)).sessionIds).toEqual(['sB']);
    void a;

    answers.push({ entries: [entry({ item: 'D1', statement: 'Postgres is the primary database.', evidence: [2] })] });
    await consolidateSession('sA', fakeAi);
    const raw = JSON.stringify({ meetingCode: c, sessionId: 'now', userIds: [h.id, u.id], guests: false, query: 'database for the shop' });
    const r = await request(app).post('/api/internal/memory/context').set('content-type', 'application/json').set('x-aumeet-signature', signInternal(raw)).send(raw);
    expect(r.body.threads[0]).toMatchObject({ title: 'Primary database', state: 'agreed' });
    const withGuest = JSON.stringify({ meetingCode: c, sessionId: 'now', userIds: [h.id], guests: true, query: 'database for the shop' });
    const g = await request(app).post('/api/internal/memory/context').set('content-type', 'application/json').set('x-aumeet-signature', signInternal(withGuest)).send(withGuest);
    expect(g.body.threads).toEqual([]);
  });
});

describe('why knowledge changed', () => {
  it('keeps a reason only with the transcript lines it rests on – an unsupported reason is dropped', async () => {
    const { h } = await world();
    answers.push({ entries: [entry({ item: 'D1', statement: 'The shop uses Postgres.', evidence: [2], reason: 'Orders are relational', reasonEvidence: [] })] });
    await consolidateSession('sA', fakeAi);
    answers.push((p: string) => ({
      entries: [entry({ item: 'D1', thread: refOf(p, 'Primary database'), statement: 'The shop moves to MongoDB.', change: 'changed', changeNote: 'Postgres to MongoDB', evidence: [1], reason: 'The catalogue model fits documents', reasonEvidence: [1, 99] })],
    }));
    await consolidateSession('sB', fakeAi);
    const t = (await visibleThreads(await accessScope(h.id), {}, new Date('2026-05-10'))).find((x) => x.title === 'Primary database')!;
    // no line given for it: not kept – a reason nobody can point to is not stored
    expect(t.history[0]).toMatchObject({ reason: '', reasonEvidence: [] });
    // only the line that exists is kept, with speaker and quote
    expect(t.current.reason).toBe('The catalogue model fits documents');
    expect(t.current.reasonEvidence).toEqual([expect.objectContaining({ seq: 1, speaker: 'Hana', quote: 'We are moving the shop from Postgres to MongoDB because of the catalogue model.' })]);
  });

  it('a model answer without the reason fields still consolidates – recorded as no reason given', async () => {
    const { h } = await world();
    const { reason: _r, reasonEvidence: _e, ...old } = entry({ item: 'D1', statement: 'The shop uses Postgres.', evidence: [2] });
    answers.push({ entries: [old] });
    expect((await consolidateSession('sA', fakeAi)).versions).toBe(1);
    const [t] = await visibleThreads(await accessScope(h.id), {}, new Date('2026-05-10'));
    expect(t!.current).toMatchObject({ reason: '', reasonEvidence: [] });
  });

  it('tells the answering model the reason, or that none was given – and nothing for knowledge stored before reasons existed', async () => {
    const { h } = await world();
    answers.push({ entries: [entry({ item: 'D1', statement: 'The shop uses Postgres.', evidence: [2] })] });
    await consolidateSession('sA', fakeAi);
    answers.push((p: string) => ({ entries: [entry({ item: 'D1', thread: refOf(p, 'Primary database'), statement: 'The shop moves to MongoDB.', change: 'changed', evidence: [1], reason: 'The catalogue model fits documents', reasonEvidence: [1] })] }));
    await consolidateSession('sB', fakeAi);
    let [t] = await visibleThreads(await accessScope(h.id), {}, new Date('2026-05-10'));
    expect(renderThreads([t!])).toContain('why: The catalogue model fits documents (Hana: "We are moving the shop');
    expect(renderThreads([t!])).toMatch(/Postgres[^\n]*\(no reason given\)/);

    // versions written before reasons were recorded: unknown, not "no reason given"
    await KnowledgeModel.updateMany({}, { $unset: { reason: 1, reasonEvidence: 1 } });
    [t] = await visibleThreads(await accessScope(h.id), {}, new Date('2026-05-10'));
    expect(renderThreads([t!])).not.toMatch(/why:|no reason given/);
  });
});

describe('execution memory: Jira links', () => {
  it('records the Jira issue of a task and of an issue created in the meeting, from the notes – never from the model', async () => {
    const { h } = await world();
    await db().collection('meeting_insights').updateOne({ sessionId: 'sA' }, {
      $set: { 'insights.actionItems.0.external': { provider: 'jira', id: '10042', key: 'SHOP-42', url: 'https://x.atlassian.net/browse/SHOP-42' } },
      $push: { jiraIssues: { key: 'SHOP-43', url: 'https://x.atlassian.net/browse/SHOP-43', summary: 'Cluster backups fail', type: 'bug', draftId: 'd1', createdAt: '2026-03-02T10:20:00Z' } } as never,
    });
    answers.push((p: string) => {
      // the model is shown both links
      expect(p).toContain('SHOP-42');
      expect(p).toMatch(/J1 [^\n]*SHOP-43[^\n]*Cluster backups fail/);
      return {
        entries: [
          entry({ item: 'T1', kind: 'commitment', title: 'Postgres cluster setup', statement: 'Uma sets up the Postgres cluster (SHOP-42).', state: 'open', evidence: [3] }),
          entry({ item: 'J1', kind: 'issue', title: 'Cluster backups', statement: 'Bug SHOP-43 filed: cluster backups fail.', state: 'open' }),
          // a key the notes don't have stays text: no link is invented
          entry({ item: '', kind: 'issue', title: 'Monitoring', statement: 'Someone mentioned SHOP-99.', state: 'open' }),
        ],
      };
    });
    await consolidateSession('sA', fakeAi);
    const ts = await visibleThreads(await accessScope(h.id), {}, new Date('2026-03-10'));
    expect(ts.find((t) => t.title === 'Postgres cluster setup')!.current.issue).toEqual({ provider: 'jira', key: 'SHOP-42', url: 'https://x.atlassian.net/browse/SHOP-42' });
    expect(ts.find((t) => t.title === 'Cluster backups')!.current.issue).toMatchObject({ key: 'SHOP-43' });
    expect(ts.find((t) => t.title === 'Monitoring')!.current.issue).toBeNull();
    expect(renderThreads(ts)).toContain('Jira SHOP-42');
  });
});

describe('corrections and hiding', () => {
  /** sA: Postgres (shared with Uma); sB: MongoDB (Hana alone), linked to the same thread. */
  async function linked() {
    const w = await world();
    answers.push({ entries: [entry({ item: 'D1', statement: 'The shop uses Postgres.', evidence: [2] })] });
    await consolidateSession('sA', fakeAi);
    answers.push((p: string) => ({ entries: [entry({ item: 'D1', thread: refOf(p, 'Primary database'), statement: 'The shop moves to MongoDB.', change: 'changed', evidence: [1] })] }));
    await consolidateSession('sB', fakeAi);
    const [t] = await visibleThreads(await accessScope(w.h.id), {}, new Date('2026-05-10'));
    return { ...w, threadId: t!.threadId };
  }

  it('a correction replaces what is valid, keeps the original in history, and says who corrected it', async () => {
    const { h, u, threadId } = await linked();
    const bad = await request(app).post(`/api/memory/knowledge/${threadId}/mark`).set(u.auth).send({ mark: 'correct', statement: '  ' });
    expect(bad.status).toBe(400);
    const r = await request(app).post(`/api/memory/knowledge/${threadId}/mark`).set(u.auth).send({ mark: 'correct', statement: 'The shop uses Postgres 16 with read replicas.', note: 'the version was missing' });
    expect(r.status).toBe(200);
    expect(r.body.thread.current).toMatchObject({ statement: 'The shop uses Postgres 16 with read replicas.', change: 'changed', origin: 'person' });
    expect(r.body.thread.current.changeNote).toMatch(/Corrected by Uma.*the version was missing/);
    expect(r.body.thread.history.map((v: { statement: string }) => v.statement)).toContain('The shop uses Postgres.');
    // Hana saw a newer version (MongoDB, from B): Uma's correction of the Postgres version does not override it
    const hana = (await visibleThreads(await accessScope(h.id), {}, new Date('2026-05-10')))[0]!;
    expect(hana.current.statement).toBe('The shop moves to MongoDB.');
    // a thread Uma cannot see cannot be corrected
    const none = await request(app).post('/api/memory/knowledge/nope/mark').set(u.auth).send({ mark: 'correct', statement: 'x' });
    expect(none.status).toBe(404);
  });

  it('only the meeting host hides a version; hidden is gone everywhere, logged, and can be restored', async () => {
    const { h, u, threadId } = await linked();
    const mongoVersion = (await KnowledgeModel.findOne({ 'source.sessionId': 'sB' }).lean())!;
    const pgVersion = (await KnowledgeModel.findOne({ 'source.sessionId': 'sA' }).lean())!;
    // the page offers hiding only where the viewer hosts the meeting
    const asHost = await request(app).get(`/api/memory/knowledge/${threadId}`).set(h.auth);
    expect(asHost.body.thread.history.map((v: { canHide: boolean }) => v.canHide)).toEqual([true, true]);
    const asUma = await request(app).get(`/api/memory/knowledge/${threadId}`).set(u.auth);
    expect(asUma.body.thread.history.map((v: { canHide: boolean }) => v.canHide)).toEqual([false]);
    // Uma may see sA but is not its host
    expect((await request(app).post(`/api/memory/knowledge/versions/${pgVersion._id}/hide`).set(u.auth).send({ reason: 'wrong' })).status).toBe(403);
    // Uma cannot see sB at all
    expect((await request(app).post(`/api/memory/knowledge/versions/${mongoVersion._id}/hide`).set(u.auth).send({})).status).toBe(404);

    const r = await request(app).post(`/api/memory/knowledge/versions/${mongoVersion._id}/hide`).set(h.auth).send({ reason: 'Misheard: this was a proposal' });
    expect(r.status).toBe(200);
    const [t] = await visibleThreads(await accessScope(h.id), {}, new Date('2026-05-10'));
    expect(t!.threadId).toBe(threadId);
    expect(t!.history.map((v) => v.statement)).toEqual(['The shop uses Postgres.']);
    // not found by search either
    const { relatedThreads } = await import('../src/memory/knowledge.js');
    expect((await relatedThreads(fakeAi, await accessScope(h.id), 'MongoDB', 5, new Date('2026-05-10'))).flatMap((x) => x.history.map((v) => v.statement))).not.toContain('The shop moves to MongoDB.');

    const hidden = await request(app).get('/api/memory/knowledge/hidden').set(h.auth);
    expect(hidden.body.versions).toEqual([expect.objectContaining({ id: String(mongoVersion._id), statement: 'The shop moves to MongoDB.', hiddenReason: 'Misheard: this was a proposal' })]);
    expect((await request(app).get('/api/memory/knowledge/hidden').set(u.auth)).body.versions).toEqual([]);
    await expect.poll(() => db().collection('audit_events').countDocuments({ action: 'memory.version_hidden', target: String(mongoVersion._id) })).toBe(1);

    expect((await request(app).post(`/api/memory/knowledge/versions/${mongoVersion._id}/restore`).set(h.auth)).status).toBe(200);
    const [back] = await visibleThreads(await accessScope(h.id), {}, new Date('2026-05-10'));
    expect(back!.current.statement).toBe('The shop moves to MongoDB.');
  });

  it('reprocessing a meeting keeps its threads, what was hidden, and corrections', async () => {
    const { h, u, threadId } = await linked();
    const pg = (await KnowledgeModel.findOne({ 'source.sessionId': 'sA' }).lean())!;
    // a second, separate item of sA that the host hides
    answers.push({ entries: [entry({ item: 'D1', statement: 'The shop uses Postgres.', evidence: [2] }), entry({ item: 'T1', kind: 'commitment', title: 'Cluster setup', statement: 'Uma sets up the cluster.', state: 'open', evidence: [3] })] });
    await consolidateSession('sA', fakeAi);
    const setup = (await KnowledgeModel.findOne({ title: 'Cluster setup' }).lean())!;
    await request(app).post(`/api/memory/knowledge/versions/${setup._id}/hide`).set(h.auth).send({ reason: 'not ours' });
    await request(app).post(`/api/memory/knowledge/${setup.threadId}/mark`).set(h.auth).send({ mark: 'still_valid' });
    const fix = await request(app).post(`/api/memory/knowledge/${threadId}/mark`).set(u.auth).send({ mark: 'correct', statement: 'The shop uses Postgres 16.' });
    expect(fix.status).toBe(200);

    // the notes are edited → the session is consolidated again (same result from the model)
    answers.push({ entries: [entry({ item: 'D1', statement: 'The shop uses Postgres.', evidence: [2] }), entry({ item: 'T1', kind: 'commitment', title: 'Cluster setup', statement: 'Uma sets up the cluster.', state: 'open', evidence: [3] })] });
    await consolidateSession('sA', fakeAi);
    const [again] = await KnowledgeModel.find({ 'source.sessionId': 'sA', origin: 'meeting', title: 'Primary database' }).lean();
    expect(again!.threadId).toBe(pg.threadId);
    expect((await KnowledgeModel.findOne({ 'source.sessionId': 'sA', origin: 'meeting', title: 'Cluster setup' }).lean())!).toMatchObject({ threadId: setup.threadId, hidden: expect.objectContaining({ reason: 'not ours' }) });
    const uma = (await visibleThreads(await accessScope(u.id), {}, new Date('2026-05-10'))).find((t) => t.threadId === threadId)!;
    expect(uma.current.statement).toBe('The shop uses Postgres 16.');
  });
});

describe('how certain knowledge is', () => {
  it('records whether it was said outright, tentatively or only implied – and says so to answers and the live agent', async () => {
    const { h, u } = await world();
    answers.push({
      entries: [
        entry({ item: 'D1', statement: 'The shop uses Postgres.', evidence: [2], certainty: 'explicit' }),
        entry({ item: '', title: 'Cluster deadline', kind: 'commitment', statement: 'The cluster is ready by March 20.', state: 'open', evidence: [3], certainty: 'implied' }),
        entry({ item: '', title: 'Read replicas', statement: 'Maybe add read replicas later.', state: 'proposed', certainty: 'tentative' }),
        entry({ item: '', title: 'Hosting', statement: 'Hosted in the EU.' }), // the model left it out: unknown
      ],
    });
    await consolidateSession('sA', fakeAi);
    const ts = await visibleThreads(await accessScope(h.id), {}, new Date('2026-03-10'));
    const by = (title: string) => ts.find((t) => t.title === title)!;
    expect(by('Primary database').current.certainty).toBe('explicit');
    expect(by('Cluster deadline').current.certainty).toBe('implied');
    expect(by('Hosting').current.certainty).toBeNull();
    const text = renderThreads(ts);
    expect(text).toMatch(/"Cluster deadline" – now \[open; implied, not said outright\]/);
    expect(text).toMatch(/"Read replicas" – now \[proposed; tentative\]/);
    expect(text).toMatch(/"Primary database" – now \[agreed\]/);

    const c = (await request(app).post('/api/meetings').set(h.auth).send({ title: 'Weekly' })).body.meeting.code as string;
    const raw = JSON.stringify({ meetingCode: c, sessionId: 'now', userIds: [h.id, u.id], guests: false, query: 'cluster deadline database replicas hosting' });
    const r = await request(app).post('/api/internal/memory/context').set('content-type', 'application/json').set('x-aumeet-signature', signInternal(raw)).send(raw);
    expect(r.body.threads.find((t: { title: string }) => t.title === 'Cluster deadline').certainty).toBe('implied');
  });
});
