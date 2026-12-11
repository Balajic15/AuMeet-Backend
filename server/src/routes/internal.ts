import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { env } from '../config/env.js';
import { meetingLinkFor } from '../utils/links.js';
import { IssueDraftModel } from '../models/IssueDraft.js';
import { applyEditDraft, createIssueFromDraft, draftRequirements, findIssuesToEdit, findRelatedIssues, IssueFlowError, loadIssueForEdit, resolveEditChanges, startScreenRecording, stopScreenRecording } from '../services/issues.js';
import { audit } from '../services/audit.js';
import { unauthorized } from '../utils/httpError.js';
import { getAi, withProvider } from '../ai/gemini.js';
import { memorySettingsFor, relatedThreads } from '../memory/knowledge.js';
import { roomScope } from '../memory/roomScope.js';
import { answerFromMeetings } from '../memory/answer.js';
import { searchMemory } from '../memory/search.js';
import { MeetingModel } from '../models/Meeting.js';
import { setUsageHost } from '../ai/usageContext.js';
import { UserModel } from '../models/User.js';
import { MeetingInsightModel } from '../models/Insights.js';
import { defaultBehaviour, meetingProvider, resolve } from '../services/aiBehaviour.js';
import { emailHtml, escapeHtml, sendMail } from '../services/mailer.js';
import { BOT_REPORTS, bridgeListenerToken, bridgeParticipantToken, claimZoomJob, reportZoomStatus } from '../services/zoomBot.js';

/*
 * Server-to-server API for the AI agent (it never holds Jira credentials).
 *  - Not public: nginx answers 404 for /api/internal/ (web/nginx.conf.template); the agent reaches the server
 *    container directly on the Docker network, and the server's port is not published.
 *  - Every request is signed with a secret both sides share – INTERNAL_API_SECRET, or the LiveKit API secret when
 *    that is not set: header `x-aumeet-signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`,
 *    accepted for 5 minutes; a failed check is audited. Kept in sync with agent/src/jira/server.ts.
 *  - What a signed request may do is still limited by the server (who may approve, what a room may hear).
 */
const internalSecret = () => env.INTERNAL_API_SECRET || env.LIVEKIT_API_SECRET;
/** Secrets a request may be signed with: the current one, the previous one (rotation), the LiveKit one (migration). */
const acceptedSecrets = () =>
  [
    internalSecret(),
    env.INTERNAL_API_SECRET_PREVIOUS || '',
    env.INTERNAL_API_SECRET && env.INTERNAL_API_ACCEPT_LIVEKIT_SECRET === 'true' ? env.LIVEKIT_API_SECRET : '',
  ].filter(Boolean);

const router = Router();
const MAX_SKEW_S = 300;

export function signInternal(body: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac('sha256', internalSecret()).update(`${t}.${body}`).digest('hex')}`;
}

/**
 * Only direct calls on the Docker network: anything that came through the web proxy (it sets X-Forwarded-For /
 * X-Real-IP) is refused, whatever the path's spelling – Express matches routes case-insensitively, so a proxy rule
 * alone (for "/api/internal") would not be enough.
 */
function directOnly(req: Request, res: Response, next: NextFunction): void {
  if (req.get('x-forwarded-for') || req.get('x-real-ip') || req.get('forwarded') || !req.originalUrl.startsWith('/api/internal/')) {
    void audit(req, 'internal.rejected', { actorId: null, meta: { path: req.originalUrl.slice(0, 120), reason: 'not a direct call' } });
    res.status(404).json({ message: 'Not found' });
    return;
  }
  next();
}

function verify(req: Request, _res: Response, next: NextFunction): void {
  const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(req.get('x-aumeet-signature') ?? '');
  const t = m ? Number(m[1]) : 0;
  const fresh = Math.abs(Date.now() / 1000 - t) <= MAX_SKEW_S;
  const valid = !!m && acceptedSecrets().some((secret) => timingSafeEqual(Buffer.from(m[2]!), Buffer.from(createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex'))));
  if (!m || !fresh || !valid) {
    void audit(req, 'internal.rejected', { actorId: null, meta: { path: req.path } });
    throw unauthorized('Bad internal signature');
  }
  try {
    req.body = raw ? JSON.parse(raw) : {};
  } catch {
    req.body = {};
  }
  next();
}

router.use(directOnly, express.raw({ type: '*/*', limit: '64kb' }), verify);

const Approver = z.object({ identity: z.string().max(120).nullable().optional(), name: z.string().max(120).nullable().optional(), userId: z.string().max(40).nullable().optional() });

function sendError(res: Response, err: unknown) {
  if (err instanceof IssueFlowError) return res.status(err.status).json({ message: err.message, details: err.details ?? null });
  throw err;
}

// An approval heard in the meeting: who said it (from their audio track / chat identity), how, and the fingerprint of
// the preview that was read out. The server decides whether it counts (services/issues.ts authorizeApproval).
const ApprovalBody = { approver: Approver, previewHash: z.string().max(64).nullable().optional(), via: z.enum(['voice', 'chat']).default('voice') };

router.post('/issues/:id/create', async (req, res) => {
  const body = z.object({ ...ApprovalBody, allowDuplicate: z.boolean().optional() }).parse(req.body);
  const d = await IssueDraftModel.findById(String(req.params.id)).select({ meetingCode: 1 }).lean().catch(() => null);
  try {
    res.json(await createIssueFromDraft(String(req.params.id), { approver: body.approver, previewHash: body.previewHash, via: body.via }, { allowDuplicate: body.allowDuplicate, meetingLink: d ? `${meetingLinkFor(d.meetingCode)}/insights` : undefined }));
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/issues/:id/recording/start', async (req, res) => {
  const body = z.object({ trackSid: z.string().min(2).max(80), by: z.string().max(120) }).parse(req.body);
  try {
    res.json(await startScreenRecording(String(req.params.id), body.trackSid, body.by));
  } catch (err) {
    sendError(res, err);
  }
});

// ---------- editing existing issues (the agent never holds Jira credentials) ----------
router.post('/issues/:id/find', async (req, res) => {
  const body = z.object({ text: z.string().max(500), key: z.string().max(40).optional(), createdWithinDays: z.number().int().min(1).max(365).optional() }).parse(req.body);
  try {
    res.json(await findIssuesToEdit(String(req.params.id), body));
  } catch (err) {
    sendError(res, err);
  }
});

// What the Jira project still requires before a new issue can be created (asked for before the preview).
router.post('/issues/:id/requirements', async (req, res) => {
  try {
    res.json(await draftRequirements(String(req.params.id)));
  } catch (err) {
    sendError(res, err);
  }
});

// "Link it to …": earlier issues a new draft may be linked to (the draft stays a new issue).
router.post('/issues/:id/related', async (req, res) => {
  const body = z.object({ text: z.string().max(500), key: z.string().max(40).optional(), createdWithinDays: z.number().int().min(1).max(365).optional() }).parse(req.body);
  try {
    res.json(await findRelatedIssues(String(req.params.id), body));
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/issues/:id/load', async (req, res) => {
  const body = z.object({ key: z.string().regex(/^[A-Z][A-Z0-9_]+-\d+$/) }).parse(req.body);
  try {
    res.json({ draft: await loadIssueForEdit(String(req.params.id), body.key) });
  } catch (err) {
    sendError(res, err);
  }
});

// Check the requested changes against Jira (people, versions, components, workflow) – problems are asked about.
router.post('/issues/:id/validate', async (req, res) => {
  try {
    res.json(await resolveEditChanges(String(req.params.id)));
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/issues/:id/apply', async (req, res) => {
  const body = z.object(ApprovalBody).parse(req.body);
  try {
    res.json(await applyEditDraft(String(req.params.id), { approver: body.approver, previewHash: body.previewHash, via: body.via }));
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/issues/:id/recording/stop', async (req, res) => {
  res.json({ stopped: await stopScreenRecording(String(req.params.id)) });
});

// ---------- voice speed ----------
const SlowSample = z.object({
  totalMs: z.number(), decideMs: z.number(), speakMs: z.number(), llmMs: z.number().nullable(), ttsMs: z.number().nullable(), trigger: z.string().max(40), at: z.number(),
});

/** A spoken reply was slower than the host's threshold: email the host once per meeting, with where the time went. */
router.post('/voice/slow', async (req, res) => {
  const body = z.object({ meetingCode: z.string().min(3).max(40), sessionId: z.string().min(1).max(80), sample: SlowSample, summary: z.record(z.string(), z.unknown()).optional() }).parse(req.body);
  const meeting = await MeetingModel.findOne({ code: body.meetingCode }).select({ host: 1, title: 1, aiBehaviour: 1 }).lean();
  if (!meeting?.host) return res.json({ emailed: false });
  const host = await UserModel.findById(meeting.host).select({ email: 1, aiBehaviour: 1 }).lean();
  const b = resolve(await defaultBehaviour(), (host as { aiBehaviour?: unknown } | null)?.aiBehaviour, (meeting as { aiBehaviour?: unknown }).aiBehaviour);
  if (!b.voice.alertSlow || !host?.email) return res.json({ emailed: false });
  // Once per session.
  const claimed = await MeetingInsightModel.updateOne({ sessionId: body.sessionId, voiceSlowAlertAt: { $exists: false } }, { $set: { voiceSlowAlertAt: new Date() } });
  if (!claimed.modifiedCount) return res.json({ emailed: false });
  const s = body.sample;
  const sec = (ms: number | null) => (ms === null ? 'unknown' : `${(ms / 1000).toFixed(2)} s`);
  const other = Math.max(0, s.speakMs - (s.llmMs ?? 0) - (s.ttsMs ?? 0));
  const steps = [
    ['Noticing you stopped + deciding to answer', s.decideMs],
    ['Model – first words', s.llmMs],
    ['Voice – first audio', s.ttsMs],
    ['Network and audio', s.llmMs !== null || s.ttsMs !== null ? other : null],
  ] as Array<[string, number | null]>;
  const slowest = steps.filter((x) => x[1] !== null).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))[0]?.[0] ?? '';
  const link = `${meetingLinkFor(body.meetingCode)}/insights?at=${encodeURIComponent(body.sessionId)}`;
  const emailed = await sendMail({
    to: host.email,
    subject: `AuMeet: a slow AI reply in "${meeting.title ?? 'your meeting'}" (${sec(s.totalMs)})`,
    text: `A spoken reply took ${sec(s.totalMs)} (your limit: ${sec(b.voice.slowReplyMs)}).\n${steps.map(([k, v]) => `- ${k}: ${sec(v)}`).join('\n')}\nMost time: ${slowest}.\nAll replies of this meeting: ${link}`,
    html: emailHtml(
      `A slow AI reply (${sec(s.totalMs)})`,
      `<p>In <b>${escapeHtml(meeting.title ?? 'your meeting')}</b> a spoken reply took <b>${sec(s.totalMs)}</b> (your limit: ${sec(b.voice.slowReplyMs)}).</p><ul>${steps.map(([k, v]) => `<li>${escapeHtml(k)}: ${sec(v)}</li>`).join('')}</ul><p>Most time: ${escapeHtml(slowest)}. You get this at most once per meeting; change the limit in Settings → AI → Voice speed.</p>`,
      { label: 'See this meeting\'s replies', url: link },
    ),
  }).catch(() => false);
  res.json({ emailed });
});

// ---------- organisational memory for the live AI ----------
const Room = z.object({
  meetingCode: z.string().min(3).max(40),
  sessionId: z.string().min(1).max(80),
  /** Signed-in people present (from their signed participant metadata). */
  userIds: z.array(z.string().max(40)).max(100),
  /** Anyone present without an account. */
  guests: z.boolean(),
  /** A device several people share is present (their voices never count as accounts). */
  sharedDevice: z.boolean().optional(),
  /** Who asked (for "my tasks"); only shapes the wording, never what may be said. */
  asker: z.string().max(120).optional(),
});

/** Which earlier sessions this room may hear (the agent loads its background only from these). */
router.post('/memory/scope', async (req, res) => {
  const body = Room.parse(req.body);
  const scope = await roomScope(body.meetingCode, body.sessionId, body);
  res.json({ sessionIds: scope.sessionIds, withheld: scope.withheld, policy: scope.policy, verified: scope.audience.verified });
});

/** Knowledge related to what the meeting is about (background for the live AI). */
router.post('/memory/context', async (req, res) => {
  const body = Room.extend({ query: z.string().max(6000), limit: z.number().int().min(0).max(60).optional() }).parse(req.body);
  const meeting = await MeetingModel.findOne({ code: body.meetingCode }).select({ host: 1 }).lean();
  const settings = await memorySettingsFor(meeting?.host ? String(meeting.host) : null);
  if (!settings.enabled) return res.json({ threads: [] });
  setUsageHost(meeting?.host ? String(meeting.host) : null);
  const scope = await roomScope(body.meetingCode, body.sessionId, body);
  const threads = await relatedThreads(withProvider(getAi(), await meetingProvider(body.meetingCode)), scope, body.query, body.limit ?? settings.liveItems);
  res.json({
    threads: threads.map((t) => ({
      threadId: t.threadId, kind: t.kind, project: t.project, title: t.title, state: t.current.state, statement: t.current.statement,
      // The sessions behind it: whatever the AI says from this thread is tagged with them (memory/provenance.ts).
      sessions: [...new Set(t.history.map((h) => h.source.sessionId))],
      owner: t.current.owner, dueDate: t.current.dueDate, date: t.current.source.date.slice(0, 10), meetingTitle: t.current.source.meetingTitle,
      flags: t.flags, certainty: t.current.certainty, earlier: t.history.slice(0, t.history.indexOf(t.current)).slice(-2).map((h) => ({ date: h.validFrom.slice(0, 10), state: h.state, statement: h.statement })),
      conflict: t.conflict ? { date: t.conflict.validFrom.slice(0, 10), meetingTitle: t.conflict.source.meetingTitle, statement: t.conflict.statement } : null,
    })),
  });
});

/** A question asked in the room, answered from what everyone present may see, with sources. */
router.post('/memory/ask', async (req, res) => {
  const body = Room.extend({ question: z.string().min(2).max(500) }).parse(req.body);
  const host = await MeetingModel.findOne({ code: body.meetingCode }).select({ host: 1 }).lean();
  setUsageHost(host?.host ? String(host.host) : null);
  // The meeting's chosen provider first (its AI settings), the others as fallback.
  const ai = withProvider(getAi(), await meetingProvider(body.meetingCode));
  const scope = await roomScope(body.meetingCode, body.sessionId, body);
  // Same pipeline as Ask: the room's meeting catalog ("our first meeting" = this series), the meeting(s) asked
  // about, knowledge, task ledger and search – limited to what everyone present may see.
  const out = await answerFromMeetings(ai, scope, body.question, { currentCode: body.meetingCode, asker: body.asker });
  res.json({
    ...out,
    withheld: scope.withheld,
    // The sessions the answer drew on: the AI's spoken reply is tagged with them (memory/provenance.ts).
    sessionIds: [...new Set(out.sources.map((s) => s.sessionId).filter(Boolean))],
    sources: out.sources.map((s) => ({ ref: s.ref, meetingTitle: s.meetingTitle, date: s.meetingDate?.slice(0, 10) ?? null, speaker: s.speaker, excerpt: s.excerpt, line: s.line })),
  });
});

// ---------- Zoom bot (zoom-bot/): joins Zoom calls and bridges them into the meeting's LiveKit room ----------

const BotId = z.string().regex(/^[\w.-]{1,64}$/);
const Code = z.string().regex(/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/);

/** Next meeting to join (or { job: null }). */
router.post('/zoom/claim', async (req, res) => {
  const { botId } = z.object({ botId: BotId }).parse(req.body);
  res.json({ job: await claimZoomJob(botId) });
});

/** LiveKit tokens for the bridge: `participantId` absent = the hidden listener. 409 = this bot no longer runs it. */
router.post('/zoom/token', async (req, res) => {
  const b = z.object({ botId: BotId, code: Code, participantId: z.string().min(1).max(64).optional(), name: z.string().max(200).optional() }).parse(req.body);
  const token = b.participantId
    ? await bridgeParticipantToken(b.code, b.botId, b.participantId, b.name ?? '')
    : await bridgeListenerToken(b.code, b.botId);
  if (!token) return void res.status(409).json({ error: 'not_active' });
  res.json({ token });
});

/** Progress from the bot; answers whether the host asked Maaya to leave, the host's settings and Jira changes. */
router.post('/zoom/status', async (req, res) => {
  const b = z.object({ botId: BotId, code: Code, status: z.enum(BOT_REPORTS), error: z.string().max(500).optional() }).parse(req.body);
  const out = await reportZoomStatus(b.code, b.botId, b.status, b.error);
  if (!out) return void res.status(409).json({ error: 'not_active' });
  res.json(out);
});

export default router;
