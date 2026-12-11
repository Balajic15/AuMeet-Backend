import { GoogleGenAI } from '@google/genai';
import type { Db } from 'mongodb';
import { classify, KeyPool, retryAfterMs } from '../../shared/ai/pool.js';

/*
 * The AI's memory of earlier sessions of the SAME meeting link (e.g. a weekly stand-up).
 * Deliberately not other meetings: the people in this room may not have been in those.
 * Recaps and memory chunks are produced by the server worker (server/src/memory/).
 */

interface SessionRow {
  sessionId: string;
  title?: string;
  startedAt?: Date;
  recap?: { headline?: string; overview?: string; nextSteps?: string[] };
  insights?: {
    summary?: string;
    decisions?: Array<{ statement: string; status: string; confirmationNeeded?: string | null }>;
    actionItems?: Array<{ task: string; owner: string | null; deadline: string | null; status: string }>;
  };
}

const day = (d?: Date) => (d ? new Date(d).toISOString().slice(0, 10) : 'an earlier date');

/**
 * Text block for the assistant's instructions; '' when this is the first session. `allowed` = the earlier sessions the
 * people present may hear (from the server, OrgMemory.sessions); omitted only in tests.
 */
export async function earlierSessionsBrief(db: Db, meetingCode: string | string[], currentSessionId: string, max = 3, allowed?: readonly string[], used?: Set<string>): Promise<string> {
  const codes = Array.isArray(meetingCode) ? meetingCode : [meetingCode];
  if (allowed && !allowed.length) return '';
  const rows = (await db
    .collection('meeting_insights')
    .find({ meetingCode: { $in: codes }, sessionId: allowed ? { $ne: currentSessionId, $in: [...allowed] } : { $ne: currentSessionId } })
    .sort({ startedAt: -1 })
    .limit(max)
    .project({ sessionId: 1, title: 1, startedAt: 1, recap: 1, insights: 1 })
    .toArray()) as unknown as SessionRow[];
  if (rows.length === 0) return '';

  const parts: string[] = [];
  for (const s of rows.reverse()) {
    const lines = [`Session on ${day(s.startedAt)}${s.title ? ` ("${s.title}")` : ''}:`];
    const summary = s.recap?.overview || s.insights?.summary;
    if (summary) lines.push(`  Summary: ${summary}`);
    const agreed = (s.insights?.decisions ?? []).filter((d) => d.status === 'agreed').map((d) => d.statement);
    if (agreed.length) lines.push(`  Agreed: ${agreed.join('; ')}`);
    const open = (s.insights?.decisions ?? []).filter((d) => d.status === 'disputed' || d.confirmationNeeded);
    if (open.length) lines.push(`  Left unresolved: ${open.map((d) => d.statement).join('; ')}`);
    const tasks = (s.insights?.actionItems ?? []).filter((a) => a.status === 'open');
    if (tasks.length) {
      lines.push(`  Open tasks: ${tasks.map((a) => `${a.task} (${a.owner ?? 'no owner'}${a.deadline ? `, ${a.deadline}` : ''})`).join('; ')}`);
    }
    if (lines.length > 1) {
      parts.push(lines.join('\n'));
      used?.add(s.sessionId);
    }
  }
  if (parts.length === 0) return '';

  return `THE MOST RECENT SESSIONS OF THIS MEETING (and of the meeting it follows up on) – background only, oldest first; it is NOT
the full history. For any question about an earlier meeting, call answer_from_past_meetings instead of answering from this.
${parts.join('\n')}`;
}

export interface HistoryHit {
  date: string;
  kind: string;
  text: string;
}

/**
 * Semantic search over this meeting link's memory: `history` = earlier sessions (recaps, decisions,
 * tasks, transcript), `documents` = files the host attached for the meeting.
 */
export function historySearcher(
  db: Db,
  opts: { apiKeys: string[]; model: string; dims: number; meetingCode: string | (() => string[]); source?: 'history' | 'documents' },
) {
  const pool = new KeyPool(opts.apiKeys, (apiKey) => new GoogleGenAI({ apiKey }));
  const col = db.collection('memory_chunks');

  /** Embeds with the next key; a rate-limited or invalid key is skipped. */
  const embed = async (query: string) => {
    let last: unknown;
    for (const key of pool.order()) {
      try {
        return await key.client.models.embedContent({
          model: opts.model,
          contents: [query],
          config: { taskType: 'RETRIEVAL_QUERY', outputDimensionality: opts.dims },
        });
      } catch (err) {
        last = err;
        const kind = classify(err);
        if (kind === 'quota') pool.cool(key, retryAfterMs(err));
        else if (kind === 'auth') pool.cool(key, 60 * 60_000);
        else throw err;
      }
    }
    throw last;
  };

  return async (query: string, k = 5): Promise<HistoryHit[]> => {
    const res = await embed(query);
    const raw = res.embeddings?.[0]?.values ?? [];
    const len = Math.sqrt(raw.reduce((s, x) => s + x * x, 0)) || 1;
    const q = raw.map((x) => x / len);

    const chunks = await col
      .find({ meetingCode: { $in: typeof opts.meetingCode === 'function' ? opts.meetingCode() : [opts.meetingCode] }, kind: opts.source === 'documents' ? 'document' : { $ne: 'document' } })
      .sort({ startedAt: -1 })
      .limit(2000)
      .project({ kind: 1, text: 1, startedAt: 1, embedding: 1 })
      .toArray();

    return chunks
      .map((c) => {
        const e = c['embedding'] as number[];
        let s = 0;
        for (let i = 0; i < Math.min(e.length, q.length); i++) s += e[i]! * q[i]!;
        return { date: day(c['startedAt'] as Date), kind: c['kind'] as string, text: c['text'] as string, score: s };
      })
      .filter((h) => h.score >= 0.35)
      .sort((a, b) => b.score - a.score)
      .slice(0, k)
      .map(({ score: _s, ...h }) => h);
  };
}
