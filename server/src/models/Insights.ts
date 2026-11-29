import { Schema } from 'mongoose';
import { connectionFor } from '../db/stores.js';

/*
 * Written by the AI agent (agent/src/intel/store.ts, agent/src/transcript.ts).
 * The server only reads them, so the schemas are permissive (`strict: false`).
 */

const MeetingInsightSchema = new Schema(
  {
    sessionId: { type: String, required: true },
    meetingCode: { type: String, required: true },
    title: String,
    insights: Schema.Types.Mixed,
    participants: Schema.Types.Mixed,
    participantUserIds: [String],
    startedAt: Date,
    updatedAt: Date,
    endedAt: Date,
    // "Transcript complete" (agent/src/intel/store.ts complete()): every line of the meeting is in `transcripts`.
    transcriptCompleteAt: Date,
    transcriptLines: Number,
    transcriptWaiting: Number,
    transcriptLost: Number,
    transcriptRecoveredAt: Date,
    // The room closed (LiveKit webhook) or the session was found abandoned (sweep): the agent may have died.
    roomClosedAt: Date,
    closedBy: String,
    // ----- written by the server's background worker -----
    recap: Schema.Types.Mixed,
    memoryIndexedAt: Date,
    memoryAttempts: Number,
    memoryError: String,
    // Organisational memory (memory/knowledge.ts): when this session was turned into knowledge versions.
    knowledgeAt: Date,
    knowledgeAttempts: Number,
    knowledgeError: String,
    // Recap email sent to attendees (once per session, even if the notes are edited later).
    followUpSentAt: Date,
    // People can correct the AI notes after the meeting; this triggers a fresh recap + index.
    notesEditedAt: Date,
    notesEditedBy: String,
  },
  { collection: 'meeting_insights', strict: false, timestamps: false, autoIndex: false },
);

// Every server-side change of a session (recap, knowledge, corrections, task status, Jira links …) stamps it, so the
// memory cache (memory/cache.ts) sees that its entries are out of date. Stamped AFTER the write and only when it
// changed something, so callers that check modifiedCount (e.g. "unknown item → 404") see exactly what they did.
// The agent's live writes set updatedAt themselves.
type Stamped = { _stampSessions?: string[] };
MeetingInsightSchema.pre(['updateOne', 'updateMany'], async function collectSessions() {
  const rows = (await this.model.find(this.getFilter()).select({ sessionId: 1 }).limit(5000).lean()) as Array<{ sessionId?: string }>;
  (this as unknown as Stamped)._stampSessions = rows.map((r) => r.sessionId).filter((x): x is string => !!x);
});
MeetingInsightSchema.post(['updateOne', 'updateMany'], async function stampForCache(res: { modifiedCount?: number } | null) {
  const ids = (this as unknown as Stamped)._stampSessions ?? [];
  if (!res?.modifiedCount || !ids.length) return;
  await this.model.collection.updateMany({ sessionId: { $in: ids } }, { $set: { cacheStamp: new Date() } });
});
MeetingInsightSchema.post('findOneAndUpdate', async function stampOne(doc: { sessionId?: string } | null) {
  if (doc?.sessionId) await this.model.collection.updateOne({ sessionId: doc.sessionId }, { $set: { cacheStamp: new Date() } });
});

export const MeetingInsightModel = connectionFor('meeting_insights').model('MeetingInsight', MeetingInsightSchema);

const TranscriptLineSchema = new Schema(
  {
    meetingCode: String,
    sessionId: String,
    seq: Number,
    speakerId: String,
    speakerName: String,
    // Declared so queries on it aren't silently dropped by strictQuery (account deletion filters by it).
    userId: String,
    isAgent: Boolean,
    channel: String,
    text: String,
    language: String,
    at: Date,
    /** An AI line that drew on other sessions: their ids (memory/provenance.ts). */
    sources: [String],
  },
  { collection: 'transcripts', strict: false, timestamps: false, autoIndex: false },
);

export const TranscriptLineModel = connectionFor('transcripts').model('TranscriptLine', TranscriptLineSchema);
