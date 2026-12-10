import { Router } from 'express';
import { z } from 'zod';
import { aiConfigured, getAi } from '../ai/gemini.js';
import { requireAuth } from '../middleware/auth.js';
import { MeetingModel } from '../models/Meeting.js';
import { UserModel } from '../models/User.js';
import { MeetingInsightModel } from '../models/Insights.js';
import { accessScope } from '../memory/access.js';
import { answerFromMeetings } from '../memory/answer.js';
import type { SessionDoc } from '../memory/types.js';
import { conflict, forbidden, notFound } from '../utils/httpError.js';
import { buildLedger, type LedgerTask } from '../memory/ledger.js';
import { FollowActionModel, type FollowAction } from '../models/FollowAction.js';
import { publicAction, reportTaskProgress } from '../services/followThrough.js';
import { KNOWLEDGE_KINDS } from '../models/Knowledge.js';
import { hiddenVersions, markThread, MARKS, setVersionHidden, summarise, syncTaskStatus, threadMatches, visibleThreads, type ThreadView, type VersionView } from '../memory/knowledge.js';
import { badRequest } from '../utils/httpError.js';

const router = Router();
router.use(requireAuth);

/** "My tasks" across all meetings + decisions still waiting for the team. */
router.get('/overview', async (req, res) => {
  const uid = req.auth!.sub;
  const scope = await accessScope(uid);

  const [withMyTasks, recent] = await Promise.all([
    MeetingInsightModel.find({ 'insights.actionItems.ownerUserId': uid })
      .sort({ startedAt: -1 })
      .limit(100)
      .select({ sessionId: 1, meetingCode: 1, title: 1, startedAt: 1, endedAt: 1, 'insights.actionItems': 1 })
      .lean(),
    MeetingInsightModel.find({ sessionId: { $in: scope.sessionIds } })
      .sort({ startedAt: -1 })
      .limit(30)
      .select({ sessionId: 1, meetingCode: 1, title: 1, startedAt: 1, 'insights.decisions': 1 })
      .lean(),
  ]);

  const tasks = (withMyTasks as SessionDoc[]).flatMap((s) =>
    (s.insights?.actionItems ?? [])
      .filter((a) => a.ownerUserId === uid)
      .map((a) => ({
        sessionId: s.sessionId,
        meetingCode: s.meetingCode,
        meetingTitle: s.title ?? 'Untitled meeting',
        meetingDate: s.startedAt ?? null,
        editable: !!s.endedAt,
        id: a.id,
        task: a.task,
        deadline: a.deadline,
        dueDate: a.dueDate,
        status: a.status,
      })),
  );
  // Open first, then by due date (undated last), then newest meeting.
  tasks.sort(
    (a, b) =>
      Number(a.status === 'done') - Number(b.status === 'done') ||
      (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999') ||
      +new Date(b.meetingDate ?? 0) - +new Date(a.meetingDate ?? 0),
  );

  const openDecisions = (recent as SessionDoc[]).flatMap((s) =>
    (s.insights?.decisions ?? [])
      .filter((d) => d.status === 'disputed' || (d.status === 'proposed' && d.confirmationNeeded))
      .map((d) => ({
        sessionId: s.sessionId,
        meetingCode: s.meetingCode,
        meetingTitle: s.title ?? 'Untitled meeting',
        meetingDate: s.startedAt ?? null,
        id: d.id,
        statement: d.statement,
        status: d.status,
        options: d.options ?? [],
        confirmationNeeded: d.confirmationNeeded ?? null,
      })),
  ).slice(0, 20);

  res.json({ tasks, openDecisions, askEnabled: aiConfigured() });
});

const TaskUpdate = z.object({ status: z.enum(['open', 'done']) });

/** Tick a task off (owner or meeting host). Only after the session ended – the live note-taker owns it until then. */
router.patch('/tasks/:sessionId/:taskId', async (req, res) => {
  const uid = req.auth!.sub;
  const { status } = TaskUpdate.parse(req.body);
  const sessionId = String(req.params.sessionId);
  const taskId = String(req.params.taskId);

  const session = (await MeetingInsightModel.findOne({ sessionId }).lean()) as SessionDoc | null;
  const task = session?.insights?.actionItems?.find((a) => a.id === taskId);
  if (!session || !task) throw notFound('Task not found');

  const meeting = await MeetingModel.findOne({ code: session.meetingCode }).select({ host: 1 }).lean();
  const isHost = meeting?.host?.toString() === uid;
  if (task.ownerUserId !== uid && !isHost) throw forbidden('Only the task owner or the meeting host can update it');
  if (!session.endedAt) throw conflict('This meeting is still in progress');

  await MeetingInsightModel.updateOne(
    { sessionId },
    { $set: { 'insights.actionItems.$[t].status': status, 'insights.actionItems.$[t].updatedAt': new Date().toISOString() } },
    { arrayFilters: [{ 't.id': taskId }] },
  );
  if (status !== task.status) {
    void reportTaskProgress(session.meetingCode, sessionId, task, status);
    void syncTaskStatus(uid, sessionId, taskId, status);
  }
  res.json({ ok: true, status });
});

/**
 * Team commitments across every meeting I can see: open work by owner (overdue first), recently
 * completed work, and open risks. "Who owns what, and what is still pending?"
 */
router.get('/commitments', async (req, res) => {
  const scope = await accessScope(req.auth!.sub);
  const ledger = await buildLedger(scope.sessionIds);
  const open = ledger.tasks.filter((t) => t.status === 'open');
  const byOwner = new Map<string, LedgerTask[]>();
  for (const t of open) {
    const k = t.owner ?? '';
    byOwner.set(k, [...(byOwner.get(k) ?? []), t]);
  }
  const owners = [...byOwner.entries()]
    .map(([owner, tasks]) => ({
      owner: owner || null,
      open: tasks.length,
      overdue: tasks.filter((t) => t.overdue).length,
      tasks: tasks.sort((a, b) => Number(b.overdue) - Number(a.overdue) || (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999')),
    }))
    .sort((a, b) => Number(!a.owner) - Number(!b.owner) || b.overdue - a.overdue || b.open - a.open);
  const done = ledger.tasks.filter((t) => t.status === 'done').length;
  res.json({
    owners,
    totals: { open: open.length, overdue: open.filter((t) => t.overdue).length, done, unowned: open.filter((t) => !t.owner).length },
    risks: ledger.risks.slice(0, 30),
  });
});

/** Follow-up actions from my meetings that are waiting for my approval. */
router.get('/follow-through', async (req, res) => {
  const actions = await FollowActionModel.find({ hostId: req.auth!.sub, status: 'proposed' }).sort({ createdAt: -1 }).limit(50).lean();
  const titles = new Map(
    (await MeetingInsightModel.find({ sessionId: { $in: [...new Set(actions.map((a) => a.sessionId))] } }).select({ sessionId: 1, title: 1 }).lean()).map(
      (s) => [s.sessionId, s.title ?? 'Untitled meeting'],
    ),
  );
  res.json({ actions: actions.map((a) => ({ ...publicAction(a as FollowAction), meetingTitle: titles.get(a.sessionId) ?? 'Meeting' })) });
});

const AskBody = z.object({ question: z.string().trim().min(3).max(500) });

/**
 * "What did we decide about the database?" – answered from the knowledge and discussion of the user's own meetings,
 * every fact with a citation to the meeting and transcript line it comes from.
 */
router.post('/ask', async (req, res) => {
  const { question } = AskBody.parse(req.body);
  const ai = getAi(); // 503 if not configured
  const scope = await accessScope(req.auth!.sub);
  // Meeting catalog + the meeting(s) the question is about + knowledge + task ledger + search (memory/answer.ts).
  const me = await UserModel.findById(req.auth!.sub).select({ name: 1 }).lean();
  const out = await answerFromMeetings(ai, scope, question, { asker: me?.name ?? undefined });
  res.json({
    ...out,
    answer: out.answer || (out.found ? '' : "I couldn't find anything about that in your meetings."),
  });
});

const KnowledgeQuery = z.object({
  project: z.string().trim().max(80).optional(),
  person: z.string().trim().max(80).optional(),
  mine: z.enum(['1', 'true']).optional(),
  kind: z.enum(KNOWLEDGE_KINDS).optional(),
  view: z.enum(['all', 'attention', 'changed']).optional(),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

/**
 * The organisation's knowledge as this user may see it: projects, people's commitments, decision history,
 * conflicts and possibly outdated items. Every thread shows its current state, its history and its sources.
 */
/** Marks the versions the viewer may hide (they host the meeting it came from) – the page offers it only there. */
async function withHostRights(userId: string, threads: ThreadView[]) {
  const hosted = new Set((await MeetingModel.find({ host: userId }).select({ code: 1 }).lean()).map((m) => m.code));
  const mark = (v: VersionView) => ({ ...v, canHide: hosted.has(v.source.meetingCode) });
  return threads.map((t) => ({ ...t, current: mark(t.current), conflict: t.conflict ? mark(t.conflict) : null, history: t.history.map(mark) }));
}

router.get('/knowledge', async (req, res) => {
  const q = KnowledgeQuery.parse(req.query);
  const uid = req.auth!.sub;
  const scope = await accessScope(uid);
  // One load serves both the overview (all) and the filtered list.
  const all = await visibleThreads(scope);
  let threads = all.filter((t) => threadMatches(t, { project: q.project, person: q.person, personUserId: q.mine ? uid : undefined, kind: q.kind }));
  if (q.view === 'attention') threads = threads.filter((t) => t.flags.conflict || t.flags.stale || t.flags.overdue || ['blocked', 'waiting'].includes(t.current.state));
  if (q.view === 'changed') threads = threads.filter((t) => t.flags.changed);
  res.json({ ...summarise(all), threads: await withHostRights(uid, threads.slice(q.offset, q.offset + q.limit)), total: threads.length, offset: q.offset });
});

/** Versions hidden in meetings I host (to restore them). */
router.get('/knowledge/hidden', async (req, res) => {
  res.json({ versions: await hiddenVersions(req.auth!.sub) });
});

for (const [action, hide] of [['hide', true], ['restore', false]] as const) {
  router.post(`/knowledge/versions/:versionId/${action}`, async (req, res) => {
    const body = z.object({ reason: z.string().max(300).optional() }).safeParse(req.body ?? {});
    if (!body.success) throw badRequest('reason: at most 300 characters');
    const r = await setVersionHidden(req.auth!.sub, String(req.params.versionId), hide, body.data.reason ?? '');
    if (r.result === 'not_found') throw notFound('Not found');
    if (r.result === 'forbidden') throw forbidden('Only the host of the meeting it came from can do this');
    res.locals['auditMeeting'] = r.meetingCode;
    res.json({ ok: true });
  });
}

router.get('/knowledge/:threadId', async (req, res) => {
  const scope = await accessScope(req.auth!.sub);
  const [thread] = await visibleThreads(scope, { threadIds: [String(req.params.threadId)] });
  if (!thread) throw notFound('Not found');
  res.json({ thread: (await withHostRights(req.auth!.sub, [thread]))[0] });
});

router.post('/knowledge/:threadId/mark', async (req, res) => {
  const parsed = z
    .object({ mark: z.enum(MARKS), statement: z.string().max(600).optional(), note: z.string().max(300).optional() })
    .refine((b) => b.mark !== 'correct' || !!b.statement?.trim(), { message: 'a correction needs the corrected statement' })
    .safeParse(req.body);
  if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message === 'a correction needs the corrected statement' ? 'A correction needs the corrected statement' : 'mark must be one of ' + MARKS.join(', '));
  const thread = await markThread(req.auth!.sub, String(req.params.threadId), parsed.data.mark, new Date(), { statement: parsed.data.statement, note: parsed.data.note });
  if (!thread) throw notFound('Not found');
  res.json({ thread: (await withHostRights(req.auth!.sub, [thread]))[0] });
});

export default router;
