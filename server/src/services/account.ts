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

/**
 * Deletes an account and the data that belongs to it:
 * - meetings the user hosted are ended and removed with all their transcripts, notes and memory;
 * - in other people's meetings, their name is replaced and links to their account are removed
 *   (the other participants keep their own record of the meeting).
 */
export async function deleteAccount(userId: string): Promise<{ meetingsDeleted: number }> {
  const hosted = await MeetingModel.find({ host: userId }).select({ code: 1, status: 1 }).lean();
  const codes = hosted.map((m) => m.code);

  await Promise.all(hosted.filter((m) => m.status === 'live').map((m) => closeRoom(m.code)));
  await Promise.all([
    MemoryChunkModel.deleteMany({ meetingCode: { $in: codes } }),
    TranscriptLineModel.deleteMany({ meetingCode: { $in: codes } }),
    MeetingInsightModel.deleteMany({ meetingCode: { $in: codes } }),
    MeetingModel.deleteMany({ host: userId }),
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

  await UserModel.deleteOne({ _id: userId });
  return { meetingsDeleted: hosted.length };
}
