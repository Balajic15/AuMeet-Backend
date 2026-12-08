import { AGENT_DISPLAY_NAME } from './config.js';

/** The AI's current name (from the behaviour profile once loaded). */
let assistantName = AGENT_DISPLAY_NAME;
export function setAssistantName(name: string): void {
  if (name.trim()) assistantName = name.trim();
}
export const getAssistantName = () => assistantName;
import type { Collection, Db } from 'mongodb';
import { log } from '@livekit/agents';
import { recoverSpool as recoverSpoolInto, SpoolWriter } from './spool.js';

export interface Utterance {
  id: number;
  /** LiveKit identity – `user:<id>`, `guest:<id>`, or the agent's identity. */
  speakerId: string;
  speakerName: string;
  /** Account id for signed-in users, null for guests and the AI. */
  userId: string | null;
  isAgent: boolean;
  /** How it reached the meeting. */
  channel: 'voice' | 'chat';
  text: string;
  language: string;
  at: number;
  /** Voiced time of a spoken line (VAD), for speaking-time analytics. */
  durationMs?: number;
  /** An AI line that may draw on other sessions: their ids (who may read it later: server/src/memory/provenance.ts). */
  sources?: string[];
}

/**
 * The running record of who said what. Every speaker has their own speech-to-text
 * stream, so attribution comes from the audio track, not from guessing voices.
 */
export class MeetingTranscript {
  private readonly items: Utterance[] = [];
  private nextId = 1;
  private readonly sink: TranscriptSink | null;

  constructor(
    readonly meetingCode: string,
    readonly sessionId: string,
    sink: TranscriptSink | null = null,
  ) {
    this.sink = sink;
  }

  add(u: Omit<Utterance, 'id'>): Utterance {
    const item = { ...u, id: this.nextId++ };
    this.items.push(item);
    this.sink?.write(this.meetingCode, this.sessionId, item);
    return item;
  }

  get all(): readonly Utterance[] {
    return this.items;
  }

  /** Last `n` lines as `[10:42] Alice: ...` for the model's context. */
  format(n = 60, timeZone?: string): string {
    return formatUtterances(this.items.slice(-n), timeZone);
  }

  /** Distinct human speakers so far, in order of first appearance. */
  speakers(): string[] {
    const seen = new Set<string>();
    for (const u of this.items) if (!u.isAgent) seen.add(u.speakerName);
    return [...seen];
  }
}

export function formatUtterances(items: readonly Utterance[], timeZone?: string): string {
  // In the order things were said (a line that arrived late after a reconnect goes where it was spoken).
  return [...items]
    .sort((a, b) => a.at - b.at || a.id - b.id)
    .map((u) => {
      const t = new Date(u.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone });
      const via = u.channel === 'chat' ? ' (in chat)' : '';
      // The AI's lines are marked "(AI)"; a participant who calls themselves by the AI's name must not look like it.
      const ai = assistantName.toLowerCase().split(' ')[0]!;
      const name = u.isAgent ? `${assistantName} (AI)` : u.speakerName.trim().toLowerCase().includes(ai) ? `${u.speakerName} (participant)` : u.speakerName;
      return `[${t}] ${name}${via}: ${u.text}`;
    })
    .join('\n');
}

/**
 * Optional MongoDB persistence (collection `transcripts`). Writes never delay the conversation. A failed write is
 * retried with backoff AND appended to the spool on disk (spool.ts: this process's own folder on a volume), so it
 * survives the agent process dying while the database is unreachable; the worker (every sweep) or the next agent uploads
 * it. Writes are idempotent (keyed by session + line number), so retries and recovery never store a line twice.
 *
 * What can still be lost: audio the speech-to-text service had not turned into words when the process died (at a
 * normal meeting end the listener waits for it – ParticipantListener.finish), a line cut off mid-write by the crash,
 * and lines that could neither be stored nor written to disk (disk full) – counted (stats.failed) with the session.
 */
/** Logging must never stop a retry (no logger in tests, shutdown races). */
const note = (level: 'warn' | 'error', data: Record<string, unknown>, msg: string): void => {
  try {
    log()[level](data, msg);
  } catch {
    /* no logger */
  }
};

export class TranscriptSink {
  private readonly col: Collection;
  private pending: Array<{ doc: Record<string, unknown>; attempts: number }> = [];
  private timer: NodeJS.Timeout | null = null;
  /** For diagnostics: writes retried, lines written to the spool, lines that could not be kept at all. */
  readonly stats = { retried: 0, failed: 0, spooled: 0 };
  private static readonly MAX_PENDING = 5000;
  private static readonly BACKOFF_MS = [1000, 2000, 5000, 10_000, 30_000];
  private readonly spool: SpoolWriter | null;

  constructor(db: Db, opts: { spoolDir?: string | null } = {}) {
    this.col = db.collection('transcripts');
    this.spool = opts.spoolDir ? new SpoolWriter(opts.spoolDir) : null;
    void this.col.createIndex({ meetingCode: 1, at: 1 }).catch(() => {});
    void this.col.createIndex({ sessionId: 1, seq: 1 }).catch(() => {});
  }

  write(meetingCode: string, sessionId: string, u: Utterance): void {
    const doc = {
      meetingCode,
      sessionId,
      seq: u.id,
      speakerId: u.speakerId,
      speakerName: u.speakerName,
      userId: u.userId,
      isAgent: u.isAgent,
      channel: u.channel,
      text: u.text,
      language: u.language,
      at: new Date(u.at),
      ...(u.durationMs ? { durationMs: u.durationMs } : {}),
      ...(u.sources?.length ? { sources: u.sources } : {}),
    };
    void this.store(doc).catch(() => this.queue(doc, 1));
  }

  private store(doc: Record<string, unknown>) {
    return this.col.updateOne({ sessionId: doc['sessionId'], seq: doc['seq'] }, { $setOnInsert: doc }, { upsert: true });
  }

  private queue(doc: Record<string, unknown>, attempts: number): void {
    let onDisk = false;
    if (attempts === 1 && this.spool) {
      try {
        this.spool.append(doc);
        this.stats.spooled++;
        onDisk = true;
      } catch (err) {
        note('error', { err: String(err) }, 'transcript spool not writable');
      }
    }
    if (this.pending.length >= TranscriptSink.MAX_PENDING) {
      if (!onDisk) this.stats.failed++;
      note('error', { seq: doc['seq'], onDisk }, 'transcript line could not be kept in memory (retry queue full)');
      return;
    }
    this.pending.push({ doc, attempts });
    this.schedule(attempts);
  }

  /** Lines still waiting for the database (in memory). */
  get waiting(): number {
    return this.pending.length;
  }

  private schedule(attempts: number): void {
    if (this.timer) return;
    const ms = TranscriptSink.BACKOFF_MS[Math.min(attempts - 1, TranscriptSink.BACKOFF_MS.length - 1)]!;
    this.timer = setTimeout(() => void this.retry(), ms);
    this.timer.unref?.();
  }

  private async retry(): Promise<void> {
    this.timer = null;
    const batch = this.pending;
    this.pending = [];
    let next = 0;
    for (const item of batch) {
      try {
        await this.store(item.doc);
        this.stats.retried++;
      } catch {
        this.pending.push({ doc: item.doc, attempts: item.attempts + 1 });
        next = Math.max(next, item.attempts + 1);
      }
    }
    // Sessions now fully in the database: their spool files go.
    const sessions = new Map(batch.map((b) => [b.doc['sessionId'], b.doc['meetingCode']]));
    for (const [sessionId, meetingCode] of sessions) if (!this.pending.some((p) => p.doc['sessionId'] === sessionId)) this.spool?.done(meetingCode, sessionId);
    if (this.pending.length) {
      note('warn', { waiting: this.pending.length }, 'transcript lines waiting to be stored (database unreachable)');
      this.schedule(next);
    }
  }

  /**
   * Last attempt for anything still waiting (meeting end). Returns how many lines are still not in the database –
   * kept in the spool for recovery (or lost when there is no spool).
   */
  async drain(): Promise<number> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.pending.length) return 0;
    await this.retry();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const left = this.pending.length;
    if (!this.spool) this.stats.failed += left;
    if (left) note('error', { left, spooled: !!this.spool }, this.spool ? 'transcript lines kept on disk until the database is reachable' : 'transcript lines could not be stored before the meeting ended');
    return left;
  }
}

/**
 * Uploads transcript lines that agent processes which are gone left in the spool (spool.ts). A session that was
 * already turned into memory without these lines is processed again (every step is safe to re-run).
 */
export function recoverSpool(db: Db, root: string, opts: { staleMs?: number; now?: number } = {}) {
  const col = db.collection('transcripts');
  return recoverSpoolInto(
    {
      upsertLine: async (doc) => void (await col.updateOne({ sessionId: doc['sessionId'], seq: doc['seq'] }, { $setOnInsert: doc }, { upsert: true })),
      requeue: async (sessionId) =>
        void (await db.collection('meeting_insights').updateOne(
          { sessionId },
          { $set: { transcriptRecoveredAt: new Date(opts.now ?? Date.now()) }, $unset: { memoryIndexedAt: 1, knowledgeAt: 1, memoryAttempts: 1, knowledgeAttempts: 1 } },
        )),
    },
    root,
    opts,
  );
}

/**
 * A "line" that is only a bracketed note – "(No speech detected)", "[silence]", "<noise>" – is the voice model's
 * annotation of a reply without words, not something the AI said: it is neither kept in the transcript nor taken as
 * the AI's last answer (measured: "(No speech detected)" saved as Maaya's reply).
 */
export function isPlaceholderLine(text: string): boolean {
  return /^\s*(?:\([^()]*\)|\[[^[\]]*\]|<[^<>]*>|\{[^{}]*\})\s*$/u.test(text);
}
