import { log, stt, VADEventType, type VAD } from '@livekit/agents';
import { AudioStream, type AudioFrame, type RemoteParticipant, type RemoteTrack } from '@livekit/rtc-node';

/** Something went wrong in a participant's audio pipeline (for diagnostics – never silent). */
export interface ListenerIssue {
  kind: 'stt_failed' | 'stt_stalled' | 'stt_restarted' | 'stt_gave_up' | 'audio_ended' | 'audio_restarted' | 'vad_failed' | 'duplicate_dropped' | 'interim_kept';
  detail?: string;
  attempt?: number;
}

export interface ListenerEvents {
  /** Voice activity started (debounced by the VAD's min speech duration) – used for barge-in. */
  onSpeechStart(): void;
  /** Voice activity ended (after the VAD's min silence duration). */
  onSpeechEnd(): void;
  /** A complete utterance from this participant, with how long they were actually talking (VAD). */
  /** `spokenAt`: when the words were actually spoken (ms epoch) – earlier than now when they arrive late. */
  onUtterance(text: string, language: string, speakerId: string | null, speechMs: number, spokenAt?: number, audio?: { pcm: Int16Array; sampleRate: number }): void;
  /** Words so far in the current utterance (for live captions); finals are included. */
  onPartial?(text: string): void;
  /** Pipeline problems and recoveries (logged and counted by the agent). */
  onIssue?(issue: ListenerIssue): void;
}

/** Logging must never be the thing that stops recovery (e.g. no logger in a test or a shutdown race). */
const say = (level: 'warn' | 'error', data: Record<string, unknown>, msg: string): void => {
  try {
    log()[level](data, msg);
  } catch {
    /* no logger */
  }
};

const norm = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * The part of `next` that is not already in `kept`: the longest end of `kept` that `next` starts with is removed
 * ("I will test" + "I will test it myself on Thursday" → "it myself on Thursday"). "" when `next` adds nothing.
 */
export function afterOverlap(kept: string, next: string): string {
  const k = norm(kept).split(' ').filter(Boolean);
  const raw = next.trim().split(/\s+/);
  const n = raw.map((w) => norm(w));
  if (n.join(' ') && k.join(' ').endsWith(n.join(' '))) return '';
  for (let len = Math.min(k.length, n.length); len > 0; len--) {
    if (k.slice(k.length - len).join(' ') === n.slice(0, len).join(' ')) return raw.slice(len).join(' ');
  }
  return next.trim();
}

/** If the STT never sends END_OF_SPEECH, flush buffered finals after this much silence. */
const FLUSH_AFTER_MS = 1500;
/** Words heard only as an interim transcript (never finalised) are kept after this long without a final. */
const INTERIM_KEEP_MS = 3000;
/**
 * Someone is speaking (voice activity) but the speech-to-text service has sent nothing for this long: the
 * connection is treated as dead (a half-open socket can take many seconds to report itself) and reopened at once.
 */
const STALL_MS = 3000;
const SAMPLE_RATE = 16_000;
/** Audio kept since the last final transcript, replayed into a reconnected speech-to-text stream. */
const REPLAY_MAX_MS = 10_000;
/** Reconnect backoff (ms) and how many attempts in a row before giving up (reported, never silent). */
const BACKOFF = [250, 500, 1000, 2000, 4000, 8000];
const MAX_ATTEMPTS = 12;

/**
 * Listens to one participant's microphone: its own speech-to-text stream (so every line is attributed to the right
 * person) plus its own voice-activity detector (so anyone can interrupt the AI the moment they start talking).
 *
 * Supervised: when the speech-to-text connection fails or ends mid-meeting it is reopened with backoff, and the
 * audio since the last final transcript is replayed into the new stream, so a dropped connection does not lose
 * what was being said. A dead audio stream is reopened too. Duplicate finals (same start time and text) are
 * dropped. Every problem is reported through onIssue.
 */
export class ParticipantListener {
  private audio: AudioStream;
  private sttStream: stt.SpeechStream;
  private readonly vadStream: ReturnType<VAD['stream']>;
  private closed = false;
  /** Meeting end: no new audio, the service is finishing what it already heard (finish()). */
  private finishing = false;
  private readerEnded: (() => void) | null = null;

  private buffer: string[] = [];
  private bufferLang = '';
  /** Diarized speaker of the buffered text (shared devices only). */
  private bufferSpeaker: string | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  /** Voiced time since the last utterance, for speaking-time analytics. */
  private voicedMs = 0;
  private speechStartedAt: number | null = null;

  /** Frames since the last final transcript (bounded), for replay after a reconnect. */
  private replay: Array<{ f: AudioFrame; at: number }> = [];
  /** Wall-clock time of the first audio frame each stream received (to place its words in time). */
  private readonly streamStart = new WeakMap<stt.SpeechStream, number>();
  private lastSttEventAt = Date.now();
  private lastRestartAt = 0;
  private restarting = false;
  /** When the words now in the buffer were spoken. */
  private bufferSpokenAt: number | null = null;
  /** First voice activity since the last final transcript: a replay starts just before it (not with silence). */
  private speechSinceFinalAt: number | null = null;
  /** Audio a fresh stream still has to work through (its replay): no stall is declared before that. */
  private graceUntil = 0;
  /** An interim arrived after the last final (words still waiting to be finalised). */
  private interimSinceFinal = false;
  private replayMs = 0;
  private sttAttempts = 0;
  private audioAttempts = 0;
  private readonly seenFinals: string[] = [];
  /** The latest interim words not yet covered by a final, and words already kept from an interim. */
  private interim = '';
  private interimTimer: NodeJS.Timeout | null = null;
  private keptInterim: { text: string; at: number } | null = null;

  constructor(
    readonly participant: RemoteParticipant,
    private readonly track: RemoteTrack,
    private readonly sttEngine: stt.STT,
    vad: VAD,
    private readonly events: ListenerEvents,
    /** Opens the participant's audio (tests pass their own). */
    private readonly openAudio: () => AudioStream = () => new AudioStream(track, { sampleRate: SAMPLE_RATE, numChannels: 1 }),
    /** Shared devices: hand each utterance's audio to the caller (to tell voices apart). */
    private readonly keepAudio = false,
  ) {
    this.audio = openAudio();
    this.sttStream = sttEngine.stream();
    this.vadStream = vad.stream();
    void this.pumpAudio();
    void this.readTranscripts(this.sttStream);
    void this.readVad();
  }

  /**
   * Meeting end: stop taking audio and let the speech-to-text service finish the words it already heard (up to
   * `timeoutMs`), then close. Unlike close(), the last sentence before the meeting ended is not cut off.
   */
  async finish(timeoutMs = 3000): Promise<void> {
    if (this.closed || this.finishing) return;
    this.finishing = true;
    const stream = this.sttStream;
    const ended = new Promise<void>((resolve) => (this.readerEnded = resolve));
    void this.audio.cancel().catch(() => {});
    try {
      stream.endInput();
    } catch {
      /* already ended */
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([ended, new Promise<void>((r) => (timer = setTimeout(r, timeoutMs)))]);
    clearTimeout(timer);
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.keepInterim();
    this.flush();
    this.events.onSpeechEnd();
    void this.audio.cancel().catch(() => {});
    this.sttStream.close();
    this.vadStream.close();
  }

  private issue(i: ListenerIssue): void {
    try {
      this.events.onIssue?.(i);
    } catch {
      /* diagnostics never break listening */
    }
  }

  /** The last 20 s of audio with arrival times (shared devices only), for each utterance's audio. */
  private history: Array<{ f: AudioFrame; at: number }> = [];

  private utteranceAudio(from: number): { pcm: Int16Array; sampleRate: number } | undefined {
    const frames = this.history.filter((h) => h.at >= from - 300);
    if (!frames.length) return undefined;
    const pcm = new Int16Array(frames.reduce((x, h) => x + h.f.data.length, 0));
    let o = 0;
    for (const { f } of frames) {
      pcm.set(f.data, o);
      o += f.data.length;
    }
    return { pcm, sampleRate: frames[0]!.f.sampleRate };
  }

  private remember(frame: AudioFrame): void {
    if (this.keepAudio) {
      this.history.push({ f: frame, at: Date.now() });
      while (this.history.length && Date.now() - this.history[0]!.at > 20_000) this.history.shift();
    }
    this.replay.push({ f: frame, at: Date.now() });
    this.replayMs += (frame.samplesPerChannel / frame.sampleRate) * 1000;
    while (this.replayMs > REPLAY_MAX_MS && this.replay.length > 1) {
      const { f } = this.replay.shift()!;
      this.replayMs -= (f.samplesPerChannel / f.sampleRate) * 1000;
    }
  }

  private async pumpAudio(): Promise<void> {
    const reader = this.audio.getReader();
    let ended = false;
    try {
      while (!this.closed && !this.finishing) {
        const { value, done } = await reader.read();
        if (done) {
          ended = true;
          break;
        }
        const frame = value as AudioFrame;
        this.remember(frame);
        const now = Date.now();
        if (!this.streamStart.has(this.sttStream)) this.streamStart.set(this.sttStream, now);
        try {
          this.sttStream.pushFrame(frame);
        } catch {
          /* the stream is being replaced; the frame is in the replay buffer */
        }
        // Speaking, but the service has gone quiet: don't wait for the socket to time out.
        if (this.speechStartedAt !== null && !this.restarting && now > this.graceUntil && now - Math.max(this.lastSttEventAt, this.speechStartedAt, this.lastRestartAt) > STALL_MS) {
          void this.restart(this.sttStream, null, 'stalled');
        }
        this.vadStream.pushFrame(frame);
        this.audioAttempts = 0;
      }
    } catch (err) {
      ended = true;
      if (!this.closed) say('warn', { err, who: this.participant.identity }, 'audio stream ended unexpectedly');
    } finally {
      reader.releaseLock();
    }
    // The track is still subscribed but its stream ended: reopen it (bounded), never stop listening silently.
    if (ended && !this.closed && !this.finishing) {
      this.issue({ kind: 'audio_ended', attempt: this.audioAttempts });
      if (this.audioAttempts >= MAX_ATTEMPTS) return;
      await new Promise((r) => setTimeout(r, BACKOFF[Math.min(this.audioAttempts, BACKOFF.length - 1)]));
      this.audioAttempts++;
      if (this.closed) return;
      this.audio = this.openAudio();
      this.issue({ kind: 'audio_restarted', attempt: this.audioAttempts });
      void this.pumpAudio();
    }
  }

  private async readTranscripts(stream: stt.SpeechStream): Promise<void> {
    let failure: unknown = null;
    try {
      for await (const ev of stream) {
        if (this.closed) break;
        if (stream !== this.sttStream) break; // replaced after a stall
        this.lastSttEventAt = Date.now();
        const alt = ev.alternatives?.[0];
        if (ev.type === stt.SpeechEventType.FINAL_TRANSCRIPT && alt?.text.trim()) {
          this.sttAttempts = 0;
          this.clearInterim();
          // Already kept from an interim transcript (the final came late, or the replay re-transcribed it): only the
          // words after what was kept count.
          let finalText = alt.text.trim();
          if (this.keptInterim && Date.now() - this.keptInterim.at < 15_000) {
            const rest = afterOverlap(this.keptInterim.text, finalText);
            this.keptInterim = null;
            if (!rest) {
              this.issue({ kind: 'duplicate_dropped', detail: finalText.slice(0, 60) });
              continue;
            }
            finalText = rest;
          }
          // A reconnect replays recent audio: the same words (same start time) must not count twice.
          const key = `${Math.round((alt.startTime ?? 0) * 10)}|${finalText}`;
          if (this.seenFinals.includes(key)) {
            this.issue({ kind: 'duplicate_dropped', detail: alt.text.trim().slice(0, 60) });
            continue;
          }
          this.seenFinals.push(key);
          if (this.seenFinals.length > 50) this.seenFinals.shift();
          // When these words were spoken: the stream's audio start + the word offset (a replay starts in the past).
          const t0 = this.streamStart.get(stream);
          const spoken = t0 !== undefined && (alt.startTime ?? 0) > 0 ? Math.min(Date.now(), t0 + alt.startTime * 1000) : null;
          this.replay = [];
          this.replayMs = 0;
          // Everything up to now is transcribed; speech still going on is new from about now.
          this.speechSinceFinalAt = this.speechStartedAt !== null ? Date.now() - 1000 : null;
          this.interimSinceFinal = false;
          // On a shared device a new voice starts a new utterance.
          const speaker = alt.speakerId ?? null;
          if (speaker !== null && this.buffer.length && speaker !== this.bufferSpeaker) this.flush();
          if (speaker !== null) this.bufferSpeaker = speaker;
          this.bufferSpokenAt ??= spoken ?? Date.now();
          this.buffer.push(finalText);
          if (alt.language) this.bufferLang = alt.language;
          this.armFlush();
          this.events.onPartial?.(this.buffer.join(' '));
        } else if (ev.type === stt.SpeechEventType.INTERIM_TRANSCRIPT && alt?.text.trim()) {
          this.interim = alt.text.trim();
          this.interimSinceFinal = true;
          if (this.interimTimer) clearTimeout(this.interimTimer);
          // No final for these words in a while (the service dropped it): keep them rather than lose them.
          this.interimTimer = setTimeout(() => {
            this.keepInterim();
            this.flush();
          }, INTERIM_KEEP_MS);
          this.events.onPartial?.([...this.buffer, alt.text.trim()].join(' '));
        } else if (ev.type === stt.SpeechEventType.END_OF_SPEECH) {
          this.flush();
        }
      }
    } catch (err) {
      failure = err;
    }
    if (this.finishing) {
      this.readerEnded?.();
      return;
    }
    await this.restart(stream, failure, 'failed');
  }

  /**
   * Replace a failed or stalled speech-to-text stream: keep what was heard, open a new stream, replay the audio since
   * the last final transcript into it. A failed stream waits with backoff (repeated failures); a stall restarts at
   * once (the first time) because someone is talking right now.
   */
  private async restart(stream: stt.SpeechStream, failure: unknown, why: 'failed' | 'stalled'): Promise<void> {
    if (this.closed || this.finishing || stream !== this.sttStream || this.restarting) return;
    this.restarting = true;
    try {
      if (why === 'failed') {
        // Words only heard as an interim become part of the utterance (the replay would not bring them back).
        this.keepInterim();
      } else {
        // Stalled: the replay re-transcribes those words properly.
        this.clearInterim();
      }
      this.flush();
      this.issue({ kind: why === 'failed' ? 'stt_failed' : 'stt_stalled', detail: failure ? String((failure as Error).message ?? failure).slice(0, 200) : why === 'failed' ? 'stream ended' : `no transcript for ${STALL_MS} ms while speaking`, attempt: this.sttAttempts });
      if (failure) say('error', { err: failure, who: this.participant.identity }, 'speech-to-text failed – reconnecting');
      if (this.sttAttempts >= MAX_ATTEMPTS) {
        this.issue({ kind: 'stt_gave_up', attempt: this.sttAttempts });
        say('error', { who: this.participant.identity, attempts: this.sttAttempts }, 'speech-to-text could not be restored');
        return;
      }
      const wait = why === 'stalled' && this.sttAttempts === 0 ? 0 : BACKOFF[Math.min(this.sttAttempts, BACKOFF.length - 1)]!;
      if (wait) await new Promise((r) => setTimeout(r, wait));
      this.sttAttempts++;
      if (this.closed) return;
      // Replay only from just before the speech that has no final yet (silence and earlier turns are not resent –
      // the service works through replayed audio at about real-time speed).
      const from = (this.speechSinceFinalAt ?? Date.now() - 2000) - 400;
      const replay = this.replay.filter((r) => r.at >= from);
      const replayMs = replay.reduce((x, { f }) => x + (f.samplesPerChannel / f.sampleRate) * 1000, 0);
      const next = this.sttEngine.stream();
      this.streamStart.set(next, replay[0]?.at ?? Date.now());
      for (const { f } of replay) next.pushFrame(f);
      this.graceUntil = Date.now() + replayMs + 1500;
      this.sttStream = next; // before closing the old one, so its reader stops quietly
      this.lastRestartAt = Date.now();
      this.lastSttEventAt = Date.now();
      try {
        stream.close();
      } catch {
        /* already closed */
      }
      this.issue({ kind: 'stt_restarted', attempt: this.sttAttempts, detail: `${why}; replayed ${Math.round(replayMs)} ms` });
      void this.readTranscripts(next);
    } finally {
      this.restarting = false;
    }
  }

  private async readVad(): Promise<void> {
    try {
      for await (const ev of this.vadStream) {
        if (this.closed) break;
        if (ev.type === VADEventType.START_OF_SPEECH) {
          this.speechStartedAt = Date.now();
          this.speechSinceFinalAt ??= this.speechStartedAt;
          this.events.onSpeechStart();
        } else if (ev.type === VADEventType.END_OF_SPEECH) {
          // Speech ended and nothing is waiting for a final: there is no untranscribed audio to replay.
          if (!this.interimSinceFinal) this.speechSinceFinalAt = null;
          if (this.speechStartedAt !== null) this.voicedMs += Date.now() - this.speechStartedAt;
          this.speechStartedAt = null;
          this.events.onSpeechEnd();
        }
      }
    } catch (err) {
      if (!this.closed) {
        say('warn', { err }, 'VAD failed');
        this.issue({ kind: 'vad_failed', detail: String((err as Error)?.message ?? err).slice(0, 200) });
        // Without voice activity, nobody may be marked as "still talking" (a reply would wait for them forever).
        this.events.onSpeechEnd();
      }
    }
  }

  private clearInterim(): void {
    if (this.interimTimer) clearTimeout(this.interimTimer);
    this.interimTimer = null;
    this.interim = '';
  }

  /**
   * Interim words that never got a final become part of the utterance (reported, so it is visible). The audio
   * stays in the replay buffer: a new stream re-transcribes it and only the words after the kept ones are added.
   */
  private keepInterim(): void {
    const text = this.interim;
    this.clearInterim();
    if (!text) return;
    this.bufferSpokenAt ??= this.speechStartedAt ?? Date.now();
    this.buffer.push(text);
    this.keptInterim = { text, at: Date.now() };
    this.issue({ kind: 'interim_kept', detail: text.slice(0, 60) });
  }

  private armFlush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => this.flush(), FLUSH_AFTER_MS);
  }

  private flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    const text = this.buffer.join(' ').replace(/\s+/g, ' ').trim();
    const lang = this.bufferLang;
    const speaker = this.bufferSpeaker;
    const spokenAt = this.bufferSpokenAt ?? Date.now();
    this.bufferSpokenAt = null;
    this.buffer = [];
    this.bufferLang = '';
    this.bufferSpeaker = null;
    if (!text) return;
    const now = Date.now();
    const speechMs = this.voicedMs + (this.speechStartedAt !== null ? now - this.speechStartedAt : 0);
    this.voicedMs = 0;
    if (this.speechStartedAt !== null) this.speechStartedAt = now;
    this.events.onUtterance(text, lang, speaker, speechMs, spokenAt, this.keepAudio ? this.utteranceAudio(spokenAt) : undefined);
  }
}
