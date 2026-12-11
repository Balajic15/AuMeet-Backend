import { randomBytes } from 'node:crypto';
import { Types } from 'mongoose';
import { z } from 'zod';
import type { AiClient } from '../ai/gemini.js';
import { fence, UNTRUSTED_RULES } from '../ai/untrusted.js';
import { logger } from '../logger.js';
import { MeetingModel } from '../models/Meeting.js';
import { MeetingInsightModel, TranscriptLineModel } from '../models/Insights.js';
import { UserModel } from '../models/User.js';
import { KNOWLEDGE_CERTAINTIES, KNOWLEDGE_CHANGES, KNOWLEDGE_KINDS, KNOWLEDGE_STATES, KnowledgeModel, type KnowledgeCertainty, type KnowledgeKind } from '../models/Knowledge.js';
import { defaultBehaviour, resolve, type Behaviour } from '../services/aiBehaviour.js';
import { accessScope, type AccessScope } from './access.js';
import { dot, indexFailed, newestSessions } from './search.js';
import { distinctiveSearch, fuseRanks, keywordRanking } from './keyword.js';
import { env } from '../config/env.js';
import type { LedgerEntry } from './ledger.js';
import type { SessionDoc, TranscriptRow } from './types.js';
import { ownInsights, ownLines } from './provenance.js';

/*
 * Organisational memory: after a session is processed, a model step links what it decided, committed to, reported,
 * depends on and left open to the knowledge the team already has ("threads"), and records a new VERSION per thread:
 * confirmed, changed, reversed, progressed, completed – or in conflict with what was valid before. Every version
 * carries the transcript lines it rests on.
 *
 * Reading is per viewer: only versions from sessions the viewer may see count, so "current", "what changed" and
 * "conflicts" never draw on a meeting the viewer was not in.
 */

export type MemorySettings = Behaviour['memory'];

export async function memorySettingsFor(hostId: string | null): Promise<MemorySettings> {
  const host = hostId ? await UserModel.findById(hostId).select({ aiBehaviour: 1 }).lean().catch(() => null) : null;
  return resolve(await defaultBehaviour(), (host as { aiBehaviour?: unknown } | null)?.aiBehaviour).memory;
}

export const projectKey = (p: string) => p.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
const newThreadId = () => `k_${randomBytes(9).toString('hex')}`;
const day = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : '');

// ---------------------------------------------------------------------------------------------------------------
// Reading (per viewer)
// ---------------------------------------------------------------------------------------------------------------

export interface IssueLink {
  provider: string;
  key: string;
  url: string;
}

export interface VersionView {
  id: string;
  statement: string;
  state: string;
  /** Relation to the previous version THIS viewer can see ("new" when they see none). */
  change: string;
  changeNote: string;
  /** Why, as said in its meeting: '' = no reason was given; null = not recorded (stored before reasons were). */
  reason: string | null;
  reasonEvidence: Array<{ seq: number; speaker: string; quote: string }>;
  /** The project-tool work item (Jira …) this version is about, when the notes linked one. */
  issue: IssueLink | null;
  /** Said outright, tentatively, or only implied; null = not recorded (older knowledge). */
  certainty: KnowledgeCertainty | null;
  owner: string | null;
  ownerUserId: string | null;
  dueDate: string | null;
  people: string[];
  origin: 'meeting' | 'person' | 'tool';
  validFrom: string;
  source: { sessionId: string; meetingCode: string; meetingTitle: string; date: string; itemId: string | null; evidence: Array<{ seq: number; speaker: string; quote: string }> };
}

export interface ThreadView {
  threadId: string;
  kind: KnowledgeKind;
  project: string;
  projectKey: string;
  title: string;
  /** What is valid now: the newest version that is not an unresolved conflict. */
  current: VersionView;
  /** A later statement that contradicts `current` and has not been resolved yet (newest), or null. */
  conflict: VersionView | null;
  /** Every version, oldest first (conflicts included). */
  history: VersionView[];
  dependsOn: Array<{ threadId: string; title: string; state: string }>;
  flags: { conflict: boolean; changed: boolean; stale: boolean; overdue: boolean; open: boolean };
}

export const OPEN_STATES = new Set(['proposed', 'disputed', 'open', 'blocked', 'postponed', 'waiting']);

type Row = {
  _id: unknown; threadId: string; kind: KnowledgeKind; project: string; projectKey: string; title: string; statement: string; state: string; change: string;
  changeNote: string; reason?: string; reasonEvidence?: Array<{ seq: number; speaker: string; quote: string }>; issue?: IssueLink | null; certainty?: KnowledgeCertainty | null; owner: string | null; ownerUserId: string | null; people: string[]; dueDate: string | null; dependsOn: string[];
  source: VersionView['source'] & { date: Date }; origin: 'meeting' | 'person' | 'tool'; validFrom: Date; reviewAfter: Date | null; embedding?: number[]; basedOn?: string | null;
};

const toView = (r: Row, previous: Row | undefined): VersionView => ({
  id: String(r._id),
  statement: r.statement,
  state: r.state,
  change: previous ? r.change : 'new',
  // Without an earlier version the viewer may see, a "changed from …" note could reveal another meeting.
  changeNote: previous ? r.changeNote : '',
  reason: typeof r.reason === 'string' ? r.reason : null,
  reasonEvidence: (r.reasonEvidence ?? []).map((e) => ({ seq: e.seq, speaker: e.speaker, quote: e.quote })),
  issue: r.issue?.key ? { provider: r.issue.provider, key: r.issue.key, url: r.issue.url ?? '' } : null,
  certainty: r.certainty ?? null,
  owner: r.owner,
  ownerUserId: r.ownerUserId,
  dueDate: r.dueDate,
  people: r.people ?? [],
  origin: r.origin,
  validFrom: new Date(r.validFrom).toISOString(),
  source: {
    sessionId: r.source.sessionId, meetingCode: r.source.meetingCode, meetingTitle: r.source.meetingTitle, date: new Date(r.source.date).toISOString(),
    itemId: r.source.itemId ?? null, evidence: (r.source.evidence ?? []).map((e) => ({ seq: e.seq, speaker: e.speaker, quote: e.quote })),
  },
});

export interface ThreadFilter {
  project?: string;
  person?: string;
  personUserId?: string;
  kind?: KnowledgeKind;
  threadIds?: string[];
}

/** Every thread the scope can see, with the viewer's current version and history. Newest first. */
export async function visibleThreads(scope: AccessScope, filter: ThreadFilter = {}, now = new Date(), limit = 3000): Promise<ThreadView[]> {
  if (!scope.sessionIds.length) return [];
  const q: Record<string, unknown> = { 'source.sessionId': { $in: scope.sessionIds }, hidden: null };
  if (filter.kind) q['kind'] = filter.kind;
  if (filter.threadIds) q['threadId'] = { $in: filter.threadIds };
  const rows = (await KnowledgeModel.find(q).sort({ validFrom: 1, createdAt: 1 }).limit(limit).select({ embedding: 0 }).lean()) as unknown as Row[];
  const byThread = new Map<string, Row[]>();
  for (const r of rows) {
    const vs = byThread.get(r.threadId) ?? [];
    // A person's mark applies to the version they saw; a viewer who sees a newer version is not overridden by it.
    // (basedOn = the newest version the person saw, conflicts included: only someone who saw a conflict can settle it.)
    if (r.origin !== 'meeting' && r.basedOn && vs.length && r.basedOn !== String(vs.at(-1)!._id)) continue;
    byThread.set(r.threadId, [...vs, r]);
  }

  const today = day(now);
  const titles = new Map<string, { title: string; state: string }>();
  for (const [id, vs] of byThread) titles.set(id, { title: vs.at(-1)!.title, state: vs.at(-1)!.state });

  const threads: ThreadView[] = [];
  for (const [threadId, vs] of byThread) {
    const history = vs.map((v, i) => toView(v, vs[i - 1]));
    // A conflict does not replace what was valid: it waits until a later meeting or a person settles it.
    let validIdx = history.length - 1;
    while (validIdx > 0 && history[validIdx]!.change === 'conflicts') validIdx--;
    const head = vs[validIdx]!;
    const current = history[validIdx]!;
    const conflict = validIdx < history.length - 1 ? history.at(-1)! : null;
    const open = OPEN_STATES.has(head.state);
    // Meeting versions decide "stale"; a person confirming it ("still valid") resets the clock via reviewAfter.
    const stale = head.state !== 'outdated' && !!head.reviewAfter && head.reviewAfter < now && (head.kind !== 'decision' || head.state === 'agreed' || open);
    const view: ThreadView = {
      threadId, kind: head.kind, project: head.project, projectKey: head.projectKey, title: head.title, current, conflict, history,
      dependsOn: [...new Set(vs.flatMap((v) => v.dependsOn ?? []))].filter((d) => titles.has(d)).map((d) => ({ threadId: d, ...titles.get(d)! })),
      flags: {
        conflict: !!conflict,
        changed: history.some((h) => ['changed', 'reversed'].includes(h.change)),
        stale,
        overdue: head.kind === 'commitment' && open && !!head.dueDate && head.dueDate < today,
        open,
      },
    };
    if (!threadMatches(view, { project: filter.project, person: filter.person, personUserId: filter.personUserId })) continue;
    threads.push(view);
  }
  return threads.sort((a, b) => b.current.validFrom.localeCompare(a.current.validFrom));
}

/** The list filters (project, person, my items, kind) on an assembled thread – so one load can serve the summary and the list. */
export function threadMatches(t: ThreadView, filter: Omit<ThreadFilter, 'threadIds'>): boolean {
  if (filter.kind && t.kind !== filter.kind) return false;
  if (filter.project && t.projectKey !== projectKey(filter.project)) return false;
  if (filter.person || filter.personUserId) {
    const name = filter.person?.trim().toLowerCase();
    return t.history.some((v) => (filter.personUserId && v.ownerUserId === filter.personUserId) || (name && ((v.owner ?? '').toLowerCase() === name || (v.people ?? []).some((p) => p.toLowerCase() === name))));
  }
  return true;
}

export function summarise(threads: ThreadView[]) {
  const projects = new Map<string, { project: string; key: string; threads: number; open: number; conflicts: number; stale: number; lastActivity: string }>();
  const people = new Map<string, { name: string; userId: string | null; open: number; overdue: number; blocked: number; done: number }>();
  for (const t of threads) {
    if (t.projectKey) {
      const p = projects.get(t.projectKey) ?? { project: t.project, key: t.projectKey, threads: 0, open: 0, conflicts: 0, stale: 0, lastActivity: '' };
      p.threads++;
      p.open += Number(t.flags.open);
      p.conflicts += Number(t.flags.conflict);
      p.stale += Number(t.flags.stale);
      if (t.current.validFrom > p.lastActivity) p.lastActivity = t.current.validFrom;
      projects.set(t.projectKey, p);
    }
    if (t.kind === 'commitment' && t.current.owner) {
      const k = t.current.owner.toLowerCase();
      const p = people.get(k) ?? { name: t.current.owner, userId: t.current.ownerUserId, open: 0, overdue: 0, blocked: 0, done: 0 };
      if (t.current.state === 'done') p.done++;
      else if (t.flags.open) p.open++;
      if (t.current.state === 'blocked') p.blocked++;
      p.overdue += Number(t.flags.overdue);
      people.set(k, p);
    }
  }
  return {
    projects: [...projects.values()].sort((a, b) => b.lastActivity.localeCompare(a.lastActivity)),
    people: [...people.values()].sort((a, b) => b.overdue - a.overdue || b.open - a.open),
    attention: {
      conflicts: threads.filter((t) => t.flags.conflict).length,
      stale: threads.filter((t) => t.flags.stale).length,
      overdue: threads.filter((t) => t.flags.overdue).length,
      blocked: threads.filter((t) => ['blocked', 'waiting'].includes(t.current.state)).length,
    },
  };
}

/** Compact lines for a model, with refs ("K3") the answer can cite. */
export const toolName = (provider: string) => ({ jira: 'Jira', linear: 'Linear', asana: 'Asana' } as Record<string, string>)[provider] ?? provider;

/** The reason of a version for a prompt: said why (with the line), said nothing, or – for old versions – nothing at all. */
function whyOf(v: VersionView): string {
  if (v.reason === null) return '';
  if (!v.reason) return '(no reason given)';
  const said = v.reasonEvidence.slice(0, 2).map((e) => `${e.speaker}: "${e.quote.slice(0, 160)}"`).join('; ');
  return `why: ${v.reason}${said ? ` (${said})` : ''}`;
}

export function renderThreads(threads: ThreadView[], ref = (i: number) => `K${i + 1}`, labelOf: (sessionId: string) => string = () => ''): string {
  return threads
    .map((t, i) => {
      const c = t.current;
      const flags = [c.certainty === 'implied' && 'implied, not said outright', c.certainty === 'tentative' && 'tentative', t.flags.stale && 'possibly outdated', t.flags.overdue && 'OVERDUE'].filter(Boolean).join(', ');
      const before = t.history.slice(0, t.history.indexOf(c));
      const earlier = before.slice(-3).map((h) => `${day(h.validFrom)}: [${h.state}] ${h.statement}${h.reason === '' ? ' (no reason given)' : h.reason ? ` (why: ${h.reason})` : ''}`).join(' → ');
      const x = t.conflict;
      const issue = [...t.history].reverse().find((h) => h.issue)?.issue;
      return [
        `[${ref(i)}] ${t.kind}${t.project ? ` · ${t.project}` : ''} · "${t.title}" – now [${c.state}${flags ? `; ${flags}` : ''}] ${c.statement}`,
        c.owner ? `owner ${c.owner}` : '',
        c.dueDate ? `due ${c.dueDate}` : '',
        issue ? `${toolName(issue.provider)} ${issue.key}` : '',
        `(${labelOf(c.source.sessionId) || day(c.source.date)} "${c.source.meetingTitle}"${c.origin === 'person' ? ', marked by a participant' : ''})`,
        c.changeNote ? `change: ${c.changeNote}` : '',
        whyOf(c),
        earlier ? `earlier: ${earlier}` : '',
        x ? `UNRESOLVED CONFLICT (${day(x.source.date)} "${x.source.meetingTitle}"): ${x.statement}${x.changeNote ? ` – ${x.changeNote}` : ''}` : '',
        t.dependsOn.length ? `depends on: ${t.dependsOn.map((d) => `"${d.title}" [${d.state}]`).join(', ')}` : '',
      ]
        .filter(Boolean)
        .join(' | ');
    })
    .join('\n');
}

/**
 * Threads most related to a text – meaning and exact words, fused (memory/keyword.ts) – from what the scope may see,
 * ranked by the database like the excerpt search (memory/search.ts): the text index `knowledge_text` for words;
 * Atlas Vector Search (KNOWLEDGE_VECTOR_INDEX, scope inside its filter) for meaning, else the embeddings of the newest
 * MEMORY_FALLBACK_WINDOW versions in scope plus the word matches. Hidden versions never count.
 * minScore: below it a thread is noise for an answer; linking a new meeting uses -1 (the closest k, whatever they score).
 */
export async function relatedThreads(ai: AiClient, scope: AccessScope, text: string, k: number, now = new Date(), minScore = 0.35): Promise<ThreadView[]> {
  if (!scope.sessionIds.length || !text.trim() || k <= 0) return [];
  const [q] = await ai.embed([text.slice(0, 4000)], 'query');
  if (!q) return [];
  const sessions = new Set(scope.sessionIds);
  const allowed = (r: VersionRow) => sessions.has(r.source.sessionId) && !r.hidden;
  const words = (r: VersionRow) => `${r.project ?? ''} ${r.title} ${r.statement}`;
  const vectorIndex = env.KNOWLEDGE_VECTOR_INDEX;
  let recent = (await recentVersions(scope, env.MEMORY_FALLBACK_WINDOW, !vectorIndex)).filter(allowed);
  const [indexed, atlas] = await Promise.all([
    keywordVersions(scope, distinctiveSearch(text, recent.map(words))),
    vectorIndex
      ? atlasKnowledgeSearch(vectorIndex, q, scope, k * 4).catch((err: unknown) => {
        indexFailed('knowledge vector', err);
        return null;
      })
      : Promise.resolve(null),
  ]);
  // No usable text index (fresh database, still building, too slow): words matched in the app over the recent rows.
  const byWords = indexed ? indexed.filter(allowed) : keywordRanking(text, recent.map(words)).map((i) => recent[i]!);
  let meaning = atlas?.filter((m) => allowed(m.row)) ?? null;
  if (!meaning) {
    if (vectorIndex) recent = (await recentVersions(scope, env.MEMORY_FALLBACK_WINDOW, true)).filter(allowed); // index failed: now with embeddings
    meaning = await versionsByMeaning(q, recent, byWords, allowed);
  }
  const best = new Map<string, number>();
  for (const { row, score } of meaning) if (score > (best.get(row.threadId) ?? -2)) best.set(row.threadId, score);
  const byMeaning = [...best.entries()].filter(([, s]) => s >= minScore).sort((a, b) => b[1] - a[1]).map(([id]) => id);
  const ids = fuseRanks([byMeaning, [...new Set(byWords.map((r) => r.threadId))]]).slice(0, k);
  if (!ids.length) return [];
  const order = new Map(ids.map((id, i) => [id, i]));
  return (await visibleThreads(scope, { threadIds: ids }, now)).sort((a, b) => order.get(a.threadId)! - order.get(b.threadId)!);
}

interface VersionRow {
  _id: unknown;
  threadId: string;
  project?: string;
  title: string;
  statement: string;
  source: { sessionId: string };
  hidden?: unknown;
  embedding?: number[];
}
const VERSION_FIELDS = { threadId: 1, project: 1, title: 1, statement: 1, 'source.sessionId': 1, hidden: 1 } as const;

/** Best word matches among visible versions, from the text index. null = no usable text index or too slow. */
async function keywordVersions(scope: AccessScope, search: string): Promise<VersionRow[] | null> {
  if (!search) return [];
  try {
    return (await KnowledgeModel.find({ 'source.sessionId': { $in: scope.sessionIds }, hidden: null, $text: { $search: search } } as never, { score: { $meta: 'textScore' } })
      .sort({ score: { $meta: 'textScore' } })
      .limit(env.MEMORY_KEYWORD_LIMIT)
      .maxTimeMS(env.MEMORY_KEYWORD_TIMEOUT_MS)
      .select(VERSION_FIELDS)
      .lean()) as unknown as VersionRow[];
  } catch (err) {
    indexFailed('knowledge text', err);
    return null;
  }
}

/** The newest visible versions of the scope's newest sessions (memory/search.ts newestSessions), embeddings when asked. */
async function recentVersions(scope: AccessScope, limit: number, withEmbeddings: boolean): Promise<VersionRow[]> {
  if (!limit) return [];
  const ids = await newestSessions(scope.sessionIds);
  return (await KnowledgeModel.find({ 'source.sessionId': { $in: ids }, hidden: null }).sort({ validFrom: -1 }).limit(limit)
    .select(withEmbeddings ? { ...VERSION_FIELDS, embedding: 1 } : VERSION_FIELDS).lean()) as unknown as VersionRow[];
}

/** Meaning over the recent versions and the word matches (their embeddings fetched if not loaded) – bounded. */
async function versionsByMeaning(q: number[], recent: VersionRow[], byWords: VersionRow[], allowed: (r: VersionRow) => boolean): Promise<Array<{ row: VersionRow; score: number }>> {
  const seen = new Set(recent.map((r) => String(r._id)));
  const missing = byWords.filter((r) => !seen.has(String(r._id))).map((r) => r._id);
  const extra = missing.length ? ((await KnowledgeModel.find({ _id: { $in: missing } }).select({ ...VERSION_FIELDS, embedding: 1 }).lean()) as unknown as VersionRow[]) : [];
  return [...recent, ...extra]
    .filter((r) => allowed(r) && r.embedding?.length)
    .map((row) => ({ row, score: dot(q, row.embedding!) }))
    .sort((a, b) => b.score - a.score);
}

/**
 * Atlas Vector Search over knowledge versions, scope inside the filter. Index on `knowledge`
 * (src/scripts/search-indexes.ts creates it):
 *   { "fields": [ { "type": "vector", "path": "embedding", "numDimensions": 768, "similarity": "cosine" },
 *                 { "type": "filter", "path": "source.sessionId" } ] }
 * Hidden versions are dropped afterwards (`hidden` is projected), so a few extra candidates are asked for.
 */
async function atlasKnowledgeSearch(index: string, q: number[], scope: AccessScope, limit: number): Promise<Array<{ row: VersionRow; score: number }>> {
  const rows = await KnowledgeModel.aggregate<VersionRow & { score: number }>([
    {
      $vectorSearch: {
        index,
        path: 'embedding',
        queryVector: q,
        numCandidates: Math.max(100, limit * 20),
        limit,
        filter: { 'source.sessionId': { $in: scope.sessionIds } },
      },
    },
    { $project: { ...VERSION_FIELDS, score: { $meta: 'vectorSearchScore' } } },
  ]);
  // Atlas cosine scores are normalised to 0..1 ((1 + cos) / 2); convert back for one threshold.
  return rows.map(({ score, ...row }) => ({ row: row as VersionRow, score: score * 2 - 1 }));
}

// ---------------------------------------------------------------------------------------------------------------
// Writing: one session → versions
// ---------------------------------------------------------------------------------------------------------------

const S = z.string();
export const ConsolidateOutput = z.object({
  entries: z.array(
    z.object({
      item: S.describe('Id of the meeting item this comes from (D1, T2, R1, P3, J1 …) or "" for something only in the discussion'),
      thread: S.describe('Ref of the EXISTING knowledge this is about (C4) or "" when it is new'),
      kind: z.enum(KNOWLEDGE_KINDS),
      project: S.describe('Project / product / workstream it belongs to, reusing the existing name when it is the same; "" if none'),
      title: S.describe('The SUBJECT, neutral so it stays true when the outcome changes ("Primary database", not "Use PostgreSQL"; "Checkout launch", not "Launch checkout on April 10"); reuse the existing title for an existing thread'),
      statement: S.describe('What THIS meeting established, self-contained, using only what was said in this meeting'),
      state: z.enum(KNOWLEDGE_STATES).describe('State after this meeting'),
      certainty: z.enum(KNOWLEDGE_CERTAINTIES).optional().describe('explicit = said or agreed outright; tentative = an idea, maybe, condition or trial; implied = nobody said it in so many words, it follows from the discussion'),
      change: z.enum(KNOWLEDGE_CHANGES).describe('Relation to the existing knowledge (new when thread is "")'),
      changeNote: S.describe('For changed/reversed/conflicts/progressed: what is different, in this meeting\'s words; else ""'),
      reason: S.default('').describe('WHY, only if someone in this meeting said why (in their words); "" when nobody gave a reason. Never infer or guess one.'),
      reasonEvidence: z.array(z.number().int()).default([]).describe('Transcript line numbers where the reason was said; [] when reason is ""'),
      owner: S.describe('Responsible person, or ""'),
      dueDate: S.describe('YYYY-MM-DD if a date was set, else ""'),
      people: z.array(S).describe('People involved'),
      dependsOn: z.array(S).describe('Refs this depends on / is blocked by: existing (C2) or another entry of this answer (N1 = first entry)'),
      evidence: z.array(z.number().int()).describe('Transcript line numbers that support it (at least one when possible)'),
    }),
  ),
});
export type ConsolidateOutput = z.infer<typeof ConsolidateOutput>;

export const CONSOLIDATE_SYSTEM = `You maintain a team's organisational memory. You get one finished meeting (its notes and transcript lines)
and the EXISTING KNOWLEDGE (C1, C2, …: what is currently believed, from earlier meetings). Return the knowledge this
meeting adds or updates – decisions, commitments (tasks someone took on), project updates (progress, status,
numbers), dependencies (something waits for something / someone), issues (blockers, open problems) and
explanations (how something works as someone explained it: an architecture, a technical concept, a process, a
business rule, the cause of a production problem – with the key details, components and relationships, who
explained it, and in changeNote what was left unclear or unanswered). An explanation is state "current"; a later
meeting that explains the same thing differently links to it as changed, or conflicts if nobody acknowledged it.
Statements are what people SAID – a proposal or brainstorm is "proposed", not agreed; never treat a claim as a
verified fact.

- Link to an existing thread whenever this meeting talks about the same thing (same decision subject, same task,
  same dependency), even in other words. Then judge the change:
  confirmed (same as before), changed (deliberately revised), reversed (an agreed decision undone), progressed
  (moved forward / new status), completed (done / resolved), conflicts (this meeting states something incompatible
  with the existing knowledge WITHOUT acknowledging a change – e.g. the earlier decision says Postgres and someone
  now plans on MySQL as if nothing changed; or a deadline before a dependency it needs is ready).
- statement and changeNote use ONLY what this meeting said; never copy details that appear only in the existing
  knowledge (people reading this version may not have been in those meetings).
- reason: only a reason someone in this meeting actually gave for this (a decision, a change, a postponement …),
  with the transcript lines where it was said. If nobody said why, reason is "" – never fill it with a plausible
  guess or a reason from the existing knowledge.
- certainty: explicit only when someone said it outright (or it was agreed); tentative for ideas, "maybe", conditions
  and trials; implied when nobody said it in so many words but it follows from what was said. Prefer leaving
  something out to recording a weak implication.
- Skip small talk and anything without lasting value. Don't invent owners, dates or projects.
- Cite transcript line numbers as evidence.
- Project: group related work under the same project name across meetings (reuse existing names exactly).
${UNTRUSTED_RULES}`;

interface Candidate {
  ref: string;
  thread: ThreadView;
}

type NoteItem = { kind: KnowledgeKind; evidence: number[]; ownerUserId: string | null; id: string; issue?: IssueLink | null };

function itemLines(s: SessionDoc): { text: string; items: Map<string, NoteItem> } {
  const items = new Map<string, NoteItem>();
  const out: string[] = [];
  const ins = s.insights ?? {};
  (ins.decisions ?? []).filter((d) => d.status !== 'superseded').forEach((d, i) => {
    items.set(`D${i + 1}`, { kind: 'decision', evidence: d.evidence ?? [], ownerUserId: null, id: d.id });
    out.push(`D${i + 1} decision [${d.status}${d.finality ? `, ${d.finality}` : ''}${d.condition ? `, if ${d.condition}` : ''}] ${d.statement}${d.evidence?.length ? ` (lines ${d.evidence.join(',')})` : ''}`);
  });
  (ins.actionItems ?? []).forEach((a, i) => {
    const issue = a.external?.key ? { provider: a.external.provider, key: a.external.key, url: a.external.url ?? '' } : null;
    items.set(`T${i + 1}`, { kind: 'commitment', evidence: a.evidence ?? [], ownerUserId: a.ownerUserId ?? null, id: a.id, issue });
    out.push(`T${i + 1} task [${a.status}] ${a.task} – owner ${a.owner ?? 'none'}${a.dueDate ? `, due ${a.dueDate}` : a.deadline ? `, ${a.deadline}` : ''}${issue ? `, ${toolName(issue.provider)} ${issue.key}` : ''}${a.evidence?.length ? ` (lines ${a.evidence.join(',')})` : ''}`);
  });
  (ins.risks ?? []).forEach((r, i) => {
    items.set(`R${i + 1}`, { kind: r.kind === 'dependency' ? 'dependency' : 'issue', evidence: [], ownerUserId: null, id: r.id });
    out.push(`R${i + 1} ${r.kind} [${r.status}] ${r.description}${r.involves?.length ? ` (involves ${r.involves.join(', ')})` : ''}`);
  });
  (ins.keyPoints ?? []).forEach((k, i) => {
    items.set(`P${i + 1}`, { kind: 'update', evidence: [], ownerUserId: null, id: k.id });
    out.push(`P${i + 1} point [${k.importance}] ${k.point}`);
  });
  (ins.openQuestions ?? []).filter((q) => q.status === 'open').forEach((q, i) => {
    items.set(`Q${i + 1}`, { kind: 'issue', evidence: [], ownerUserId: null, id: q.id });
    out.push(`Q${i + 1} open question: ${q.question}`);
  });
  // Work items created in the project tool during the meeting (Maaya's Jira drafts, once created).
  (s.jiraIssues ?? []).filter((j) => j.key).forEach((j, i) => {
    items.set(`J${i + 1}`, { kind: 'issue', evidence: [], ownerUserId: null, id: j.draftId ?? j.key, issue: { provider: 'jira', key: j.key, url: j.url ?? '' } });
    out.push(`J${i + 1} Jira issue ${j.key} created${j.type ? ` (${j.type})` : ''}: ${j.summary ?? ''}`);
  });
  return { text: out.join('\n'), items };
}

/**
 * Turn one processed session into knowledge versions. Idempotent (re-running replaces this session's meeting
 * versions). Existing knowledge offered for linking is only what the meeting's host may see.
 */
export async function consolidateSession(sessionId: string, ai: AiClient, now = new Date()): Promise<{ versions: number; skipped?: string }> {
  const stored = (await MeetingInsightModel.findOne({ sessionId }).lean()) as SessionDoc | null;
  if (!stored) return { versions: 0, skipped: 'session not found' };
  // Knowledge of this session reaches everyone who may see it: only its own content (memory/provenance.ts).
  const session = { ...stored, insights: ownInsights(stored.insights) } as SessionDoc;
  const meeting = await MeetingModel.findOne({ code: session.meetingCode }).select({ host: 1, title: 1 }).lean();
  const hostId = meeting?.host ? String(meeting.host) : null;
  const settings = await memorySettingsFor(hostId);
  const done = async (versions: number, skipped?: string) => {
    await MeetingInsightModel.updateOne({ sessionId }, { $set: { knowledgeAt: now }, $unset: { knowledgeError: 1 } });
    return { versions, ...(skipped ? { skipped } : {}) };
  };
  if (!settings.enabled) return done(0, 'memory disabled');

  const { text: itemsText, items } = itemLines(session);
  if (!itemsText) return done(0, 'no notes');

  const lines = ownLines((await TranscriptLineModel.find({ sessionId, meetingCode: session.meetingCode })
    .sort({ seq: 1 })
    .select({ _id: 0, seq: 1, speakerName: 1, isAgent: 1, text: 1, at: 1, sources: 1 })
    .lean()) as Array<TranscriptRow & { sources?: string[] }>);
  const bySeq = new Map(lines.map((l) => [l.seq, l]));

  // Existing knowledge the host may see (not this session's own versions), most related first.
  const scope = hostId ? await accessScope(hostId) : { meetingCodes: [], sessionIds: [] };
  const hostScope = { ...scope, sessionIds: scope.sessionIds.filter((id) => id !== sessionId) };
  let candidates: Candidate[] = [];
  if (hostScope.sessionIds.length) {
    const related = await relatedThreads(ai, hostScope, `${session.title ?? ''}\n${itemsText}`, settings.candidateThreads, now, -1);
    candidates = related.map((thread, i) => ({ ref: `C${i + 1}`, thread }));
  }

  const transcript = lines
    .filter((l) => !l.isAgent)
    .slice(-400)
    .map((l) => `${l.seq} ${l.speakerName}: ${l.text}`)
    .join('\n');
  const prompt = [
    `MEETING: "${session.title ?? meeting?.title ?? 'Meeting'}" on ${day(session.startedAt)}`,
    fence('MEETING NOTES', itemsText),
    session.recap?.overview ? fence('RECAP', session.recap.overview) : '',
    fence('TRANSCRIPT (line number, speaker, text)', transcript || '(none)'),
    fence('EXISTING KNOWLEDGE', candidates.length ? renderThreads(candidates.map((c) => c.thread), (i) => candidates[i]!.ref) : '(none yet)'),
  ]
    .filter(Boolean)
    .join('\n\n');

  const out = await ai.structured(ConsolidateOutput, { system: CONSOLIDATE_SYSTEM, prompt, temperature: 0.1, task: 'memory' });
  const byRef = new Map(candidates.map((c) => [c.ref, c.thread]));
  const date = session.startedAt ? new Date(session.startedAt) : now;

  // Thread ids first, so entries can depend on each other ("N2").
  const entries = out.entries.filter((e) => e.statement.trim() && e.title.trim());
  // Consolidated before (notes edited, retry): a new thread of that run keeps its id – matched by notes item, then
  // title – so marks, corrections and hiding stay attached.
  const previous = (await KnowledgeModel.find({ 'source.sessionId': sessionId, origin: 'meeting' }).select({ threadId: 1, title: 1, 'source.itemId': 1, hidden: 1 }).lean()) as unknown as Array<{
    _id: unknown; threadId: string; title: string; source: { itemId?: string | null }; hidden?: { at: Date; by: string; reason: string } | null;
  }>;
  const unclaimed = [...previous];
  const claim = (pick: (p: (typeof previous)[number]) => boolean) => {
    const i = unclaimed.findIndex(pick);
    return i >= 0 ? unclaimed.splice(i, 1)[0] : undefined;
  };
  const before = entries.map((e) => {
    const linked = byRef.get(e.thread.trim())?.threadId;
    const itemId = items.get(e.item.trim())?.id;
    return claim((p) => (linked ? p.threadId === linked : (!!itemId && p.source.itemId === itemId)))
      ?? (linked ? undefined : claim((p) => p.title.trim().toLowerCase() === e.title.trim().toLowerCase()));
  });
  const threadIds = entries.map((e, i) => byRef.get(e.thread.trim())?.threadId ?? before[i]?.threadId ?? newThreadId());
  const docs = entries.map((e, i) => {
    const existing = byRef.get(e.thread.trim());
    const item = items.get(e.item.trim());
    const seqs = [...new Set([...e.evidence, ...(item?.evidence ?? [])])].filter((n) => bySeq.has(n)).slice(0, 4);
    // A reason is kept only with a line of this meeting that says it.
    const reasonSeqs = [...new Set(e.reasonEvidence)].filter((n) => bySeq.has(n)).slice(0, 3);
    const reason = reasonSeqs.length ? e.reason.trim().slice(0, 400) : '';
    const quote = (n: number) => {
      const l = bySeq.get(n)!;
      return { seq: n, speaker: l.speakerName, quote: l.text.slice(0, 300), at: l.at ?? null };
    };
    const kind = existing?.kind ?? e.kind;
    const project = (existing?.project || e.project).trim().slice(0, 80);
    const reviewDays = settings.reviewAfterDays[kind as keyof typeof settings.reviewAfterDays] ?? 365;
    return {
      threadId: threadIds[i]!,
      kind,
      project,
      projectKey: projectKey(project),
      title: (existing?.title || e.title).trim().slice(0, 140),
      statement: e.statement.trim().slice(0, 600),
      state: e.state,
      change: existing ? e.change : 'new',
      changeNote: existing ? e.changeNote.trim().slice(0, 400) : '',
      reason,
      reasonEvidence: reason ? reasonSeqs.map(quote) : [],
      ...(e.certainty ? { certainty: e.certainty } : {}),
      // Only a link the notes hold: a key the model mentions stays text.
      ...(item?.issue ? { issue: item.issue } : {}),
      owner: e.owner.trim() || null,
      ownerUserId: kind === 'commitment' ? (item?.ownerUserId ?? null) : null,
      people: [...new Set(e.people.map((p) => p.trim()).filter(Boolean))].slice(0, 12),
      dueDate: /^\d{4}-\d{2}-\d{2}$/.test(e.dueDate.trim()) ? e.dueDate.trim() : null,
      dependsOn: e.dependsOn
        .map((r) => r.trim())
        .map((r) => byRef.get(r)?.threadId ?? (/^N\d+$/.test(r) ? threadIds[Number(r.slice(1)) - 1] : undefined))
        .filter((x): x is string => !!x && x !== threadIds[i]),
      source: {
        sessionId,
        meetingCode: session.meetingCode,
        meetingTitle: session.title ?? meeting?.title ?? 'Meeting',
        date,
        itemId: item?.id ?? null,
        evidence: seqs.map(quote),
      },
      origin: 'meeting' as const,
      validFrom: date,
      reviewAfter: reviewDays > 0 ? new Date(date.getTime() + reviewDays * 86_400_000) : null,
      ...(before[i]?.hidden ? { hidden: before[i]!.hidden } : {}),
    };
  });

  const vectors = docs.length ? await ai.embed(docs.map((d) => `${d.project ? `${d.project}: ` : ''}${d.title}. ${d.statement}`), 'document') : [];
  await KnowledgeModel.deleteMany({ 'source.sessionId': sessionId, origin: 'meeting' });
  const inserted = docs.length ? await KnowledgeModel.insertMany(docs.map((d, i) => ({ ...d, embedding: vectors[i] ?? [] }))) : [];
  // Marks and corrections made on a replaced version now refer to its replacement.
  for (const [i, p] of before.entries()) {
    if (p && inserted[i]) await KnowledgeModel.updateMany({ basedOn: String(p._id) }, { $set: { basedOn: String(inserted[i]!._id) } });
  }
  logger.info({ sessionId, versions: docs.length, linked: docs.filter((d) => d.change !== 'new').length }, 'knowledge consolidated');
  return done(docs.length);
}

/** Sessions already turned into memory but not into knowledge yet (oldest first, so history builds in order). */
export async function findSessionsForKnowledge(limit = 10): Promise<string[]> {
  const docs = await MeetingInsightModel.find({ memoryIndexedAt: { $exists: true }, knowledgeAt: { $exists: false }, knowledgeAttempts: { $not: { $gte: 3 } } })
    .sort({ startedAt: 1 })
    .limit(limit)
    .select({ sessionId: 1 })
    .lean();
  return docs.map((d) => d.sessionId);
}

export async function consolidateWithRetryCount(sessionId: string, ai: AiClient): Promise<{ versions: number; skipped?: string }> {
  await MeetingInsightModel.updateOne({ sessionId }, { $inc: { knowledgeAttempts: 1 } });
  try {
    return await consolidateSession(sessionId, ai);
  } catch (err) {
    await MeetingInsightModel.updateOne({ sessionId }, { $set: { knowledgeError: String((err as Error).message ?? err) } });
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// People correcting memory
// ---------------------------------------------------------------------------------------------------------------

export const MARKS = ['still_valid', 'outdated', 'done', 'reopen', 'correct'] as const;
export type Mark = (typeof MARKS)[number];

/**
 * A person marks a thread (from what they can see): still valid (resets "possibly outdated"), outdated, done or
 * reopened. Recorded as a new version tied to the same source session, so it reaches exactly the same people.
 */
export async function markThread(
  userId: string,
  threadId: string,
  mark: Mark,
  now = new Date(),
  /** For "correct": what is right instead (required) and an optional note on what was wrong. */
  correction: { statement?: string; note?: string } = {},
): Promise<ThreadView | null> {
  const corrected = (correction.statement ?? '').trim().slice(0, 600);
  if (mark === 'correct' && !corrected) throw new Error('a correction needs the corrected statement');
  const scope = await accessScope(userId);
  const [thread] = await visibleThreads(scope, { threadIds: [threadId] }, now);
  if (!thread) return null;
  const head = thread.current;
  const meeting = await MeetingModel.findOne({ code: head.source.meetingCode }).select({ host: 1 }).lean();
  const settings = await memorySettingsFor(meeting?.host ? String(meeting.host) : null);
  const state: (typeof KNOWLEDGE_STATES)[number] =
    mark === 'outdated' ? 'outdated'
      : mark === 'done' ? (thread.kind === 'commitment' ? 'done' : 'resolved')
        : mark === 'reopen' ? (thread.kind === 'commitment' || thread.kind === 'issue' ? 'open' : thread.kind === 'dependency' ? 'waiting' : thread.kind === 'update' || thread.kind === 'explanation' ? 'current' : 'proposed')
          : ((head.state === 'outdated' ? (thread.history.at(-2)?.state ?? 'current') : head.state) as (typeof KNOWLEDGE_STATES)[number]); // still_valid, correct
  const days = settings.reviewAfterDays[thread.kind as keyof typeof settings.reviewAfterDays] ?? 365;
  const user = await UserModel.findById(userId).select({ name: 1 }).lean();
  await KnowledgeModel.create({
    threadId, kind: thread.kind, project: thread.project, projectKey: thread.projectKey, title: thread.title,
    statement: mark === 'correct' ? corrected : head.statement, state,
    change: mark === 'still_valid' ? 'confirmed' : mark === 'outdated' || mark === 'correct' ? 'changed' : mark === 'done' ? 'completed' : 'progressed',
    changeNote: `${mark === 'still_valid' ? 'Confirmed as still valid' : mark === 'outdated' ? 'Marked as outdated' : mark === 'done' ? 'Marked as done' : mark === 'correct' ? 'Corrected' : 'Reopened'} by ${user?.name ?? 'a participant'}${mark === 'correct' && correction.note?.trim() ? `: ${correction.note.trim().slice(0, 300)}` : ''}`,
    owner: head.owner, ownerUserId: head.ownerUserId, people: head.people, dueDate: head.dueDate,
    source: { ...head.source, date: new Date(head.source.date) },
    origin: 'person', markedBy: userId, basedOn: thread.history.at(-1)!.id, validFrom: now, certainty: 'explicit',
    reviewAfter: days > 0 && mark !== 'outdated' ? new Date(now.getTime() + days * 86_400_000) : null,
  });
  return (await visibleThreads(scope, { threadIds: [threadId] }, now))[0] ?? null;
}

/**
 * Hide (or restore) one version: only the host of the meeting it came from, and only one they can see. Hidden versions
 * are left out of threads, search and answers for everyone, and kept so they can be restored.
 */
export async function setVersionHidden(
  userId: string,
  versionId: string,
  hide: boolean,
  reason = '',
  now = new Date(),
): Promise<{ result: 'ok' | 'forbidden' | 'not_found'; meetingCode?: string }> {
  if (!Types.ObjectId.isValid(versionId)) return { result: 'not_found' };
  const found = await KnowledgeModel.findById(versionId).select({ source: 1 }).lean();
  const v = found?.source ? { _id: found._id, source: found.source } : null;
  if (!v) return { result: 'not_found' };
  const scope = await accessScope(userId);
  if (!scope.sessionIds.includes(v.source.sessionId)) return { result: 'not_found' };
  const meeting = await MeetingModel.findOne({ code: v.source.meetingCode }).select({ host: 1 }).lean();
  if (!meeting || String(meeting.host) !== userId) return { result: 'forbidden', meetingCode: v.source.meetingCode };
  await KnowledgeModel.updateOne(
    { _id: v._id },
    hide ? { $set: { hidden: { at: now, by: userId, reason: reason.trim().slice(0, 300) } } } : { $unset: { hidden: 1 } },
  );
  return { result: 'ok', meetingCode: v.source.meetingCode };
}

/** What the user hid (or a co-host of their meetings hid) in meetings they host, newest first – for restoring. */
export async function hiddenVersions(userId: string) {
  const codes = (await MeetingModel.find({ host: userId }).select({ code: 1 }).lean()).map((m) => m.code);
  if (!codes.length) return [];
  const rows = await KnowledgeModel.find({ 'source.meetingCode': { $in: codes }, hidden: { $ne: null } }).sort({ 'hidden.at': -1 }).limit(200).select({ embedding: 0 }).lean();
  return rows.flatMap((r) => (r.source ? [{ ...r, source: r.source }] : [])).map((r) => ({
    id: String(r._id), threadId: r.threadId, kind: r.kind, title: r.title, statement: r.statement,
    meetingCode: r.source.meetingCode, meetingTitle: r.source.meetingTitle, date: new Date(r.source.date).toISOString(),
    hiddenAt: r.hidden ? new Date(r.hidden.at).toISOString() : null, hiddenReason: r.hidden?.reason ?? '',
  }));
}

/** A task ticked off / reopened in the notes updates its knowledge thread too. */
export async function syncTaskStatus(userId: string, sessionId: string, taskId: string, status: 'open' | 'done'): Promise<void> {
  const head = await KnowledgeModel.findOne({ 'source.sessionId': sessionId, 'source.itemId': taskId, kind: 'commitment' }).sort({ validFrom: -1 }).select({ threadId: 1 }).lean();
  if (head) await markThread(userId, head.threadId, status === 'done' ? 'done' : 'reopen').catch((err) => logger.warn({ err }, 'knowledge task sync failed'));
}

// ---------------------------------------------------------------------------------------------------------------
// Answers with citations
// ---------------------------------------------------------------------------------------------------------------

export const CitedAnswer = z.object({
  found: z.boolean().describe('false when the knowledge and excerpts do not answer the question'),
  answer: S.describe('Direct answer in 1-5 sentences; cite every fact inline with its ref, e.g. "Ravi owns it [K2]"'),
  citations: z.array(S).describe('Every ref the answer relies on (K1, X3 …)'),
});

export const CITED_SYSTEM = `You answer questions about a team's meetings using ONLY the KNOWLEDGE (K refs: decisions, commitments,
updates, dependencies and issues with their current state and history), the TASK STATUS LEDGER (L refs: the latest
open/done/overdue status of every task, decision and open risk) and the EXCERPTS (X refs).
- Prefer the knowledge for who owns what, what was decided, what changed, progress and what is pending. Say what is
  currently valid and, when relevant, what was true before and when it changed.
- "now" is what is currently valid. An UNRESOLVED CONFLICT is a later statement that contradicts it and was never
  settled: it does NOT change what is valid – mention it as a contradiction to clear up.
- Knowledge marked "tentative" was only an idea or condition, "implied" was never said outright: say so ("it was
  suggested, not confirmed" / "this seems implied, nobody said it explicitly"); never present it as a firm decision.
- Why something was decided, changed or postponed: give the reason recorded with it ("why: …", with who said it).
  When a version says "(no reason given)", say that no reason was given in the meeting – never supply a plausible
  one. A reason quoted in a transcript line or excerpt also counts; anything else is a guess and is left out.
- Point out conflicts, possibly outdated knowledge and overdue items when they matter for the answer.
- For whether a task is open, done or overdue, the ledger is authoritative.
- MEETINGS (M refs) hold the evidence of the specific meeting(s) the question is about – its recap, decisions,
  tasks and transcript lines ([M3-L5] = line 5 of meeting M3). When the question names a meeting ("the first
  meeting", "last week", "the design review"), answer ONLY from that meeting's evidence and say which meeting it
  was (title and date). Never attribute something to a meeting whose evidence does not contain it – if it was said
  in another meeting, say so and name that one; if it was never said, say you couldn't find it.
- Quote transcript lines ([M3-L5]) for what people said; they are the original evidence.
- Every fact must carry its ref in square brackets. Never state anything without a ref; if nothing answers it, set
  found=false and say you couldn't find it in their meetings.
- Answer in the language of the question. Plain text, no markdown.
${UNTRUSTED_RULES}`;

export interface CitedSource {
  ref: string;
  kind: string;
  meetingCode: string;
  sessionId: string;
  meetingTitle: string;
  meetingDate: string | null;
  excerpt: string;
  /** Transcript line to open, when known. */
  line: number | null;
  speaker: string | null;
  thread: { threadId: string; title: string; state: string; change: string } | null;
}

export interface ExcerptHit {
  meetingCode: string;
  sessionId: string;
  title: string;
  startedAt: Date | null;
  kind: string;
  text: string;
}

/** The evidence of one meeting a question is about (memory/answer.ts). */
export interface MeetingEvidence {
  ref: string;
  sessionId: string;
  meetingCode: string;
  title: string;
  startedAt: Date | null;
  n: number;
  seriesN: number;
  recap: string;
  decisions: string[];
  tasks: string[];
  questions: string[];
  lines: Array<{ seq: number; speaker: string; text: string }>;
}

function renderMeetings(ms: MeetingEvidence[]): string {
  return ms
    .map((m) =>
      [
        `[${m.ref}] Meeting #${m.n} on ${day(m.startedAt)} – "${m.title}" (#${m.seriesN} of its series)`,
        m.recap ? `Recap: ${m.recap}` : '',
        m.decisions.length ? `Decisions: ${m.decisions.join('; ')}` : 'Decisions: none recorded',
        m.tasks.length ? `Tasks: ${m.tasks.join('; ')}` : '',
        m.questions.length ? `Questions: ${m.questions.join('; ')}` : '',
        m.lines.length ? `Transcript:\n${m.lines.map((l) => `[${m.ref}-L${l.seq}] ${l.speaker}: ${l.text}`).join('\n')}` : 'Transcript: none',
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .join('\n\n');
}

export async function citedAnswer(
  ai: AiClient,
  question: string,
  threads: ThreadView[],
  excerpts: ExcerptHit[],
  ledger: LedgerEntry[] = [],
  opts: { meetings?: MeetingEvidence[]; catalog?: string; today?: Date; labelOf?: (sessionId: string) => string; asker?: string } = {},
): Promise<{ answer: string; found: boolean; sources: CitedSource[] }> {
  const meetings = opts.meetings ?? [];
  const labelOf = opts.labelOf ?? (() => '');
  const prompt = [
    opts.today ? `TODAY: ${day(opts.today)}` : '',
    opts.asker ? `ASKED BY: ${opts.asker} ("I", "my", "me" in the question mean this person)` : '',
    `QUESTION: ${question}`,
    opts.catalog ? fence('MEETING CATALOG (for orientation – numbered oldest first; not evidence)', opts.catalog) : '',
    meetings.length ? fence('MEETINGS THE QUESTION IS ABOUT', renderMeetings(meetings)) : '',
    fence('KNOWLEDGE', threads.length ? renderThreads(threads, undefined, labelOf) : '(none)'),
    fence('EXCERPTS', excerpts.length ? excerpts.map((h, i) => `[X${i + 1}] (${labelOf(h.sessionId) || day(h.startedAt)} "${h.title}", ${h.kind}) ${h.text}`).join('\n\n') : '(none)'),
    ledger.length ? fence('TASK STATUS LEDGER', ledger.map((l, i) => `[L${i + 1}] ${l.text}`).join('\n')) : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const out = await ai.structured(CitedAnswer, { system: CITED_SYSTEM, prompt, temperature: 0.2, task: 'memory' });
  const refs = new Set([...out.citations, ...(out.answer.match(/\b(?:[KXL]\d+|M\d+(?:-L\d+)?)\b/g) ?? [])].map((r) => r.trim().toUpperCase()));
  const sources: CitedSource[] = [];
  for (const r of refs) {
    const n = Number(r.slice(1)) - 1;
    // A meeting the question is about ([M3]) or one of its transcript lines ([M3-L5]).
    const mm = /^(M\d+)(?:-L(\d+))?$/.exec(r);
    if (mm) {
      const m = meetings.find((x) => x.ref === mm[1]);
      if (!m) continue;
      const line = mm[2] ? m.lines.find((l) => l.seq === Number(mm[2])) : undefined;
      if (mm[2] && !line) continue; // a line that is not in the evidence is not a source
      sources.push({
        ref: r, kind: 'meeting', meetingCode: m.meetingCode, sessionId: m.sessionId, meetingTitle: m.title, meetingDate: m.startedAt ? new Date(m.startedAt).toISOString() : null,
        excerpt: line ? `${line.speaker}: “${line.text}”` : (m.recap || m.decisions.join('; ')).slice(0, 400), line: line?.seq ?? null, speaker: line?.speaker ?? null, thread: null,
      });
      continue;
    }
    if (r.startsWith('K') && threads[n]) {
      const t = threads[n]!;
      const ev = t.current.source.evidence[0] ?? t.history.flatMap((h) => h.source.evidence)[0];
      sources.push({
        ref: r, kind: t.kind, meetingCode: t.current.source.meetingCode, sessionId: t.current.source.sessionId, meetingTitle: t.current.source.meetingTitle,
        meetingDate: t.current.source.date, excerpt: ev ? `${ev.speaker}: “${ev.quote}”` : t.current.statement, line: ev?.seq ?? null, speaker: ev?.speaker ?? null,
        thread: { threadId: t.threadId, title: t.title, state: t.current.state, change: t.current.change },
      });
      // Knowledge that grew over several meetings (explained in one, built or changed in another): every meeting
      // that shaped it is a source, oldest first – not only the latest one.
      const seen = new Set([t.current.source.sessionId]);
      for (const h of t.history) {
        if (seen.has(h.source.sessionId) || seen.size >= 4) continue;
        seen.add(h.source.sessionId);
        const hev = h.source.evidence[0];
        sources.push({
          ref: r, kind: t.kind, meetingCode: h.source.meetingCode, sessionId: h.source.sessionId, meetingTitle: h.source.meetingTitle, meetingDate: h.source.date,
          excerpt: hev ? `${hev.speaker}: “${hev.quote}”` : h.statement, line: hev?.seq ?? null, speaker: hev?.speaker ?? null,
          thread: { threadId: t.threadId, title: t.title, state: h.state, change: h.change },
        });
      }
    } else if (r.startsWith('L') && ledger[n]) {
      const l = ledger[n]!;
      sources.push({
        ref: r, kind: l.kind, meetingCode: l.meetingCode, sessionId: l.sessionId, meetingTitle: l.meetingTitle, meetingDate: l.meetingDate ? new Date(l.meetingDate).toISOString() : null,
        excerpt: l.text, line: null, speaker: null, thread: null,
      });
    } else if (r.startsWith('X') && excerpts[n]) {
      const h = excerpts[n]!;
      sources.push({
        ref: r, kind: h.kind, meetingCode: h.meetingCode, sessionId: h.sessionId, meetingTitle: h.title, meetingDate: h.startedAt ? new Date(h.startedAt).toISOString() : null,
        excerpt: h.text.length > 400 ? `${h.text.slice(0, 400)}…` : h.text, line: null, speaker: null, thread: null,
      });
    }
  }
  sources.sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }));
  // An answer without any evidence is not an answer (traceability).
  const found = out.found && sources.length > 0;
  // A claimed answer without any evidence is withheld (the caller says nothing was found).
  return { answer: found || !out.found ? out.answer.trim() : '', found, sources: found ? sources : [] };
}

// ---------------------------------------------------------------------------------------------------------------
// Live meetings (the agent, through the signed internal API)
// ---------------------------------------------------------------------------------------------------------------

// What the AI may draw on while speaking in a live room: memory/roomScope.ts.
