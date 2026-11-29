import { AGENT_DISPLAY_NAME } from './config.js';

/** The AI's current name (from the behaviour profile once loaded). */
let assistantName = AGENT_DISPLAY_NAME;
export function setAssistantName(name: string): void {
  if (name.trim()) assistantName = name.trim();
}
export const getAssistantName = () => assistantName;
import type { Collection, Db } from 'mongodb';
import { log } from '@livekit/agents';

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
 * Optional MongoDB persistence (collection `transcripts`). Writes never delay the conversation, and a failed write
 * is not lost: it is kept and retried with backoff. Writes are idempotent (keyed by session + line number), so a
 * retry after an unclear failure never stores a line twice.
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
  /** For diagnostics: writes retried and lines that could not be stored at all. */
  readonly stats = { retried: 0, failed: 0 };
  private static readonly MAX_PENDING = 5000;
  private static readonly BACKOFF_MS = [1000, 2000, 5000, 10_000, 30_000];

  constructor(db: Db) {
    this.col = db.collection('transcripts');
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
    };
    void this.store(doc).catch(() => this.queue(doc, 1));
  }

  private store(doc: Record<string, unknown>) {
    return this.col.updateOne({ sessionId: doc['sessionId'], seq: doc['seq'] }, { $setOnInsert: doc }, { upsert: true });
  }

  private queue(doc: Record<string, unknown>, attempts: number): void {
    if (this.pending.length >= TranscriptSink.MAX_PENDING) {
      this.stats.failed++;
      note('error', { seq: doc['seq'] }, 'transcript line could not be stored (retry queue full)');
      return;
    }
    this.pending.push({ doc, attempts });
    this.schedule(attempts);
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
    if (this.pending.length) {
      note('warn', { waiting: this.pending.length }, 'transcript lines waiting to be stored (database unreachable)');
      this.schedule(next);
    }
  }

  /** Last attempt for anything still waiting (meeting end). */
  async drain(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.pending.length) return;
    await this.retry();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.stats.failed += this.pending.length;
    if (this.pending.length) note('error', { lost: this.pending.length }, 'transcript lines could not be stored before the meeting ended');
  }
}
