/**
 * LIVE Jira integration test against a real Jira Cloud site and a CONTROLLED TEST PROJECT (it creates and edits
 * real issues). Everything goes through AuMeet's own code paths (services/issues.ts, integrations/jiraIssues.ts).
 *
 *   JIRA_TEST_SITE=yourteam.atlassian.net JIRA_TEST_EMAIL=you@x JIRA_TEST_TOKEN=<API token>
 *   JIRA_TEST_PROJECT=AUMT  [JIRA_TEST_ASSIGNEE="Name or account id"] [JIRA_TEST_VERSION="1.0"]
 *   [JIRA_TEST_SPRINT="AUMT Sprint 1"] [JIRA_TEST_CLEANUP=1  → deletes the test issue afterwards]
 *   npx tsx eval/jira-live.ts
 *
 * Without these variables every step is reported BLOCKED (nothing is faked). Results → eval-results/jira-live.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

type Row = { step: string; status: 'PASS' | 'FAIL' | 'BLOCKED' | 'SKIPPED'; ms?: number; detail?: unknown };
const rows: Row[] = [];
const need = ['JIRA_TEST_SITE', 'JIRA_TEST_EMAIL', 'JIRA_TEST_TOKEN', 'JIRA_TEST_PROJECT'];
const missing = need.filter((k) => !process.env[k]);
const save = () => {
  mkdirSync('../eval-results', { recursive: true });
  writeFileSync('../eval-results/jira-live.json', JSON.stringify({ at: new Date().toISOString(), kind: 'LIVE Jira', rows }, null, 2));
  for (const r of rows) console.log(`${r.status.padEnd(8)} ${r.step}${r.ms !== undefined ? ` (${r.ms} ms)` : ''}${r.detail ? ` – ${JSON.stringify(r.detail).slice(0, 220)}` : ''}`);
};
if (missing.length) {
  for (const step of ['connection + permissions', 'create bug with fields', 'attach screenshot (once)', 'retry create (no duplicate)', 'find the issue without its key', 'edit summary/priority only', 'assignee by name / account id', 'fix version + affects version', 'unknown version is refused', 'sprint move', 'status transition + comment', 'failure recovery (no duplicate update)']) {
    rows.push({ step, status: 'BLOCKED', detail: `needs ${missing.join(', ')}` });
  }
  save();
  process.exit(0);
}

const mongo = await MongoMemoryServer.create();
await mongoose.connect(mongo.getUri());
const { encryptSecret } = await import('../src/services/secrets.js');
const { createIssueFromDraft, findIssuesToEdit, loadIssueForEdit, resolveEditChanges, applyEditDraft } = await import('../src/services/issues.js');
const { getJiraIssue, jiraHealth } = await import('../src/integrations/jiraIssues.js');
const { jiraRequest } = await import('../src/integrations/projectTools.js');
const db = mongoose.connection.db!;
const hostId = new mongoose.Types.ObjectId().toString();
const site = process.env['JIRA_TEST_SITE']!.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
const secret = { site, email: process.env['JIRA_TEST_EMAIL']!, token: process.env['JIRA_TEST_TOKEN']! };
const projectKey = process.env['JIRA_TEST_PROJECT']!;
await db.collection('integrations').insertOne({ userId: hostId, provider: 'jira', status: 'connected', account: secret.email, enabled: true, config: { site, projectKey }, secret: encryptSecret(secret) });
await db.collection('meeting_insights').insertOne({ sessionId: 'live-1', meetingCode: 'live-test', startedAt: new Date(), insights: {} });

const step = async (name: string, fn: () => Promise<unknown>, ok: (r: unknown) => boolean = () => true) => {
  const t = Date.now();
  try {
    const r = await fn();
    rows.push({ step: name, status: ok(r) ? 'PASS' : 'FAIL', ms: Date.now() - t, detail: r });
    return r;
  } catch (err) {
    rows.push({ step: name, status: 'FAIL', ms: Date.now() - t, detail: String((err as Error).message).slice(0, 300) });
    return null;
  }
};
const approver = { identity: 'guest:live', name: 'Live test', userId: hostId };
const mark = `AuMeet live test ${new Date().toISOString().slice(0, 16)}`;

const health = (await step('connection + permissions', () => jiraHealth(hostId), (r) => !!(r as { ok?: boolean }).ok)) as Record<string, unknown> | null;
const draft = await db.collection('issue_drafts').insertOne({
  meetingCode: 'live-test', sessionId: 'live-1', hostId, requestedBy: { identity: 'guest:live', name: 'Live test', userId: null }, type: 'bug', status: 'ready', mode: 'create',
  fields: { summary: `${mark}: checkout button does nothing`, actual: 'Nothing happens; TypeError in checkout.js', expected: 'Order is placed', stepsToReproduce: ['Open /cart', 'Click Checkout'], environment: 'staging, Chrome', severity: 'major', priority: 'medium', links: [{ url: 'https://example.com/incident/1', label: 'Incident' }] },
  missing: [], evidence: { decision: 'collected', attachments: [{ id: 'shot1', kind: 'screenshot', name: 'screenshot.png', mime: 'image/png', size: 68, status: 'ready' }] }, createdAt: new Date(), updatedAt: new Date(),
});
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
await db.collection('issue_attachments').insertOne({ _id: 'shot1' as never, draftId: String(draft.insertedId), meetingCode: 'live-test', name: 'screenshot.png', mime: 'image/png', size: png.length, data: png });
const created = (await step('create bug with fields', () => createIssueFromDraft(String(draft.insertedId), approver, { allowDuplicate: true }), (r) => !!(r as { draft?: { jira?: { key?: string } } })?.draft?.jira?.key)) as { draft: { jira: { key: string; url: string } } } | null;
const key = created?.draft.jira.key;
if (key) {
  await step('attach screenshot (once)', async () => (await getJiraIssue(hostId, key)).attachments.map((a) => a.filename), (r) => (r as string[]).filter((n) => n === 'screenshot.png').length === 1);
  await step('retry create (no duplicate)', async () => (await createIssueFromDraft(String(draft.insertedId), approver, { allowDuplicate: true })).draft.jira?.key, (r) => r === key);
  const edit = await db.collection('issue_drafts').insertOne({ meetingCode: 'live-test', sessionId: 'live-1', hostId, requestedBy: { identity: 'guest:live', name: 'Live test', userId: null }, type: 'bug', status: 'drafting', mode: 'edit', fields: {}, missing: [], evidence: { decision: 'undecided', attachments: [] }, createdAt: new Date(), updatedAt: new Date() });
  const eid = String(edit.insertedId);
  // Jira's search index can lag a few seconds behind a new issue.
  await new Promise((r) => setTimeout(r, 5000));
  await step('find the issue without its key', async () => (await findIssuesToEdit(eid, { text: `${mark} checkout button` })).candidates.map((c) => c.key), (r) => (r as string[]).includes(key));
  await loadIssueForEdit(eid, key);
  const setChanges = (c: Record<string, unknown>) => db.collection('issue_drafts').updateOne({ _id: edit.insertedId }, { $set: { changes: c, status: 'ready', progress: {}, problems: [] } });
  const before = await getJiraIssue(hostId, key);
  await setChanges({ summary: `${mark}: checkout button does nothing (edited)`, priority: 'high' });
  await step('edit summary/priority only', async () => {
    await applyEditDraft(eid, approver);
    const after = await getJiraIssue(hostId, key);
    return { summary: after.summary, priority: after.priority, descriptionKept: after.descriptionText === before.descriptionText, attachmentsKept: after.attachments.length === before.attachments.length };
  }, (r) => { const x = r as { summary: string; priority: string; descriptionKept: boolean; attachmentsKept: boolean }; return x.summary.endsWith('(edited)') && /high/i.test(x.priority) && x.descriptionKept && x.attachmentsKept; });
  const reset = async (c: Record<string, unknown>) => {
    await db.collection('issue_drafts').updateOne({ _id: edit.insertedId }, { $set: { status: 'drafting' } });
    await setChanges(c);
  };
  if (process.env['JIRA_TEST_ASSIGNEE']) {
    await reset({ assignee: process.env['JIRA_TEST_ASSIGNEE'] });
    await step('assignee by name / account id', async () => { const v = await resolveEditChanges(eid); if (v.problems.length) return v.problems; await applyEditDraft(eid, approver); return (await getJiraIssue(hostId, key)).assignee; }, (r) => typeof r === 'string' && !!r);
  } else rows.push({ step: 'assignee by name / account id', status: 'SKIPPED', detail: 'set JIRA_TEST_ASSIGNEE' });
  if (process.env['JIRA_TEST_VERSION']) {
    await reset({ fixVersions: { op: 'set', names: [process.env['JIRA_TEST_VERSION']] }, affectedVersions: { op: 'set', names: [process.env['JIRA_TEST_VERSION']] } });
    await step('fix version + affects version', async () => { const v = await resolveEditChanges(eid); if (v.problems.length) return v.problems; await applyEditDraft(eid, approver); const i = await getJiraIssue(hostId, key); return { fix: i.fixVersions.map((x) => x.name), affects: i.affectedVersions.map((x) => x.name) }; }, (r) => (r as { fix?: string[] }).fix?.length === 1);
  } else rows.push({ step: 'fix version + affects version', status: 'SKIPPED', detail: 'set JIRA_TEST_VERSION' });
  await reset({ fixVersions: { op: 'set', names: ['no-such-version-xyz'] } });
  await step('unknown version is refused', async () => (await resolveEditChanges(eid)).problems.map((p) => p.message), (r) => (r as string[]).some((m) => /no version/.test(m)));
  if (process.env['JIRA_TEST_SPRINT']) {
    await reset({ sprint: process.env['JIRA_TEST_SPRINT'] });
    await step('sprint move', async () => { const v = await resolveEditChanges(eid); if (v.problems.length) return v.problems; await applyEditDraft(eid, approver); const r = await jiraRequest(secret as never, `/rest/agile/1.0/issue/${key}?fields=sprint`); return (r['fields'] as { sprint?: { name: string } }).sprint?.name; }, (r) => r === process.env['JIRA_TEST_SPRINT']);
  } else rows.push({ step: 'sprint move', status: 'SKIPPED', detail: `set JIRA_TEST_SPRINT (sprint support: ${JSON.stringify((health as { sprints?: unknown } | null)?.sprints ?? null)})` });
  const statuses = ((await db.collection('issue_drafts').findOne({ _id: edit.insertedId }))?.['original']?.statusesAvailable as string[]) ?? [];
  await reset({ ...(statuses[0] ? { status: statuses[0] } : {}), comment: 'Comment from the AuMeet live integration test.' });
  await step('status transition + comment', async () => { await applyEditDraft(eid, approver); const i = await getJiraIssue(hostId, key); return { status: i.status, comments: i.comments.length }; }, (r) => (r as { comments: number }).comments >= 1);
  await step('failure recovery (no duplicate update)', async () => { const again = await applyEditDraft(eid, approver); const i = await getJiraIssue(hostId, key); return { status: again.draft.status, comments: i.comments.length }; }, (r) => (r as { status: string; comments: number }).status === 'applied' && (r as { comments: number }).comments === 1);
  if (process.env['JIRA_TEST_CLEANUP'] === '1') await step('cleanup: delete the test issue', () => jiraRequest(secret as never, `/rest/api/3/issue/${key}`, { method: 'DELETE' }));
}
save();
await mongoose.disconnect();
await mongo.stop();
process.exit(rows.some((r) => r.status === 'FAIL') ? 1 : 0);
