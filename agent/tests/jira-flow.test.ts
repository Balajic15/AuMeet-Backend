import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MongoClient, ObjectId, type Db } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { describeChanges, IssueDesk, type IssueFlowOutput } from '../src/jira/flow.js';
import type { Utterance } from '../src/transcript.js';
import { draftHash } from '../src/jira/draftHash.js';

/*
 * The conversational Jira workflow (agent/src/jira/flow.ts) with a scripted model and a fake AuMeet server:
 * editing an existing issue (find → choose → only the requested changes → preview → approval), links kept apart
 * from images, attachment replacement only after confirmation, and "no screenshot needed".
 */

let mongo: MongoMemoryServer;
let client: MongoClient;
let db: Db;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  client = await MongoClient.connect(mongo.getUri());
  db = client.db('t');
});
afterAll(async () => {
  await client.close();
  await mongo.stop();
});

const blank = (): IssueFlowOutput => ({
  action: 'none', issueType: '',
  fields: { summary: '', description: '', priority: '', severity: '', component: '', environment: '', assignee: '', labels: [], acceptanceCriteria: [], stepsToReproduce: [], expected: '', actual: '', userRole: '', goal: '', benefit: '' },
  clear: [], declined: [], missing: [], evidenceDecision: '', say: '',
  existing: { key: '', searchText: '', createdWithinDays: 0 },
  edit: { summary: '', priority: '', assignee: '', description: '', labels: [], sections: [], fixVersions: { op: '', names: [] }, affectedVersions: { op: '', names: [] }, components: { op: '', names: [] }, createVersions: [], status: '', comment: '', sprint: '', dueDate: '', sprintEdit: { sprint: '', name: '', startDate: '', endDate: '', goal: '', state: '' }, createSprint: { name: '', startDate: '', endDate: '', goal: '', board: '' } },
  links: [], attachment: { intent: '', existingId: '' },
});
const step = (o: Partial<IssueFlowOutput> & { edit?: Partial<IssueFlowOutput['edit']>; fields?: Partial<IssueFlowOutput['fields']> }): IssueFlowOutput => {
  const b = blank();
  return { ...b, ...o, fields: { ...b.fields, ...(o.fields ?? {}) }, edit: { ...b.edit, ...(o.edit ?? {}) }, existing: { ...b.existing, ...(o.existing ?? {}) }, attachment: { ...b.attachment, ...(o.attachment ?? {}) } } as IssueFlowOutput;
};

let script: IssueFlowOutput[] = [];
const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
let candidates: Array<{ key: string; summary: string; status: string; created: string; url: string }> = [];
let applyAnswer: { status: number; body: Record<string, unknown> } = { status: 200, body: {} };
let shot: { name: string; data: Buffer } | null = null;
let validateAnswer: { status: number; body: Record<string, unknown> } = { status: 200, body: { problems: [] } };
/** What the server's search for an issue to link to finds (by key when a key is asked for). */
let relatedFound: Array<{ key: string; summary: string; status: string; created: string; url: string }> = [];
let createAnswer: { status: number; body: Record<string, unknown> } = { status: 200, body: {} };
/** What the Jira project still requires (server: /issues/:id/requirements). */
let requires: Array<{ field: string; name: string; options?: string[] }> = [];
/** The prompts the workflow model was given (latest last). */
const prompts: string[] = [];

const internal = async (path: string, body: unknown) => {
  posts.push({ path, body: body as Record<string, unknown> });
  const id = /\/issues\/([a-f0-9]+)\//.exec(path)?.[1];
  if (path.endsWith('/find')) {
    await db.collection('issue_drafts').updateOne({ _id: new ObjectId(id) }, { $set: { mode: 'edit', candidates } });
    return { status: 200, body: { candidates } };
  }
  if (path.endsWith('/load')) {
    const key = (body as { key: string }).key;
    const c = candidates.find((x) => x.key === key)!;
    await db.collection('issue_drafts').updateOne(
      { _id: new ObjectId(id) },
      { $set: { target: { key, url: c.url, summary: c.summary }, original: { summary: c.summary, priority: 'Medium', labels: ['web'], attachments: [{ id: '900', filename: 'old-screenshot.png' }] }, candidates: [], status: 'drafting' } },
    );
    return { status: 200, body: { draft: { target: { key, summary: c.summary } } } };
  }
  if (path.endsWith('/related')) {
    const key = (body as { key?: string }).key;
    const found = key ? relatedFound.filter((c) => c.key === key) : relatedFound;
    await db.collection('issue_drafts').updateOne({ _id: new ObjectId(id) }, { $push: { relatedCandidates: { $each: found } } } as never);
    return { status: 200, body: { candidates: found } };
  }
  if (path.endsWith('/create')) return createAnswer;
  if (path.endsWith('/requirements')) {
    await db.collection('issue_drafts').updateOne({ _id: new ObjectId(id) }, { $set: { jiraRequires: requires } });
    return { status: 200, body: { missing: requires, known: true } };
  }
  if (path.endsWith('/apply')) return applyAnswer;
  if (path.endsWith('/validate')) return validateAnswer;
  return { status: 404, body: { message: 'unexpected' } };
};

function desk() {
  return new IssueDesk({
    db, meetingCode: 'abc-defg-hij', sessionId: 's1', hostId: () => 'host1', transcript: () => [], screen: () => null, internal,
    screenshot: async () => shot, screenTrack: () => null, onChange: () => {},
    call: (async (_schema: unknown, opts: { system: string; prompt: string }) => {
      // Outcomes are phrased by the model: echo the situation so the test can read it.
      if (opts.system.startsWith('You are the meeting assistant.')) return { say: `PHRASE: ${/Situation: (.*)$/s.exec(opts.prompt)?.[1] ?? ''}` };
      prompts.push(opts.prompt);
      const next = script.shift();
      if (!next) throw new Error('no scripted step');
      return next;
    }) as never,
  });
}

let n = 0;
const line = (text: string): Utterance => ({ id: ++n, speakerId: 'guest:ravi', speakerName: 'Ravi', userId: null, isAgent: false, channel: 'voice', text, language: 'en', at: Date.now() }) as Utterance;
const ravi = { identity: 'guest:ravi', name: 'Ravi', userId: null };
const draftRow = async () => (await db.collection('issue_drafts').find().sort({ createdAt: -1 }).limit(1).toArray())[0]!;

beforeEach(async () => {
  await db.dropDatabase();
  script = [];
  posts.length = 0;
  shot = null;
  validateAnswer = { status: 200, body: { problems: [] } };
  relatedFound = [];
  createAnswer = { status: 200, body: {} };
  requires = [];
  prompts.length = 0;
  candidates = [
    { key: 'SHOP-41', summary: 'Checkout button misaligned', status: 'To Do', created: '2026-11-26T10:00:00Z', url: 'https://acme.atlassian.net/browse/SHOP-41' },
    { key: 'SHOP-42', summary: 'Checkout fails with a card error', status: 'In Progress', created: '2026-11-26T11:00:00Z', url: 'https://acme.atlassian.net/browse/SHOP-42' },
  ];
  applyAnswer = { status: 200, body: { draft: { status: 'applied', target: { key: 'SHOP-42', url: 'https://acme.atlassian.net/browse/SHOP-42' } }, changes: ['priority: "Medium" → "High"'] } };
});

describe('editing an existing Jira issue from the conversation', () => {
  it('asks which issue when several match, changes nothing before the choice, then records only the requested fields', async () => {
    const d = desk();
    script.push(step({ action: 'find_existing', existing: { key: '', searchText: 'checkout bug', createdWithinDays: 4 }, edit: { priority: 'high' } }));
    let r = await d.handle(line('Update the checkout ticket we created three days ago – make it high priority'), ravi, 'update the checkout ticket');
    expect(r.say).toContain('Several existing issues match');
    expect(r.say).toContain('SHOP-41');
    expect(posts.map((p) => p.path.split('/').pop())).toEqual(['find']);
    expect(posts[0]!.body).toMatchObject({ text: 'checkout bug', createdWithinDays: 4 });
    // Not created as a new issue, and nothing changed yet.
    let row = await draftRow();
    expect(row['mode']).toBe('edit');
    expect(row['changes'] ?? {}).toEqual({});

    script.push(step({ action: 'select_issue', existing: { key: 'SHOP-42', searchText: '', createdWithinDays: 0 }, edit: { priority: 'high' } }));
    r = await d.handle(line('The card error one, 42'), ravi);
    expect(r.say).toContain('Opened SHOP-42');
    row = await draftRow();
    expect(row['target'].key).toBe('SHOP-42');
    expect(row['changes']).toEqual({ priority: 'high' }); // only what was asked
    expect(describeChanges(d.active!)).toEqual(['priority: "Medium" -> "high"']);
  });

  it('never saves before the preview, and reports success only when the server confirms', async () => {
    candidates = candidates.slice(1);
    const d = desk();
    script.push(step({ action: 'find_existing', existing: { key: 'SHOP-42', searchText: '', createdWithinDays: 0 }, edit: { summary: 'Checkout fails for Visa cards' } }));
    await d.handle(line('Edit SHOP-42, call it "Checkout fails for Visa cards"'), ravi, 'edit SHOP-42');
    // An approval without a preview first: read back, don't save.
    script.push(step({ action: 'apply_changes' }));
    let r = await d.handle(line('save it'), ravi);
    expect(posts.some((p) => p.path.endsWith('/apply'))).toBe(false);
    expect(r.say).toContain('read back the changes to SHOP-42');
    expect((await draftRow())['status']).toBe('ready');

    applyAnswer = { status: 502, body: { message: 'Jira answered 503' } };
    script.push(step({ action: 'apply_changes' }));
    r = await d.handle(line('yes, save it'), ravi);
    expect(r.say).toContain('were not saved in Jira: Jira answered 503');

    applyAnswer = { status: 200, body: { draft: { status: 'applied', target: { key: 'SHOP-42', url: 'https://acme.atlassian.net/browse/SHOP-42' } }, changes: ['summary changed'] } };
    await db.collection('issue_drafts').updateOne({}, { $set: { status: 'ready' } });
    script.push(step({ action: 'apply_changes' }));
    r = await d.handle(line('yes, save it'), ravi);
    expect(r.say).toContain('Jira confirmed the update of SHOP-42');
    // The approval names who said it, how, and the fingerprint of the preview that was read out.
    const row = await draftRow();
    expect(posts.filter((p) => p.path.endsWith('/apply')).at(-1)!.body).toEqual({ approver: ravi, via: 'voice', previewHash: row['preview'].hash });
    expect(row['preview'].hash).toBe(draftHash(row));
  });

  it('when the server says the draft changed after the preview, nothing is saved and the new version is read back', async () => {
    const d = desk();
    candidates = candidates.filter((c) => c.key === 'SHOP-42');
    script.push(step({ action: 'find_existing', existing: { key: 'SHOP-42', searchText: '', createdWithinDays: 0 }, edit: { priority: 'high' } }));
    await d.handle(line('Make SHOP-42 high priority'), ravi, 'make SHOP-42 high priority');
    const shown = (await draftRow())['preview'].hash as string;
    // Someone changes the draft in the panel after it was read out.
    await db.collection('issue_drafts').updateOne({}, { $set: { status: 'ready', 'changes.summary': 'Checkout broken for everyone' } });
    await d.reload(); // the panel's change reaches the agent (aumeet.issue notification)
    applyAnswer = { status: 409, body: { message: 'changed', details: { reason: 'preview_changed' } } };
    script.push(step({ action: 'apply_changes' }));
    const r = await d.handle(line('yes, save it'), ravi);
    expect(posts.filter((p) => p.path.endsWith('/apply')).at(-1)!.body['previewHash']).toBe(shown);
    expect(r.say).toContain('changed after they were read back');
    // The version read back now is the one an approval will cover.
    const row = await draftRow();
    expect(row['preview'].hash).toBe(draftHash(row));
    expect(row['preview'].hash).not.toBe(shown);
  });

  it('replaces a screenshot only through a confirmed replace operation and keeps links separate', async () => {
    candidates = candidates.slice(1);
    const d = desk();
    script.push(step({ action: 'find_existing', existing: { key: 'SHOP-42', searchText: '', createdWithinDays: 0 } }));
    await d.handle(line('Change the screenshot in SHOP-42'), ravi, 'change the screenshot in SHOP-42');
    script.push(step({ action: 'update', attachment: { intent: 'replace', existingId: '900' }, links: [{ op: 'add', url: 'https://status.acme.dev/incident/7', oldUrl: '', label: 'Incident' }, { op: 'add', url: 'javascript:alert(1)', oldUrl: '', label: '' }] }));
    await d.handle(line('Replace the old screenshot, and add the incident link https://status.acme.dev/incident/7'), ravi);
    let row = await draftRow();
    expect(row['pendingReplace']).toBe('900');
    // Only the http(s) link, exactly as given; no image URL anywhere.
    expect(row['linkOps']).toEqual([{ op: 'add', url: 'https://status.acme.dev/incident/7', label: 'Incident', done: false }]);
    expect(row['attachmentOps'] ?? []).toEqual([]);

    shot = { name: 'screen.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) };
    script.push(step({ action: 'capture_screenshot' }));
    await d.handle(line('ok take the screenshot now'), ravi);
    row = await draftRow();
    expect(row['attachmentOps']).toEqual([expect.objectContaining({ op: 'replace', jiraAttachmentId: '900', filename: 'screen.png', done: false })]);
    expect(row['pendingReplace']).toBeUndefined();
    expect(await db.collection('issue_attachments').countDocuments()).toBe(1);
    expect(describeChanges(d.active!)).toEqual(['add link https://status.acme.dev/incident/7', 'replace attachment 900 with screen.png']);
  });
});

describe('creating an issue: links, attachments and "no screenshot needed"', () => {
  it('stores requested links in the fields (never invented), and skips evidence when declined', async () => {
    const d = desk();
    script.push(step({ action: 'start', issueType: 'bug', fields: { summary: 'Login fails on staging' }, links: [{ op: 'add', url: 'https://staging.acme.dev/login', oldUrl: '', label: '' }] }));
    await d.handle(line('Create a Jira bug: login fails on staging, add the link https://staging.acme.dev/login'), ravi, 'create a bug');
    script.push(step({ action: 'no_attachment' }));
    await d.handle(line('No screenshot is required'), ravi);
    const row = await draftRow();
    expect(row['mode']).toBe('create');
    expect(row['fields'].links).toEqual([{ url: 'https://staging.acme.dev/login' }]);
    expect(row['evidence'].decision).toBe('none');
    expect(row['evidence'].attachments).toEqual([]);
    // nothing written: only the read-only check of what the Jira project requires
    expect(posts.filter((p) => !p.path.endsWith('/requirements'))).toEqual([]);
  });

  it('a screenshot request without a visible shared screen captures nothing', async () => {
    const d = desk();
    script.push(step({ action: 'start', issueType: 'bug', fields: { summary: 'Cart empties' } }));
    await d.handle(line('Create a bug, the cart empties'), ravi, 'create a bug');
    script.push(step({ action: 'capture_screenshot' }));
    const r = await d.handle(line('I will show you the bug, take a screenshot'), ravi);
    expect(r.say).toContain('nobody is sharing a screen');
    expect(await db.collection('issue_attachments').countDocuments()).toBe(0);
  });
});

describe('Jira operations that must be checked first', () => {
  it('an assignee or version Jira cannot match becomes a question, and nothing is saved', async () => {
    candidates = candidates.slice(1);
    const d = desk();
    validateAnswer = { status: 200, body: { problems: [{ field: 'assignee', message: 'Several people match "Ravi".', options: ['Ravi Kumar <ravi@acme.dev>', 'Ravi Shankar <ravi.s@acme.dev>'] }] } };
    script.push(step({ action: 'find_existing', existing: { key: 'SHOP-42', searchText: '', createdWithinDays: 0 }, edit: { assignee: 'Ravi', fixVersions: { op: 'set', names: ['Release 2.0'] } } }));
    const r = await d.handle(line('Assign SHOP-42 to Ravi and set the fix version to Release 2.0'), ravi, 'assign SHOP-42');
    expect(r.say).toContain('Several people match');
    expect(r.say).toContain('Ravi Shankar');
    const row = await draftRow();
    expect(row['changes']).toMatchObject({ assignee: 'Ravi', fixVersions: { op: 'set', names: ['Release 2.0'] } });
    expect(posts.map((p) => p.path.split('/').pop())).toEqual(['find', 'load', 'validate']);

    // The answer is used at once, checked again, and nothing is saved before the approval.
    validateAnswer = { status: 200, body: { problems: [] } };
    script.push(step({ action: 'show_preview', edit: { assignee: 'ravi@acme.dev' }, say: 'Assign to Ravi Kumar and set fix version Release 2.0 – shall I save?' }));
    const r2 = await d.handle(line('Ravi Kumar, the one with ravi@acme.dev'), ravi);
    expect(r2.say).toContain('shall I save');
    expect((await draftRow())['status']).toBe('ready');
    expect(posts.some((p) => p.path.endsWith('/apply'))).toBe(false);
  });
});

describe('the participants decide what goes into the ticket', () => {
  it('"don\'t include the environment" removes it and it is never filled or asked for again; "no" to a screenshot is final', async () => {
    const d = desk();
    script.push(step({ action: 'start', issueType: 'bug', fields: { summary: 'Dropdown overlaps the page', environment: 'staging, Chrome', actual: 'The menu covers the page' }, say: 'Which browser?' }));
    await d.handle(line('Create a bug: the dropdown overlaps the page on staging in Chrome'), ravi, 'create a bug');
    expect((await draftRow())['fields']['environment']).toBe('staging, Chrome');

    script.push(step({ action: 'update', clear: ['environment'], declined: ['environment'], say: 'Okay, no environment.' }));
    await d.handle(line("Don't include the environment"), ravi);
    let row = await draftRow();
    expect(row['fields']['environment']).toBeUndefined();
    expect(row['declined']).toEqual(['environment']);

    // A later turn where the model fills it again from the conversation: ignored.
    script.push(step({ action: 'update', fields: { environment: 'staging', severity: 'major' }, declined: ['screenshot'], evidenceDecision: 'none', say: 'No screenshot then.' }));
    await d.handle(line('No screenshot, it is major'), ravi);
    row = await draftRow();
    expect(row['fields']['environment']).toBeUndefined();
    expect(row['fields']['severity']).toBe('major');
    expect(row['declined']).toEqual(['environment', 'screenshot']);
    expect(row['evidence'].decision).toBe('none');
  });

  it('the model is told what was declined (never ask for it again)', async () => {
    const d = desk();
    let prompt = '';
    script.push(step({ action: 'start', issueType: 'story', fields: { summary: 'Price filter' }, declined: ['business value'], say: 'Got it.' }));
    await d.handle(line('Create a story for a price filter, no business value needed'), ravi, 'create a story');
    const d2 = new IssueDesk({
      db, meetingCode: 'abc-defg-hij', sessionId: 's1', hostId: () => 'host1', transcript: () => [], screen: () => null, internal,
      screenshot: async () => null, screenTrack: () => null, onChange: () => {},
      call: (async (_s: unknown, o: { system: string; prompt: string }) => {
        if (!o.system.startsWith('You are the meeting assistant.')) prompt = o.prompt;
        return step({ action: 'none' });
      }) as never,
    });
    await d2.reload();
    await d2.handle(line('okay'), ravi);
    expect(prompt).toContain('"DECLINED":["business value"]');
  });
});

describe('linking a new issue to an earlier one', () => {
  const auth = { key: 'SHOP-7', summary: 'Authentication fails after password reset', status: 'To Do', created: '2026-12-07T09:00:00Z', url: 'https://acme.atlassian.net/browse/SHOP-7' };
  const auth2 = { ...auth, key: 'SHOP-8', summary: 'Authentication times out on mobile' };
  const related = (r: Partial<{ key: string; searchText: string; createdWithinDays: number }>) => ({ related: { key: '', searchText: '', createdWithinDays: 0, ...r } });
  const bug = { action: 'start' as const, issueType: 'bug' as const, fields: { summary: 'Login fails', actual: 'Error 500' } };

  it('links only an issue the server found: one match is added and named', async () => {
    relatedFound = [auth];
    const d = desk();
    script = [step({ ...bug, ...related({ searchText: 'the authentication failure from Monday', createdWithinDays: 3 }) })];
    const r = await d.handle(line('Create a bug for the login issue and link it to the authentication failure from Monday'), ravi, undefined, true);
    expect(posts.find((p) => p.path.endsWith('/related'))!.body).toMatchObject({ text: 'the authentication failure from Monday', createdWithinDays: 3 });
    expect((await draftRow())['fields'].relatedIssues).toEqual(['SHOP-7']);
    expect(r.say).toContain('SHOP-7');
  });

  it('several matches: asks which one and links nothing until they choose', async () => {
    relatedFound = [auth, auth2];
    const d = desk();
    script = [step({ ...bug, ...related({ searchText: 'authentication issue' }) })];
    const r = await d.handle(line('Log a bug and link it to the authentication issue'), ravi, undefined, true);
    expect(r.say).toMatch(/SHOP-7.*SHOP-8/);
    expect((await draftRow())['fields'].relatedIssues).toBeUndefined();
    script = [step({ action: 'update', ...related({ key: 'SHOP-8' }) })];
    await d.handle(line('The mobile one, SHOP-8'), ravi);
    expect(posts.filter((p) => p.path.endsWith('/related')).at(-1)!.body).toMatchObject({ key: 'SHOP-8' });
    expect((await draftRow())['fields'].relatedIssues).toEqual(['SHOP-8']);
  });

  it('a key Jira does not have is not added (never invented); they are asked for the right one', async () => {
    const d = desk();
    script = [step({ ...bug, ...related({ key: 'SHOP-99' }) })];
    const r = await d.handle(line('Link it to SHOP-99'), ravi, undefined, true);
    expect((await draftRow())['fields'].relatedIssues).toBeUndefined();
    expect(r.say).toMatch(/No existing Jira issue matched/);
  });

  it('"don\'t link it" removes the link before anything is created', async () => {
    relatedFound = [auth];
    const d = desk();
    script = [step({ ...bug, ...related({ key: 'SHOP-7' }) })];
    await d.handle(line('Bug for the login issue, relates to SHOP-7'), ravi, undefined, true);
    expect((await draftRow())['fields'].relatedIssues).toEqual(['SHOP-7']);
    script = [step({ action: 'update', clear: ['relatedIssues'] })];
    await d.handle(line('Actually, do not link it'), ravi);
    expect((await draftRow())['fields'].relatedIssues).toBeUndefined();
  });

  it('after creating, says which links were made and which could not be', async () => {
    const d = desk();
    script = [step(bug)];
    await d.handle(line('Create a bug for the login issue'), ravi, undefined, true);
    createAnswer = { status: 200, body: { draft: { jira: { key: 'SHOP-42', url: 'https://acme.atlassian.net/browse/SHOP-42', linked: ['SHOP-7'] }, linkProblems: [{ key: 'SHOP-9', reason: 'You do not have permission to link issues.' }] } } };
    script = [step({ action: 'create' })];
    const r = await d.handle(line('Yes, create it'), ravi);
    expect(r.say).toContain('SHOP-42');
    expect(r.say).toMatch(/linked to SHOP-7/);
    expect(r.say).toMatch(/SHOP-9.*permission/);
  });
});

describe('what the Jira project requires', () => {
  const bug = { action: 'start' as const, issueType: 'bug' as const, fields: { summary: 'Login fails', actual: 'Error 500' } };
  const versions = { field: 'versions', name: 'Affects versions', options: ['2.4', '2.5'] };

  it('is shown to the model once known, so it asks for it', async () => {
    requires = [versions];
    const d = desk();
    script = [step(bug)];
    await d.handle(line('Log a bug: login fails with error 500'), ravi, undefined, true);
    expect(posts.some((p) => p.path.endsWith('/requirements'))).toBe(true);
    script = [step({ action: 'update', fields: { stepsToReproduce: ['Open /login'] } })];
    await d.handle(line('It happens when you open the login page'), ravi);
    expect(prompts.at(-1)).toContain('"jiraRequires":[{"field":"versions","name":"Affects versions","options":["2.4","2.5"]}]');
  });

  it('asks for it instead of reading back the preview – nothing is ready to approve yet', async () => {
    requires = [versions];
    const d = desk();
    script = [step(bug)];
    await d.handle(line('Log a bug: login fails with error 500'), ravi, undefined, true);
    script = [step({ action: 'show_preview', say: 'Here is the ticket: …' })];
    const r = await d.handle(line('That is all, show me the ticket'), ravi);
    expect((await draftRow())['status']).toBe('drafting');
    expect((await draftRow())['preview']).toBeUndefined();
    expect(r.say).toMatch(/Affects versions.*2\.4.*2\.5/);
  });

  it('once given, the preview goes ahead', async () => {
    requires = [versions];
    const d = desk();
    script = [step(bug)];
    await d.handle(line('Log a bug: login fails with error 500'), ravi, undefined, true);
    requires = [];
    script = [step({ action: 'show_preview', fields: { affectedVersions: ['2.4'] }, say: 'Here is the ticket: …' })];
    const r = await d.handle(line('It is in 2.4. Show me the ticket'), ravi);
    expect((await draftRow())['fields'].affectedVersions).toEqual(['2.4']);
    expect((await draftRow())['status']).toBe('ready');
    expect(r.say).toBe('Here is the ticket: …');
  });

  it('a create Jira refuses for a required field says exactly what is needed', async () => {
    const d = desk();
    script = [step(bug)];
    await d.handle(line('Log a bug: login fails with error 500'), ravi, undefined, true);
    createAnswer = { status: 422, body: { message: 'Jira needs before creating: Assignee', details: { required: [{ field: 'assignee', name: 'Assignee', options: ['Ravi Kumar', 'Ravi Shankar'] }] } } };
    script = [step({ action: 'create' })];
    const r = await d.handle(line('Yes, create it'), ravi);
    expect(r.say).toMatch(/Assignee.*Ravi Kumar.*Ravi Shankar/);
    expect(r.say).not.toMatch(/The Jira issue was created/);
  });
});
