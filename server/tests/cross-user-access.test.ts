import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { readFileSync } from 'node:fs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { z } from 'zod';
import { tokenFrom } from './session.js';

/*
 * Cross-user access, for EVERY API route: a signed-in stranger (Bob) calls each route with the ids of someone else's
 * data (Hana's meeting, session, notes items, Jira draft and attachment, document, recording, knowledge thread,
 * follow-up action, data source, integration). Bob even joins Hana's meeting by its link first – that must not give
 * him the session that happened before.
 *
 * Hana's private data all carries one marker. The test fails if the marker appears in ANY response, or if any of
 * Hana's data changed. Routes are read from the source files, so a new route is covered automatically.
 */

vi.mock('../src/services/livekit.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/livekit.js')>()),
  setRoomSettings: vi.fn(async () => {}),
  ensureAgent: vi.fn(async () => 'present'),
  dispatchAgent: vi.fn(async () => true),
  notifyRoom: vi.fn(async () => {}),
  closeRoom: vi.fn(async () => {}),
  muteParticipant: vi.fn(async () => 1),
  removeParticipant: vi.fn(async () => {}),
  listParticipants: vi.fn(async () => []),
  removeAgents: vi.fn(async () => 0),
  roomPresence: vi.fn(async () => []),
}));
const MARK = 'ZQX-PRIVATE-7731';
const fakeAi = {
  async structured<T>(schema: z.ZodType<T>) {
    return schema.parse({ found: false, answer: '', citations: [], meetings: [] });
  },
  async embed(texts: string[]) {
    return texts.map(() => new Array(8).fill(0.1));
  },
};
vi.mock('../src/ai/gemini.js', async (orig) => ({ ...(await orig<typeof import('../src/ai/gemini.js')>()), getAi: () => fakeAi, aiConfigured: () => true }));

const { createApp } = await import('../src/app.js');
const app = createApp();
let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('http://127.0.0.1')) return (await vi.importActual<typeof globalThis>('node:module'), globalThis.fetch)(input, init);
    return new Response('{"errorMessages":["blocked in test"]}', { status: 500 });
  });
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await mongoose.disconnect();
  await mongo.stop();
});
const db = () => mongoose.connection.db!;

async function user(email: string, name: string) {
  const res = await request(app).post('/api/auth/register').send({ email, name, password: 'password123' });
  return { id: res.body.user.id as string, auth: { Authorization: `Bearer ${tokenFrom(res)}` } };
}

/** Every route in the API, from the source (method, full path). */
function routes(): Array<{ method: 'get' | 'post' | 'patch' | 'put' | 'delete'; path: string }> {
  const mounts: Record<string, string> = {
    'auth.ts': '/api/auth', 'meetings.ts': '/api/meetings', 'memory.ts': '/api/memory', 'ai.ts': '/api/ai',
    'analytics.ts': '/api/analytics', 'integrations.ts': '/api/integrations', 'agents.ts': '/api/agents',
  };
  const out: Array<{ method: 'get' | 'post' | 'patch' | 'put' | 'delete'; path: string }> = [];
  for (const [file, prefix] of Object.entries(mounts)) {
    const src = readFileSync(new URL(`../src/routes/${file}`, import.meta.url), 'utf8');
    for (const m of src.matchAll(/router\.(get|post|patch|put|delete)\(\s*'([^']+)'/g)) out.push({ method: m[1] as never, path: `${prefix}${m[2] === '/' ? '' : m[2]}` });
  }
  return out;
}

describe('a signed-in stranger and someone else\'s data', () => {
  it('no route returns or changes another user\'s private data when given its ids', async () => {
    const hana = await user('hana@test.dev', 'Hana');
    const bob = await user('bob@test.dev', 'Bob');
    const code = (await request(app).post('/api/meetings').set(hana.auth).send({ title: 'Board meeting' })).body.meeting.code as string;
    await request(app).post('/api/meetings').set(bob.auth).send({ title: "Bob's own" });
    const past = new Date(Date.now() - 3 * 86_400_000);
    const ids = { draft: new mongoose.Types.ObjectId(), rec: new mongoose.Types.ObjectId(), doc: new mongoose.Types.ObjectId(), action: new mongoose.Types.ObjectId(), corr: new mongoose.Types.ObjectId(), run: new mongoose.Types.ObjectId() };
    await db().collection('meeting_insights').insertOne({
      sessionId: 'sA', meetingCode: code, title: 'Board meeting', startedAt: past, endedAt: past, updatedAt: past, participantUserIds: [hana.id],
      insights: {
        summary: `Summary ${MARK}`, decisions: [{ id: 'd1', statement: `Decision ${MARK}`, status: 'agreed', evidence: [1] }],
        actionItems: [{ id: 't1', task: `Task ${MARK}`, owner: 'Hana', ownerUserId: hana.id, status: 'open', evidence: [1] }],
      },
      recap: { headline: `Recap ${MARK}`, overview: MARK },
    });
    await db().collection('transcripts').insertOne({ meetingCode: code, sessionId: 'sA', seq: 1, speakerName: 'Hana', userId: hana.id, isAgent: false, text: `Line ${MARK}`, at: past });
    await db().collection('memory_chunks').insertOne({ meetingCode: code, sessionId: 'sA', title: 'Board meeting', kind: 'recap', ref: 'recap', text: `Chunk ${MARK}`, embedding: new Array(8).fill(0.1), startedAt: past });
    await db().collection('knowledge').insertOne({
      threadId: 'k1', kind: 'decision', project: 'Board', title: `Thread ${MARK}`, statement: `Knowledge ${MARK}`, state: 'agreed', change: 'new', origin: 'meeting',
      validFrom: past, source: { sessionId: 'sA', meetingCode: code, meetingTitle: 'Board meeting', date: past, evidence: [] }, embedding: new Array(8).fill(0.1),
    });
    await db().collection('issue_drafts').insertOne({
      _id: ids.draft, meetingCode: code, sessionId: 'sA', hostId: hana.id, requestedBy: { identity: `user:${hana.id}`, name: 'Hana', userId: hana.id }, type: 'bug', status: 'ready', mode: 'create',
      fields: { summary: `Draft ${MARK}` }, missing: [], evidence: { decision: 'collected', attachments: [{ id: 'att1', kind: 'file', name: 'secret.txt', mime: 'text/plain', size: 16, status: 'ready' }] }, createdAt: past, updatedAt: past,
    });
    await db().collection('issue_attachments').insertOne({ _id: 'att1' as never, draftId: String(ids.draft), meetingCode: code, name: 'secret.txt', mime: 'text/plain', size: 16, data: Buffer.from(MARK) });
    await db().collection('meeting_documents').insertOne({ _id: ids.doc, meetingCode: code, filename: 'plan.pdf', text: `Doc ${MARK}`, sizeBytes: 10, createdAt: past });
    await db().collection('recordings').insertOne({ _id: ids.rec, meetingCode: code, sessionId: 'sA', status: 'complete', key: `rec/${MARK}.mp4`, startedAt: past, endedAt: past });
    await db().collection('follow_actions').insertOne({ _id: ids.action, hostId: hana.id, meetingCode: code, sessionId: 'sA', kind: 'email', status: 'proposed', title: `Action ${MARK}`, body: MARK, createdAt: past });
    await db().collection('ai_corrections').insertOne({ _id: ids.corr, hostId: hana.id, meetingCode: code, excerpt: MARK, createdAt: past });
    await db().collection('agent_runs').insertOne({
      _id: ids.run, ownerId: hana.id, goal: `Goal ${MARK}`, status: 'waiting_approval', plan: { summary: MARK, cannotDo: '' }, evidence: [{ ref: 'E1', kind: 'task', label: MARK, excerpt: MARK }],
      steps: [{ id: 's1', agent: 'project_manager', title: MARK, instruction: MARK, status: 'waiting_approval', toolCalls: [], result: '', citations: [], unsupported: false,
        approval: { tool: 'create_issue', status: 'pending', input: { provider: 'jira', title: MARK }, preview: [MARK], fingerprint: 'a'.repeat(32), requestedAt: past } }],
      createdAt: past, updatedAt: past,
    });
    await db().collection('integrations').insertOne({ userId: hana.id, provider: 'jira', status: 'connected', account: `${MARK}@acme.dev`, enabled: true, config: { site: 'acme.atlassian.net', projectKey: 'SHOP' } });

    const snapshot = async () => {
      const strip = (d: Record<string, unknown> | null) => {
        if (!d) return d;
        const { updatedAt: _u, cacheStamp: _c, participants: _p, lastJoinedAt: _l, ...rest } = d;
        return JSON.stringify(rest);
      };
      return {
        meeting: strip(await db().collection('meetings').findOne({ code }, { projection: { participants: 0, updatedAt: 0, status: 0, startedAt: 0 } })),
        session: strip(await db().collection('meeting_insights').findOne({ sessionId: 'sA' })),
        draft: strip(await db().collection('issue_drafts').findOne({ _id: ids.draft })),
        knowledge: await db().collection('knowledge').countDocuments({}),
        transcripts: await db().collection('transcripts').countDocuments({ sessionId: 'sA' }),
        docs: await db().collection('meeting_documents').countDocuments({ meetingCode: code }),
        recordings: await db().collection('recordings').countDocuments({ meetingCode: code }),
        action: strip(await db().collection('follow_actions').findOne({ _id: ids.action })),
        integration: strip(await db().collection('integrations').findOne({ userId: hana.id })),
        hana: await db().collection('users').countDocuments({ email: 'hana@test.dev' }),
        run: strip(await db().collection('agent_runs').findOne({ _id: ids.run })),
      };
    };
    const before = await snapshot();

    // Bob opens the meeting link and joins now – days after session sA.
    await request(app).post(`/api/meetings/${code}/join`).set(bob.auth).send({});

    const params: Record<string, string> = {
      code, sessionId: 'sA', itemId: 't1', kind: 'tasks', taskId: 't1', actionId: String(ids.action), requestId: 'r1', identity: `user:${hana.id}`,
      docId: String(ids.doc), aid: 'att1', threadId: 'k1', provider: 'jira', stepId: 's1',
    };
    const idFor = (path: string) =>
      path.includes('/issues/') ? String(ids.draft) : path.includes('/recordings/') ? String(ids.rec) : path.includes('/corrections/') ? String(ids.corr) : path.startsWith('/api/agents/') ? String(ids.run) : String(ids.action);
    const leaks: string[] = [];
    const tried: string[] = [];
    for (const r of routes()) {
      // Bob deleting his own account would end the test, not test anything about Hana's data.
      if (r.path === '/api/auth/me' && r.method === 'delete') continue;
      const url = r.path.replace(/:(\w+)/g, (_m, p: string) => encodeURIComponent(p === 'id' ? idFor(r.path) : params[p] ?? 'x'));
      for (const itemId of r.path.includes(':itemId') ? ['t1', 'd1'] : [null]) {
        const u = itemId ? url.replace('/t1', `/${itemId}`) : url;
        // A fresh session each time: some routes (logout, logout everywhere, password) end Bob's sessions.
        const login = await request(app).post('/api/auth/login').send({ email: 'bob@test.dev', password: 'password123' });
        const res = await request(app)[r.method](u).set({ Authorization: `Bearer ${tokenFrom(login)}` }).send({ status: 'done', title: 'x', name: 'x', question: 'What did the board decide?', previewHash: 'x', decision: 'approve', fingerprint: 'a'.repeat(32) });
        tried.push(`${r.method.toUpperCase()} ${u} → ${res.status}`);
        const body = `${res.text ?? ''}${JSON.stringify(res.headers)}`;
        if (body.includes(MARK)) leaks.push(`${r.method.toUpperCase()} ${r.path} → ${res.status}: ${body.slice(body.indexOf(MARK) - 80, body.indexOf(MARK) + 20)}`);
      }
    }
    expect(tried.length).toBeGreaterThan(60);
    console.log(`${tried.length} requests: ${Object.entries(tried.reduce<Record<string, number>>((a, t) => ((a[t.split('→ ')[1]!] = (a[t.split('→ ')[1]!] ?? 0) + 1), a), {})).map(([k, v]) => `${k}×${v}`).join(' ')}`);
    // Control: the owner does see her data through the same routes (so "no leak" is not "nothing there").
    const own = [
      `/api/meetings/${code}/insights`, `/api/meetings/${code}/insights/sA/transcript`, `/api/meetings/${code}/issues`,
      `/api/meetings/${code}/issues/${ids.draft}/attachments/att1`, `/api/memory/knowledge/k1`, `/api/agents/runs/${ids.run}`,
    ];
    for (const u of own) {
      const res = await request(app).get(u).set(hana.auth);
      expect(`${u} ${res.status}: ${res.text}${res.body instanceof Buffer ? res.body.toString() : ''}`).toContain(MARK);
    }
    expect(leaks).toEqual([]);
    expect(await snapshot()).toEqual(before);
  }, 120_000);
});
