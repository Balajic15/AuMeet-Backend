import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { EgressClient, EncodedFileOutput, EncodedFileType, S3Upload } from 'livekit-server-sdk';
import { env } from '../config/env.js';
import { logger } from '../logger.js';
import { IntegrationError } from '../integrations/errors.js';
import {
  adfAddLinks, adfRemoveUrl, adfReplaceUrl, adfSetIntro, adfSetSection, attachToJira, createJiraIssue, deleteJiraAttachment, DESCRIPTION_SECTIONS,
  addJiraComment, assignableUsers, createSprint, updateSprint, issueSprint, jiraPriorities, moveIssueToBacklog, moveIssueToSprint, projectSprints, createProjectVersion, issueTransitions, matchByName, projectComponents, projectVersions, transitionIssue,
  createRequirements, getJiraIssue, issueForRef, jiraFieldValues, linkJiraIssues, safeUrl, searchJiraIssues, similarJiraIssues, updateJiraIssue, type ExistingIssue, type IssueFields, type IssueType, type MissingField,
} from '../integrations/jiraIssues.js';
import { MeetingInsightModel } from '../models/Insights.js';
import { IssueAttachmentModel, IssueDraftModel, MAX_ATTACHMENT_BYTES, type IssueDraft } from '../models/IssueDraft.js';
import { RecordingModel } from '../models/Recording.js';
import { recordingConfigured, refreshRecording } from './recording.js';
import { audit } from './audit.js';
import { draftHash } from './draftHash.js';
import { roomPresence } from './livekit.js';

/*
 * Turning an approved draft into a Jira issue – exactly once:
 *   1. who may approve (authorizeApproval): the meeting's host, or the SIGNED-IN person who asked for it – never a
 *      guest, never someone who is not in the meeting right now, never a spoken "yes" from a shared device – and only
 *      the exact preview they saw (draftHash: any change after the preview needs a new preview and approval)
 *   2. the essentials must be there (summary; for a bug what actually happens)
 *   3. likely duplicates (same meeting, or open issues in the Jira project) are reported back instead of creating,
 *      until the participants confirm it is a new issue
 *   4. the draft is claimed (status "creating") so two approvals can never create two issues
 *   5. attachments that are ready are uploaded; a screen recording still processing is noted
 *   6. the issue key is stored on the draft and in the meeting notes (memory)
 */

export class IssueFlowError extends Error {
  constructor(message: string, readonly status: number, readonly details?: unknown) {
    super(message);
  }
}

export type DraftDoc = IssueDraft & { _id: { toString(): string }; createdAt?: Date };

export interface Approver {
  userId?: string | null;
  identity?: string | null;
  name?: string | null;
}

/** An approval: who, of which preview (draftHash), and how it was given. */
export interface Approval {
  approver: Approver;
  previewHash?: string | null;
  /** app = a click in AuMeet (signed-in session); chat / voice = a message or spoken line in the meeting (via the AI). */
  via: 'app' | 'chat' | 'voice';
}

const ACCOUNT_IDENTITY = /^user:([a-f0-9]{24})$/;

/**
 * The approval rule, enforced here and nowhere else (the AI only reports who said what; anyone talking can sway the
 * model, so the model never decides who may approve). Returns the approver's account id.
 */
export async function authorizeApproval(d: DraftDoc, a: Approval, what = 'this'): Promise<string> {
  // Zoom participants (bridged audio, identity zoom:…) are not AuMeet accounts: who said "yes" cannot be verified.
  if (a.via !== 'app' && (a.approver.identity ?? '').startsWith('zoom:')) {
    throw new IssueFlowError('In Zoom meetings, Jira changes are approved in the AuMeet panel', 403, { reason: 'zoom_panel' });
  }
  const fromIdentity = ACCOUNT_IDENTITY.exec(a.approver.identity ?? '')?.[1] ?? null;
  const uid = a.via === 'app' ? (a.approver.userId ?? null) : fromIdentity;
  if (a.via !== 'app' && a.approver.userId && a.approver.userId !== fromIdentity) throw new IssueFlowError('The approver could not be verified', 403, { reason: 'not_verified' });
  if (!uid) throw new IssueFlowError(`Guests cannot approve Jira changes – the host or the signed-in person who asked for ${what} can`, 403, { reason: 'guest' });
  const isHost = uid === d.hostId;
  const isRequester = !!d.requestedBy?.userId && uid === d.requestedBy.userId;
  if (!isHost && !isRequester) throw new IssueFlowError(`Only the signed-in person who asked for ${what} or the host can approve it`, 403, { reason: 'not_allowed' });
  const current = draftHash(d as unknown as Record<string, unknown>);
  if (!a.previewHash) throw new IssueFlowError('Show the preview before approving', 409, { reason: 'preview_required', previewHash: current });
  if (a.previewHash !== current) throw new IssueFlowError('The draft changed after the preview – show the new version and approve again', 409, { reason: 'preview_changed', previewHash: current });
  if (a.via !== 'app') {
    // In the meeting: the approver must be in the room now (LiveKit's own list, not the AI's).
    const people = await roomPresence(d.meetingCode);
    if (people === null) throw new IssueFlowError('Could not confirm who is in the meeting – approve in the Jira panel', 503, { reason: 'presence_unknown' });
    const me = people.find((p) => p.identity === `user:${uid}`);
    if (!me) throw new IssueFlowError('The approver is not in the meeting', 403, { reason: 'not_present' });
    // Several people share that device: a voice cannot tell who said "yes".
    if (me.shared && a.via === 'voice') throw new IssueFlowError('Spoken approval from a shared device is not accepted – approve in the Jira panel or in chat', 403, { reason: 'shared_device' });
  }
  return uid;
}

export function publicDraft(d: DraftDoc) {
  return {
    id: String(d._id),
    meetingCode: d.meetingCode,
    sessionId: d.sessionId,
    type: d.type,
    status: d.status,
    /** Fingerprint of exactly what this shows; approving sends it back (authorizeApproval). */
    previewHash: draftHash(d as unknown as Record<string, unknown>),
    fields: d.fields ?? {},
    missing: d.missing ?? [],
    evidence: {
      decision: d.evidence?.decision ?? 'undecided',
      attachments: (d.evidence?.attachments ?? []).map((a) => ({ id: a.id, kind: a.kind, name: a.name, mime: a.mime, size: a.size, status: a.status })),
    },
    requestedBy: d.requestedBy?.name ?? null,
    duplicateOf: d.duplicateOf?.key ? d.duplicateOf : null,
    jira: d.jira?.key ? { ...d.jira, linked: d.jira.linked ?? [] } : null,
    relatedCandidates: ((d as { relatedCandidates?: Candidate[] }).relatedCandidates ?? []).map((c) => ({ key: c.key, summary: c.summary, status: c.status, created: c.created, url: c.url })),
    jiraRequires: ((d as { jiraRequires?: MissingField[] }).jiraRequires ?? []).map((m) => ({ field: m.field, name: m.name, options: m.options ?? [] })),
    linkProblems: ((d as { linkProblems?: Array<{ key: string; reason: string }> }).linkProblems ?? []).map((p) => ({ key: p.key, reason: p.reason })),
    error: d.error ?? null,
    mode: d.mode ?? 'create',
    candidates: (d.candidates ?? []).map((c) => ({ key: c.key, summary: c.summary, status: c.status, created: c.created, url: c.url })),
    target: d.target?.key ? d.target : null,
    original: d.original ?? null,
    changes: d.changes ?? {},
    linkOps: (d.linkOps ?? []).map((l) => ({ op: l.op, url: l.url, oldUrl: l.oldUrl ?? null, label: l.label ?? null, done: !!l.done })),
    attachmentOps: (d.attachmentOps ?? []).map((a) => ({ op: a.op, jiraAttachmentId: a.jiraAttachmentId ?? null, filename: a.filename ?? null, localId: a.localId ?? null, done: !!a.done })),
    problems: ((d as { problems?: EditProblem[] }).problems ?? []).map((p) => ({ field: p.field, message: p.message, options: p.options ?? [] })),
    result: (d as { result?: unknown }).result ?? null,
  };
}

/** The essentials Jira needs; the AI asks for the rest conversationally. */
export function essentialsMissing(type: IssueType, f: IssueFields): string[] {
  const missing: string[] = [];
  if (!f.summary?.trim()) missing.push('summary');
  if (type === 'bug' && !f.actual?.trim() && !f.description?.trim()) missing.push('what actually happens');
  if (type === 'story' && !f.goal?.trim() && !f.description?.trim()) missing.push('what the user wants to do');
  return missing;
}

export async function createIssueFromDraft(
  draftId: string,
  approval: Approval,
  opts: { allowDuplicate?: boolean; meetingLink?: string } = {},
): Promise<{ draft: ReturnType<typeof publicDraft>; duplicates?: Array<{ key: string; summary: string; url: string }> }> {
  const d = (await IssueDraftModel.findById(draftId).lean()) as DraftDoc | null;
  if (!d) throw new IssueFlowError('Draft not found', 404);
  if (d.status === 'created') {
    // Idempotent. The notes link lives in another database (conversation store): written again if it was missed.
    if (d.jira?.key) await linkIssueInNotes(d, { key: d.jira.key, url: d.jira.url ?? '' }).catch(() => {});
    // Links that failed last time (permission, outage) are tried again; finished ones are not repeated.
    if (await linkRelated(d)) return { draft: publicDraft((await IssueDraftModel.findById(d._id).lean()) as DraftDoc) };
    return { draft: publicDraft(d) };
  }
  if (d.status === 'cancelled') throw new IssueFlowError('This draft was cancelled', 409);
  // An edit of an existing issue is applied, never created as a new one (that would be a duplicate).
  if (d.mode === 'edit') throw new IssueFlowError('This draft changes an existing issue – apply it instead of creating a new one', 409);
  const approver = approval.approver;
  const approverId = await authorizeApproval(d, approval, 'this ticket');

  const f = (d.fields ?? {}) as IssueFields;
  const missing = essentialsMissing(d.type as IssueType, f);
  if (missing.length) throw new IssueFlowError(`Still missing: ${missing.join(', ')}`, 422, { missing });
  // What this Jira project requires (assignee, versions, custom fields …): asked for, never guessed or dropped.
  const requirements = await createRequirements(d.hostId, d.type as IssueType, f).catch(() => null);
  await IssueDraftModel.updateOne({ _id: d._id }, { $set: { jiraRequires: requirements?.missing ?? [] } });
  if (requirements?.missing.length) {
    throw new IssueFlowError(`Jira needs before creating: ${requirements.missing.map((m) => m.name).join(', ')}`, 422, { required: requirements.missing });
  }

  if (!opts.allowDuplicate) {
    const created = (await IssueDraftModel.find({ meetingCode: d.meetingCode, status: 'created', _id: { $ne: d._id } }).select({ jira: 1, fields: 1 }).lean()) as DraftDoc[];
    const words = (s?: string) => new Set((s ?? '').toLowerCase().split(/\W+/).filter((w) => w.length > 3));
    const mine = words(f.summary);
    const overlap = (s?: string) => { const w = words(s); let n = 0; for (const x of w) if (mine.has(x)) n++; return mine.size ? n / mine.size : 0; };
    const inMeeting = created.filter((c) => overlap((c.fields as IssueFields)?.summary) >= 0.6).map((c) => ({ key: c.jira!.key!, summary: (c.fields as IssueFields).summary ?? '', url: c.jira!.url! }));
    const inJira = await similarJiraIssues(d.hostId, f.summary ?? '');
    // An earlier issue they asked to link this one to is known to them – not a duplicate warning.
    const related = new Set((f.relatedIssues ?? []).map((k) => k.toUpperCase()));
    const duplicates = [...inMeeting, ...inJira.filter((j) => overlap(j.summary) >= 0.5)].filter((x) => !related.has(x.key)).slice(0, 3);
    if (duplicates.length) {
      await IssueDraftModel.updateOne({ _id: d._id }, { $set: { duplicateOf: duplicates[0] } });
      return { draft: publicDraft({ ...d, duplicateOf: duplicates[0] } as DraftDoc), duplicates };
    }
  }

  // Claim: only one approval wins.
  const claimed = (await IssueDraftModel.findOneAndUpdate(
    { _id: d._id, status: { $in: ['drafting', 'ready', 'failed'] } },
    { $set: { status: 'creating', approvedBy: approver.name ?? approver.identity ?? approver.userId ?? '', approval: { userId: approverId, via: approval.via, previewHash: approval.previewHash, at: new Date() } }, $unset: { error: 1 } },
    { returnDocument: 'after' },
  ).lean()) as DraftDoc | null;
  if (!claimed) {
    const now = (await IssueDraftModel.findById(d._id).lean()) as DraftDoc;
    return { draft: publicDraft(now) };
  }

  const pendingRecording = (d.evidence?.attachments ?? []).some((a) => a.kind === 'recording' && a.status === 'pending');
  const evidenceNote =
    d.evidence?.decision === 'later'
      ? 'Evidence (screenshots, recordings or logs) will be attached later.'
      : pendingRecording
        ? 'A screen recording is still processing and will be attached when ready.'
        : undefined;
  let issue;
  try {
    // A previous attempt that failed unclearly (timeout, 5xx) may have created the issue after all: find it by
    // the draft's reference label instead of creating a second one.
    const earlier = d.status === 'failed' ? await issueForRef(d.hostId, String(d._id)).catch(() => null) : null;
    issue = earlier
      ? { ...earlier, dropped: [] as string[] }
      : await createJiraIssue(d.hostId, d.type as IssueType, f, { meetingLink: opts.meetingLink, evidenceNote, ref: String(d._id), requirements });
  } catch (err) {
    const message = err instanceof IntegrationError ? err.message : String((err as Error).message ?? err);
    await IssueDraftModel.updateOne({ _id: d._id }, { $set: { status: 'failed', error: message.slice(0, 300) } });
    throw new IssueFlowError(message, err instanceof IntegrationError && err.retryable ? 502 : 400);
  }
  await IssueDraftModel.updateOne({ _id: d._id }, { $set: { status: 'created', jira: { key: issue.key, id: issue.id, url: issue.url } } });
  await linkRelated({ ...d, jira: { key: issue.key, id: issue.id, url: issue.url } } as DraftDoc);
  await uploadReadyAttachments(String(d._id)).catch((err) => logger.warn({ err }, 'attachment upload failed'));
  // Meeting memory (kept beside the notes, which the live agent rewrites; it shows created issues from the drafts).
  await linkIssueInNotes(d, issue).catch((err) => logger.warn({ err, key: issue.key }, 'Jira issue created, but the meeting notes link failed (retried on the next approval)'));
  await audit(null, 'jira.issue_created', { actorId: approverId, meetingCode: d.meetingCode, sessionId: d.sessionId, target: issue.key, meta: { type: d.type, dropped: issue.dropped } });
  const fresh = (await IssueDraftModel.findById(d._id).lean()) as DraftDoc;
  return { draft: publicDraft(fresh) };
}

/** What the project still requires for this new-issue draft (stored on it, so the AI asks before the preview). */
export async function draftRequirements(draftId: string): Promise<{ missing: MissingField[]; known: boolean }> {
  const d = (await IssueDraftModel.findById(draftId).lean()) as DraftDoc | null;
  if (!d) throw new IssueFlowError('Draft not found', 404);
  if (d.mode === 'edit') return { missing: [], known: false };
  const r = await createRequirements(d.hostId, d.type as IssueType, (d.fields ?? {}) as IssueFields).catch(() => null);
  await IssueDraftModel.updateOne({ _id: d._id }, { $set: { jiraRequires: r?.missing ?? [] } });
  return { missing: r?.missing ?? [], known: !!r };
}

/**
 * "Relates to" links from the created issue to the earlier issues they chose – only keys the server found for this
 * draft (relatedCandidates), each once. Returns whether anything was tried (the caller reloads the draft).
 */
async function linkRelated(d: DraftDoc): Promise<boolean> {
  const key = d.jira?.key;
  const wanted = [...new Set((((d.fields ?? {}) as IssueFields).relatedIssues ?? []).map((k) => k.toUpperCase()))].filter((k) => k !== key);
  if (!key || !wanted.length) return false;
  const done = new Set(d.jira?.linked ?? []);
  const known = new Set(((d as { relatedCandidates?: Candidate[] }).relatedCandidates ?? []).map((c) => c.key));
  const todo = wanted.filter((k) => known.has(k) && !done.has(k));
  const unknown = wanted.filter((k) => !known.has(k)).map((k) => ({ key: k, reason: 'AuMeet did not find this issue in Jira – say its key or describe it again' }));
  if (!todo.length && !unknown.length) return false;
  const r = await linkJiraIssues(d.hostId, key, todo);
  await IssueDraftModel.updateOne({ _id: d._id }, { $addToSet: { 'jira.linked': { $each: r.linked } }, $set: { linkProblems: [...unknown, ...r.failed] } });
  if (r.linked.length) await audit(null, 'jira.issue_linked', { meetingCode: d.meetingCode, sessionId: d.sessionId, target: key, meta: { relatesTo: r.linked } });
  return true;
}

/** The created issue in the meeting's notes – once, however often this runs. */
async function linkIssueInNotes(d: DraftDoc, issue: { key: string; url: string }): Promise<void> {
  const f = (d.fields ?? {}) as IssueFields;
  await MeetingInsightModel.updateOne(
    { sessionId: d.sessionId, 'jiraIssues.key': { $ne: issue.key } },
    { $push: { jiraIssues: { key: issue.key, url: issue.url, summary: f.summary ?? '', type: d.type, draftId: String(d._id), createdAt: new Date().toISOString() } } },
  );
}

/** Upload every ready attachment of a created issue (recordings once processed). Safe to call repeatedly. */
export async function uploadReadyAttachments(draftId: string): Promise<number> {
  const d = (await IssueDraftModel.findById(draftId).lean()) as DraftDoc | null;
  if (!d?.jira?.key) return 0;
  let n = 0;
  for (const a of d.evidence?.attachments ?? []) {
    if (a.status === 'uploaded' || a.status === 'failed' || a.status === 'uploading') continue;
    // Edit drafts upload their files through their attachment operations instead.
    if (d.mode === 'edit') continue;
    const claimed = await IssueDraftModel.updateOne(
      { _id: d._id, 'evidence.attachments': { $elemMatch: { id: a.id, status: { $in: ['ready', 'pending'] } } } } as never,
      { $set: { 'evidence.attachments.$.status': 'uploading' }, $inc: { 'evidence.attachments.$.attempts': 1 } },
    );
    if (!claimed.modifiedCount) continue;
    const release = (status: 'ready' | 'pending' | 'failed') => IssueDraftModel.updateOne({ _id: d._id, 'evidence.attachments.id': a.id }, { $set: { 'evidence.attachments.$.status': status } });
    try {
      let data: Buffer | null = null;
      if (a.kind === 'recording' && a.recordingId) {
        const rec = await RecordingModel.findById(a.recordingId);
        if (!rec) continue;
        if (rec.status === 'active') await refreshRecording(rec);
        if (rec.status !== 'complete') {
          await release('pending'); // still processing; the worker retries
          continue;
        }
        if ((rec.sizeBytes ?? 0) > MAX_ATTACHMENT_BYTES) {
          await release('failed');
          continue;
        }
        data = await downloadFromBucket(rec.fileKey);
      } else {
        const doc = await IssueAttachmentModel.findById(a.id).lean();
        // lean() returns a BSON Binary for Buffer fields.
        const raw = doc?.data as unknown as { buffer?: Uint8Array } | Uint8Array | undefined;
        data = raw ? Buffer.from(raw instanceof Uint8Array ? raw : (raw.buffer ?? new Uint8Array())) : null;
      }
      if (!data) {
        await release('failed');
        continue;
      }
      await attachToJira(d.hostId, d.jira.key, { name: a.name, mime: a.mime, data });
      await IssueDraftModel.updateOne({ _id: d._id, 'evidence.attachments.id': a.id }, { $set: { 'evidence.attachments.$.status': 'uploaded' } });
      n++;
    } catch (err) {
      logger.warn({ err, draftId, attachment: a.id }, 'could not attach to Jira');
      // Retried by the worker, up to three attempts.
      await release(((a as { attempts?: number }).attempts ?? 0) + 1 >= 3 ? 'failed' : 'ready');
    }
  }
  return n;
}

// ---------- screen recordings for evidence ----------

let egress: EgressClient | null = null;
const egressClient = () => (egress ??= new EgressClient(env.LIVEKIT_URL.replace(/^ws/, 'http'), env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET));

/** Record just the shared screen (MP4 into the recording bucket) for a draft. */
export async function startScreenRecording(draftId: string, trackSid: string, startedBy: string): Promise<{ recordingId: string }> {
  if (!recordingConfigured()) throw new IssueFlowError('Screen recording is not set up on this server', 501);
  const d = (await IssueDraftModel.findById(draftId).lean()) as DraftDoc | null;
  if (!d) throw new IssueFlowError('Draft not found', 404);
  if ((d.evidence?.attachments ?? []).some((a) => a.kind === 'recording' && a.status === 'pending')) {
    throw new IssueFlowError('A recording for this ticket is already running', 409);
  }
  const fileKey = `recordings/${d.meetingCode}/issue-${draftId}-${Date.now()}.mp4`;
  const output = new EncodedFileOutput({
    fileType: EncodedFileType.MP4,
    filepath: fileKey,
    output: {
      case: 's3',
      value: new S3Upload({
        accessKey: env.RECORDING_S3_ACCESS_KEY!, secret: env.RECORDING_S3_SECRET!, region: env.RECORDING_S3_REGION,
        endpoint: env.RECORDING_S3_ENDPOINT ?? '', bucket: env.RECORDING_S3_BUCKET!, forcePathStyle: env.RECORDING_S3_FORCE_PATH_STYLE,
      }),
    },
  });
  const info = await egressClient().startTrackCompositeEgress(d.meetingCode, output, { videoTrackId: trackSid });
  const rec = await RecordingModel.create({ meetingCode: d.meetingCode, egressId: info.egressId, startedBy, fileKey, kind: 'screen', draftId });
  await IssueDraftModel.updateOne(
    { _id: d._id },
    { $push: { 'evidence.attachments': { id: `rec-${String(rec._id)}`, kind: 'recording', name: `screen-recording-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.mp4`, mime: 'video/mp4', status: 'pending', recordingId: String(rec._id), addedBy: startedBy } }, $set: { 'evidence.decision': 'collecting' } },
  );
  return { recordingId: String(rec._id) };
}

export async function stopScreenRecording(draftId: string): Promise<boolean> {
  const rec = await RecordingModel.findOne({ draftId, kind: 'screen', status: 'active' });
  if (!rec) return false;
  try {
    await egressClient().stopEgress(rec.egressId);
  } catch {
    /* already stopped */
  }
  await RecordingModel.updateOne({ _id: rec._id }, { $set: { stopRequestedAt: new Date() } });
  await IssueDraftModel.updateOne({ _id: draftId, 'evidence.attachments.recordingId': String(rec._id) }, { $set: { 'evidence.attachments.$.status': 'ready', 'evidence.decision': 'collected' } });
  return true;
}

let s3: S3Client | null = null;
async function downloadFromBucket(key: string): Promise<Buffer> {
  s3 ??= new S3Client({
    region: env.RECORDING_S3_REGION, endpoint: env.RECORDING_S3_ENDPOINT || undefined, forcePathStyle: env.RECORDING_S3_FORCE_PATH_STYLE,
    credentials: { accessKeyId: env.RECORDING_S3_ACCESS_KEY!, secretAccessKey: env.RECORDING_S3_SECRET! },
  });
  const out = await s3.send(new GetObjectCommand({ Bucket: env.RECORDING_S3_BUCKET!, Key: key }));
  return Buffer.from(await out.Body!.transformToByteArray());
}

// ---------------------------------------------------------------------------------------------------------------
// Editing existing issues
// ---------------------------------------------------------------------------------------------------------------

const keyIn = (text: string) => /\b([A-Z][A-Z0-9_]+-\d+)\b/.exec(text)?.[1];

/**
 * The issues an edit instruction may mean, best first: a key that was said, issues created from this host's
 * meetings (recent first, matching words), then a search of the Jira project. Stored on the draft so the
 * participants can pick one when there are several.
 */
type Candidate = { key: string; summary: string; status: string; created: string; url: string };

export async function findIssuesToEdit(draftId: string, q: { text: string; key?: string; createdWithinDays?: number }): Promise<{ candidates: Candidate[] }> {
  const d = (await IssueDraftModel.findById(draftId).lean()) as DraftDoc | null;
  if (!d) throw new IssueFlowError('Draft not found', 404);
  const candidates = await issueCandidates(d.hostId, q);
  await IssueDraftModel.updateOne({ _id: d._id }, { $set: { mode: 'edit', candidates, updatedAt: new Date() } });
  return { candidates };
}

/**
 * "Link it to the auth failure from Monday": the earlier issues this may mean, for a NEW issue (the draft stays a
 * new one). They are remembered on the draft – only these keys can be linked when it is created.
 */
export async function findRelatedIssues(draftId: string, q: { text: string; key?: string; createdWithinDays?: number }): Promise<{ candidates: Candidate[] }> {
  const d = (await IssueDraftModel.findById(draftId).lean()) as DraftDoc | null;
  if (!d) throw new IssueFlowError('Draft not found', 404);
  if (d.mode === 'edit') throw new IssueFlowError('This draft changes an existing issue', 409);
  const candidates = await issueCandidates(d.hostId, q);
  const known = new Map(((d as { relatedCandidates?: Candidate[] }).relatedCandidates ?? []).map((c) => [c.key, c]));
  for (const c of candidates) known.set(c.key, c);
  await IssueDraftModel.updateOne({ _id: d._id }, { $set: { relatedCandidates: [...known.values()].slice(-12), updatedAt: new Date() } });
  return { candidates };
}

/** Issues a description may mean: an explicit key, else issues AuMeet created for this host and a Jira text search. */
async function issueCandidates(hostId: string, q: { text: string; key?: string; createdWithinDays?: number }): Promise<Candidate[]> {
  const key = q.key || keyIn(q.text);
  const out = new Map<string, Candidate>();
  try {
    if (key) for (const i of await searchJiraIssues(hostId, { key })) out.set(i.key, { key: i.key, summary: i.summary, status: i.status, created: i.created, url: i.url });
    if (!key) {
      // Issues AuMeet created for this host (the "ticket we created three days ago").
      const since = q.createdWithinDays ? new Date(Date.now() - q.createdWithinDays * 86_400_000) : undefined;
      const ours = (await IssueDraftModel.find({ hostId: hostId, status: { $in: ['created', 'applied'] }, 'jira.key': { $exists: true }, ...(since ? { createdAt: { $gte: since } } : {}) })
        .sort({ createdAt: -1 }).limit(20).lean()) as DraftDoc[];
      const words = q.text.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
      const score = (sum: string) => words.filter((w) => sum.toLowerCase().includes(w)).length;
      for (const o of ours.map((x) => ({ x, sc: score((x.fields as IssueFields)?.summary ?? '') })).filter((y) => !words.length || y.sc > 0).sort((a, b) => b.sc - a.sc).slice(0, 5)) {
        out.set(o.x.jira!.key!, { key: o.x.jira!.key!, summary: (o.x.fields as IssueFields)?.summary ?? '', status: 'created by AuMeet', created: (o.x.createdAt ?? new Date()).toISOString(), url: o.x.jira!.url! });
      }
      for (const i of await searchJiraIssues(hostId, { text: q.text, createdWithinDays: q.createdWithinDays, max: 5 })) {
        if (!out.has(i.key)) out.set(i.key, { key: i.key, summary: i.summary, status: i.status, created: i.created, url: i.url });
      }
    }
  } catch (err) {
    throw new IssueFlowError(err instanceof IntegrationError ? err.message : 'Could not search Jira', err instanceof IntegrationError && err.retryable ? 502 : 400);
  }
  return [...out.values()].slice(0, 6);
}

const snapshot = (
  i: ExistingIssue,
  extra: { projectVersions?: Array<{ name: string; released: boolean; releaseDate: string | null }>; statuses?: string[]; sprint?: { name: string; state: string } | null; sprints?: Array<{ name: string; state: string; startDate: string | null }>; sprintProblem?: string | null } = {},
) => ({
  summary: i.summary, status: i.status, type: i.type, priority: i.priority, assignee: i.assignee, reporter: i.reporter, labels: i.labels, description: i.descriptionText.slice(0, 4000),
  components: i.components.map((c) => c.name), fixVersions: i.fixVersions.map((v) => v.name), affectedVersions: i.affectedVersions.map((v) => v.name), comments: i.comments,
  attachments: i.attachments.map((a) => ({ id: a.id, filename: a.filename, mimeType: a.mimeType, size: a.size, created: a.created })),
  // So "the next version" or "move it to In review" can be understood from what the project really has.
  projectVersions: extra.projectVersions ?? [],
  statusesAvailable: extra.statuses ?? [],
  sprint: extra.sprint ?? null,
  sprintsAvailable: extra.sprints ?? [],
  sprintsUnavailable: extra.sprintProblem ?? null,
});

/** Load the chosen issue into the draft (current values for the preview). */
export async function loadIssueForEdit(draftId: string, key: string): Promise<ReturnType<typeof publicDraft>> {
  const d = (await IssueDraftModel.findById(draftId).lean()) as DraftDoc | null;
  if (!d) throw new IssueFlowError('Draft not found', 404);
  let issue: ExistingIssue;
  try {
    issue = await getJiraIssue(d.hostId, key);
  } catch (err) {
    throw new IssueFlowError(err instanceof IntegrationError ? err.message : `Could not open ${key}`, 404);
  }
  // Context for understanding requests (best effort: a project without versions or a restricted workflow is fine).
  const [versions, transitions, sprintInfo, inSprint] = await Promise.all([
    projectVersions(d.hostId, issue.projectKey).catch(() => []),
    issueTransitions(d.hostId, issue.key).catch(() => []),
    projectSprints(d.hostId, issue.projectKey).catch((err: Error) => ({ sprints: [], boards: [], problem: `Sprints could not be read: ${err.message.slice(0, 160)}` })),
    issueSprint(d.hostId, issue.key),
  ]);
  const projectVersionsShown = [...versions.filter((v) => !v.archived && !v.released), ...versions.filter((v) => !v.archived && v.released).slice(-5)]
    .slice(0, 40)
    .map((v) => ({ name: v.name, released: v.released, releaseDate: v.releaseDate }));
  await IssueDraftModel.updateOne(
    { _id: d._id },
    {
      $set: {
        mode: 'edit', target: { key: issue.key, id: issue.id, url: issue.url, summary: issue.summary },
        original: snapshot(issue, {
          projectVersions: projectVersionsShown, statuses: [...new Set(transitions.map((t) => t.to))],
          sprint: inSprint ? { name: inSprint.name, state: inSprint.state } : null,
          sprints: sprintInfo.sprints.map((x) => ({ name: x.name, state: x.state, startDate: x.startDate })), sprintProblem: sprintInfo.problem,
        }),
        candidates: [], status: 'drafting', updatedAt: new Date(),
      },
      $unset: { problems: 1 },
    },
  );
  return publicDraft((await IssueDraftModel.findById(d._id).lean()) as DraftDoc);
}

/** A change to a list field: replace it, or add / remove names (everything else in the list stays). */
export type ListChange = { op: 'set' | 'add' | 'remove'; names: string[] };
type Changes = {
  summary?: string; priority?: string; labels?: string[];
  /** A person's name or e-mail, or a Jira account id. */
  assignee?: string;
  description?: string; sections?: Record<string, string | string[]>;
  fixVersions?: ListChange; affectedVersions?: ListChange; components?: ListChange;
  /** Versions the participants confirmed should be CREATED in the project. */
  createVersions?: string[];
  /** Target workflow status ("In review", "Done"). */
  status?: string;
  comment?: string;
  /** Sprint name as said (or listed), or "backlog" to take it out of its sprint. */
  sprint?: string;
  /** YYYY-MM-DD, or "" to clear. */
  dueDate?: string;
  /** Change a sprint itself: which one ("" = the issue's sprint), and its new name / dates / goal / state. */
  sprintEdit?: { sprint?: string; name?: string; startDate?: string; endDate?: string; goal?: string; state?: '' | 'active' | 'closed' };
  /** A new sprint on the project's Scrum board (the issue can be moved into it with `sprint`: its name). */
  createSprint?: { name: string; startDate?: string; endDate?: string; goal?: string; board?: string };
  /** Filled by resolveEditChanges: what the said names mean in Jira. */
  resolved?: Resolved;
};
interface Resolved {
  assignee?: { accountId: string; displayName: string } | null;
  fixVersions?: Array<{ id: string | null; name: string }>;
  affectedVersions?: Array<{ id: string | null; name: string }>;
  components?: Array<{ id: string; name: string }>;
  transition?: { id: string; to: string } | null;
  sprint?: { id: number | null; name: string; create?: boolean } | null;
  priority?: { id: string; name: string };
  sprintEdit?: { id: number; name: string; patch: { name?: string; startDate?: string; endDate?: string; goal?: string; state?: 'active' | 'closed' } };
  createSprint?: { boardId: number; name: string; startDate?: string; endDate?: string; goal?: string };
}
export interface EditProblem {
  field: string;
  message: string;
  /** What they could mean (names to choose from). */
  options: string[];
}

const ACCOUNT_ID = /^(?:\d{1,10}:[0-9a-f-]{8,}|[0-9a-f]{24}|\d{3,})$/i;

/**
 * Check the requested changes against Jira before anything is saved: the assignee must be someone this issue can be
 * assigned to (by name, e-mail or account id), versions and components must exist in the issue's project (or be
 * explicitly confirmed for creation), a status must be reachable from the current one. Ambiguity and unknown names
 * become problems for the participants to settle – never a guess.
 */
export async function resolveEditChanges(draftId: string): Promise<{ problems: EditProblem[]; changes: string[] }> {
  const d = (await IssueDraftModel.findById(draftId).lean()) as DraftDoc | null;
  if (!d) throw new IssueFlowError('Draft not found', 404);
  if (d.mode !== 'edit' || !d.target?.key) throw new IssueFlowError('Choose the issue to edit first', 409);
  const c = (d.changes ?? {}) as Changes;
  const key = d.target.key;
  const problems: EditProblem[] = [];
  const resolved: Resolved = {};
  const projectKey = key.replace(/-\d+$/, '');
  try {
    if (c.assignee !== undefined) {
      const who = c.assignee.trim();
      if (!who || /^(nobody|none|unassign(ed)?)$/i.test(who)) resolved.assignee = null;
      else {
        const byId = ACCOUNT_ID.test(who) ? await assignableUsers(d.hostId, key, { accountId: who }) : [];
        const hits = byId.length ? byId : await assignableUsers(d.hostId, key, { query: who });
        const exact = hits.filter((u) => u.displayName.toLowerCase() === who.toLowerCase() || u.email?.toLowerCase() === who.toLowerCase());
        const pick = exact.length === 1 ? exact : hits;
        if (pick.length === 1) resolved.assignee = { accountId: pick[0]!.accountId, displayName: pick[0]!.displayName };
        else if (!pick.length) problems.push({ field: 'assignee', message: `Nobody called "${who}" can be assigned ${key} in Jira (wrong name, no access to the project, or a different Jira account).`, options: [] });
        else problems.push({ field: 'assignee', message: `Several people match "${who}".`, options: pick.slice(0, 6).map((u) => (u.email ? `${u.displayName} <${u.email}>` : `${u.displayName} (${u.accountId})`)) });
      }
    }
    const needVersions = !!(c.fixVersions || c.affectedVersions);
    const versions = needVersions ? await projectVersions(d.hostId, projectKey) : [];
    const toCreate = new Set((c.createVersions ?? []).map((n) => n.trim().toLowerCase()).filter(Boolean));
    const issue = needVersions || c.components ? await getJiraIssue(d.hostId, key) : null;
    const listField = (label: string, change: ListChange | undefined, current: Array<{ id: string | null; name: string }>, all: Array<{ id: string; name: string; archived?: boolean }>, creatable: boolean) => {
      if (!change) return undefined;
      const picked: Array<{ id: string | null; name: string }> = [];
      for (const said of change.names.map((n) => n.trim()).filter(Boolean)) {
        const hits = matchByName(all.filter((x) => !x.archived), said);
        if (hits.length === 1) picked.push({ id: hits[0]!.id, name: hits[0]!.name });
        else if (hits.length > 1) problems.push({ field: label, message: `"${said}" matches several ${label} values.`, options: hits.slice(0, 8).map((h) => h.name) });
        else if (creatable && toCreate.has(said.toLowerCase())) picked.push({ id: null, name: said });
        else problems.push({ field: label, message: `There is no ${label === 'components' ? 'component' : 'version'} "${said}" in project ${projectKey}.${creatable ? ' Do they mean an existing one, or should it be created?' : ''}`, options: all.filter((x) => !x.archived).slice(-8).map((x) => x.name) });
      }
      const same = (a: { id: string | null; name: string }, b: { id: string | null; name: string }) => (a.id && b.id ? a.id === b.id : a.name.toLowerCase() === b.name.toLowerCase());
      if (change.op === 'set') return picked;
      if (change.op === 'add') return [...current, ...picked.filter((p) => !current.some((x) => same(x, p)))];
      return current.filter((x) => !picked.some((p) => same(x, p)));
    };
    resolved.fixVersions = listField('fixVersions', c.fixVersions, issue?.fixVersions ?? [], versions, true);
    resolved.affectedVersions = listField('affectedVersions', c.affectedVersions, issue?.affectedVersions ?? [], versions, true);
    if (c.components) {
      const comps = await projectComponents(d.hostId, projectKey);
      resolved.components = listField('components', c.components, issue?.components ?? [], comps, false) as Array<{ id: string; name: string }>;
    }
    if (c.sprint !== undefined && c.sprint.trim()) {
      if (/^(backlog|no sprint|none|remove)$/i.test(c.sprint.trim())) resolved.sprint = { id: null, name: 'Backlog' };
      else {
        const sp = await projectSprints(d.hostId, projectKey);
        const intoNew = !!c.createSprint?.name && c.createSprint.name.trim().toLowerCase() === c.sprint.trim().toLowerCase();
        if (intoNew) resolved.sprint = { id: null, name: c.createSprint!.name.trim(), create: true };
        else if (sp.problem && !sp.sprints.length) problems.push({ field: 'sprint', message: sp.problem, options: [] });
        else {
          const hits = matchByName(sp.sprints, c.sprint);
          if (hits.length === 1) resolved.sprint = { id: hits[0]!.id, name: hits[0]!.name };
          else if (c.createSprint?.name && c.createSprint.name.trim().toLowerCase() === c.sprint.trim().toLowerCase()) resolved.sprint = { id: null, name: c.createSprint.name.trim(), create: true };
          else problems.push({
            field: 'sprint',
            message: hits.length ? `"${c.sprint}" matches several sprints.` : `There is no active or future sprint "${c.sprint}" for ${projectKey} (closed sprints cannot take issues).`,
            options: (hits.length ? hits : sp.sprints).slice(0, 8).map((x) => `${x.name} (${x.state})`),
          });
        }
      }
    }
    const isDate = (x?: string) => !x || /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(x.trim());
    const iso = (x?: string, end = false) => (x?.trim() ? (x.trim().length === 10 ? `${x.trim()}T${end ? '17:00' : '09:00'}:00.000Z` : x.trim()) : undefined);
    if (c.createSprint?.name?.trim()) {
      const cs = c.createSprint;
      const sp = await projectSprints(d.hostId, projectKey);
      const scrum = sp.boards.filter((b) => b.type === 'scrum');
      const board = cs.board ? matchByName(scrum, cs.board) : scrum;
      if (!scrum.length) problems.push({ field: 'createSprint', message: sp.problem ?? `Project ${projectKey} has no Scrum board to create a sprint on.`, options: [] });
      else if (board.length !== 1) problems.push({ field: 'createSprint', message: `Which board should the sprint "${cs.name}" be created on?`, options: scrum.map((b) => b.name) });
      else if (!isDate(cs.startDate) || !isDate(cs.endDate)) problems.push({ field: 'createSprint', message: 'Sprint dates must be dates (YYYY-MM-DD).', options: [] });
      else if (cs.startDate && cs.endDate && iso(cs.endDate, true)! <= iso(cs.startDate)!) problems.push({ field: 'createSprint', message: 'The sprint must end after it starts.', options: [] });
      else if (sp.sprints.some((x) => x.name.toLowerCase() === cs.name.trim().toLowerCase())) problems.push({ field: 'createSprint', message: `A sprint called "${cs.name}" already exists.`, options: [] });
      else resolved.createSprint = { boardId: board[0]!.id, name: cs.name.trim().slice(0, 30), startDate: iso(cs.startDate), endDate: iso(cs.endDate, true), goal: cs.goal?.trim() || undefined };
      if (cs.name.trim().length > 30) problems.push({ field: 'createSprint', message: 'Jira sprint names can be at most 30 characters.', options: [] });
    }
    if (c.sprintEdit && Object.values(c.sprintEdit).some((v) => typeof v === 'string' && v.trim())) {
      const se = c.sprintEdit;
      const sp = await projectSprints(d.hostId, projectKey);
      const current = await issueSprint(d.hostId, key);
      const target = se.sprint?.trim() ? matchByName(sp.sprints, se.sprint) : current ? sp.sprints.filter((x) => x.id === current.id) : [];
      if (target.length !== 1) {
        problems.push({ field: 'sprintEdit', message: target.length ? `"${se.sprint}" matches several sprints.` : se.sprint?.trim() ? `There is no open sprint "${se.sprint}" (closed sprints cannot be changed).` : `${key} is not in a sprint – which sprint should change?`, options: (target.length ? target : sp.sprints).map((x) => `${x.name} (${x.state})`) });
      } else if (!isDate(se.startDate) || !isDate(se.endDate)) {
        problems.push({ field: 'sprintEdit', message: 'Sprint dates must be dates (YYYY-MM-DD).', options: [] });
      } else {
        const t = target[0]!;
        const patch: { name?: string; startDate?: string; endDate?: string; goal?: string; state?: 'active' | 'closed' } = {};
        if (se.name?.trim()) patch.name = se.name.trim().slice(0, 30);
        if (se.startDate?.trim()) patch.startDate = iso(se.startDate);
        if (se.endDate?.trim()) patch.endDate = iso(se.endDate, true);
        if (se.goal?.trim()) patch.goal = se.goal.trim();
        if (se.state === 'active') {
          // Jira only starts a future sprint with both dates.
          if (t.state !== 'future') problems.push({ field: 'sprintEdit', message: `"${t.name}" is ${t.state}; only a future sprint can be started.`, options: [] });
          else if (!(patch.startDate ?? t.startDate) || !(patch.endDate ?? t.endDate)) problems.push({ field: 'sprintEdit', message: `To start "${t.name}" Jira needs a start and an end date.`, options: [] });
          else patch.state = 'active';
        } else if (se.state === 'closed') {
          if (t.state !== 'active') problems.push({ field: 'sprintEdit', message: `"${t.name}" is ${t.state}; only an active sprint can be completed.`, options: [] });
          else patch.state = 'closed';
        }
        const start = patch.startDate ?? t.startDate;
        const end = patch.endDate ?? t.endDate;
        if (start && end && end <= start) problems.push({ field: 'sprintEdit', message: 'The sprint must end after it starts.', options: [] });
        if (Object.keys(patch).length) resolved.sprintEdit = { id: t.id, name: t.name, patch };
      }
    }
    if (c.priority !== undefined && c.priority.trim()) {
      const all = await jiraPriorities(d.hostId).catch(() => []);
      if (all.length) {
        const synonyms: Record<string, string> = { critical: 'highest', blocker: 'highest', urgent: 'highest', normal: 'medium', trivial: 'lowest', minor: 'low', major: 'high' };
        const said = c.priority.trim();
        const hits = matchByName(all, said).length ? matchByName(all, said) : matchByName(all, synonyms[said.toLowerCase()] ?? '');
        if (hits.length === 1) resolved.priority = hits[0]!;
        else problems.push({ field: 'priority', message: hits.length ? `"${said}" matches several priorities.` : `Jira has no priority "${said}".`, options: (hits.length ? hits : all).map((x) => x.name) });
      }
    }
    if (c.dueDate !== undefined && c.dueDate.trim() && !/^\d{4}-\d{2}-\d{2}$/.test(c.dueDate.trim())) {
      problems.push({ field: 'dueDate', message: `"${c.dueDate}" is not a date (YYYY-MM-DD).`, options: [] });
    }
    if (c.status !== undefined && c.status.trim()) {
      const ts = await issueTransitions(d.hostId, key);
      const hits = matchByName(ts.map((t) => ({ ...t, name: t.to })), c.status);
      const byAction = hits.length ? hits : matchByName(ts, c.status);
      if (byAction.length === 1) resolved.transition = { id: byAction[0]!.id, to: byAction[0]!.to };
      else problems.push({
        field: 'status',
        message: byAction.length ? `"${c.status}" could mean several workflow steps.` : `${key} cannot be moved to "${c.status}" from its current status.`,
        options: (byAction.length ? byAction : ts).map((t) => t.to),
      });
    }
  } catch (err) {
    throw new IssueFlowError(err instanceof IntegrationError ? err.message : 'Could not check the changes in Jira', err instanceof IntegrationError && err.retryable ? 502 : 400);
  }
  const cleaned = Object.fromEntries(Object.entries(resolved).filter(([, v]) => v !== undefined));
  await IssueDraftModel.updateOne({ _id: d._id }, { $set: { 'changes.resolved': cleaned, problems } });
  const fresh = (await IssueDraftModel.findById(d._id).lean()) as DraftDoc;
  return { problems, changes: describeEdit(fresh) };
}

/** What would change (for the preview and for confirmation). */
export function describeEdit(d: DraftDoc): string[] {
  const c = (d.changes ?? {}) as Changes;
  const o = (d.original ?? {}) as Record<string, unknown>;
  const lines: string[] = [];
  for (const k of ['summary', 'priority'] as const) if (c[k] !== undefined) lines.push(`${k}: "${o[k] ?? ''}" → "${c[k]}"`);
  if (c.labels) lines.push(`labels: ${(o['labels'] as string[] | undefined)?.join(', ') || 'none'} → ${c.labels.join(', ') || 'none'}`);
  if (c.description !== undefined) lines.push('description text replaced');
  for (const [k, v] of Object.entries(c.sections ?? {})) lines.push(`${k} section → ${Array.isArray(v) ? v.join(' / ') : v}`);
  const r = c.resolved ?? {};
  if (c.assignee !== undefined) lines.push(`assignee: "${o['assignee'] ?? 'unassigned'}" → "${r.assignee === null ? 'unassigned' : (r.assignee?.displayName ?? c.assignee)}"`);
  const names = (v?: Array<{ name: string }>) => (v?.length ? v.map((x) => x.name).join(', ') : 'none');
  if (c.fixVersions) lines.push(`fix versions: ${names(((o['fixVersions'] as string[]) ?? []).map((n) => ({ name: n })))} → ${r.fixVersions ? names(r.fixVersions) : `${c.fixVersions.op} ${c.fixVersions.names.join(', ')}`}`);
  if (c.affectedVersions) lines.push(`affects versions: ${names(((o['affectedVersions'] as string[]) ?? []).map((n) => ({ name: n })))} → ${r.affectedVersions ? names(r.affectedVersions) : `${c.affectedVersions.op} ${c.affectedVersions.names.join(', ')}`}`);
  if (c.components) lines.push(`components: ${names(((o['components'] as string[]) ?? []).map((n) => ({ name: n })))} → ${r.components ? names(r.components) : `${c.components.op} ${c.components.names.join(', ')}`}`);
  for (const v of c.createVersions ?? []) lines.push(`create version "${v}" in the project`);
  if (c.status) lines.push(`status: "${o['status'] ?? ''}" → "${r.transition?.to ?? c.status}"`);
  if (c.comment) lines.push(`add comment: "${c.comment.slice(0, 200)}"`);
  if (c.createSprint?.name) lines.push(`create sprint "${c.createSprint.name}"${c.createSprint.startDate ? ` ${c.createSprint.startDate} → ${c.createSprint.endDate ?? '?'}` : ''}${c.createSprint.goal ? ` (goal: ${c.createSprint.goal})` : ''}`);
  if (c.sprintEdit && !r.sprintEdit && Object.values(c.sprintEdit).some((v) => typeof v === 'string' && v.trim())) lines.push(`change sprint ${c.sprintEdit.sprint || "(this issue's)"}: ${Object.entries(c.sprintEdit).filter(([k, v]) => k !== 'sprint' && v).map(([k, v]) => `${k} → ${v}`).join(', ')}`);
  if (r.sprintEdit) lines.push(`sprint "${r.sprintEdit.name}": ${Object.entries(r.sprintEdit.patch).map(([k, v]) => (k === 'state' ? (v === 'active' ? 'start it' : 'complete it') : `${k} → ${String(v).slice(0, 10)}`)).join(', ')}`);
  if (c.sprint) lines.push(`sprint: "${(o['sprint'] as { name?: string } | null)?.name ?? 'backlog'}" → "${r.sprint?.name ?? c.sprint}"`);
  if (c.dueDate !== undefined) lines.push(`due date → ${c.dueDate || 'none'}`);
  for (const l of d.linkOps ?? []) lines.push(l.op === 'replace' ? `link ${l.oldUrl} → ${l.url}` : `${l.op} link ${l.url}`);
  for (const a of d.attachmentOps ?? []) lines.push(`${a.op} attachment ${a.filename ?? a.jiraAttachmentId ?? ''}`.trim());
  return lines;
}

/**
 * Apply an approved edit exactly once: claim, update only the requested fields (description edits touch only the
 * named section or link), then attachment operations one by one – each recorded as done, so a retry continues
 * where it stopped and never uploads or deletes twice. A replaced file is added before the old one is removed.
 */
export async function applyEditDraft(draftId: string, approval: Approval): Promise<{ draft: ReturnType<typeof publicDraft>; changes: string[] }> {
  const d = (await IssueDraftModel.findById(draftId).lean()) as DraftDoc | null;
  if (!d) throw new IssueFlowError('Draft not found', 404);
  if (d.mode !== 'edit' || !d.target?.key) throw new IssueFlowError('Choose the issue to edit first', 409);
  if (d.status === 'applied') return { draft: publicDraft(d), changes: describeEdit(d) };
  if (d.status === 'cancelled') throw new IssueFlowError('This edit was cancelled', 409);
  if (!describeEdit(d).length) throw new IssueFlowError('Nothing to change yet', 422);
  const approver = approval.approver;
  // Every call is checked – also one that would continue an apply interrupted half-way.
  const approverId = await authorizeApproval(d, approval, 'this change');
  // Everything said is checked against Jira again right before saving (names, versions, workflow).
  if (d.status !== 'applying') {
    const check = await resolveEditChanges(draftId);
    if (check.problems.length) throw new IssueFlowError(`Needs clarifying first: ${check.problems.map((p) => p.message).join(' ')}`, 422, { problems: check.problems });
  }
  const checked = (await IssueDraftModel.findById(draftId).lean()) as DraftDoc;
  const changes = describeEdit(checked);

  const claimed = (await IssueDraftModel.findOneAndUpdate(
    { _id: d._id, status: { $in: ['drafting', 'ready', 'failed'] } },
    { $set: { status: 'applying', approvedBy: approver.name ?? approver.identity ?? approver.userId ?? '', approval: { userId: approverId, via: approval.via, previewHash: approval.previewHash, at: new Date() } }, $unset: { error: 1 } },
    { returnDocument: 'after' },
  ).lean()) as DraftDoc | null;
  if (!claimed) return { draft: publicDraft((await IssueDraftModel.findById(d._id).lean()) as DraftDoc), changes };

  const key = d.target.key;
  const fail = async (err: unknown) => {
    const message = err instanceof IntegrationError || err instanceof IssueFlowError ? err.message : String((err as Error)?.message ?? err);
    await IssueDraftModel.updateOne({ _id: d._id }, { $set: { status: 'failed', error: message.slice(0, 300) } });
    throw new IssueFlowError(message, err instanceof IssueFlowError ? err.status : err instanceof IntegrationError && err.retryable ? 502 : 400);
  };
  try {
    const c = (claimed.changes ?? {}) as Changes;
    const r = c.resolved ?? {};
    const progress = ((claimed as { progress?: Record<string, unknown> }).progress ?? {}) as { versionsCreated?: Record<string, string>; transitioned?: boolean; commented?: string };
    const fields = await jiraFieldValues(d.hostId, { summary: c.summary, priority: r.priority ? undefined : c.priority, labels: c.labels });
    if (r.priority) fields['priority'] = { id: r.priority.id };
    if (c.dueDate !== undefined) fields['duedate'] = c.dueDate.trim() || null;
    if (c.assignee !== undefined) fields['assignee'] = r.assignee ? { accountId: r.assignee.accountId } : null;
    // Versions confirmed for creation are created once (recorded), then used like any other.
    const created = { ...(progress.versionsCreated ?? {}) };
    const withIds = async (list?: Array<{ id: string | null; name: string }>) => {
      if (!list) return undefined;
      const out: Array<{ id: string }> = [];
      for (const v of list) {
        const vk = v.name.toLowerCase().replace(/[.$]/g, '_');
        let id = v.id ?? created[vk];
        if (!id) {
          const existing = matchByName(await projectVersions(d.hostId, key.replace(/-\d+$/, '')), v.name).find((x) => x.name.toLowerCase() === v.name.toLowerCase());
          id = existing?.id ?? (await createProjectVersion(d.hostId, key.replace(/-\d+$/, ''), v.name)).id;
          created[vk] = id;
          await IssueDraftModel.updateOne({ _id: d._id }, { $set: { [`progress.versionsCreated.${vk}`]: id } });
        }
        out.push({ id });
      }
      return out;
    };
    const fixIds = await withIds(r.fixVersions);
    const affIds = await withIds(r.affectedVersions);
    if (fixIds) fields['fixVersions'] = fixIds;
    if (affIds) fields['versions'] = affIds;
    if (r.components) fields['components'] = r.components.map((x) => ({ id: x.id }));
    // Description: only when its text, a section or a link is to change – from the issue as it is NOW.
    const pendingLinks = (claimed.linkOps ?? []).filter((l) => !l.done);
    if (c.description !== undefined || Object.keys(c.sections ?? {}).length || pendingLinks.length) {
      const current = await getJiraIssue(d.hostId, key);
      let doc = current.description;
      if (c.description !== undefined) doc = adfSetIntro(doc, c.description);
      for (const [section, value] of Object.entries(c.sections ?? {})) if (DESCRIPTION_SECTIONS.includes(section)) doc = adfSetSection(doc, section, value);
      for (const l of pendingLinks) {
        if (!safeUrl(l.url ?? '') && l.op !== 'remove') throw new IssueFlowError(`Not a valid link: ${l.url}`, 422);
        if (l.op === 'add') doc = adfAddLinks(doc, [{ url: l.url!, label: l.label ?? undefined }]);
        else if (l.op === 'replace') {
          const r = adfReplaceUrl(doc, l.oldUrl ?? '', l.url!);
          if (!r.replaced) throw new IssueFlowError(`The link ${l.oldUrl} is not in ${key}`, 422);
          doc = r.doc;
        } else if (l.op === 'remove') {
          const r = adfRemoveUrl(doc, l.url ?? '');
          if (!r.removed) throw new IssueFlowError(`The link ${l.url} is not in ${key}`, 422);
          doc = r.doc;
        }
      }
      fields['description'] = doc;
    }
    if (Object.keys(fields).length && !(progress as { fieldsSaved?: boolean }).fieldsSaved) {
      const out = await updateJiraIssue(d.hostId, key, fields);
      if (out.dropped.length) throw new IssueFlowError(`Jira did not accept: ${out.dropped.join(', ')} (not editable on this issue's screen)`, 422);
      await IssueDraftModel.updateOne({ _id: d._id }, { $set: { 'progress.fieldsSaved': true, ...(pendingLinks.length ? { 'linkOps.$[].done': true } : {}) } });
    }
    // Workflow move and comment: each once.
    if (r.transition && !progress.transitioned) {
      await transitionIssue(d.hostId, key, r.transition.id);
      await IssueDraftModel.updateOne({ _id: d._id }, { $set: { 'progress.transitioned': true } });
    }
    // Sprint changes, each step once: create, change (dates / name / goal / start / complete), then move the issue.
    const pg = progress as { sprintCreated?: number; sprintEdited?: boolean; sprintMoved?: boolean };
    let createdSprintId = pg.sprintCreated ?? null;
    if (r.createSprint && !createdSprintId) {
      const made = await createSprint(d.hostId, r.createSprint.boardId, { name: r.createSprint.name, startDate: r.createSprint.startDate, endDate: r.createSprint.endDate, goal: r.createSprint.goal });
      createdSprintId = made.id;
      await IssueDraftModel.updateOne({ _id: d._id }, { $set: { 'progress.sprintCreated': made.id } });
    }
    if (r.sprintEdit && !pg.sprintEdited) {
      await updateSprint(d.hostId, r.sprintEdit.id, r.sprintEdit.patch);
      await IssueDraftModel.updateOne({ _id: d._id }, { $set: { 'progress.sprintEdited': true } });
    }
    if (r.sprint && !pg.sprintMoved) {
      if (r.sprint.create) {
        if (!createdSprintId) throw new IssueFlowError(`The sprint "${r.sprint.name}" was not created`, 422);
        await moveIssueToSprint(d.hostId, createdSprintId, key);
      } else if (r.sprint.id === null) await moveIssueToBacklog(d.hostId, key);
      else await moveIssueToSprint(d.hostId, r.sprint.id, key);
      await IssueDraftModel.updateOne({ _id: d._id }, { $set: { 'progress.sprintMoved': true } });
    }
    if (c.comment?.trim() && !progress.commented) {
      const cm = await addJiraComment(d.hostId, key, c.comment.trim());
      await IssueDraftModel.updateOne({ _id: d._id }, { $set: { 'progress.commented': cm.id || 'yes' } });
    }

    // Attachments, one recorded step at a time.
    const ops = claimed.attachmentOps ?? [];
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]!;
      if (op.done) continue;
      const resultIds: string[] = [...((op as { resultIds?: string[] }).resultIds ?? [])];
      // Already uploaded on an earlier attempt (a replace that failed while removing the old file): never upload twice.
      if ((op.op === 'add' || op.op === 'replace') && !resultIds.length) {
        const file = await IssueAttachmentModel.findById(op.localId ?? '').lean();
        const raw = file?.data as unknown as { buffer?: Uint8Array } | Uint8Array | undefined;
        if (!file || !raw) throw new IssueFlowError(`The file for "${op.filename ?? 'the attachment'}" is missing`, 422);
        const data = Buffer.from(raw instanceof Uint8Array ? raw : (raw.buffer ?? new Uint8Array()));
        // Recorded right after the upload, so a retry continues with the next step instead of uploading again.
        const created = await attachToJira(d.hostId, key, { name: file.name ?? op.filename ?? 'attachment', mime: file.mime ?? 'application/octet-stream', data });
        resultIds.push(...created.map((x) => x.id));
        await IssueDraftModel.updateOne({ _id: d._id }, { $set: { [`attachmentOps.${i}.resultIds`]: resultIds, ...(op.op === 'add' ? { [`attachmentOps.${i}.done`]: true } : {}) } });
      }
      if (op.op === 'remove' || op.op === 'replace') {
        if (!op.jiraAttachmentId) throw new IssueFlowError('Which attachment should be removed?', 422);
        await deleteJiraAttachment(d.hostId, op.jiraAttachmentId);
        await IssueDraftModel.updateOne({ _id: d._id }, { $set: { [`attachmentOps.${i}.done`]: true } });
      }
    }
  } catch (err) {
    return fail(err);
  }

  await IssueDraftModel.updateOne({ _id: d._id }, { $set: { status: 'applied', appliedAt: new Date() } });
  // What Jira holds now (returned to the participants as the result).
  const after = await getJiraIssue(d.hostId, key).catch(() => null);
  if (after) await IssueDraftModel.updateOne({ _id: d._id }, { $set: { result: snapshot(after) } });
  await MeetingInsightModel.updateOne({ sessionId: d.sessionId }, { $push: { jiraIssues: { key, url: d.target.url, summary: d.target.summary ?? '', type: 'edit', draftId: String(d._id), changes, createdAt: new Date().toISOString() } } });
  await audit(null, 'jira.issue_updated', { actorId: approverId || null, meetingCode: d.meetingCode, sessionId: d.sessionId, target: key, meta: { changes } });
  return { draft: publicDraft((await IssueDraftModel.findById(d._id).lean()) as DraftDoc), changes };
}

