import { MeetingInsightModel } from '../models/Insights.js';
import type { SessionDoc } from './types.js';
import { distinctiveSearch, keywordRanking } from './keyword.js';
import { env } from '../config/env.js';
import { logger } from '../logger.js';

/*
 * Organisational memory as structured facts: every task (owner, due date, status), decision (status),
 * and open risk across the meetings a user may see. Answers "who owns X", "what was decided about Y",
 * "what is still pending" precisely, where semantic search over text only finds similar wording.
 */

export interface LedgerTask {
  sessionId: string;
  meetingCode: string;
  meetingTitle: string;
  meetingDate: Date | null;
  id: string;
  task: string;
  owner: string | null;
  ownerUserId: string | null;
  dueDate: string | null;
  status: 'open' | 'done';
  overdue: boolean;
}

export interface Ledger {
  tasks: LedgerTask[];
  decisions: Array<{ sessionId: string; meetingCode: string; meetingTitle: string; meetingDate: Date | null; id: string; statement: string; status: string }>;
  risks: Array<{ sessionId: string; meetingCode: string; meetingTitle: string; meetingDate: Date | null; id: string; kind: string; description: string; severity: string }>;
}

/** Decisions that are not settled yet: still worth listing from an old meeting. */
const UNSETTLED_DECISIONS = ['proposed', 'disputed'];

/**
 * Built only from sessions the user may see:
 *  - everything from the newest `maxSessions`;
 *  - what is still OPEN in older ones (open tasks, open risks, unsettled decisions), newest first, at most
 *    `maxOlderSessions` – filtered in the database ($filter), so only open items travel;
 *  - with a `question`: the sessions whose items or title share its words (text index `ledger_text`, memory/indexes.ts),
 *    at most `maxMatchedSessions` – a question about one item finds it at any age.
 */
export async function buildLedger(
  sessionIds: string[],
  now = new Date(),
  opts: { maxSessions?: number; maxOlderSessions?: number; question?: string; maxMatchedSessions?: number } = {},
): Promise<Ledger> {
  const { maxSessions = 60, maxOlderSessions = 300, question = '', maxMatchedSessions = 20 } = opts;
  if (!sessionIds.length) return { tasks: [], decisions: [], risks: [] };
  const today = now.toISOString().slice(0, 10);
  const recent = (await MeetingInsightModel.find({ sessionId: { $in: sessionIds } })
    .sort({ startedAt: -1 })
    .limit(maxSessions)
    .select({ sessionId: 1, meetingCode: 1, title: 1, startedAt: 1, 'insights.actionItems': 1, 'insights.decisions': 1, 'insights.risks': 1 })
    .lean()) as SessionDoc[];
  const recentIds = new Set(recent.map((s) => s.sessionId));
  const older = sessionIds.length > recent.length
    ? await MeetingInsightModel.aggregate<SessionDoc>([
      {
        $match: {
          sessionId: { $in: sessionIds.filter((id) => !recentIds.has(id)) },
          $or: [{ 'insights.actionItems.status': 'open' }, { 'insights.risks.status': 'open' }, { 'insights.decisions.status': { $in: UNSETTLED_DECISIONS } }],
        },
      },
      { $sort: { startedAt: -1 } },
      { $limit: maxOlderSessions },
      {
        $project: {
          _id: 0, sessionId: 1, meetingCode: 1, title: 1, startedAt: 1,
          'insights.actionItems': { $filter: { input: { $ifNull: ['$insights.actionItems', []] }, cond: { $eq: ['$$this.status', 'open'] } } },
          'insights.risks': { $filter: { input: { $ifNull: ['$insights.risks', []] }, cond: { $eq: ['$$this.status', 'open'] } } },
          'insights.decisions': { $filter: { input: { $ifNull: ['$insights.decisions', []] }, cond: { $in: ['$$this.status', UNSETTLED_DECISIONS] } } },
        },
      },
    ])
    : [];
  const taken = new Set([...recentIds, ...older.map((s) => s.sessionId)]);
  // Words common in the recent items are left out of the database search (memory/keyword.ts distinctiveSearch).
  const sample = recent.flatMap((s) => [
    ...(s.insights?.actionItems ?? []).map((a) => a.task),
    ...(s.insights?.decisions ?? []).map((d) => d.statement),
    ...(s.insights?.risks ?? []).map((r) => r.description),
  ]);
  const search = question ? distinctiveSearch(question, sample) : '';
  const matched = search && sessionIds.length > taken.size
    ? ((await MeetingInsightModel.find({ sessionId: { $in: sessionIds.filter((id) => !taken.has(id)) }, $text: { $search: search } } as never, { score: { $meta: 'textScore' } })
      .sort({ score: { $meta: 'textScore' } })
      .limit(maxMatchedSessions)
      .maxTimeMS(env.MEMORY_KEYWORD_TIMEOUT_MS)
      .select({ sessionId: 1, meetingCode: 1, title: 1, startedAt: 1, 'insights.actionItems': 1, 'insights.decisions': 1, 'insights.risks': 1 })
      .lean()
      .catch((err: unknown) => {
        logger.warn({ err }, 'ledger text index unavailable – ledger without word matches');
        return [];
      })) as SessionDoc[])
    : [];
  const ledger: Ledger = { tasks: [], decisions: [], risks: [] };
  for (const s of [...recent, ...older, ...matched]) {
    const meta = { sessionId: s.sessionId, meetingCode: s.meetingCode, meetingTitle: s.title ?? 'Untitled meeting', meetingDate: s.startedAt ?? null };
    for (const a of s.insights?.actionItems ?? []) {
      ledger.tasks.push({
        ...meta, id: a.id, task: a.task, owner: a.owner ?? null, ownerUserId: a.ownerUserId ?? null, dueDate: a.dueDate ?? null,
        status: a.status, overdue: a.status === 'open' && !!a.dueDate && a.dueDate < today,
      });
    }
    for (const d of s.insights?.decisions ?? []) ledger.decisions.push({ ...meta, id: d.id, statement: d.statement, status: d.status });
    for (const r of s.insights?.risks ?? []) {
      if (r.status === 'open') ledger.risks.push({ ...meta, id: r.id, kind: r.kind, description: r.description, severity: r.severity ?? 'medium' });
    }
  }
  return ledger;
}

const day = (d: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : '?');

export interface LedgerEntry {
  text: string;
  kind: 'task' | 'decision' | 'risk';
  sessionId: string;
  meetingCode: string;
  meetingTitle: string;
  meetingDate: Date | null;
}

/** One line per task / decision / open risk (newest meetings first), kept with its source for citations. */
export function ledgerEntries(l: Ledger, max = 250): LedgerEntry[] {
  const out: LedgerEntry[] = [];
  for (const t of l.tasks) {
    out.push({ kind: 'task', text: `task [${t.status}${t.overdue ? ', OVERDUE' : ''}] "${t.task}" – owner ${t.owner ?? 'none'}${t.dueDate ? `, due ${t.dueDate}` : ''} (${day(t.meetingDate)} "${t.meetingTitle}")`, ...src(t) });
  }
  for (const d of l.decisions) out.push({ kind: 'decision', text: `decision [${d.status}] ${d.statement} (${day(d.meetingDate)} "${d.meetingTitle}")`, ...src(d) });
  for (const r of l.risks) out.push({ kind: 'risk', text: `risk [open, ${r.kind}] ${r.description} (${day(r.meetingDate)} "${r.meetingTitle}")`, ...src(r) });
  return out.slice(0, max);
}
/**
 * The ledger lines for one question: lines sharing distinctive words with it first ("who owns the QK-77 task?" finds
 * that task in a long ledger – memory/keyword.ts), then the rest in ledger order, up to `max`.
 */
export function ledgerForQuestion(l: Ledger, question: string, max = 120): LedgerEntry[] {
  const all = ledgerEntries(l, Number.MAX_SAFE_INTEGER);
  // Ranked on each item's own words (same order as ledgerEntries): meeting titles and dates repeat on every line.
  const own = [
    ...l.tasks.map((t) => `${t.task} ${t.owner ?? ''}`),
    ...l.decisions.map((d) => d.statement),
    ...l.risks.map((r) => `${r.kind} ${r.description}`),
  ];
  const relevant = keywordRanking(question, own);
  const picked = new Set(relevant);
  return [...relevant, ...all.map((_, i) => i).filter((i) => !picked.has(i))].slice(0, max).map((i) => all[i]!);
}
const src = (x: { sessionId: string; meetingCode: string; meetingTitle: string; meetingDate: Date | null }) => ({
  sessionId: x.sessionId, meetingCode: x.meetingCode, meetingTitle: x.meetingTitle, meetingDate: x.meetingDate,
});

/** Compact text for the answer model (newest meetings first). */
export function renderLedger(l: Ledger, maxLines = 250): string {
  const lines: string[] = [];
  for (const t of l.tasks) {
    lines.push(`task [${t.status}${t.overdue ? ', OVERDUE' : ''}] "${t.task}" – owner ${t.owner ?? 'none'}${t.dueDate ? `, due ${t.dueDate}` : ''} (${day(t.meetingDate)} "${t.meetingTitle}")`);
  }
  for (const d of l.decisions) lines.push(`decision [${d.status}] ${d.statement} (${day(d.meetingDate)} "${d.meetingTitle}")`);
  for (const r of l.risks) lines.push(`risk [open, ${r.kind}] ${r.description} (${day(r.meetingDate)} "${r.meetingTitle}")`);
  return lines.slice(0, maxLines).join('\n');
}
