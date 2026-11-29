import { MeetingModel } from '../models/Meeting.js';
import { col } from '../db/stores.js';
import { MeetingInsightModel, TranscriptLineModel } from '../models/Insights.js';
import { MemoryChunkModel } from '../models/MemoryChunk.js';
import { MeetingDocumentModel } from '../models/MeetingDocument.js';
import { UserModel } from '../models/User.js';
import { KnowledgeModel } from '../models/Knowledge.js';
import { DataSourceModel, ExternalRecordModel } from '../models/DataSource.js';
import { IssueAttachmentModel, IssueDraftModel } from '../models/IssueDraft.js';
import { closeRoom } from './livekit.js';
import { deleteRecordings } from './recording.js';
import { purgeSpool } from '../memory/spool.js';
import { env } from '../config/env.js';

interface PendingDeletion {
  _id: string;
  codes: string[];
  startedAt: Date;
  attempts: number;
  error?: string;
}
const pendingDeletions = () => col<PendingDeletion>('account_deletions');

/**
 * Deletes an account and the data that belongs to it:
 * - meetings the user hosted are ended and removed with all their transcripts, notes and memory;
 * - in other people's meetings, their name is replaced and links to their account are removed
 *   (the other participants keep their own record of the meeting).
 *
 * The data lives in several databases (db/stores.ts), which cannot be changed in one transaction. So deletion is
 * resumable instead: first a durable record of what has to go (`account_deletions`, core store: the meeting codes),
 * then the content in every store, the meetings themselves and the account last. If any store fails half-way the
 * request fails, the record stays, and the worker repeats the deletion (resumeAccountDeletions) until it completes –
 * every step is a delete / anonymise that is safe to repeat.
 */
export async function deleteAccount(userId: string): Promise<{ meetingsDeleted: number }> {
  const hosted = await MeetingModel.find({ host: userId }).select({ code: 1, status: 1 }).lean();
  await pendingDeletions().updateOne(
    { _id: userId },
    { $addToSet: { codes: { $each: hosted.map((m) => m.code) } }, $setOnInsert: { startedAt: new Date() }, $inc: { attempts: 1 } },
    { upsert: true },
  );
  // Meetings already removed by an earlier, interrupted attempt are still known from the record.
  const codes = (await pendingDeletions().findOne({ _id: userId }))?.codes ?? hosted.map((m) => m.code);
  try {
    await removeAccountData(userId, codes, hosted);
  } catch (err) {
    await pendingDeletions().updateOne({ _id: userId }, { $set: { error: String((err as Error).message ?? err).slice(0, 300) } }).catch(() => {});
    throw err;
  }
  await pendingDeletions().deleteOne({ _id: userId });
  return { meetingsDeleted: codes.length };
}

/** Deletions a store failure interrupted: repeated by the worker's sweep until they complete. */
export async function resumeAccountDeletions(now = new Date(), minAgeMs = 5 * 60_000): Promise<{ resumed: number; failed: number }> {
  const rows = await pendingDeletions().find({ startedAt: { $lt: new Date(now.getTime() - minAgeMs) } }).limit(10).toArray();
  let failed = 0;
  for (const r of rows) await deleteAccount(r._id).catch(() => failed++);
  return { resumed: rows.length - failed, failed };
}

async function removeAccountData(userId: string, codes: string[], hosted: Array<{ code: string; status?: string | null }>): Promise<void> {
  await Promise.all(hosted.filter((m) => m.status === 'live').map((m) => closeRoom(m.code)));
  await Promise.all([
    MemoryChunkModel.deleteMany({ meetingCode: { $in: codes } }),
    TranscriptLineModel.deleteMany({ meetingCode: { $in: codes } }),
    MeetingInsightModel.deleteMany({ meetingCode: { $in: codes } }),
    col('ai_reactions').deleteMany({ hostId: String(userId) }),
    // Corrections hold transcript excerpts; follow-up actions hold drafted emails.
    col('ai_corrections').deleteMany({ $or: [{ hostId: String(userId) }, { meetingCode: { $in: codes } }] }),
    col('ai_lessons').deleteOne({ _id: String(userId) } as never),
    // Connected Gmail / Calendar / Jira / Linear / Asana credentials.
    col('integrations').deleteMany({ userId: String(userId) }),
    col('follow_actions').deleteMany({ $or: [{ hostId: String(userId) }, { meetingCode: { $in: codes } }] }),
    deleteRecordings({ meetingCode: { $in: codes } }),
    MeetingDocumentModel.deleteMany({ meetingCode: { $in: codes } }),
    // Organisational memory built from these meetings, and Jira drafts with their evidence files.
    KnowledgeModel.deleteMany({ 'source.meetingCode': { $in: codes } }),
    IssueDraftModel.deleteMany({ meetingCode: { $in: codes } }),
    IssueAttachmentModel.deleteMany({ meetingCode: { $in: codes } }),
    // Connected databases (encrypted connection strings) and anything synced from them.
    DataSourceModel.find({ ownerId: String(userId) }).select({ _id: 1 }).lean()
      .then((ds) => Promise.all([ExternalRecordModel.deleteMany({ sourceId: { $in: ds.map((d) => String(d._id)) } }), DataSourceModel.deleteMany({ ownerId: String(userId) })])),
  ]);

  // Other people's meetings: anonymise.
  await Promise.all([
    TranscriptLineModel.updateMany({ userId }, { $set: { speakerName: 'Former member', userId: null } }),
    MeetingModel.updateMany(
      { 'participants.user': userId },
      { $set: { 'participants.$[p].name': 'Former member' }, $unset: { 'participants.$[p].user': 1 } },
      { arrayFilters: [{ 'p.user': userId }] },
    ),
    MeetingInsightModel.updateMany(
      { 'insights.actionItems.ownerUserId': userId },
      { $set: { 'insights.actionItems.$[a].ownerUserId': null, 'insights.actionItems.$[a].ownerIdentity': null } },
      { arrayFilters: [{ 'a.ownerUserId': userId }] },
    ),
    MeetingInsightModel.updateMany({ participantUserIds: userId }, { $pull: { participantUserIds: userId } }),
    KnowledgeModel.updateMany({ ownerUserId: userId }, { $set: { ownerUserId: null } }),
    KnowledgeModel.updateMany({ markedBy: userId }, { $set: { markedBy: null } }),
  ]);

  // Transcript lines still waiting on disk (agent spool) – they would otherwise be uploaded after the deletion.
  purgeSpool(env.TRANSCRIPT_SPOOL_DIR ?? '', codes);
  // Last: the meetings (their codes are kept in the deletion record) and the account.
  await MeetingModel.deleteMany({ host: userId });
  await UserModel.deleteOne({ _id: userId });
}
