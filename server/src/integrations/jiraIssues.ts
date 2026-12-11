import { callJson, IntegrationError } from './errors.js';
import { jiraConnection, jiraRequest, type JiraSecret } from './projectTools.js';

/*
 * Full Jira issues (bugs, stories, tasks) for the conversational workflow: rich fields, Atlassian Document Format
 * description with sections, assignee lookup, attachments, and a search for likely duplicates. Optional fields the
 * project doesn't support (priority, components, assignee …) are dropped and the request retried once, so a ticket
 * is never lost because one field doesn't exist on that screen.
 */

export interface IssueFields {
  summary?: string;
  description?: string;
  priority?: string;
  severity?: string;
  component?: string;
  environment?: string;
  assignee?: string;
  labels?: string[];
  acceptanceCriteria?: string[];
  stepsToReproduce?: string[];
  expected?: string;
  actual?: string;
  userRole?: string;
  goal?: string;
  benefit?: string;
  /** Links a participant explicitly asked to add (never attachment URLs). */
  links?: Array<{ url: string; label?: string }>;
  /** Keys of earlier issues to link the new one to ("relates to") – only keys the server found (relatedCandidates). */
  relatedIssues?: string[];
  /** Versions as said; matched against the project's versions (only needed when the project requires them). */
  affectedVersions?: string[];
  fixVersions?: string[];
}

export type IssueType = 'bug' | 'story' | 'task';

type Node = Record<string, unknown>;
const text = (t: string): Node => ({ type: 'text', text: t });
const para = (t: string): Node => ({ type: 'paragraph', content: [text(t)] });
const heading = (t: string): Node => ({ type: 'heading', attrs: { level: 3 }, content: [text(t)] });
const list = (items: string[], ordered = false): Node => ({
  type: ordered ? 'orderedList' : 'bulletList',
  content: items.map((i) => ({ type: 'listItem', content: [para(i)] })),
});
const linkText = (url: string, label?: string): Node => ({ type: 'text', text: label || url, marks: [{ type: 'link', attrs: { href: url } }] });
const linkList = (links: Array<{ url: string; label?: string }>): Node => ({
  type: 'bulletList',
  content: links.map((l) => ({ type: 'listItem', content: [{ type: 'paragraph', content: [linkText(l.url, l.label)] }] })),
});
/** Only http(s) links are ever written. */
export const safeUrl = (u: string): boolean => /^https?:\/\/[^\s<>"]+$/i.test(u.trim());

/** The description as Jira expects it: sections for steps, expected/actual, environment, acceptance criteria. */
export function descriptionAdf(type: IssueType, f: IssueFields, extra: { meetingLink?: string; evidenceNote?: string } = {}): Node {
  const content: Node[] = [];
  if (type === 'story' && (f.userRole || f.goal || f.benefit)) {
    content.push(para(`As ${f.userRole || 'a user'}, I want ${f.goal || '…'}${f.benefit ? `, so that ${f.benefit}` : ''}.`));
  }
  if (f.description) for (const line of f.description.split('\n').filter(Boolean)) content.push(para(line));
  if (f.stepsToReproduce?.length) content.push(heading('Steps to reproduce'), list(f.stepsToReproduce, true));
  if (f.expected) content.push(heading('Expected result'), para(f.expected));
  if (f.actual) content.push(heading('Actual result'), para(f.actual));
  if (f.environment) content.push(heading('Environment'), para(f.environment));
  if (f.severity) content.push(heading('Severity'), para(f.severity));
  if (f.acceptanceCriteria?.length) content.push(heading('Acceptance criteria'), list(f.acceptanceCriteria));
  // Links only when a participant asked for them; images go in as attachments, never as URLs here.
  const links = (f.links ?? []).filter((l) => safeUrl(l.url));
  if (links.length) content.push(heading('Links'), linkList(links));
  if (extra.evidenceNote) content.push(para(extra.evidenceNote));
  if (extra.meetingLink) content.push(para(`Created by AuMeet from a meeting: ${extra.meetingLink}`));
  return { type: 'doc', version: 1, content: content.length ? content : [para(f.summary ?? '')] };
}

const PRIORITY: Record<string, string> = { highest: 'Highest', critical: 'Highest', blocker: 'Highest', high: 'High', medium: 'Medium', normal: 'Medium', low: 'Low', lowest: 'Lowest', trivial: 'Lowest' };
const TYPE_NAMES: Record<IssueType, string[]> = { bug: ['Bug', 'Defect'], story: ['Story', 'User Story'], task: ['Task'] };

/** The project's issue type that matches (falls back to Task); `id` when Jira gave one. */
async function issueTypeFor(s: JiraSecret, projectKey: string, type: IssueType): Promise<{ name: string; exact: boolean; id?: string }> {
  try {
    const r = await jiraRequest(s, `/rest/api/3/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes?maxResults=50`);
    const types = ((r['issueTypes'] ?? r['values']) as Array<{ id?: string; name: string }> | undefined) ?? [];
    const named = (n: string) => types.find((x) => x.name.toLowerCase() === n.toLowerCase());
    const hit = TYPE_NAMES[type].map(named).find(Boolean);
    const pick = hit ?? named('task') ?? types[0];
    return { name: pick?.name ?? 'Task', exact: !!hit, ...(pick?.id ? { id: String(pick.id) } : {}) };
  } catch {
    return { name: TYPE_NAMES[type][0]!, exact: true };
  }
}

/** A field the project requires for this issue type that is not filled yet – asked for, with the options Jira has. */
export interface MissingField {
  field: string;
  name: string;
  options?: string[];
}

/** The project's required fields for a new issue: what is still missing, and the Jira values of those that are filled. */
export interface Requirements {
  missing: MissingField[];
  values: Record<string, unknown>;
  /** Field ids the project requires (never dropped to get past a 400). */
  required: string[];
}

/** Fields AuMeet always sends (or Jira fills itself). */
const ALWAYS_SENT = new Set(['project', 'issuetype', 'summary', 'description', 'labels']);

/**
 * What the project requires for this issue type (create metadata), checked against the draft: required fields
 * without a default are matched against Jira's own lists (assignable people, versions, components) – one match is
 * used, several or none become a question with the options. Null when the metadata could not be read (the issue is
 * then created as before and Jira's answer decides).
 */
export async function createRequirements(hostId: string, type: IssueType, f: IssueFields): Promise<Requirements | null> {
  const conn = await jiraConnection(hostId);
  const projectKey = conn?.config['projectKey'];
  if (!conn || !projectKey) return null;
  const s = conn.secret;
  const issueType = await issueTypeFor(s, projectKey, type);
  if (!issueType.id) return null;
  let meta: Array<{ fieldId?: string; key?: string; name?: string; required?: boolean; hasDefaultValue?: boolean }>;
  try {
    const r = await jiraRequest(s, `/rest/api/3/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes/${encodeURIComponent(issueType.id)}?maxResults=200`);
    meta = (r['fields'] ?? r['values']) as typeof meta;
    if (!Array.isArray(meta)) return null;
  } catch {
    return null;
  }
  const out: Requirements = { missing: [], values: {}, required: [] };
  const names = (xs: Array<{ name: string }>) => xs.map((x) => x.name).slice(0, 8);
  for (const m of meta) {
    const id = m.fieldId ?? m.key ?? '';
    if (!id || !m.required || m.hasDefaultValue || ALWAYS_SENT.has(id)) continue;
    out.required.push(id);
    const name = m.name ?? id;
    const ask = (options?: string[]) => out.missing.push({ field: id, name, ...(options ? { options } : {}) });
    if (id === 'assignee') {
      if (!f.assignee?.trim()) { ask(); continue; }
      const people = await callJson<Array<{ accountId: string; displayName?: string; active?: boolean }>>(
        `https://${s.site}/rest/api/3/user/assignable/search?project=${encodeURIComponent(projectKey)}&query=${encodeURIComponent(f.assignee)}&maxResults=10`,
        { headers: auth(s) },
        'Jira',
      ).then((r) => (Array.isArray(r) ? r : []).filter((u) => u.active !== false).map((u) => ({ accountId: u.accountId, name: u.displayName ?? u.accountId })), () => []);
      const hit = matchByName(people, f.assignee);
      if (hit.length === 1) out.values['assignee'] = { accountId: hit[0]!.accountId };
      else ask(names(hit.length ? hit : people));
    } else if (id === 'versions' || id === 'fixVersions') {
      const said = (id === 'versions' ? f.affectedVersions : f.fixVersions) ?? [];
      const all = (await projectVersions(hostId, projectKey).catch(() => [])).filter((v) => !v.archived);
      const open = all.filter((v) => !v.released);
      const hits = said.map((x) => matchByName(all, x));
      if (said.length && hits.every((h) => h.length === 1)) out.values[id] = hits.map((h) => ({ id: h[0]!.id }));
      else ask(names(open.length ? open : all));
    } else if (id === 'components') {
      const all = await projectComponents(hostId, projectKey).catch(() => []);
      const hit = f.component ? matchByName(all, f.component) : [];
      if (hit.length === 1) out.values['components'] = [{ id: hit[0]!.id }];
      else ask(names(all));
    } else if (id === 'priority') {
      const p = f.priority ? PRIORITY[f.priority.toLowerCase()] : undefined;
      if (p) out.values['priority'] = { name: p };
      else ask(['Highest', 'High', 'Medium', 'Low', 'Lowest']);
    } else if (id === 'environment' && f.environment?.trim()) {
      out.values['environment'] = { type: 'doc', version: 1, content: [para(f.environment.trim())] };
    } else {
      ask();
    }
  }
  return out;
}

async function accountIdFor(s: JiraSecret, who: string): Promise<string | null> {
  try {
    const r = await callJson<Array<{ accountId: string; displayName?: string }>>(
      `https://${s.site}/rest/api/3/user/search?query=${encodeURIComponent(who)}&maxResults=2`,
      { headers: { Authorization: `Basic ${Buffer.from(`${s.email}:${s.token}`).toString('base64')}`, Accept: 'application/json' } },
      'Jira',
    );
    return r.length === 1 ? r[0]!.accountId : null; // ambiguous → leave unassigned
  } catch {
    return null;
  }
}

export interface CreatedIssue {
  key: string;
  id: string;
  url: string;
  /** Optional fields Jira refused (left out). */
  dropped: string[];
}

/** Create the issue; unsupported optional fields are removed and the call retried once. */
export async function createJiraIssue(
  hostId: string,
  type: IssueType,
  f: IssueFields,
  extra: { meetingLink?: string; evidenceNote?: string; ref?: string; requirements?: Requirements | null } = {},
): Promise<CreatedIssue> {
  const conn = await jiraConnection(hostId);
  if (!conn) throw new IntegrationError('Jira is not connected for this meeting\'s host', false, true);
  const projectKey = conn.config['projectKey'];
  if (!projectKey) throw new IntegrationError('Choose a Jira project in Account → Integrations first', false);
  const s = conn.secret;
  const issueType = await issueTypeFor(s, projectKey, type);
  const assignee = f.assignee ? await accountIdFor(s, f.assignee) : null;
  const fields: Record<string, unknown> = {
    project: { key: projectKey },
    issuetype: { name: issueType.name },
    summary: (f.summary ?? '').slice(0, 250),
    description: descriptionAdf(type, f, { ...extra, ...(issueType.exact ? {} : { evidenceNote: [extra.evidenceNote, `Requested as a ${type}.`].filter(Boolean).join(' ') }) }),
    labels: [...new Set(['aumeet', ...(extra.ref ? [refLabel(extra.ref)] : []), ...(f.labels ?? [])].map((l) => l.trim().replace(/\s+/g, '-')).filter(Boolean))].slice(0, 10),
    ...(f.priority && PRIORITY[f.priority.toLowerCase()] ? { priority: { name: PRIORITY[f.priority.toLowerCase()] } } : {}),
    ...(f.component ? { components: [{ name: f.component }] } : {}),
    ...(assignee ? { assignee: { accountId: assignee } } : {}),
    // Required fields as matched against the project (createRequirements).
    ...(extra.requirements?.values ?? {}),
  };
  const required = new Set(extra.requirements?.required ?? []);
  const dropped: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await jiraRequest(s, '/rest/api/3/issue', { method: 'POST', body: JSON.stringify({ fields }) });
      const key = String(r['key']);
      return { key, id: String(r['id']), url: `https://${s.site}/browse/${key}`, dropped };
    } catch (err) {
      // 400 with field errors: drop the optional fields Jira rejected and try once more.
      const msg = String((err as Error).message);
      const optional = ['priority', 'components', 'assignee', 'labels'].filter((k) => k in fields && !required.has(k) && new RegExp(k, 'i').test(msg));
      if (attempt === 0 && /answered 400/.test(msg) && optional.length) {
        for (const k of optional) {
          delete fields[k];
          dropped.push(k);
        }
        continue;
      }
      throw err;
    }
  }
  throw new IntegrationError('Jira did not create the issue', false);
}

/** The label that ties a Jira issue to the AuMeet draft it came from (finds it again after an unclear failure). */
export const refLabel = (ref: string) => `aumeet-ref-${ref.replace(/[^A-Za-z0-9]/g, '').slice(0, 40)}`;

/** An issue created earlier for this draft (a create that timed out may still have succeeded in Jira). */
export async function issueForRef(hostId: string, ref: string): Promise<{ key: string; id: string; url: string } | null> {
  const conn = await jiraConnection(hostId);
  if (!conn) return null;
  const r = await jiraRequest(conn.secret, '/rest/api/3/search/jql', {
    method: 'POST',
    body: JSON.stringify({ jql: `labels = "${refLabel(ref)}" ORDER BY created ASC`, maxResults: 1, fields: ['summary'] }),
  });
  const i = ((r['issues'] as Array<{ key: string; id: string }>) ?? [])[0];
  return i ? { key: i.key, id: String(i.id), url: `https://${conn.secret.site}/browse/${i.key}` } : null;
}

/** Attach a file (Jira wants multipart + the no-check header). */
export async function attachToJira(hostId: string, key: string, file: { name: string; mime: string; data: Buffer }): Promise<Array<{ id: string; filename: string }>> {
  const conn = await jiraConnection(hostId);
  if (!conn) throw new IntegrationError('Jira is not connected', false, true);
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(file.data)], { type: file.mime }), file.name);
  const r = await callJson<Array<{ id: string | number; filename: string }>>(
    `https://${conn.secret.site}/rest/api/3/issue/${encodeURIComponent(key)}/attachments`,
    {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${conn.secret.email}:${conn.secret.token}`).toString('base64')}`, 'X-Atlassian-Token': 'no-check', Accept: 'application/json' },
      body: form,
    },
    'Jira',
  );
  return (Array.isArray(r) ? r : []).map((a) => ({ id: String(a.id), filename: a.filename }));
}

/** Open issues in the project that look like this one (for duplicate warnings). */
export async function similarJiraIssues(hostId: string, summary: string, max = 5): Promise<Array<{ key: string; summary: string; url: string }>> {
  const conn = await jiraConnection(hostId);
  const projectKey = conn?.config['projectKey'];
  if (!conn || !projectKey) return [];
  const words = summary
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 3)
    .slice(0, 6);
  if (!words.length) return [];
  const jql = `project = "${projectKey.replace(/"/g, '')}" AND statusCategory != Done AND (${words.map((w) => `summary ~ "${w}"`).join(' OR ')}) ORDER BY created DESC`;
  try {
    const r = await jiraRequest(conn.secret, '/rest/api/3/search/jql', { method: 'POST', body: JSON.stringify({ jql, maxResults: max, fields: ['summary'] }) });
    return ((r['issues'] as Array<{ key: string; fields: { summary: string } }>) ?? []).map((i) => ({
      key: i.key, summary: i.fields.summary, url: `https://${conn.secret.site}/browse/${i.key}`,
    }));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Existing issues: find, read, update only what was asked, attachments
// ---------------------------------------------------------------------------------------------------------------

export interface JiraAttachment {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  created: string;
}

export interface ExistingIssue {
  key: string;
  id: string;
  url: string;
  summary: string;
  status: string;
  /** Jira's status category: "new", "indeterminate" or "done" (whatever the workflow calls its statuses). */
  statusCategory: string;
  type: string;
  priority: string | null;
  assignee: string | null;
  labels: string[];
  created: string;
  updated: string;
  description: Node | null;
  descriptionText: string;
  attachments: JiraAttachment[];
  projectKey: string;
  reporter: string | null;
  assigneeAccountId: string | null;
  components: Array<{ id: string; name: string }>;
  fixVersions: Array<{ id: string; name: string }>;
  /** Jira's "versions" field = Affects version(s). */
  affectedVersions: Array<{ id: string; name: string }>;
  /** Latest comments (author: text), oldest first. */
  comments: string[];
}

/** Plain text of an ADF document (for previews and for the AI). */
export function adfToText(doc: unknown): string {
  const out: string[] = [];
  const walk = (n: unknown, depth = 0): void => {
    if (!n || typeof n !== 'object') return;
    const node = n as { type?: string; text?: string; content?: unknown[]; marks?: Array<{ type: string; attrs?: { href?: string } }> };
    if (node.type === 'text') {
      const href = node.marks?.find((m) => m.type === 'link')?.attrs?.href;
      out.push(href && href !== node.text ? `${node.text} (${href})` : (node.text ?? ''));
      return;
    }
    const block = ['paragraph', 'heading', 'listItem', 'codeBlock', 'blockquote'].includes(node.type ?? '');
    if (node.type === 'heading') out.push('\n## ');
    else if (node.type === 'listItem') out.push('\n- ');
    for (const c of node.content ?? []) walk(c, depth + 1);
    if (block && node.type !== 'listItem') out.push('\n');
  };
  walk(doc);
  return out.join('').replace(/\n{3,}/g, '\n\n').trim();
}

const auth = (s: JiraSecret) => ({ Authorization: `Basic ${Buffer.from(`${s.email}:${s.token}`).toString('base64')}`, Accept: 'application/json' });

async function connected(hostId: string) {
  const conn = await jiraConnection(hostId);
  if (!conn) throw new IntegrationError('Jira is not connected for this meeting\'s host', false, true);
  return conn;
}

const FIELDS = ['summary', 'status', 'issuetype', 'priority', 'assignee', 'labels', 'created', 'updated', 'description', 'attachment', 'project', 'reporter', 'components', 'fixVersions', 'versions', 'comment'];

function toExisting(site: string, i: { key: string; id: string; fields: Record<string, unknown> }): ExistingIssue {
  const f = i.fields;
  const name = (x: unknown) => ((x as { name?: string; displayName?: string } | null)?.name ?? (x as { displayName?: string } | null)?.displayName ?? null);
  return {
    key: i.key, id: String(i.id), url: `https://${site}/browse/${i.key}`, summary: String(f['summary'] ?? ''), status: name(f['status']) ?? '',
    statusCategory: String((f['status'] as { statusCategory?: { key?: string } } | null)?.statusCategory?.key ?? ''), type: name(f['issuetype']) ?? '',
    priority: name(f['priority']), assignee: (f['assignee'] as { displayName?: string } | null)?.displayName ?? null, labels: (f['labels'] as string[]) ?? [],
    created: String(f['created'] ?? ''), updated: String(f['updated'] ?? ''), description: (f['description'] as Node) ?? null, descriptionText: adfToText(f['description']),
    attachments: ((f['attachment'] as Array<Record<string, unknown>>) ?? []).map((a) => ({ id: String(a['id']), filename: String(a['filename']), mimeType: String(a['mimeType'] ?? ''), size: Number(a['size'] ?? 0), created: String(a['created'] ?? '') })),
    projectKey: String((f['project'] as { key?: string } | undefined)?.key ?? i.key.replace(/-\d+$/, '')),
    reporter: (f['reporter'] as { displayName?: string } | null)?.displayName ?? null,
    assigneeAccountId: (f['assignee'] as { accountId?: string } | null)?.accountId ?? null,
    components: idNames(f['components']),
    fixVersions: idNames(f['fixVersions']),
    affectedVersions: idNames(f['versions']),
    comments: (((f['comment'] as { comments?: Array<{ author?: { displayName?: string }; body?: unknown }> } | undefined)?.comments) ?? [])
      .slice(-5)
      .map((c) => `${c.author?.displayName ?? '?'}: ${adfToText(c.body).slice(0, 300)}`),
  };
}

const idNames = (x: unknown): Array<{ id: string; name: string }> => ((x as Array<{ id?: string | number; name?: string }> | undefined) ?? []).map((v) => ({ id: String(v.id ?? ''), name: String(v.name ?? '') }));

export async function getJiraIssue(hostId: string, key: string): Promise<ExistingIssue> {
  const conn = await connected(hostId);
  const r = await jiraRequest(conn.secret, `/rest/api/3/issue/${encodeURIComponent(key)}?fields=${FIELDS.join(',')}`);
  return toExisting(conn.secret.site, r as never);
}

/**
 * Issues an instruction may mean: an explicit key ("SHOP-42"), else text in the summary/description of the
 * configured project, optionally limited to issues created in the last N days.
 */
export async function searchJiraIssues(hostId: string, q: { key?: string; text?: string; createdWithinDays?: number; max?: number }): Promise<ExistingIssue[]> {
  const conn = await connected(hostId);
  const projectKey = conn.config['projectKey'];
  if (q.key && /^[A-Z][A-Z0-9_]+-\d+$/.test(q.key)) {
    try {
      return [await getJiraIssue(hostId, q.key)];
    } catch {
      return [];
    }
  }
  const words = (q.text ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 2).slice(0, 6);
  const parts: string[] = [];
  if (projectKey) parts.push(`project = "${projectKey.replace(/"/g, '')}"`);
  if (words.length) parts.push(`(${words.map((w) => `text ~ "${w}"`).join(' OR ')})`);
  if (q.createdWithinDays && q.createdWithinDays > 0) parts.push(`created >= -${Math.min(365, Math.round(q.createdWithinDays))}d`);
  if (!parts.length) return [];
  const jql = `${parts.join(' AND ')} ORDER BY created DESC`;
  const r = await jiraRequest(conn.secret, '/rest/api/3/search/jql', { method: 'POST', body: JSON.stringify({ jql, maxResults: q.max ?? 5, fields: FIELDS }) });
  return ((r['issues'] as Array<{ key: string; id: string; fields: Record<string, unknown> }>) ?? []).map((i) => toExisting(conn.secret.site, i));
}

/** PUT only the given fields (unsupported optional ones are dropped once, like on create). */
export async function updateJiraIssue(hostId: string, key: string, fields: Record<string, unknown>): Promise<{ dropped: string[] }> {
  const conn = await connected(hostId);
  const body = { ...fields };
  const dropped: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await jiraRequest(conn.secret, `/rest/api/3/issue/${encodeURIComponent(key)}`, { method: 'PUT', body: JSON.stringify({ fields: body }) });
      return { dropped };
    } catch (err) {
      const msg = String((err as Error).message);
      const optional = ['priority', 'components', 'assignee', 'labels'].filter((k) => k in body && new RegExp(k, 'i').test(msg));
      if (attempt === 0 && /answered 400/.test(msg) && optional.length) {
        for (const k of optional) {
          delete body[k];
          dropped.push(k);
        }
        if (!Object.keys(body).length) return { dropped };
        continue;
      }
      throw err;
    }
  }
  return { dropped };
}

export async function deleteJiraAttachment(hostId: string, attachmentId: string): Promise<void> {
  const conn = await connected(hostId);
  await callJson(`https://${conn.secret.site}/rest/api/3/attachment/${encodeURIComponent(attachmentId)}`, { method: 'DELETE', headers: auth(conn.secret) }, 'Jira').catch((err: Error) => {
    // Already gone counts as removed.
    if (!/answered 404/.test(err.message)) throw err;
  });
}

/** Map plain values to Jira fields (summary, priority, labels, assignee). */
export async function jiraFieldValues(hostId: string, changes: { summary?: string; priority?: string; labels?: string[]; assignee?: string }): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  if (changes.summary !== undefined) out['summary'] = changes.summary.slice(0, 250);
  if (changes.priority !== undefined && PRIORITY[changes.priority.toLowerCase()]) out['priority'] = { name: PRIORITY[changes.priority.toLowerCase()] };
  if (changes.labels !== undefined) out['labels'] = [...new Set(changes.labels.map((l) => l.trim().replace(/\s+/g, '-')).filter(Boolean))].slice(0, 10);
  if (changes.assignee !== undefined) {
    const conn = await connected(hostId);
    const id = changes.assignee ? await accountIdFor(conn.secret, changes.assignee) : null;
    if (changes.assignee && !id) throw new IntegrationError(`Could not find exactly one Jira user named "${changes.assignee}"`, false);
    out['assignee'] = id ? { accountId: id } : null;
  }
  return out;
}

// ---- description edits that leave everything else as it is ----

const SECTION_TITLES: Record<string, string> = {
  stepsToReproduce: 'Steps to reproduce', expected: 'Expected result', actual: 'Actual result', environment: 'Environment',
  severity: 'Severity', acceptanceCriteria: 'Acceptance criteria',
};
export const DESCRIPTION_SECTIONS = Object.keys(SECTION_TITLES);

const headingText = (n: Node) => (n['type'] === 'heading' ? adfToText(n).replace(/^#+\s*/, '').trim().toLowerCase() : null);
const cloneDoc = (doc: Node | null): Node => JSON.parse(JSON.stringify(doc ?? { type: 'doc', version: 1, content: [] }));

/** Replace one section (heading + its blocks) or add it at the end; other content stays untouched. */
export function adfSetSection(doc: Node | null, section: string, value: string | string[]): Node {
  const title = SECTION_TITLES[section] ?? section;
  const out = cloneDoc(doc);
  const content = (out['content'] as Node[]) ?? [];
  const body: Node[] = Array.isArray(value) ? [list(value, section === 'stepsToReproduce')] : value.split('\n').filter(Boolean).map(para);
  const start = content.findIndex((n) => headingText(n) === title.toLowerCase());
  if (start === -1) {
    content.push(heading(title), ...body);
  } else {
    let end = start + 1;
    while (end < content.length && content[end]!['type'] !== 'heading') end++;
    content.splice(start + 1, end - start - 1, ...body);
  }
  out['content'] = content;
  return out;
}

/** Replace the free-text part (everything before the first heading). */
export function adfSetIntro(doc: Node | null, value: string): Node {
  const out = cloneDoc(doc);
  const content = (out['content'] as Node[]) ?? [];
  const firstHeading = content.findIndex((n) => n['type'] === 'heading');
  const rest = firstHeading === -1 ? [] : content.slice(firstHeading);
  out['content'] = [...value.split('\n').filter(Boolean).map(para), ...rest];
  return out;
}

/** Every occurrence of a URL (link target and visible text) becomes the new URL; nothing else changes. */
export function adfReplaceUrl(doc: Node | null, oldUrl: string, newUrl: string): { doc: Node; replaced: number } {
  const out = cloneDoc(doc);
  let replaced = 0;
  const walk = (n: unknown): void => {
    if (!n || typeof n !== 'object') return;
    const node = n as Node & { content?: unknown[]; marks?: Array<{ type: string; attrs?: Record<string, unknown> }>; attrs?: Record<string, unknown> };
    for (const m of node.marks ?? []) {
      if (m.type === 'link' && m.attrs?.['href'] === oldUrl) {
        m.attrs['href'] = newUrl;
        replaced++;
      }
    }
    if (node['type'] === 'inlineCard' && node.attrs?.['url'] === oldUrl) {
      node.attrs['url'] = newUrl;
      replaced++;
    }
    if (node['type'] === 'text' && typeof node['text'] === 'string' && (node['text'] as string).includes(oldUrl)) {
      node['text'] = (node['text'] as string).split(oldUrl).join(newUrl);
      replaced++;
    }
    for (const c of node.content ?? []) walk(c);
  };
  walk(out);
  return { doc: out, replaced };
}

/** Add links under a "Links" heading (created if missing), keeping what is there. */
export function adfAddLinks(doc: Node | null, links: Array<{ url: string; label?: string }>): Node {
  const ok = links.filter((l) => safeUrl(l.url));
  if (!ok.length) return cloneDoc(doc);
  const out = cloneDoc(doc);
  const content = (out['content'] as Node[]) ?? [];
  const at = content.findIndex((n) => headingText(n) === 'links');
  if (at === -1) content.push(heading('Links'), linkList(ok));
  else {
    const next = content[at + 1];
    if (next && next['type'] === 'bulletList') (next['content'] as Node[]).push(...(linkList(ok)['content'] as Node[]));
    else content.splice(at + 1, 0, linkList(ok));
  }
  out['content'] = content;
  return out;
}

/** Remove a link (list items / text holding it); the rest stays. */
export function adfRemoveUrl(doc: Node | null, url: string): { doc: Node; removed: number } {
  const out = cloneDoc(doc);
  let removed = 0;
  const holds = (n: unknown): boolean => JSON.stringify(n).includes(JSON.stringify(url).slice(1, -1));
  const prune = (n: Node): void => {
    const content = n['content'] as Node[] | undefined;
    if (!content) return;
    for (let i = content.length - 1; i >= 0; i--) {
      const c = content[i]!;
      if ((c['type'] === 'listItem' || c['type'] === 'paragraph') && holds(c) && !(c['content'] as Node[] | undefined)?.some((x) => x['type'] === 'bulletList' || x['type'] === 'orderedList')) {
        content.splice(i, 1);
        removed++;
      } else prune(c);
    }
  };
  prune(out);
  return { doc: out, removed };
}

// ---------------------------------------------------------------------------------------------------------------
// Users, versions, components, workflow and comments (everything validated against Jira before it is used)
// ---------------------------------------------------------------------------------------------------------------

export interface JiraUser {
  accountId: string;
  displayName: string;
  email: string | null;
}
export interface JiraVersion {
  id: string;
  name: string;
  released: boolean;
  archived: boolean;
  releaseDate: string | null;
}

/**
 * People who can be assigned THIS issue: by name/email (query) or by Jira account id. Jira's assignable search
 * already applies the project's permissions, so a hit is someone the issue can really be given to.
 */
export async function assignableUsers(hostId: string, issueKey: string, who: { query?: string; accountId?: string }): Promise<JiraUser[]> {
  const conn = await connected(hostId);
  const q = who.accountId ? `accountId=${encodeURIComponent(who.accountId)}` : `query=${encodeURIComponent(who.query ?? '')}`;
  const r = await callJson<Array<{ accountId: string; displayName?: string; emailAddress?: string; active?: boolean }>>(
    `https://${conn.secret.site}/rest/api/3/user/assignable/search?issueKey=${encodeURIComponent(issueKey)}&${q}&maxResults=10`,
    { headers: auth(conn.secret) },
    'Jira',
  );
  return (Array.isArray(r) ? r : [])
    .filter((u) => u.active !== false && (!who.accountId || u.accountId === who.accountId))
    .map((u) => ({ accountId: u.accountId, displayName: u.displayName ?? u.accountId, email: u.emailAddress ?? null }));
}

export async function projectVersions(hostId: string, projectKey: string): Promise<JiraVersion[]> {
  const conn = await connected(hostId);
  const r = await jiraRequest(conn.secret, `/rest/api/3/project/${encodeURIComponent(projectKey)}/versions`);
  const list = (Array.isArray(r) ? r : ((r as Record<string, unknown>)['values'] as unknown[]) ?? []) as Array<Record<string, unknown>>;
  return list.map((v) => ({ id: String(v['id']), name: String(v['name'] ?? ''), released: !!v['released'], archived: !!v['archived'], releaseDate: (v['releaseDate'] as string) ?? null }));
}

export async function projectComponents(hostId: string, projectKey: string): Promise<Array<{ id: string; name: string }>> {
  const conn = await connected(hostId);
  const r = await jiraRequest(conn.secret, `/rest/api/3/project/${encodeURIComponent(projectKey)}/components`);
  const list = (Array.isArray(r) ? r : []) as Array<Record<string, unknown>>;
  return list.map((c) => ({ id: String(c['id']), name: String(c['name'] ?? '') }));
}

export async function createProjectVersion(hostId: string, projectKey: string, name: string): Promise<JiraVersion> {
  const conn = await connected(hostId);
  const project = await jiraRequest(conn.secret, `/rest/api/3/project/${encodeURIComponent(projectKey)}`);
  const r = await jiraRequest(conn.secret, '/rest/api/3/version', { method: 'POST', body: JSON.stringify({ name: name.slice(0, 255), projectId: Number(project['id']) }) });
  return { id: String(r['id']), name: String(r['name'] ?? name), released: false, archived: false, releaseDate: null };
}

/** Workflow moves available from the issue's current status. */
/**
 * "Relates to" links from a new issue to earlier ones. Uses the site's own "relates" link type; a site without one
 * gets no links, and the reason is returned instead. Each key is linked on its own, so one refusal does not stop
 * the others.
 */
export async function linkJiraIssues(hostId: string, fromKey: string, toKeys: string[]): Promise<{ linked: string[]; failed: Array<{ key: string; reason: string }> }> {
  if (!toKeys.length) return { linked: [], failed: [] };
  const why = (err: unknown) => (err instanceof IntegrationError ? err.message : 'Jira could not be reached');
  let typeName: string | undefined;
  let conn;
  try {
    conn = await connected(hostId);
    const r = await jiraRequest(conn.secret, '/rest/api/3/issueLinkType');
    const types = (r['issueLinkTypes'] as Array<{ name?: string; outward?: string }>) ?? [];
    typeName = types.find((t) => /^relates?$/i.test(t.name ?? '') || /^relates to$/i.test(t.outward ?? ''))?.name;
  } catch (err) {
    return { linked: [], failed: toKeys.map((key) => ({ key, reason: why(err) })) };
  }
  if (!typeName) return { linked: [], failed: toKeys.map((key) => ({ key, reason: 'this Jira site has no "relates to" link type' })) };
  const linked: string[] = [];
  const failed: Array<{ key: string; reason: string }> = [];
  for (const key of toKeys) {
    try {
      await jiraRequest(conn.secret, '/rest/api/3/issueLink', {
        method: 'POST',
        body: JSON.stringify({ type: { name: typeName }, inwardIssue: { key: fromKey }, outwardIssue: { key } }),
      });
      linked.push(key);
    } catch (err) {
      failed.push({ key, reason: why(err) });
    }
  }
  return { linked, failed };
}

export async function issueTransitions(hostId: string, key: string): Promise<Array<{ id: string; name: string; to: string }>> {
  const conn = await connected(hostId);
  const r = await jiraRequest(conn.secret, `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`);
  return ((r['transitions'] as Array<{ id: string; name: string; to?: { name?: string } }>) ?? []).map((t) => ({ id: String(t.id), name: t.name, to: t.to?.name ?? t.name }));
}

export async function transitionIssue(hostId: string, key: string, transitionId: string): Promise<void> {
  const conn = await connected(hostId);
  await jiraRequest(conn.secret, `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, { method: 'POST', body: JSON.stringify({ transition: { id: transitionId } }) });
}

export async function addJiraComment(hostId: string, key: string, text: string): Promise<{ id: string }> {
  const conn = await connected(hostId);
  const body = { type: 'doc', version: 1, content: text.split('\n').filter(Boolean).map(para) };
  const r = await jiraRequest(conn.secret, `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, { method: 'POST', body: JSON.stringify({ body }) });
  return { id: String(r['id'] ?? '') };
}

/**
 * Names said in a meeting matched against Jira's list: an exact (case-insensitive) name wins; otherwise names that
 * contain the words said ("release 2" → "Release 2.0", "Release 2.1" = ambiguous). Never a guess.
 */
export function matchByName<T extends { name: string }>(items: T[], said: string): T[] {
  const n = said.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!n) return [];
  const exact = items.filter((i) => i.name.trim().toLowerCase() === n);
  if (exact.length) return exact;
  const loose = (x: string) => x.toLowerCase().replace(/^(version|release|v)\s*/i, '').replace(/[\s_-]+/g, '');
  const looseExact = items.filter((i) => loose(i.name) === loose(n));
  if (looseExact.length) return looseExact;
  const words = n.split(' ').filter(Boolean);
  return items.filter((i) => words.every((w) => i.name.toLowerCase().includes(w)));
}

// ---------------------------------------------------------------------------------------------------------------
// Sprints (Jira Software Agile API) and priorities
// ---------------------------------------------------------------------------------------------------------------

export interface JiraSprint {
  id: number;
  name: string;
  state: 'active' | 'future' | 'closed' | string;
  boardId: number;
  startDate: string | null;
  endDate: string | null;
}

/**
 * Sprints the issue's project can use: active and future sprints of the project's Scrum boards. `problem` explains
 * exactly why there are none (no Jira Software, no board, only Kanban boards, no permission).
 */
export async function projectSprints(hostId: string, projectKey: string): Promise<{ sprints: JiraSprint[]; boards: Array<{ id: number; name: string; type: string }>; problem: string | null }> {
  const conn = await connected(hostId);
  let boards: Array<{ id: number; name: string; type: string }>;
  try {
    const r = await jiraRequest(conn.secret, `/rest/agile/1.0/board?projectKeyOrId=${encodeURIComponent(projectKey)}&maxResults=50`);
    boards = ((r['values'] as Array<{ id: number; name: string; type: string }>) ?? []).map((b) => ({ id: b.id, name: b.name, type: b.type }));
  } catch (err) {
    const m = String((err as Error).message);
    if (/answered 404/.test(m)) return { sprints: [], boards: [], problem: 'This Jira site has no Jira Software boards API (sprints need Jira Software).' };
    if (/answered 40[13]/.test(m)) return { sprints: [], boards: [], problem: `The connected Jira account may not view the boards of ${projectKey} (${m}).` };
    throw err;
  }
  const scrum = boards.filter((b) => b.type === 'scrum');
  if (!boards.length) return { sprints: [], boards, problem: `Project ${projectKey} has no board, so it has no sprints.` };
  if (!scrum.length) return { sprints: [], boards, problem: `Project ${projectKey} only has ${boards.map((b) => `${b.type} board "${b.name}"`).join(', ')} – Kanban boards do not use sprints.` };
  const byId = new Map<number, JiraSprint>();
  for (const b of scrum) {
    try {
      const r = await jiraRequest(conn.secret, `/rest/agile/1.0/board/${b.id}/sprint?state=active,future&maxResults=50`);
      for (const s of (r['values'] as Array<Record<string, unknown>>) ?? []) {
        const id = Number(s['id']);
        if (!byId.has(id)) byId.set(id, { id, name: String(s['name'] ?? ''), state: String(s['state'] ?? ''), boardId: Number(s['originBoardId'] ?? b.id), startDate: (s['startDate'] as string) ?? null, endDate: (s['endDate'] as string) ?? null });
      }
    } catch (err) {
      // A board that does not support sprints is skipped; anything else is a real failure.
      if (!/does not support sprints|answered 400/.test(String((err as Error).message))) throw err;
    }
  }
  const sprints = [...byId.values()].sort((a, b) => (a.state === b.state ? (a.startDate ?? '9').localeCompare(b.startDate ?? '9') : a.state === 'active' ? -1 : 1));
  return { sprints, boards, problem: sprints.length ? null : `No active or future sprint on the Scrum board(s) of ${projectKey}.` };
}

/** The sprint the issue is in now (null = backlog / not in a sprint). */
export async function issueSprint(hostId: string, key: string): Promise<{ id: number; name: string; state: string } | null> {
  const conn = await connected(hostId);
  try {
    const r = await jiraRequest(conn.secret, `/rest/agile/1.0/issue/${encodeURIComponent(key)}?fields=sprint`);
    const s = (r['fields'] as { sprint?: { id: number; name: string; state: string } | null } | undefined)?.sprint;
    return s ? { id: s.id, name: s.name, state: s.state } : null;
  } catch {
    return null;
  }
}

/** Put the issue into a sprint (also moves it out of another one). */
export async function moveIssueToSprint(hostId: string, sprintId: number, key: string): Promise<void> {
  const conn = await connected(hostId);
  await jiraRequest(conn.secret, `/rest/agile/1.0/sprint/${sprintId}/issue`, { method: 'POST', body: JSON.stringify({ issues: [key] }) });
}

/** Take the issue out of its sprint (back to the backlog). */
export async function moveIssueToBacklog(hostId: string, key: string): Promise<void> {
  const conn = await connected(hostId);
  await jiraRequest(conn.secret, '/rest/agile/1.0/backlog/issue', { method: 'POST', body: JSON.stringify({ issues: [key] }) });
}

/** Priorities defined on the Jira site. */
export async function jiraPriorities(hostId: string): Promise<Array<{ id: string; name: string }>> {
  const conn = await connected(hostId);
  const r = await jiraRequest(conn.secret, '/rest/api/3/priority/search?maxResults=50');
  return ((r['values'] as Array<{ id: string; name: string }>) ?? []).map((p) => ({ id: String(p.id), name: p.name }));
}

/**
 * What the connected Jira account can do in the configured project – asked from Jira itself (no guessing):
 * identity, project access, permissions (create, edit, assign, transition, schedule = sprints/versions, attach,
 * comment) and whether the project has sprints. Used by diagnostics and the live integration test.
 */
export async function jiraHealth(hostId: string): Promise<Record<string, unknown>> {
  const conn = await jiraConnection(hostId);
  if (!conn) return { connected: false };
  const projectKey = conn.config['projectKey'] ?? '';
  const out: Record<string, unknown> = { connected: true, site: conn.secret.site, projectKey };
  const t = Date.now();
  try {
    const me = await jiraRequest(conn.secret, '/rest/api/3/myself');
    out['account'] = { accountId: me['accountId'], displayName: me['displayName'] };
  } catch (err) {
    return { ...out, ok: false, error: String((err as Error).message).slice(0, 200), ms: Date.now() - t };
  }
  if (!projectKey) return { ...out, ok: false, error: 'No Jira project chosen (Account → Integrations)', ms: Date.now() - t };
  const wanted = ['BROWSE_PROJECTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'ASSIGN_ISSUES', 'TRANSITION_ISSUES', 'SCHEDULE_ISSUES', 'CREATE_ATTACHMENTS', 'DELETE_OWN_ATTACHMENTS', 'ADD_COMMENTS', 'ADMINISTER_PROJECTS'];
  try {
    const p = await jiraRequest(conn.secret, `/rest/api/3/mypermissions?projectKey=${encodeURIComponent(projectKey)}&permissions=${wanted.join(',')}`);
    const perms = (p['permissions'] as Record<string, { havePermission?: boolean }>) ?? {};
    out['permissions'] = Object.fromEntries(wanted.map((k) => [k, !!perms[k]?.havePermission]));
  } catch (err) {
    out['permissions'] = { error: String((err as Error).message).slice(0, 200) };
  }
  const sp = await projectSprints(hostId, projectKey).catch((err: Error) => ({ sprints: [], boards: [], problem: err.message }));
  out['sprints'] = { boards: sp.boards.map((b) => `${b.type}:${b.name}`), available: sp.sprints.map((s) => `${s.name} (${s.state})`), problem: sp.problem };
  return { ...out, ok: true, ms: Date.now() - t };
}

/** Change a sprint (partial update): name, dates, goal, or state – "active" starts it, "closed" completes it. */
export async function updateSprint(hostId: string, sprintId: number, patch: { name?: string; startDate?: string; endDate?: string; goal?: string; state?: 'active' | 'closed' }): Promise<JiraSprint> {
  const conn = await connected(hostId);
  const r = await jiraRequest(conn.secret, `/rest/agile/1.0/sprint/${sprintId}`, { method: 'POST', body: JSON.stringify(patch) });
  return { id: Number(r['id'] ?? sprintId), name: String(r['name'] ?? patch.name ?? ''), state: String(r['state'] ?? ''), boardId: Number(r['originBoardId'] ?? 0), startDate: (r['startDate'] as string) ?? null, endDate: (r['endDate'] as string) ?? null };
}

/** Create a (future) sprint on a Scrum board. */
export async function createSprint(hostId: string, boardId: number, s: { name: string; startDate?: string; endDate?: string; goal?: string }): Promise<JiraSprint> {
  const conn = await connected(hostId);
  const r = await jiraRequest(conn.secret, '/rest/agile/1.0/sprint', { method: 'POST', body: JSON.stringify({ originBoardId: boardId, ...s }) });
  return { id: Number(r['id']), name: String(r['name'] ?? s.name), state: String(r['state'] ?? 'future'), boardId, startDate: (r['startDate'] as string) ?? null, endDate: (r['endDate'] as string) ?? null };
}
