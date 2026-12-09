import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { tokenFrom } from './session.js';
import { createApp } from '../src/app.js';
import { signInternal } from '../src/routes/internal.js';
import { encryptSecret } from '../src/services/secrets.js';
import { adfAddLinks, adfRemoveUrl, adfReplaceUrl, adfSetSection, adfToText, descriptionAdf } from "../src/integrations/jiraIssues.js";
import { checkEvidenceFile } from '../src/services/evidenceFiles.js';
import { draftHash } from '../src/services/draftHash.js';
import { ObjectId } from 'mongodb';

/** Ravi: a signed-in participant who asks for tickets (requester); in the room unless a test says otherwise. */
const RAVI = 'aaaaaaaaaaaaaaaaaaaaaaaa';
let present: Array<{ identity: string; kind: number; shared: boolean }> | null = [];

vi.mock('../src/services/livekit.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/livekit.js')>()),
  setRoomSettings: vi.fn(async () => {}),
  ensureAgent: vi.fn(async () => {}),
  notifyRoom: vi.fn(async () => {}),
  roomPresence: vi.fn(async () => present),
}));

const app = createApp();
let mongo: MongoMemoryServer;
type Handler = (url: string, init: RequestInit) => { status?: number; body?: unknown };
let routes: Array<[RegExp, Handler]> = [];
const calls: Array<{ url: string; method: string; body: unknown; headers: Record<string, string> }> = [];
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
  await mongoose.connection.syncIndexes();
  calls.length = 0;
  routes = [];
  present = [{ identity: `user:${RAVI}`, kind: 0, shared: false }];
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url.startsWith('http://127.0.0.1')) return realFetch(input, init);
    calls.push({ url, method: init.method ?? 'GET', body: init.body, headers: (init.headers ?? {}) as Record<string, string> });
    const r = routes.find(([re]) => re.test(url));
    if (!r) return new Response(JSON.stringify({ errorMessages: ['unexpected ' + url] }), { status: 500 });
    const out = r[1](url, init);
    return new Response(out.status === 204 || out.body === undefined ? null : JSON.stringify(out.body), { status: out.status ?? 200 });
  });
});
afterEach(() => vi.unstubAllGlobals());

const db = () => mongoose.connection.db!;

async function setup() {
  const res = await request(app).post('/api/auth/register').send({ email: 'h@test.dev', name: 'Hana', password: 'password123' });
  const host = { id: res.body.user.id as string, auth: { Authorization: `Bearer ${tokenFrom(res)}` } };
  const { code } = (await request(app).post('/api/meetings').set(host.auth).send({ title: 'Bug triage' })).body.meeting;
  await db().collection('integrations').insertOne({
    userId: host.id, provider: 'jira', status: 'connected', account: 'h@acme.dev', enabled: true,
    config: { site: 'acme.atlassian.net', projectKey: 'SHOP' }, secret: encryptSecret({ site: 'acme.atlassian.net', email: 'h@acme.dev', token: 'tok-123456' }),
  });
  await db().collection('meeting_insights').insertOne({ sessionId: 's1', meetingCode: code, startedAt: new Date(), participantUserIds: [host.id], insights: {} });
  const ins = await db().collection('issue_drafts').insertOne({
    meetingCode: code, sessionId: 's1', hostId: host.id, requestedBy: { identity: `user:${RAVI}`, name: 'Ravi', userId: RAVI }, type: 'bug', status: 'ready',
    fields: {
      summary: 'Login button does nothing on staging', actual: 'Nothing happens; TypeError in login.js:42', expected: 'Go to the dashboard',
      stepsToReproduce: ['Open /login', 'Enter email and password', 'Click Log in'], environment: 'staging.acme-shop.com, Chrome', severity: 'major', priority: 'high', assignee: 'Ravi',
    },
    missing: [], evidence: { decision: 'collected', attachments: [] }, createdAt: new Date(), updatedAt: new Date(),
  });
  const draftId = String(ins.insertedId);
  await db().collection('issue_attachments').insertOne({ _id: 'att1' as never, draftId, meetingCode: code, name: 'screenshot.png', mime: 'image/png', size: 4, data: Buffer.from([1, 2, 3, 4]) });
  await db().collection('issue_drafts').updateOne({ _id: ins.insertedId }, { $push: { 'evidence.attachments': { id: 'att1', kind: 'screenshot', name: 'screenshot.png', mime: 'image/png', size: 4, status: 'ready' } } as never });
  return { host, code, draftId };
}

const jiraOk = (): Array<[RegExp, Handler]> => [
  [/createmeta\/SHOP\/issuetypes/, () => ({ body: { issueTypes: [{ name: 'Bug' }, { name: 'Story' }, { name: 'Task' }] } })],
  [/user\/search/, () => ({ body: [{ accountId: 'acc-ravi', displayName: 'Ravi' }] })],
  [/search\/jql/, () => ({ body: { issues: [] } })],
  [/\/rest\/api\/3\/issue$/, () => ({ status: 201, body: { id: '10001', key: 'SHOP-42' } })],
  [/issue\/SHOP-42\/attachments/, () => ({ body: [{ id: 'a1' }] })],
];

/** The fingerprint of the draft as it is now (what a preview read out now would carry). */
const hashOf = async (id: string) => draftHash((await db().collection('issue_drafts').findOne({ _id: new ObjectId(id) }))! as Record<string, unknown>);

/** Approvals in these tests approve the current preview unless they pass their own previewHash. */
const internal = async (path: string, body: unknown) => {
  const m = /^\/issues\/([a-f0-9]{24})\/(create|apply)$/.exec(path);
  if (m && body && typeof body === 'object' && !('previewHash' in body)) body = { ...(body as object), previewHash: await hashOf(m[1]!) };
  const raw = JSON.stringify(body);
  return request(app).post(`/api/internal${path}`).set('content-type', 'application/json').set('x-aumeet-signature', signInternal(raw)).send(raw);
};

describe('creating Jira issues from meeting drafts', () => {
  it('creates once with full fields and attachments, links it to the meeting, and is idempotent', async () => {
    const { draftId } = await setup();
    routes = jiraOk();
    const r = await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}`, name: 'Ravi' } });
    expect(r.status).toBe(200);
    expect(r.body.draft).toMatchObject({ status: 'created', jira: { key: 'SHOP-42', url: 'https://acme.atlassian.net/browse/SHOP-42' } });
    const create = calls.find((c) => /\/rest\/api\/3\/issue$/.test(c.url))!;
    const fields = JSON.parse(String(create.body)).fields;
    expect(fields).toMatchObject({ project: { key: 'SHOP' }, issuetype: { name: 'Bug' }, priority: { name: 'High' }, assignee: { accountId: 'acc-ravi' }, labels: ['aumeet', `aumeet-ref-${draftId}`] });
    expect(JSON.stringify(fields.description)).toContain('Steps to reproduce');
    const attach = calls.find((c) => /attachments/.test(c.url))!;
    expect(attach.headers['X-Atlassian-Token']).toBe('no-check');
    expect(attach.body).toBeInstanceOf(FormData);
    expect((await db().collection('meeting_insights').findOne({ sessionId: 's1' }))!['jiraIssues'][0]).toMatchObject({ key: 'SHOP-42' });
    // Approving again does not create a second issue.
    const again = await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` } });
    expect(again.body.draft.jira.key).toBe('SHOP-42');
    expect(calls.filter((c) => /\/rest\/api\/3\/issue$/.test(c.url))).toHaveLength(1);
  });

  it('only the requester or the host may approve, and the essentials must be there', async () => {
    const { draftId, host, code } = await setup();
    routes = jiraOk();
    expect((await internal(`/issues/${draftId}/create`, { approver: { identity: 'guest:someone-else' } })).status).toBe(403);
    await db().collection('issue_drafts').updateOne({}, { $set: { 'fields.summary': '' } });
    const r = await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` } });
    expect(r.status).toBe(422);
    expect(r.body.details.missing).toEqual(['summary']);
    // The host can approve from the panel.
    await db().collection('issue_drafts').updateOne({}, { $set: { 'fields.summary': 'Login button does nothing' } });
    const ok = await request(app).post(`/api/meetings/${code}/issues/${draftId}/create`).set(host.auth).send({ previewHash: await hashOf(draftId) });
    expect(ok.body.draft.jira.key).toBe('SHOP-42');
  });

  it('reports a likely duplicate instead of creating, until told to create anyway', async () => {
    const { draftId } = await setup();
    routes = [[/search\/jql/, () => ({ body: { issues: [{ key: 'SHOP-7', fields: { summary: 'Login button does nothing on staging environment' } }] } })], ...jiraOk()];
    const r = await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` } });
    expect(r.body.duplicates[0]).toMatchObject({ key: 'SHOP-7' });
    expect(r.body.draft.status).toBe('ready');
    const anyway = await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` }, allowDuplicate: true });
    expect(anyway.body.draft.jira.key).toBe('SHOP-42');
  });

  it('drops a field the project does not support and retries once', async () => {
    const { draftId } = await setup();
    let first = true;
    routes = [[/\/rest\/api\/3\/issue$/, () => (first ? ((first = false), { status: 400, body: { errors: { priority: 'Field cannot be set' } } }) : { status: 201, body: { id: '1', key: 'SHOP-43' } })], ...jiraOk()];
    const r = await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` } });
    expect(r.body.draft.jira.key).toBe('SHOP-43');
    const second = JSON.parse(String(calls.filter((c) => /\/rest\/api\/3\/issue$/.test(c.url))[1]!.body)).fields;
    expect(second.priority).toBeUndefined();
  });

  it('rejects unsigned or stale internal calls', async () => {
    const { draftId } = await setup();
    const raw = JSON.stringify({ approver: { identity: `user:${RAVI}` } });
    expect((await request(app).post(`/api/internal/issues/${draftId}/create`).set('content-type', 'application/json').send(raw)).status).toBe(401);
    const stale = signInternal(raw, Math.floor(Date.now() / 1000) - 3600);
    expect((await request(app).post(`/api/internal/issues/${draftId}/create`).set('content-type', 'application/json').set('x-aumeet-signature', stale).send(raw)).status).toBe(401);
  });

  it('lets participants attach a file and cancel; strangers see nothing', async () => {
    const { draftId, host, code } = await setup();
    const up = await request(app).post(`/api/meetings/${code}/issues/${draftId}/attachments`).set(host.auth).attach('file', Buffer.from('log line'), 'server.log');
    expect(up.status).toBe(201);
    const list = await request(app).get(`/api/meetings/${code}/issues`).set(host.auth);
    expect(list.body.drafts[0].evidence.attachments.map((a: { name: string }) => a.name)).toEqual(['screenshot.png', 'server.log']);
    const res = await request(app).post('/api/auth/register').send({ email: 'x@test.dev', name: 'X', password: 'password123' });
    const stranger = { Authorization: `Bearer ${tokenFrom(res)}` };
    expect((await request(app).get(`/api/meetings/${code}/issues/${draftId}/attachments/att1`).set(stranger)).status).toBe(403);
    expect((await request(app).post(`/api/meetings/${code}/issues/${draftId}/cancel`).set(host.auth)).body).toEqual({ ok: true });
  });

  it('writes a story in the user-story form', () => {
    const adf = JSON.stringify(descriptionAdf('story', { userRole: 'a returning customer', goal: 'save my cart', benefit: 'I can buy later', acceptanceCriteria: ['Cart persists 30 days'] }));
    expect(adf).toContain('As a returning customer, I want save my cart, so that I can buy later.');
    expect(adf).toContain('Acceptance criteria');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Existing issues, links vs attachments, retries
// ---------------------------------------------------------------------------------------------------------------

const ISSUE_42 = {
  id: '10042', key: 'SHOP-42',
  fields: {
    summary: 'Checkout fails with a card error', status: { name: 'In Progress' }, issuetype: { name: 'Bug' }, priority: { name: 'Medium' }, assignee: null, labels: ['web'],
    created: '2026-11-26T11:00:00.000+0000', updated: '2026-11-27T09:00:00.000+0000',
    description: {
      type: 'doc', version: 1,
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Paying by card fails.' }] },
        { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: 'Expected result' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Order is placed' }] },
        { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: 'Links' }] },
        { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Staging', marks: [{ type: 'link', attrs: { href: 'https://old.acme.dev/x' } }] }] }] }] },
      ],
    },
    attachment: [{ id: '900', filename: 'old-screenshot.png', mimeType: 'image/png', size: 10, created: '2026-11-26T11:00:00.000+0000' }],
  },
};

async function editDraft() {
  const { host, code, draftId } = await setup();
  const ins = await db().collection('issue_drafts').insertOne({
    meetingCode: code, sessionId: 's1', hostId: host.id, requestedBy: { identity: `user:${RAVI}`, name: 'Ravi', userId: RAVI }, type: 'bug', status: 'drafting', mode: 'edit',
    fields: {}, missing: [], evidence: { decision: 'undecided', attachments: [] }, createdAt: new Date(), updatedAt: new Date(),
  });
  return { host, code, createDraftId: draftId, id: String(ins.insertedId) };
}

const jiraEdit = (): Array<[RegExp, Handler]> => [
  [/issue\/SHOP-42\?fields=/, () => ({ body: ISSUE_42 })],
  [/issue\/SHOP-42\/attachments/, () => ({ body: [{ id: '901', filename: 'screen.png' }] })],
  [/\/rest\/api\/3\/issue\/SHOP-42$/, () => ({ status: 204 })],
  [/\/rest\/api\/3\/attachment\/900$/, () => ({ status: 204 })],
  [/search\/jql/, () => ({ body: { issues: [ISSUE_42, { ...ISSUE_42, key: 'SHOP-41', id: '10041', fields: { ...ISSUE_42.fields, summary: 'Checkout button misaligned' } }] } })],
];
const editRow = async () => (await db().collection('issue_drafts').findOne({ mode: 'edit' }))!;

describe('editing existing Jira issues', () => {
  it('finds candidates (several → nothing changes until one is chosen) and loads the chosen one', async () => {
    const { id, code, host } = await editDraft();
    routes = jiraEdit();
    const found = await internal(`/issues/${id}/find`, { text: 'the checkout bug', createdWithinDays: 4 });
    expect(found.status).toBe(200);
    expect(found.body.candidates.map((c: { key: string }) => c.key)).toEqual(['SHOP-42', 'SHOP-41']);
    const jql = JSON.parse(String(calls.find((c) => /search\/jql/.test(c.url))!.body)).jql as string;
    expect(jql).toContain('project = "SHOP"');
    expect(jql).toContain('created >= -4d');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    // The panel may only pick one of the suggestions.
    expect((await request(app).post(`/api/meetings/${code}/issues/${id}/select`).set(host.auth).send({ key: 'SHOP-99' })).status).toBe(400);
    const sel = await request(app).post(`/api/meetings/${code}/issues/${id}/select`).set(host.auth).send({ key: 'SHOP-42' });
    expect(sel.status).toBe(200);
    expect(sel.body.draft).toMatchObject({ mode: 'edit', target: { key: 'SHOP-42' }, original: { summary: 'Checkout fails with a card error', priority: 'Medium' } });
    expect(sel.body.draft.original.attachments).toEqual([expect.objectContaining({ id: '900', filename: 'old-screenshot.png' })]);
  });

  it('updates only the requested fields and description section, keeps the rest, and never creates a new issue', async () => {
    const { id } = await editDraft();
    routes = jiraEdit();
    await internal(`/issues/${id}/load`, { key: 'SHOP-42' });
    await db().collection('issue_drafts').updateOne({ mode: 'edit' }, { $set: { 'changes.priority': 'high', 'changes.sections.expected': 'Order is placed and a receipt is emailed' } });
    // An edit draft is never turned into a new issue.
    expect((await internal(`/issues/${id}/create`, { approver: { identity: `user:${RAVI}` } })).status).toBe(409);
    const r = await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}`, name: 'Ravi' } });
    expect(r.status).toBe(200);
    expect(r.body.draft.status).toBe('applied');
    const put = calls.find((c) => c.method === 'PUT')!;
    const fields = JSON.parse(String(put.body)).fields;
    expect(Object.keys(fields).sort()).toEqual(['description', 'priority']);
    expect(fields.priority).toEqual({ name: 'High' });
    const text = adfToText(fields.description);
    expect(text).toContain('Paying by card fails.'); // untouched
    expect(text).toContain('Order is placed and a receipt is emailed');
    expect(text).toContain('https://old.acme.dev/x'); // links untouched
    expect(calls.some((c) => /\/rest\/api\/3\/issue$/.test(c.url))).toBe(false);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    // Applying again changes nothing more.
    const n = calls.length;
    expect((await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` } })).body.draft.status).toBe('applied');
    expect(calls.length).toBe(n);
  });

  it('only the requester or the host may apply an edit', async () => {
    const { id } = await editDraft();
    routes = jiraEdit();
    await internal(`/issues/${id}/load`, { key: 'SHOP-42' });
    await db().collection('issue_drafts').updateOne({ mode: 'edit' }, { $set: { 'changes.summary': 'x' } });
    expect((await internal(`/issues/${id}/apply`, { approver: { identity: 'guest:mallory' } })).status).toBe(403);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('changes a link without touching images, and replaces an attachment (upload first, then remove the old one) once', async () => {
    const { id } = await editDraft();
    routes = jiraEdit();
    await internal(`/issues/${id}/load`, { key: 'SHOP-42' });
    await db().collection('issue_attachments').insertOne({ _id: 'new1' as never, draftId: id, meetingCode: 'x', name: 'screen.png', mime: 'image/png', size: 4, data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) });
    await db().collection('issue_drafts').updateOne(
      { mode: 'edit' },
      { $set: { linkOps: [{ op: 'replace', oldUrl: 'https://old.acme.dev/x', url: 'https://new.acme.dev/x', done: false }], attachmentOps: [{ op: 'replace', localId: 'new1', filename: 'screen.png', jiraAttachmentId: '900', done: false }] } },
    );
    // Removing the old file fails the first time: the retry must not upload the new one again.
    let failDelete = true;
    routes = [[/\/rest\/api\/3\/attachment\/900$/, () => (failDelete ? ((failDelete = false), { status: 400, body: { errorMessages: ['busy'] } }) : { status: 204 })], ...jiraEdit()];
    const first = await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` } });
    expect(first.status).toBeGreaterThanOrEqual(400);
    expect((await editRow())['status']).toBe('failed');
    const second = await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` } });
    expect(second.status).toBe(200);
    expect(second.body.draft.status).toBe('applied');
    expect(calls.filter((c) => /issue\/SHOP-42\/attachments/.test(c.url))).toHaveLength(1); // uploaded once
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(2); // failed once, then removed
    const puts = calls.filter((c) => c.method === 'PUT');
    expect(puts).toHaveLength(1); // the link change was saved once, not again on retry
    const doc = JSON.stringify(JSON.parse(String(puts[0]!.body)).fields.description);
    expect(doc).toContain('https://new.acme.dev/x');
    expect(doc).not.toContain('https://old.acme.dev/x');
    expect(doc).not.toContain('screen.png'); // the image is an attachment, never a URL in the description
  });

  it('refuses to change a link that is not in the issue (nothing invented)', async () => {
    const { id } = await editDraft();
    routes = jiraEdit();
    await internal(`/issues/${id}/load`, { key: 'SHOP-42' });
    await db().collection('issue_drafts').updateOne({ mode: 'edit' }, { $set: { linkOps: [{ op: 'replace', oldUrl: 'https://nowhere.dev', url: 'https://new.acme.dev', done: false }] } });
    const r = await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` } });
    expect(r.status).toBe(422);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('an upload while editing is added (existing files stay), or replaces the file asked for', async () => {
    const { id, code, host } = await editDraft();
    const add = await request(app).post(`/api/meetings/${code}/issues/${id}/attachments`).set(host.auth).attach('file', Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]), 'new.png');
    expect(add.status).toBe(201);
    await db().collection('issue_drafts').updateOne({ mode: 'edit' }, { $set: { pendingReplace: '900' } });
    await request(app).post(`/api/meetings/${code}/issues/${id}/attachments`).set(host.auth).attach('file', Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'replacement.jpg');
    const d = await editRow();
    expect(d['attachmentOps']).toEqual([
      expect.objectContaining({ op: 'add', filename: 'new.png' }),
      expect.objectContaining({ op: 'replace', filename: 'replacement.jpg', jiraAttachmentId: '900' }),
    ]);
    expect(d['pendingReplace']).toBeUndefined();
  });
});

describe('attachments and retries', () => {
  it('identifies evidence files by content and refuses the rest', async () => {
    expect(checkEvidenceFile('a.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]))).toEqual({ mime: 'image/png', kind: 'image' });
    expect(checkEvidenceFile('clip.webm', Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0]))).toMatchObject({ kind: 'video' });
    expect(checkEvidenceFile('run.log', Buffer.from('ERROR at line 4\n'))).toMatchObject({ kind: 'text', mime: 'text/plain' });
    expect(checkEvidenceFile('evil.png', Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03]))).toHaveProperty('error'); // an .exe named .png
    expect(checkEvidenceFile('macro.docx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0]))).toHaveProperty('error');
    const { draftId, host, code } = await setup();
    const exe = await request(app).post(`/api/meetings/${code}/issues/${draftId}/attachments`).set(host.auth).attach('file', Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03]), 'shot.png');
    expect(exe.status).toBe(415);
  });

  it('a create that failed unclearly is not repeated when Jira had created the issue after all', async () => {
    const { draftId } = await setup();
    let created = false;
    routes = [
      [/\/rest\/api\/3\/issue$/, () => ((created = true), { status: 504, body: { errorMessages: ['gateway timeout'] } })],
      [/search\/jql/, (_u, init) => (String(init.body).includes('aumeet-ref-') && created ? { body: { issues: [{ key: 'SHOP-50', id: '10050', fields: { summary: 'x' } }] } } : { body: { issues: [] } })],
      ...jiraOk(),
    ];
    const first = await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` } });
    expect(first.status).toBeGreaterThanOrEqual(400);
    const creates = calls.filter((c) => /\/rest\/api\/3\/issue$/.test(c.url)).length;
    const retry = await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` } });
    expect(retry.body.draft.jira.key).toBe('SHOP-50');
    expect(calls.filter((c) => /\/rest\/api\/3\/issue$/.test(c.url)).length).toBe(creates); // no second create
  });

  it('description helpers change only what they are asked to', () => {
    const doc = ISSUE_42.fields.description as never;
    expect(adfToText(adfSetSection(doc, 'environment', 'staging, Chrome 131'))).toMatch(/Paying by card fails[\s\S]*Environment[\s\S]*staging, Chrome 131/);
    expect(adfReplaceUrl(doc, 'https://nope.dev', 'https://x.dev').replaced).toBe(0);
    expect(adfRemoveUrl(doc, 'https://old.acme.dev/x').removed).toBe(1);
    const added = adfToText(adfAddLinks(doc, [{ url: 'https://a.dev/1' }, { url: 'javascript:alert(1)' }]));
    expect(added).toContain('https://a.dev/1');
    expect(added).not.toContain('javascript');
    expect(adfToText(doc)).not.toContain('https://a.dev/1'); // the original is not modified
  });

  it('writes requested links into a new issue and nothing else', () => {
    const adf = JSON.stringify(descriptionAdf('bug', { summary: 'x', actual: 'y', links: [{ url: 'https://ok.dev/a', label: 'Logs' }, { url: 'ftp://no.dev' }] }));
    expect(adf).toContain('https://ok.dev/a');
    expect(adf).not.toContain('ftp://no.dev');
  });
});

describe('natural-language Jira operations, validated against Jira', () => {
  const people = [
    { accountId: '5b10a2844c20165700ede21g', displayName: 'Ravi Kumar', emailAddress: 'ravi@acme.dev' },
    { accountId: '5b10ac8d82e05b22cc7d4ef5', displayName: 'Ravi Shankar', emailAddress: 'ravi.s@acme.dev' },
    { accountId: '12345', displayName: 'Mia Chen' },
  ];
  const versions = [
    { id: '1', name: 'Release 1.4', released: true },
    { id: '2', name: 'Release 2.0', released: false },
    { id: '3', name: 'Release 2.1', released: false },
    { id: '9', name: 'Old', released: true, archived: true },
  ];
  const ops = (): Array<[RegExp, Handler]> => [
    [/user\/assignable\/search/, (u) => {
      const q = new URL(u).searchParams;
      if (q.get('accountId')) return { body: people.filter((p) => p.accountId === q.get('accountId')) };
      const w = (q.get('query') ?? '').toLowerCase();
      return { body: people.filter((p) => p.displayName.toLowerCase().includes(w) || p.emailAddress?.includes(w)) };
    }],
    [/project\/SHOP\/versions/, () => ({ body: versions })],
    [/project\/SHOP\/components/, () => ({ body: [{ id: '10', name: 'Checkout' }, { id: '11', name: 'Payments' }] })],
    [/issue\/SHOP-42\/transitions/, (_u, init) => (init.method === 'POST' ? { status: 204 } : { body: { transitions: [{ id: '31', name: 'Start review', to: { name: 'In Review' } }, { id: '41', name: 'Done', to: { name: 'Done' } }] } })],
    [/issue\/SHOP-42\/comment/, () => ({ status: 201, body: { id: '777' } })],
    [/\/rest\/api\/3\/project\/SHOP$/, () => ({ body: { id: '10000', key: 'SHOP' } })],
    [/\/rest\/api\/3\/version$/, (_u, init) => ({ status: 201, body: { id: '50', name: JSON.parse(String(init.body)).name } })],
    ...jiraEdit(),
  ];
  const loaded = async (changes: Record<string, unknown>) => {
    // A second draft in the same test reuses the host and meeting.
    const first = await db().collection('issue_drafts').findOne({ mode: 'edit' });
    const id = first
      ? String((await db().collection('issue_drafts').insertOne({ ...first, _id: new mongoose.Types.ObjectId(), changes: {}, status: 'drafting', progress: {}, problems: [] })).insertedId)
      : (await editDraft()).id;
    routes = ops();
    await internal(`/issues/${id}/load`, { key: 'SHOP-42' });
    await db().collection('issue_drafts').updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: Object.fromEntries(Object.entries(changes).map(([k, v]) => [`changes.${k}`, v])) });
    return id;
  };
  const setChange = (id: string, k: string, v: unknown) => db().collection('issue_drafts').updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { [`changes.${k}`]: v } });
  const putFields = () => JSON.parse(String(calls.find((c) => c.method === 'PUT')!.body)).fields;

  it('loads the project versions and workflow so "the next version" can be understood', async () => {
    await loaded({});
    const o = (await editRow())['original'];
    expect(o.projectVersions.map((v: { name: string }) => v.name)).toEqual(['Release 2.0', 'Release 2.1', 'Release 1.4']);
    expect(o.statusesAvailable).toEqual(['In Review', 'Done']);
  });

  it('assigns by name only when exactly one assignable person matches; several -> a question with the options', async () => {
    const id = await loaded({ assignee: 'Ravi' });
    const v = await internal(`/issues/${id}/validate`, {});
    expect(v.body.problems).toEqual([expect.objectContaining({ field: 'assignee', options: ['Ravi Kumar <ravi@acme.dev>', 'Ravi Shankar <ravi.s@acme.dev>'] })]);
    // Saving is refused while it is unclear.
    const blocked = await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` } });
    expect(blocked.status).toBe(422);
    expect(blocked.body.details.problems).toHaveLength(1);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    await setChange(id, 'assignee', 'ravi@acme.dev');
    const ok = await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` } });
    expect(ok.status).toBe(200);
    expect(putFields()).toEqual({ assignee: { accountId: '5b10a2844c20165700ede21g' } }); // nothing else touched
    expect(ok.body.changes).toContain('assignee: "unassigned" → "Ravi Kumar"');
  });

  it('assigns by Jira account id after checking it is assignable, and reports an unknown one', async () => {
    const id = await loaded({ assignee: '12345' });
    expect((await internal(`/issues/${id}/validate`, {})).body.problems).toEqual([]);
    await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` } });
    expect(putFields()).toEqual({ assignee: { accountId: '12345' } });
    const assignCheck = calls.find((c) => /assignable\/search/.test(c.url))!.url;
    expect(assignCheck).toContain('issueKey=SHOP-42');
    expect(assignCheck).toContain('accountId=12345');
    const id2 = await loaded({ assignee: '99999' });
    expect((await internal(`/issues/${id2}/validate`, {})).body.problems[0]).toMatchObject({ field: 'assignee' });
  });

  it('keeps Fix Version and Affects Version apart and only uses versions that exist', async () => {
    const id = await loaded({ fixVersions: { op: 'set', names: ['release 2.0'] }, affectedVersions: { op: 'add', names: ['1.4'] } });
    expect((await internal(`/issues/${id}/validate`, {})).body.problems).toEqual([]);
    const r = await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` } });
    expect(r.status).toBe(200);
    expect(putFields()).toEqual({ fixVersions: [{ id: '2' }], versions: [{ id: '1' }] });
  });

  it('an ambiguous or missing version is asked about; a confirmed new version is created once', async () => {
    const id = await loaded({ fixVersions: { op: 'set', names: ['Release 2'] } });
    expect((await internal(`/issues/${id}/validate`, {})).body.problems[0]).toMatchObject({ field: 'fixVersions', options: ['Release 2.0', 'Release 2.1'] });
    await setChange(id, 'fixVersions', { op: 'set', names: ['Release 3.0'] });
    const missing = (await internal(`/issues/${id}/validate`, {})).body.problems[0];
    expect(missing.message).toContain('There is no version "Release 3.0" in project SHOP');
    expect(calls.some((c) => /\/rest\/api\/3\/version$/.test(c.url))).toBe(false); // never created without being asked
    await setChange(id, 'createVersions', ['Release 3.0']);
    const r = await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` } });
    expect(r.status).toBe(200);
    expect(calls.filter((c) => /\/rest\/api\/3\/version$/.test(c.url))).toHaveLength(1);
    expect(JSON.parse(String(calls.find((c) => /\/rest\/api\/3\/version$/.test(c.url))!.body))).toEqual({ name: 'Release 3.0', projectId: 10000 });
    expect(putFields()).toEqual({ fixVersions: [{ id: '50' }] });
  });

  it('moves the issue through the workflow and comments once, and returns the issue as Jira has it now', async () => {
    const id = await loaded({ status: 'in review', comment: 'Fixed in build 512, please verify.', components: { op: 'add', names: ['payments'] } });
    const r = await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` } });
    expect(r.status).toBe(200);
    expect(putFields()).toEqual({ components: [{ id: '11' }] });
    const move = calls.find((c) => /transitions/.test(c.url) && c.method === 'POST')!;
    expect(JSON.parse(String(move.body))).toEqual({ transition: { id: '31' } });
    expect(calls.filter((c) => /issue\/SHOP-42\/comment/.test(c.url))).toHaveLength(1);
    expect(r.body.draft.result).toMatchObject({ summary: 'Checkout fails with a card error' });
    const none = await loaded({ status: 'Released' });
    expect((await internal(`/issues/${none}/validate`, {})).body.problems[0]).toMatchObject({ field: 'status', options: ['In Review', 'Done'] });
  });
});

describe('sprints, priorities and due dates (Jira Software Agile API)', () => {
  const boards = { values: [{ id: 7, name: 'SHOP board', type: 'scrum' }] };
  const sprints = { values: [
    { id: 101, name: 'Sprint 12', state: 'active', originBoardId: 7, startDate: '2026-11-20T00:00:00Z' },
    { id: 102, name: 'Sprint 13', state: 'future', originBoardId: 7 },
    { id: 103, name: 'Sprint 13b', state: 'future', originBoardId: 7 },
  ] };
  const agile = (o: { boards?: unknown; moveStatus?: number } = {}): Array<[RegExp, Handler]> => [
    [/agile\/1\.0\/board\?projectKeyOrId=SHOP/, () => ({ body: o.boards ?? boards })],
    [/agile\/1\.0\/board\/7\/sprint/, () => ({ body: sprints })],
    [/agile\/1\.0\/issue\/SHOP-42/, () => ({ body: { fields: { sprint: { id: 101, name: 'Sprint 12', state: 'active' } } } })],
    [/agile\/1\.0\/sprint\/\d+\/issue/, () => (o.moveStatus && o.moveStatus >= 400 ? { status: o.moveStatus, body: { errorMessages: ['You do not have permission to edit sprints'] } } : { status: 204 })],
    [/agile\/1\.0\/backlog\/issue/, () => ({ status: 204 })],
    [/priority\/search/, () => ({ body: { values: [{ id: '1', name: 'Highest' }, { id: '2', name: 'High' }, { id: '3', name: 'Medium' }, { id: '4', name: 'Low' }] } })],
    ...jiraEdit(),
  ];
  const draftWith = async (routesNow: Array<[RegExp, Handler]>, changes: Record<string, unknown>) => {
    const first = await db().collection('issue_drafts').findOne({ mode: 'edit' });
    const id = first
      ? String((await db().collection('issue_drafts').insertOne({ ...first, _id: new mongoose.Types.ObjectId(), changes: {}, status: 'drafting', progress: {}, problems: [], original: null })).insertedId)
      : (await editDraft()).id;
    routes = routesNow;
    await internal(`/issues/${id}/load`, { key: 'SHOP-42' });
    await db().collection('issue_drafts').updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: Object.fromEntries(Object.entries(changes).map(([k, v]) => [`changes.${k}`, v])) });
    return id;
  };

  it('loads the current sprint and the sprints it can move to', async () => {
    await draftWith(agile(), {});
    const o = (await editRow())['original'];
    expect(o.sprint).toEqual({ name: 'Sprint 12', state: 'active' });
    expect(o.sprintsAvailable.map((s: { name: string }) => s.name)).toEqual(['Sprint 12', 'Sprint 13', 'Sprint 13b']);
    expect(o.sprintsUnavailable).toBeNull();
  });

  it('moves the issue to an existing sprint once, through the Agile API', async () => {
    const id = await draftWith(agile(), { sprint: 'sprint 13' });
    expect((await internal(`/issues/${id}/validate`, {})).body.problems).toEqual([]);
    const r = await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` } });
    expect(r.status).toBe(200);
    const move = calls.filter((c) => /agile\/1\.0\/sprint\/102\/issue/.test(c.url));
    expect(move).toHaveLength(1);
    expect(JSON.parse(String(move[0]!.body))).toEqual({ issues: ['SHOP-42'] });
    expect(r.body.changes).toContain('sprint: "Sprint 12" → "Sprint 13"');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false); // nothing else changed
  });

  it('"backlog" takes it out of its sprint', async () => {
    const id = await draftWith(agile(), { sprint: 'backlog' });
    expect((await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` } })).status).toBe(200);
    expect(calls.filter((c) => /agile\/1\.0\/backlog\/issue/.test(c.url))).toHaveLength(1);
  });

  it('explains why there is no sprint: Kanban-only project, or a sprint that does not exist / is ambiguous', async () => {
    const kanban = await draftWith(agile({ boards: { values: [{ id: 8, name: 'Flow', type: 'kanban' }] } }), { sprint: 'Sprint 13' });
    const p1 = (await internal(`/issues/${kanban}/validate`, {})).body.problems[0];
    expect(p1.message).toContain('Kanban boards do not use sprints');
    expect((await db().collection('issue_drafts').findOne({ _id: new mongoose.Types.ObjectId(kanban) }))!['original'].sprintsUnavailable).toContain('Kanban');
    const nf = await draftWith(agile(), { sprint: 'Sprint 99' });
    const p2 = (await internal(`/issues/${nf}/validate`, {})).body.problems[0];
    expect(p2.message).toContain('There is no active or future sprint "Sprint 99"');
    expect(p2.options).toEqual(['Sprint 12 (active)', 'Sprint 13 (future)', 'Sprint 13b (future)']);
  });

  it('a permission failure is reported exactly, nothing is claimed, and a retry does not repeat finished steps', async () => {
    const id = await draftWith(agile({ moveStatus: 403 }), { sprint: 'Sprint 13', priority: 'critical' });
    const r = await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` } });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.body.message).toMatch(/403.*permission to edit sprints/);
    const row = (await db().collection('issue_drafts').findOne({ _id: new mongoose.Types.ObjectId(id) }))!;
    expect(row['status']).toBe('failed');
    expect(row['progress']).toMatchObject({ fieldsSaved: true });
    // Priority "critical" → Jira's "Highest", by id.
    expect(JSON.parse(String(calls.find((c) => c.method === 'PUT')!.body)).fields).toEqual({ priority: { id: '1' } });
    routes = agile();
    const again = await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` } });
    expect(again.status).toBe(200);
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1); // fields were not saved twice
  });

  it('rejects a priority Jira does not have, and an invalid due date', async () => {
    const id = await draftWith(agile(), { priority: 'super urgent now', dueDate: 'next friday' });
    const problems = (await internal(`/issues/${id}/validate`, {})).body.problems;
    expect(problems.map((p: { field: string }) => p.field).sort()).toEqual(['dueDate', 'priority']);
    const ok = await draftWith(agile(), { dueDate: '2026-12-12' });
    await internal(`/issues/${ok}/apply`, { approver: { identity: `user:${RAVI}` } });
    expect(JSON.parse(String(calls.filter((c) => c.method === 'PUT').at(-1)!.body)).fields).toEqual({ duedate: '2026-12-12' });
  });
});

describe('diagnostics', () => {
  it('reports the Jira account, its project permissions and sprint support, plus AI and cache state', async () => {
    const { host } = await setup();
    routes = [
      [/rest\/api\/3\/myself/, () => ({ body: { accountId: 'acc-h', displayName: 'Hana' } })],
      [/mypermissions\?projectKey=SHOP/, () => ({ body: { permissions: { BROWSE_PROJECTS: { havePermission: true }, EDIT_ISSUES: { havePermission: true }, SCHEDULE_ISSUES: { havePermission: false } } } })],
      [/agile\/1\.0\/board\?projectKeyOrId=SHOP/, () => ({ body: { values: [{ id: 3, name: 'Flow', type: 'kanban' }] } })],
    ];
    const r = await request(app).get('/api/health/details').set(host.auth);
    expect(r.status).toBe(200);
    expect(r.body.jira).toMatchObject({ ok: true, projectKey: 'SHOP', account: { displayName: 'Hana' }, permissions: { EDIT_ISSUES: true, SCHEDULE_ISSUES: false, CREATE_ISSUES: false } });
    expect(r.body.jira.sprints.problem).toContain('Kanban');
    expect(r.body).toHaveProperty('memoryCache.hitRate');
    expect(r.body).toHaveProperty('ai.providers');
    expect(JSON.stringify(r.body)).not.toContain('tok-123456'); // never the Jira token
    expect((await request(app).get('/api/health/details')).status).toBe(401);
  });
});

describe('managing sprints themselves (create, dates, goal, start, complete)', () => {
  const sprintList = { values: [
    { id: 101, name: 'Sprint 12', state: 'active', originBoardId: 7, startDate: '2026-11-20T09:00:00.000Z', endDate: '2026-12-04T17:00:00.000Z' },
    { id: 102, name: 'Sprint 13', state: 'future', originBoardId: 7 },
  ] };
  const routesFor = (o: { updateStatus?: number } = {}): Array<[RegExp, Handler]> => [
    [/agile\/1\.0\/board\?projectKeyOrId=SHOP/, () => ({ body: { values: [{ id: 7, name: 'SHOP board', type: 'scrum' }] } })],
    [/agile\/1\.0\/board\/7\/sprint/, () => ({ body: sprintList })],
    [/agile\/1\.0\/issue\/SHOP-42/, () => ({ body: { fields: { sprint: { id: 101, name: 'Sprint 12', state: 'active' } } } })],
    [/agile\/1\.0\/sprint\/\d+\/issue/, () => ({ status: 204 })],
    [/agile\/1\.0\/sprint\/\d+$/, (_u, init) => (o.updateStatus ? { status: o.updateStatus, body: { errorMessages: ['Sprint cannot be started: you need the Manage sprints permission'] } } : { body: { id: 101, ...JSON.parse(String(init.body)) } })],
    [/agile\/1\.0\/sprint$/, (_u, init) => ({ status: 201, body: { id: 201, state: 'future', ...JSON.parse(String(init.body)) } })],
    ...jiraEdit(),
  ];
  const draftWith = async (routesNow: Array<[RegExp, Handler]>, changes: Record<string, unknown>) => {
    const first = await db().collection('issue_drafts').findOne({ mode: 'edit' });
    const id = first
      ? String((await db().collection('issue_drafts').insertOne({ ...first, _id: new mongoose.Types.ObjectId(), changes: {}, status: 'drafting', progress: {}, problems: [], original: null })).insertedId)
      : (await editDraft()).id;
    routes = routesNow;
    await internal(`/issues/${id}/load`, { key: 'SHOP-42' });
    await db().collection('issue_drafts').updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: Object.fromEntries(Object.entries(changes).map(([k, v]) => [`changes.${k}`, v])) });
    return id;
  };
  const agileCalls = (re: RegExp) => calls.filter((c) => re.test(c.url) && c.method === 'POST');

  it('creates a new sprint once and moves the issue into it', async () => {
    const id = await draftWith(routesFor(), { createSprint: { name: 'Sprint 14', startDate: '2026-12-07', endDate: '2026-12-18', goal: 'Payments GA' }, sprint: 'Sprint 14' });
    expect((await internal(`/issues/${id}/validate`, {})).body.problems).toEqual([]);
    const r = await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` } });
    expect(r.status).toBe(200);
    const created = agileCalls(/agile\/1\.0\/sprint$/);
    expect(created).toHaveLength(1);
    expect(JSON.parse(String(created[0]!.body))).toEqual({ originBoardId: 7, name: 'Sprint 14', startDate: '2026-12-07T09:00:00.000Z', endDate: '2026-12-18T17:00:00.000Z', goal: 'Payments GA' });
    expect(agileCalls(/agile\/1\.0\/sprint\/201\/issue/)).toHaveLength(1);
    expect(r.body.changes).toContain('create sprint "Sprint 14" 2026-12-07 → 2026-12-18 (goal: Payments GA)');
    // Applying again creates nothing more.
    await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` } });
    expect(agileCalls(/agile\/1\.0\/sprint$/)).toHaveLength(1);
  });

  it('moves the dates and goal of the issue\'s sprint, and completes it', async () => {
    const id = await draftWith(routesFor(), { sprintEdit: { endDate: '2026-12-06', goal: 'Ship checkout', state: 'closed' } });
    const r = await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` } });
    expect(r.status).toBe(200);
    const upd = agileCalls(/agile\/1\.0\/sprint\/101$/);
    expect(JSON.parse(String(upd[0]!.body))).toEqual({ endDate: '2026-12-06T17:00:00.000Z', goal: 'Ship checkout', state: 'closed' });
  });

  it('refuses what Jira would refuse, with the reason: starting without dates, completing a future sprint, ends before start, duplicate name', async () => {
    const probs = async (changes: Record<string, unknown>) => (await internal(`/issues/${await draftWith(routesFor(), changes)}/validate`, {})).body.problems.map((p: { message: string }) => p.message).join(' | ');
    expect(await probs({ sprintEdit: { sprint: 'Sprint 13', state: 'active' } })).toContain('Jira needs a start and an end date');
    expect(await probs({ sprintEdit: { sprint: 'Sprint 13', state: 'closed' } })).toContain('only an active sprint can be completed');
    expect(await probs({ sprintEdit: { sprint: 'Sprint 12', endDate: '2026-11-01' } })).toContain('must end after it starts');
    expect(await probs({ createSprint: { name: 'Sprint 13' } })).toContain('already exists');
    expect(await probs({ sprintEdit: { sprint: 'Sprint 9', name: 'x' } })).toContain('There is no open sprint "Sprint 9"');
  });

  it('a permission failure from Jira is reported with Jira\'s own message', async () => {
    const id = await draftWith(routesFor({ updateStatus: 403 }), { sprintEdit: { sprint: 'Sprint 13', startDate: '2026-12-07', endDate: '2026-12-18', state: 'active' } });
    const r = await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` } });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.body.message).toContain('Manage sprints permission');
  });
});

describe('who may approve, and approving exactly the previewed version (enforced by the server)', () => {
  const created = () => calls.filter((c) => /\/rest\/api\/3\/issue$/.test(c.url)).length;

  it('a guest, someone else, or a participant who is not in the room cannot approve', async () => {
    const { draftId } = await setup();
    routes = jiraOk();
    const guest = await internal(`/issues/${draftId}/create`, { approver: { identity: 'guest:ravi', name: 'Ravi' } });
    expect(guest.status).toBe(403);
    expect(guest.body.details.reason).toBe('guest');
    const other = await internal(`/issues/${draftId}/create`, { approver: { identity: 'user:bbbbbbbbbbbbbbbbbbbbbbbb' } });
    expect(other.body.details.reason).toBe('not_allowed');
    // The AI may claim the approver's account id – it must match the identity LiveKit gave them.
    const forged = await internal(`/issues/${draftId}/create`, { approver: { identity: 'guest:x', userId: RAVI } });
    expect(forged.body.details.reason).toBe('not_verified');
    present = [];
    const absent = await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` } });
    expect(absent.body.details.reason).toBe('not_present');
    present = null; // LiveKit cannot be asked: fail closed
    expect((await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` } })).status).toBe(503);
    expect(created()).toBe(0);
  });

  it('a spoken "yes" from a shared device does not count; typing it in chat or clicking in the panel does', async () => {
    const { draftId } = await setup();
    routes = jiraOk();
    present = [{ identity: `user:${RAVI}`, kind: 0, shared: true }];
    const spoken = await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` }, via: 'voice' });
    expect(spoken.status).toBe(403);
    expect(spoken.body.details.reason).toBe('shared_device');
    const typed = await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` }, via: 'chat' });
    expect(typed.body.draft.jira.key).toBe('SHOP-42');
    expect((await db().collection('issue_drafts').findOne({}))!['approval']).toMatchObject({ userId: RAVI, via: 'chat' });
  });

  it('an approval is only valid for the preview it was given for', async () => {
    const { draftId, host, code } = await setup();
    routes = jiraOk();
    const shown = await hashOf(draftId);
    // Someone changes the draft after it was read out ...
    await db().collection('issue_drafts').updateOne({}, { $set: { 'fields.summary': 'Login button deletes the account' } });
    const stale = await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` }, previewHash: shown });
    expect(stale.status).toBe(409);
    expect(stale.body.details.reason).toBe('preview_changed');
    const none = await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` }, previewHash: null });
    expect(none.body.details.reason).toBe('preview_required');
    // The panel too: it approves the version it shows (previewHash in every draft it lists).
    const panel = await request(app).get(`/api/meetings/${code}/issues`).set(host.auth);
    expect(panel.body.drafts[0].previewHash).toBe(await hashOf(draftId));
    expect((await request(app).post(`/api/meetings/${code}/issues/${draftId}/create`).set(host.auth).send({ previewHash: shown })).status).toBe(409);
    expect(created()).toBe(0);
    const ok = await request(app).post(`/api/meetings/${code}/issues/${draftId}/create`).set(host.auth).send({ previewHash: panel.body.drafts[0].previewHash });
    expect(ok.body.draft.jira.key).toBe('SHOP-42');
    expect(created()).toBe(1);
  });

  it('edits too: a change after the preview needs a new approval', async () => {
    const { host, code } = await setup();
    const ins = await db().collection('issue_drafts').insertOne({
      meetingCode: code, sessionId: 's1', hostId: host.id, requestedBy: { identity: `user:${RAVI}`, name: 'Ravi', userId: RAVI }, type: 'bug', status: 'ready', mode: 'edit',
      target: { key: 'SHOP-7', id: '7', url: 'https://acme.atlassian.net/browse/SHOP-7', summary: 'Old' }, original: { summary: 'Old' }, changes: { summary: 'New title' },
      linkOps: [], attachmentOps: [], fields: {}, evidence: { decision: 'none', attachments: [] }, createdAt: new Date(), updatedAt: new Date(),
    });
    const id = String(ins.insertedId);
    const shown = await hashOf(id);
    await db().collection('issue_drafts').updateOne({ _id: ins.insertedId }, { $set: { 'changes.priority': 'Highest' } });
    const r = await internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` }, previewHash: shown });
    expect(r.status).toBe(409);
    expect(r.body.details.reason).toBe('preview_changed');
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
  });
});

describe('two approvals at the same moment', () => {
  it('create: only one starts – one Jira issue', async () => {
    const { draftId, host, code } = await setup();
    routes = jiraOk();
    const hash = await hashOf(draftId);
    const [a, b, c] = await Promise.all([
      internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` }, previewHash: hash }),
      internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` }, via: 'chat', previewHash: hash }),
      request(app).post(`/api/meetings/${code}/issues/${draftId}/create`).set(host.auth).send({ previewHash: hash }),
    ]);
    expect(calls.filter((x) => /\/rest\/api\/3\/issue$/.test(x.url))).toHaveLength(1);
    for (const r of [a, b, c]) expect(r.status).toBe(200);
    expect((await db().collection('issue_drafts').findOne({}))!['jira']).toMatchObject({ key: 'SHOP-42' });
  });

  it('edit: only one applies – one update in Jira', async () => {
    const { host, code } = await setup();
    const ins = await db().collection('issue_drafts').insertOne({
      meetingCode: code, sessionId: 's1', hostId: host.id, requestedBy: { identity: `user:${RAVI}`, name: 'Ravi', userId: RAVI }, type: 'bug', status: 'ready', mode: 'edit',
      target: { key: 'SHOP-7', id: '7', url: 'https://acme.atlassian.net/browse/SHOP-7', summary: 'Old' }, original: { summary: 'Old' }, changes: { summary: 'New title' },
      linkOps: [], attachmentOps: [], fields: {}, evidence: { decision: 'none', attachments: [] }, createdAt: new Date(), updatedAt: new Date(),
    });
    const id = String(ins.insertedId);
    routes = [
      [/issue\/SHOP-7\?/, () => ({ body: { id: '7', key: 'SHOP-7', fields: { summary: 'New title', labels: [], attachment: [], status: { name: 'To Do' } } } })],
      [/issue\/SHOP-7$/, (_u, init) => (init.method === 'PUT' ? { status: 204 } : { body: { id: '7', key: 'SHOP-7', fields: { summary: 'Old', labels: [], attachment: [], status: { name: 'To Do' } } } })],
      ...jiraOk(),
    ];
    const hash = await hashOf(id);
    await Promise.all([
      internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` }, previewHash: hash }),
      internal(`/issues/${id}/apply`, { approver: { identity: `user:${RAVI}` }, previewHash: hash }),
      request(app).post(`/api/meetings/${code}/issues/${id}/apply`).set(host.auth).send({ previewHash: hash }),
    ]);
    expect(calls.filter((x) => x.method === 'PUT' && /issue\/SHOP-7$/.test(x.url))).toHaveLength(1);
  });
});

describe('linking a new issue to an earlier one', () => {
  const linkTypes = (): [RegExp, Handler] => [/issueLinkType/, () => ({ body: { issueLinkTypes: [{ id: '10000', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, { id: '10003', name: 'Relates', inward: 'relates to', outward: 'relates to' }] } })];
  const auth7 = { key: 'SHOP-7', summary: 'Authentication fails after password reset', status: 'To Do', created: '2026-12-07T09:00:00.000Z', url: 'https://acme.atlassian.net/browse/SHOP-7' };
  const linkCalls = () => calls.filter((c) => /\/rest\/api\/3\/issueLink$/.test(c.url));
  async function withRelated(keys: string[], found = [auth7]) {
    const s = await setup();
    await db().collection('issue_drafts').updateOne({}, { $set: { 'fields.relatedIssues': keys, relatedCandidates: found } });
    return s;
  }

  it('finds the earlier issue for a new draft without turning it into an edit', async () => {
    const { draftId } = await setup();
    routes = [[/issue\/SHOP-7\?/, () => ({ body: { key: 'SHOP-7', id: '7', fields: { summary: auth7.summary, status: { name: 'To Do' }, created: auth7.created } } })], ...jiraOk()];
    const r = await internal(`/issues/${draftId}/related`, { text: 'the authentication failure', key: 'SHOP-7' });
    expect(r.status).toBe(200);
    expect(r.body.candidates.map((c: { key: string }) => c.key)).toEqual(['SHOP-7']);
    const row = (await db().collection('issue_drafts').findOne({}))!;
    expect(row['mode'] ?? 'create').toBe('create');
    expect(row['relatedCandidates'].map((c: { key: string }) => c.key)).toEqual(['SHOP-7']);
  });

  it('links the new issue to the earlier issue they chose, once, and does not hold it up as a duplicate of it', async () => {
    const { draftId } = await withRelated(['SHOP-7']);
    // Jira's search finds the earlier issue as similar – they asked to link it, so it is not a duplicate warning
    routes = [linkTypes(), [/\/rest\/api\/3\/issueLink$/, () => ({ status: 201 })], [/search\/jql/, () => ({ body: { issues: [{ key: 'SHOP-7', fields: { summary: 'Login button does nothing on staging' } }] } })], ...jiraOk()];
    const r = await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}`, name: 'Ravi' } });
    expect(r.status).toBe(200);
    expect(r.body.draft).toMatchObject({ status: 'created', jira: { key: 'SHOP-42', linked: ['SHOP-7'] }, linkProblems: [] });
    expect(linkCalls()).toHaveLength(1);
    expect(JSON.parse(String(linkCalls()[0]!.body))).toEqual({ type: { name: 'Relates' }, inwardIssue: { key: 'SHOP-42' }, outwardIssue: { key: 'SHOP-7' } });
    await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` } });
    expect(linkCalls()).toHaveLength(1);
  });

  it('never links an issue the server did not find (no invented keys)', async () => {
    const { draftId } = await withRelated(['SHOP-99']);
    routes = [linkTypes(), [/\/rest\/api\/3\/issueLink$/, () => ({ status: 201 })], ...jiraOk()];
    const r = await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` } });
    expect(r.body.draft.jira.key).toBe('SHOP-42');
    expect(linkCalls()).toHaveLength(0);
    expect(r.body.draft.linkProblems).toEqual([expect.objectContaining({ key: 'SHOP-99' })]);
  });

  it('a failed link is reported, the issue stays created, and approving again retries only the link', async () => {
    const { draftId } = await withRelated(['SHOP-7']);
    let denied = true;
    routes = [linkTypes(), [/\/rest\/api\/3\/issueLink$/, () => (denied ? { status: 403, body: { errorMessages: ['You do not have permission to link issues.'] } } : { status: 201 })], ...jiraOk()];
    const r = await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` } });
    expect(r.body.draft).toMatchObject({ status: 'created', jira: { key: 'SHOP-42', linked: [] } });
    expect(r.body.draft.linkProblems).toEqual([expect.objectContaining({ key: 'SHOP-7' })]);
    denied = false;
    const again = await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` } });
    expect(again.body.draft).toMatchObject({ jira: { key: 'SHOP-42', linked: ['SHOP-7'] }, linkProblems: [] });
    expect(calls.filter((c) => /\/rest\/api\/3\/issue$/.test(c.url))).toHaveLength(1); // the issue itself only once
  });

  it('a Jira site without a "relates" link type: created, not linked, and says why', async () => {
    const { draftId } = await withRelated(['SHOP-7']);
    routes = [[/issueLinkType/, () => ({ body: { issueLinkTypes: [{ id: '10000', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }] } })], ...jiraOk()];
    const r = await internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}` } });
    expect(r.body.draft.jira.key).toBe('SHOP-42');
    expect(linkCalls()).toHaveLength(0);
    expect(r.body.draft.linkProblems[0].reason).toMatch(/relates/i);
  });
});

describe('fields the Jira project requires', () => {
  /** SHOP's Bug screen: assignee and Affects versions required (no default), reporter required but defaulted. */
  const meta = (extra: Array<Record<string, unknown>> = []): Array<[RegExp, Handler]> => [
    [/createmeta\/SHOP\/issuetypes\/10004/, () => ({ body: { fields: [
      { fieldId: 'summary', name: 'Summary', required: true, hasDefaultValue: false },
      { fieldId: 'issuetype', name: 'Issue Type', required: true, hasDefaultValue: false },
      { fieldId: 'reporter', name: 'Reporter', required: true, hasDefaultValue: true },
      { fieldId: 'assignee', name: 'Assignee', required: true, hasDefaultValue: false },
      { fieldId: 'versions', name: 'Affects versions', required: true, hasDefaultValue: false },
      { fieldId: 'priority', name: 'Priority', required: false, hasDefaultValue: true },
      ...extra,
    ] } })],
    [/createmeta\/SHOP\/issuetypes/, () => ({ body: { issueTypes: [{ id: '10004', name: 'Bug' }, { id: '10001', name: 'Story' }, { id: '10002', name: 'Task' }] } })],
    [/project\/SHOP\/versions/, () => ({ body: [{ id: '10', name: '2.4', released: false }, { id: '11', name: '2.5', released: false }] })],
  ];
  const assignable = (people: Array<{ accountId: string; displayName: string }>): [RegExp, Handler] => [/user\/assignable\/search\?project=SHOP/, () => ({ body: people })];
  const posted = () => calls.filter((c) => /\/rest\/api\/3\/issue$/.test(c.url));
  const approve = (draftId: string) => internal(`/issues/${draftId}/create`, { approver: { identity: `user:${RAVI}`, name: 'Ravi' } });

  it('tells the agent what the project still needs before the preview', async () => {
    const { draftId } = await setup();
    routes = [...meta(), assignable([{ accountId: 'acc-ravi', displayName: 'Ravi Kumar' }]), ...jiraOk()];
    const r = await internal(`/issues/${draftId}/requirements`, {});
    expect(r.status).toBe(200);
    expect(r.body.missing).toEqual([expect.objectContaining({ field: 'versions', name: 'Affects versions', options: ['2.4', '2.5'] })]);
    expect((await db().collection('issue_drafts').findOne({}))!['jiraRequires']).toEqual(r.body.missing);
  });

  it('refuses to create while a required field is missing – nothing is posted, the draft stays open', async () => {
    const { draftId } = await setup();
    routes = [...meta([{ fieldId: 'customfield_100', name: 'Team', required: true, hasDefaultValue: false }]), assignable([{ accountId: 'acc-ravi', displayName: 'Ravi Kumar' }]), ...jiraOk()];
    const r = await approve(draftId);
    expect(r.status).toBe(422);
    expect(r.body.details.required.map((m: { name: string }) => m.name)).toEqual(['Affects versions', 'Team']);
    expect(posted()).toHaveLength(0);
    expect((await db().collection('issue_drafts').findOne({}))!['status']).toBe('ready');
  });

  it('creates once the required fields are given: the version id and the assignable person', async () => {
    const { draftId } = await setup();
    await db().collection('issue_drafts').updateOne({}, { $set: { 'fields.affectedVersions': ['2.4'] } });
    routes = [...meta(), assignable([{ accountId: 'acc-ravi', displayName: 'Ravi Kumar' }]), ...jiraOk()];
    const r = await approve(draftId);
    expect(r.status).toBe(200);
    const fields = JSON.parse(String(posted()[0]!.body)).fields;
    expect(fields).toMatchObject({ versions: [{ id: '10' }], assignee: { accountId: 'acc-ravi' } });
  });

  it('a required assignee who matches several people is asked about with the options, never guessed', async () => {
    const { draftId } = await setup();
    await db().collection('issue_drafts').updateOne({}, { $set: { 'fields.affectedVersions': ['2.4'] } });
    routes = [...meta(), assignable([{ accountId: 'a1', displayName: 'Ravi Kumar' }, { accountId: 'a2', displayName: 'Ravi Shankar' }]), ...jiraOk()];
    const r = await approve(draftId);
    expect(r.status).toBe(422);
    expect(r.body.details.required).toEqual([expect.objectContaining({ field: 'assignee', options: ['Ravi Kumar', 'Ravi Shankar'] })]);
    expect(posted()).toHaveLength(0);
  });

  it('a version the project does not have is asked about with the versions it has', async () => {
    const { draftId } = await setup();
    await db().collection('issue_drafts').updateOne({}, { $set: { 'fields.affectedVersions': ['3.0'] } });
    routes = [...meta(), assignable([{ accountId: 'acc-ravi', displayName: 'Ravi Kumar' }]), ...jiraOk()];
    const r = await approve(draftId);
    expect(r.status).toBe(422);
    expect(r.body.details.required).toEqual([expect.objectContaining({ field: 'versions', options: ['2.4', '2.5'] })]);
  });

  it('a required field is never dropped to get past a 400', async () => {
    const { draftId } = await setup();
    await db().collection('issue_drafts').updateOne({}, { $set: { 'fields.affectedVersions': ['2.4'] } });
    routes = [...meta(), assignable([{ accountId: 'acc-ravi', displayName: 'Ravi Kumar' }]), [/\/rest\/api\/3\/issue$/, () => ({ status: 400, body: { errors: { assignee: 'User cannot be assigned' } } })], ...jiraOk()];
    const r = await approve(draftId);
    expect(r.status).toBe(400);
    expect(posted()).toHaveLength(1);
    expect(JSON.parse(String(posted()[0]!.body)).fields.assignee).toEqual({ accountId: 'acc-ravi' });
  });

  it('when the project metadata cannot be read, it creates as before', async () => {
    const { draftId } = await setup();
    routes = [[/createmeta\/SHOP\/issuetypes\/10004/, () => ({ status: 500, body: { errorMessages: ['boom'] } })], ...meta().slice(1), ...jiraOk()];
    const r = await approve(draftId);
    expect(r.status).toBe(200);
    expect(r.body.draft.jira.key).toBe('SHOP-42');
  });
});
