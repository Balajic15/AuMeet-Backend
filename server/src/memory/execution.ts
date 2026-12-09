import { env } from '../config/env.js';
import { getJiraIssue } from '../integrations/jiraIssues.js';
import { logger } from '../logger.js';
import { MeetingInsightModel } from '../models/Insights.js';
import { KnowledgeModel, type KnowledgeKind } from '../models/Knowledge.js';
import { MeetingModel } from '../models/Meeting.js';
import { audit } from '../services/audit.js';
import { OPEN_STATES, toolName } from './knowledge.js';

/*
 * Execution memory: what happened to the work after the meeting. Knowledge versions carry the project-tool item the
 * notes linked them to (memory/knowledge.ts, `issue`); this sweep reads the item's status and, when it is finished
 * there, records it the way ticking the task off would: the task is done in the notes (the ledger) and the thread
 * gets a "completed" version naming the item. Runs in the worker's follow-through sweep; safe to repeat.
 */

export type StatusFetcher = (hostId: string, key: string) => Promise<{ status: string; done: boolean }>;

const jiraStatus: StatusFetcher = async (hostId, key) => {
  const issue = await getJiraIssue(hostId, key);
  return { status: issue.status, done: issue.statusCategory === 'done' };
};

type Version = {
  _id: unknown; threadId: string; kind: KnowledgeKind; project: string; projectKey: string; title: string; statement: string; state: string;
  owner: string | null; ownerUserId: string | null; people: string[]; dueDate: string | null; validFrom: Date;
  source: { sessionId: string; meetingCode: string; meetingTitle: string; date: Date; evidence: unknown[]; itemId?: string | null };
  issue?: { provider: string; key: string; url?: string } | null;
};

/**
 * Check linked Jira items whose work is still open in memory: at most `limit` calls per run, each item at most once
 * per `recheckHours`, least recently checked first. Returns how many were asked and how many were completed.
 */
export async function syncIssueStatus(
  now = new Date(),
  opts: { fetchStatus?: StatusFetcher; limit?: number; recheckHours?: number } = {},
): Promise<{ checked: number; completed: number }> {
  const limit = opts.limit ?? env.ISSUE_STATUS_SYNC_LIMIT;
  const recheckHours = opts.recheckHours ?? env.ISSUE_STATUS_RECHECK_HOURS;
  const fetchStatus = opts.fetchStatus ?? jiraStatus;
  if (limit <= 0) return { checked: 0, completed: 0 };
  const due = new Date(now.getTime() - recheckHours * 3_600_000);

  const linked = await KnowledgeModel.find({ 'issue.provider': 'jira', $or: [{ 'issue.checkedAt': null }, { 'issue.checkedAt': { $lt: due } }] })
    .sort({ 'issue.checkedAt': 1, validFrom: 1 })
    .limit(limit * 20)
    .select({ 'issue.key': 1 })
    .lean();
  const keys = [...new Set(linked.map((r) => (r as { issue?: { key?: string } }).issue?.key).filter((k): k is string => !!k))];

  let checked = 0;
  let completed = 0;
  for (const key of keys) {
    if (checked >= limit) break;
    const markChecked = () => KnowledgeModel.updateMany({ 'issue.key': key }, { $set: { 'issue.checkedAt': now } });
    // Threads about this item whose newest version is still open: only those need the tool's answer.
    const open = await openThreads(key);
    if (!open.length) {
      await markChecked();
      continue;
    }
    const carrier = open[0]!.carrier;
    const meeting = await MeetingModel.findOne({ code: carrier.source.meetingCode }).select({ host: 1 }).lean();
    if (!meeting?.host) {
      await markChecked();
      continue;
    }
    let status: { status: string; done: boolean };
    try {
      checked++;
      status = await fetchStatus(String(meeting.host), key);
    } catch (err) {
      checked--;
      logger.warn({ key, err: (err as Error).message }, 'project tool status could not be read');
      await markChecked();
      continue;
    }
    if (status.done) {
      // Re-read right before writing: a retry or an overlapping sweep must not add a second version.
      for (const t of await openThreads(key)) {
        await complete(t.head, t.carrier, key, status.status, now);
        completed++;
      }
    }
    await markChecked();
  }
  if (checked || completed) logger.info({ checked, completed }, 'project tool status synced');
  return { checked, completed };
}

/** For each thread that names the item: its newest version (head) when that is open, and the version carrying the link. */
async function openThreads(key: string): Promise<Array<{ head: Version; carrier: Version }>> {
  const threadIds = await KnowledgeModel.distinct('threadId', { 'issue.key': key });
  const out: Array<{ head: Version; carrier: Version }> = [];
  for (const threadId of threadIds) {
    const vs = (await KnowledgeModel.find({ threadId, hidden: null }).sort({ validFrom: 1, createdAt: 1 }).select({ embedding: 0 }).lean()) as unknown as Version[];
    const head = vs.at(-1);
    const carrier = [...vs].reverse().find((v) => v.issue?.key === key);
    if (head && carrier && OPEN_STATES.has(head.state)) out.push({ head, carrier });
  }
  return out;
}

async function complete(head: Version, carrier: Version, key: string, status: string, now: Date): Promise<void> {
  const tool = toolName(carrier.issue!.provider);
  await KnowledgeModel.create({
    threadId: head.threadId, kind: head.kind, project: head.project, projectKey: head.projectKey, title: head.title,
    statement: head.statement, state: head.kind === 'commitment' ? ('done' as const) : ('resolved' as const), change: 'completed' as const,
    changeNote: `${tool} ${key} is ${status || 'done'} (checked ${now.toISOString().slice(0, 10)})`,
    owner: head.owner, ownerUserId: head.ownerUserId, people: head.people ?? [], dueDate: head.dueDate,
    // Seen by exactly the people who may see the meeting that linked the item.
    source: { ...carrier.source, evidence: [] },
    origin: 'tool' as const, certainty: 'explicit' as const, basedOn: null, validFrom: now, reviewAfter: null, embedding: [],
    issue: { provider: carrier.issue!.provider, key, url: carrier.issue!.url ?? '', checkedAt: now },
  });
  // The task in the notes, as ticking it off would (the ledger reads it); only while it is still open.
  const itemId = carrier.source.itemId;
  if (head.kind === 'commitment' && itemId) {
    await MeetingInsightModel.updateOne(
      { sessionId: carrier.source.sessionId, 'insights.actionItems': { $elemMatch: { id: itemId, status: 'open' } } },
      { $set: { 'insights.actionItems.$[t].status': 'done', 'insights.actionItems.$[t].updatedAt': now.toISOString() } },
      { arrayFilters: [{ 't.id': itemId }] },
    );
  }
  await audit(null, 'jira.status_synced', { actorId: null, meetingCode: carrier.source.meetingCode, sessionId: carrier.source.sessionId, target: key, meta: { status } });
}
