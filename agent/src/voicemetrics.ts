import { telemetry } from '../../shared/telemetry/telemetry.js';

/*
 * How the AI's voice feels in a meeting, measured rather than guessed:
 *  - response time: from the moment the person stopped talking (voice activity end) to the AI's voice starting,
 *    split into "decide" (speech end → reply requested: transcription + routing) and "speak" (reply requested →
 *    audio starts: model + text-to-speech);
 *  - interruptions: a person starting to talk while the AI speaks (the AI stops), with how far into its reply;
 *  - talking over: the AI starting to speak while someone is still talking;
 *  - abandoned replies: requested but never heard (cancelled before any audio);
 *  - speech-to-text: from the end of speech to the final transcript of it (part of "decide");
 *  - playback: gaps in the AI's voice (sent late, or the voice not producing audio fast enough).
 * Saved per session (meeting_insights.voiceMetrics) for the notes page and analytics.
 */

export interface VoiceSample {
  /** Speech end → AI audio start (ms). */
  totalMs: number;
  decideMs: number;
  speakMs: number;
  /** Within "speak": the model's time to its first words, and the voice's time to its first audio (when known). */
  llmMs: number | null;
  ttsMs: number | null;
  /** Within "decide": end of speech → its final transcript (0 when the transcript came first). */
  sttMs?: number | null;
  trigger: string;
  at: number;
}

/** Gaps in the AI's voice during playback. */
export interface PlayoutMetrics {
  /** Audio was ready but went out late: the call was silent for lateMs in total. */
  late: number;
  lateMs: number;
  /** The voice had not produced the next audio yet (mid-reply). */
  starved: number;
  /** Voice the call did not take (Zoom's microphone off, an error): lost, refusedMs in total. */
  refused?: number;
  refusedMs?: number;
}

export interface VoiceMetrics {
  replies: number;
  /** Percentiles of response time (ms); null without replies. */
  p50Ms: number | null;
  p90Ms: number | null;
  p95Ms: number | null;
  p99Ms?: number | null;
  maxMs: number | null;
  decideP50Ms: number | null;
  speakP50Ms: number | null;
  llmP50Ms: number | null;
  ttsP50Ms: number | null;
  sttP50Ms?: number | null;
  playout?: PlayoutMetrics;
  /** Replies slower than the configured threshold. */
  slow: number;
  /** The AI was interrupted by a person (count, and median ms into its speech). */
  interrupted: number;
  interruptedAfterP50Ms: number | null;
  /** The AI started speaking while someone was talking. */
  talkedOver: number;
  abandoned: number;
  agentSpeakingMs: number;
  /**
   * What happened to every line and reply (diagnostics): utterance, not_addressed, answer_requested, answered,
   * moment_passed, busy_skipped, route_failed, reply_timeout, reply_failed, stt_restarted, audio_restarted …
   */
  pipeline: Record<string, number>;
  /** The latest samples (for detail views). */
  samples: VoiceSample[];
  updatedAt: string;
}

const pct = (xs: number[], p: number): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!);
};

interface Pending {
  trigger: string;
  requestedAt: number;
  /** End of the speech this replies to (null for replies to chat / unprompted remarks). */
  speechEndAt: number | null;
  /** The transcript can arrive before voice activity confirms the end: then this person's end is still to come. */
  awaiting: string | null;
  /** Who the reply answers (their transcript timing). */
  to: string | null;
  llmMs: number | null;
  ttsMs: number | null;
}

export interface VoiceMeterOptions {
  now?: () => number;
  maxSamples?: number;
  /** Replies slower than this (ms) count as slow; null/0 = no threshold. */
  slowMs?: () => number | null;
  onSlow?: (sample: VoiceSample) => void;
}

export class VoiceMeter {
  private speaking = new Set<string>();
  private lastSpeechEnd = new Map<string, number>();
  private pending: Pending | null = null;
  private agentSpeakingSince: number | null = null;
  private samples: VoiceSample[] = [];
  private interruptedAfter: number[] = [];
  private talkedOver = 0;
  private abandoned = 0;
  private agentSpeakingMs = 0;
  private dirty = false;
  private slowCount = 0;
  private counters: Record<string, number> = {};
  private lastSample: VoiceSample | null = null;
  private lastTranscript = new Map<string, number>();
  private playout: Required<PlayoutMetrics> = { late: 0, lateMs: 0, starved: 0, refused: 0, refusedMs: 0 };

  /** A final transcript of this person's speech arrived. */
  transcribed(identity: string): void {
    this.lastTranscript.set(identity, this.now());
  }

  /** A gap in the AI's voice (room/zoom.ts). */
  playoutGap(gap: { kind: 'late' | 'starved' | 'refused'; ms: number }): void {
    const ms = Math.max(0, Math.round(gap.ms));
    if (gap.kind === 'late') {
      this.playout.late++;
      this.playout.lateMs += ms;
    } else if (gap.kind === 'refused') {
      this.playout.refused++;
      this.playout.refusedMs += ms;
    } else this.playout.starved++;
    this.dirty = true;
  }

  /** Count a pipeline event (see VoiceMetrics.pipeline). */
  note(kind: string): void {
    this.counters[kind] = (this.counters[kind] ?? 0) + 1;
    this.dirty = true;
  }
  private readonly now: () => number;
  private readonly maxSamples: number;

  constructor(private readonly o: VoiceMeterOptions | (() => number) = {}) {
    const opts = typeof o === 'function' ? { now: o } : o;
    this.now = opts.now ?? Date.now;
    this.maxSamples = opts.maxSamples ?? 200;
    this.opts = opts;
  }

  private readonly opts: VoiceMeterOptions;

  /** The model's time to first token / the voice's time to first audio for the reply being produced. */
  stage(kind: 'llm' | 'tts', ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    const p = this.pending;
    if (!p) {
      // Reported after the voice started (the voice's metrics come at the end): belongs to the last reply.
      const last = this.lastSample;
      if (last && kind === 'tts' && last.ttsMs === null) last.ttsMs = Math.round(ms);
      if (last && kind === 'llm' && last.llmMs === null) last.llmMs = Math.round(ms);
      this.dirty = true;
      return;
    }
    if (kind === 'llm' && p.llmMs === null) p.llmMs = Math.round(ms);
    if (kind === 'tts' && p.ttsMs === null) p.ttsMs = Math.round(ms);
  }

  humanSpeechStart(identity: string): void {
    this.speaking.add(identity);
    if (this.agentSpeakingSince !== null) {
      this.interruptedAfter.push(this.now() - this.agentSpeakingSince);
      telemetry().count('replies_total', { outcome: 'interrupted' });
      this.dirty = true;
    }
  }

  humanSpeechEnd(identity: string): void {
    this.speaking.delete(identity);
    this.lastSpeechEnd.set(identity, this.now());
    if (this.pending?.awaiting === identity) {
      this.pending.speechEndAt = this.now();
      this.pending.awaiting = null;
    }
  }

  /**
   * The AI decided to answer. `to` = the participant it answers (their last speech end is the start of the
   * wait); omit for chat replies and unprompted remarks (only talking-over is tracked then).
   */
  replyRequested(trigger: string, to?: string): void {
    if (this.pending && this.agentSpeakingSince === null) {
      this.abandoned++;
      telemetry().count('replies_total', { outcome: 'abandoned' });
      this.dirty = true;
    }
    // Still talking by voice activity: the end of THIS utterance is what the reply answers (it comes next).
    if (to && this.speaking.has(to)) {
      this.pending = { trigger, requestedAt: this.now(), speechEndAt: null, awaiting: to, to, llmMs: null, ttsMs: null };
      return;
    }
    const end = to ? this.lastSpeechEnd.get(to) ?? null : null;
    // A speech end long before the request is not what this reply answers.
    this.pending = { trigger, requestedAt: this.now(), speechEndAt: end !== null && this.now() - end < 60_000 ? end : null, awaiting: null, to: to ?? null, llmMs: null, ttsMs: null };
  }

  /** The AI's audio started. */
  agentSpeaking(): void {
    const t = this.now();
    if (this.agentSpeakingSince !== null) return;
    this.agentSpeakingSince = t;
    if (this.speaking.size) this.talkedOver++;
    const p = this.pending;
    this.pending = null;
    if (p && p.speechEndAt !== null) {
      // Decided before voice activity confirmed the end: deciding took no extra time.
      const decideMs = Math.max(0, p.requestedAt - p.speechEndAt);
      const heard = p.to ? this.lastTranscript.get(p.to) : undefined;
      const sttMs = heard === undefined ? null : Math.max(0, heard - p.speechEndAt);
      const sample: VoiceSample = { totalMs: t - p.speechEndAt, decideMs, speakMs: t - Math.max(p.requestedAt, p.speechEndAt), llmMs: p.llmMs, ttsMs: p.ttsMs, sttMs, trigger: p.trigger, at: t };
      this.samples.push(sample);
      this.lastSample = sample;
      // Telemetry: the same numbers, as timings without content (live voice vs the text model + voice pipeline).
      telemetry().observe('first_audio_seconds', sample.totalMs / 1000, { path: p.ttsMs != null ? 'pipeline' : 'live' });
      if (sttMs != null) telemetry().observe('stt_final_seconds', sttMs / 1000);
      telemetry().count('replies_total', { outcome: 'spoken' });
      if (this.samples.length > this.maxSamples) this.samples.shift();
      const limit = this.opts.slowMs?.() ?? null;
      if (limit && sample.totalMs > limit) {
        this.slowCount++;
        try {
          this.opts.onSlow?.(sample);
        } catch {
          /* never break the voice on a report */
        }
      }
    }
    this.dirty = true;
  }

  /** The AI's audio stopped (finished or interrupted). */
  agentStopped(): void {
    if (this.agentSpeakingSince === null) return;
    this.agentSpeakingMs += this.now() - this.agentSpeakingSince;
    this.agentSpeakingSince = null;
    this.dirty = true;
  }

  /** A requested reply was cancelled before any audio. */
  replyCancelled(): void {
    if (this.pending && this.agentSpeakingSince === null) {
      this.abandoned++;
      telemetry().count('replies_total', { outcome: 'abandoned' });
      this.pending = null;
      this.dirty = true;
    }
  }

  /** True once after something changed (to save only then). */
  takeDirty(): boolean {
    const d = this.dirty;
    this.dirty = false;
    return d;
  }

  summary(): VoiceMetrics {
    const total = this.samples.map((s) => s.totalMs);
    return {
      replies: this.samples.length,
      p50Ms: pct(total, 50),
      p90Ms: pct(total, 90),
      p95Ms: pct(total, 95),
      p99Ms: pct(total, 99),
      maxMs: total.length ? Math.max(...total) : null,
      decideP50Ms: pct(this.samples.map((s) => s.decideMs), 50),
      speakP50Ms: pct(this.samples.map((s) => s.speakMs), 50),
      llmP50Ms: pct(this.samples.filter((s) => s.llmMs !== null).map((s) => s.llmMs!), 50),
      ttsP50Ms: pct(this.samples.filter((s) => s.ttsMs !== null).map((s) => s.ttsMs!), 50),
      sttP50Ms: pct(this.samples.filter((s) => s.sttMs != null).map((s) => s.sttMs!), 50),
      playout: { ...this.playout },
      slow: this.slowCount,
      pipeline: { ...this.counters },
      interrupted: this.interruptedAfter.length,
      interruptedAfterP50Ms: pct(this.interruptedAfter, 50),
      talkedOver: this.talkedOver,
      abandoned: this.abandoned,
      agentSpeakingMs: this.agentSpeakingMs + (this.agentSpeakingSince !== null ? this.now() - this.agentSpeakingSince : 0),
      samples: this.samples.slice(-50),
      updatedAt: new Date(this.now()).toISOString(),
    };
  }
}
