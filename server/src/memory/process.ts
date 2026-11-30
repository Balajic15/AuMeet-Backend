import type { AiClient } from '../ai/gemini.js';
import { MeetingInsightModel, TranscriptLineModel } from '../models/Insights.js';
import { MemoryChunkModel } from '../models/MemoryChunk.js';
import { MeetingModel } from '../models/Meeting.js';
import { roomIsLive } from '../services/livekit.js';
import { zoomCallIsLive } from '../services/zoomBot.js';
import { buildChunks } from './chunks.js';
import { ownInsights, ownLines } from './provenance.js';
import { RECAP_SYSTEM, RecapOutput, recapPrompt } from './recap.js';
import type { Recap, SessionDoc, TranscriptRow } from './types.js';

/** A session is retried this many times before the sweep gives up on it. */
export const MAX_ATTEMPTS = 3;
/** Sessions nobody closed and nothing reached are processed after this much inactivity (last resort). */
export const STALE_AFTER_MS = 2 * 60 * 60 * 1000;
/**
 * A session that ended (or whose room closed) without the agent's "transcript complete" marker – the agent died while
 * finishing – is processed after this long, with whatever lines arrived.
 */
export const TRANSCRIPT_GRACE_MS = 10 * 60_000;
/** An open session without any update for this long is checked against LiveKit (agent crashed, webhook missed). */
export const INACTIVE_MS = 10 * 60_000;

/*
 * When a session is processed (none of this depends on the LiveKit webhook arriving):
 *   1. the agent marked the transcript complete (normal end), or
 *   2. it ended / its room closed more than TRANSCRIPT_GRACE_MS ago without that marker, or
 *   3. nothing touched it for STALE_AFTER_MS.
 * closeAbandonedSessions() turns "the agent died and the webhook never came" into case 2 within ~INACTIVE_MS.
 * Every step of processing is safe to re-run (recap and chunks are replaced, knowledge versions of the session are
 * replaced, follow-up emails and follow-through plans are claimed once), and jobs are de-duplicated by session id.
 */

/** Sessions that ended (or went stale) and haven't been turned into memory yet. */
export async function findSessionsToProcess(now = new Date(), limit = 20): Promise<string[]> {
  const grace = new Date(now.getTime() - TRANSCRIPT_GRACE_MS);
  const docs = await MeetingInsightModel.find({
    memoryIndexedAt: { $exists: false },
    memoryAttempts: { $not: { $gte: MAX_ATTEMPTS } },
    $or: [
      { transcriptCompleteAt: { $exists: true } },
      { endedAt: { $lt: grace } },
      { roomClosedAt: { $lt: grace } },
      { updatedAt: { $lt: new Date(now.getTime() - STALE_AFTER_MS) } },
    ],
  })
    .sort({ updatedAt: 1 })
    .limit(limit)
    .select({ sessionId: 1 })
    .lean();
  return docs.map((d) => d.sessionId);
}

/**
 * Open sessions nobody has updated for INACTIVE_MS: if a newer session of the same meeting started since, or LiveKit
 * says the room is gone, the session is over (the agent died, the webhook was missed) – mark it closed so it is
 * processed after the grace period. A room LiveKit cannot be asked about is left for the next sweep.
 */
/** A meeting's call is running: Maaya's Zoom bot reporting in, else the AuMeet room in LiveKit (null = unknown). */
export async function callIsLive(code: string): Promise<boolean | null> {
  const zoom = await zoomCallIsLive(code);
  return zoom !== null ? zoom : roomIsLive(code);
}

export async function closeAbandonedSessions(now = new Date(), isLive: (room: string) => Promise<boolean | null> = callIsLive): Promise<string[]> {
  const open = await MeetingInsightModel.find({
    memoryIndexedAt: { $exists: false },
    endedAt: { $exists: false },
    roomClosedAt: { $exists: false },
    transcriptCompleteAt: { $exists: false },
    updatedAt: { $lt: new Date(now.getTime() - INACTIVE_MS) },
  })
    .sort({ updatedAt: 1 })
    .limit(50)
    .select({ sessionId: 1, meetingCode: 1, updatedAt: 1 })
    .lean();
  const closed: string[] = [];
  for (const s of open) {
    const replaced = await MeetingInsightModel.exists({ meetingCode: s.meetingCode, sessionId: { $ne: s.sessionId }, startedAt: { $gt: s.updatedAt } });
    const live = replaced ? false : await isLive(s.meetingCode);
    if (live !== false) continue;
    const r = await MeetingInsightModel.updateOne(
      { sessionId: s.sessionId, roomClosedAt: { $exists: false }, endedAt: { $exists: false } },
      { $set: { roomClosedAt: now, closedBy: replaced ? 'replaced by a newer session' : 'room no longer running' } },
    );
    if (r.modifiedCount) closed.push(s.sessionId);
  }
  return closed;
}

/**
 * Recap + memory index for one session. Idempotent: re-running replaces the session's chunks.
 * Returns what was produced (for logs/tests).
 */
export async function processSession(
  sessionId: string,
  ai: AiClient,
  now = new Date(),
): Promise<{ recap: Recap | null; chunks: number; skipped?: string }> {
  await MeetingInsightModel.updateOne({ sessionId }, { $inc: { memoryAttempts: 1 } });
  const stored = (await MeetingInsightModel.findOne({ sessionId }).lean()) as SessionDoc | null;
  if (!stored) return { recap: null, chunks: 0, skipped: 'session not found' };
  // Recap and search are shared with everyone who may see this session: only its own content, nothing the AI
  // repeated from other sessions (memory/provenance.ts).
  const session = { ...stored, insights: ownInsights(stored.insights) } as SessionDoc;

  const lines = ownLines((await TranscriptLineModel.find({ sessionId, meetingCode: session.meetingCode })
    .sort({ seq: 1 })
    .select({ _id: 0, seq: 1, speakerName: 1, isAgent: 1, channel: 1, text: 1, at: 1, sources: 1 })
    .lean()) as Array<TranscriptRow & { sources?: string[] }>);

  const humanLines = lines.filter((l) => !l.isAgent);
  const hasNotes = !!(session.insights?.summary || session.insights?.decisions?.length || session.insights?.actionItems?.length);
  if (humanLines.length === 0 && !hasNotes) {
    await MeetingInsightModel.updateOne({ sessionId }, { $set: { memoryIndexedAt: now }, $unset: { memoryError: 1 } });
    return { recap: null, chunks: 0, skipped: 'nothing was said' };
  }

  try {
    const meeting = await MeetingModel.findOne({ code: session.meetingCode }).select({ prep: 1 }).lean();
    const prep = { goal: meeting?.prep?.goal ?? '', agenda: meeting?.prep?.agenda ?? [] };
    const out = await ai.structured(RecapOutput, { system: RECAP_SYSTEM, prompt: recapPrompt(session, lines, prep), temperature: 0.2 });
    const recap: Recap = {
      headline: out.headline.trim(),
      overview: out.overview.trim(),
      highlights: out.highlights.map((h) => h.trim()).filter(Boolean).slice(0, 6),
      nextSteps: out.nextSteps.map((h) => h.trim()).filter(Boolean).slice(0, 6),
      goalOutcome: prep.goal && out.goalOutcome && out.goalOutcome.status !== 'no_goal'
        ? { status: out.goalOutcome.status, summary: out.goalOutcome.summary.trim() }
        : null,
      unfinished: (out.unfinished ?? []).map((h) => h.trim()).filter(Boolean).slice(0, 6),
      generatedAt: now.toISOString(),
    };

    const drafts = buildChunks(session, lines, recap);
    const vectors = drafts.length ? await ai.embed(drafts.map((d) => d.text), 'document') : [];

    await MemoryChunkModel.deleteMany({ sessionId });
    if (drafts.length) {
      await MemoryChunkModel.insertMany(
        drafts.map((d, i) => ({
          meetingCode: session.meetingCode,
          sessionId,
          title: session.title ?? 'Untitled meeting',
          startedAt: session.startedAt,
          kind: d.kind,
          ref: d.ref,
          text: d.text,
          embedding: vectors[i],
        })),
      );
    }

    await MeetingInsightModel.updateOne(
      { sessionId },
      {
        $set: {
          recap,
          memoryIndexedAt: now,
          // Processed without the agent's "transcript complete" marker (it died): the notes say so.
          transcriptIncomplete: !session.transcriptCompleteAt,
        },
        $unset: { memoryError: 1 },
      },
    );
    return { recap, chunks: drafts.length };
  } catch (err) {
    await MeetingInsightModel.updateOne({ sessionId }, { $set: { memoryError: String((err as Error).message ?? err) } });
    throw err;
  }
}
