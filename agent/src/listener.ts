import { log, stt, VADEventType, type VAD } from '@livekit/agents';
import { AudioStream, type AudioFrame, type RemoteParticipant, type RemoteTrack } from '@livekit/rtc-node';

/** Something went wrong in a participant's audio pipeline (for diagnostics – never silent). */
export interface ListenerIssue {
  kind: 'stt_failed' | 'stt_restarted' | 'stt_gave_up' | 'audio_ended' | 'audio_restarted' | 'vad_failed' | 'duplicate_dropped' | 'interim_kept';
  detail?: string;
  attempt?: number;
}

export interface ListenerEvents {
  /** Voice activity started (debounced by the VAD's min speech duration) – used for barge-in. */
  onSpeechStart(): void;
  /** Voice activity ended (after the VAD's min silence duration). */
  onSpeechEnd(): void;
  /** A complete utterance from this participant, with how long they were actually talking (VAD). */
  onUtterance(text: string, language: string, speakerId: string | null, speechMs: number): void;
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

/** If the STT never sends END_OF_SPEECH, flush buffered finals after this much silence. */
const FLUSH_AFTER_MS = 1500;
/** Words heard only as an interim transcript (never finalised) are kept after this long without a final. */
const INTERIM_KEEP_MS = 3000;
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

  private buffer: string[] = [];
  private bufferLang = '';
  /** Diarized speaker of the buffered text (shared devices only). */
  private bufferSpeaker: string | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  /** Voiced time since the last utterance, for speaking-time analytics. */
  private voicedMs = 0;
  private speechStartedAt: number | null = null;

  /** Frames since the last final transcript (bounded), for replay after a reconnect. */
  private replay: AudioFrame[] = [];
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
  ) {
    this.audio = openAudio();
    this.sttStream = sttEngine.stream();
    this.vadStream = vad.stream();
    void this.pumpAudio();
    void this.readTranscripts(this.sttStream);
    void this.readVad();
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

  private remember(frame: AudioFrame): void {
    this.replay.push(frame);
    this.replayMs += (frame.samplesPerChannel / frame.sampleRate) * 1000;
    while (this.replayMs > REPLAY_MAX_MS && this.replay.length > 1) {
      const f = this.replay.shift()!;
      this.replayMs -= (f.samplesPerChannel / f.sampleRate) * 1000;
    }
  }

  private async pumpAudio(): Promise<void> {
    const reader = this.audio.getReader();
    let ended = false;
    try {
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) {
          ended = true;
          break;
        }
        const frame = value as AudioFrame;
        this.remember(frame);
        try {
          this.sttStream.pushFrame(frame);
        } catch {
          /* the stream is being replaced; the frame is in the replay buffer */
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
    if (ended && !this.closed) {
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
        const alt = ev.alternatives?.[0];
        if (ev.type === stt.SpeechEventType.FINAL_TRANSCRIPT && alt?.text.trim()) {
          this.sttAttempts = 0;
          this.clearInterim();
          // Already kept from an interim transcript (the final came late): not twice.
          if (this.keptInterim && Date.now() - this.keptInterim.at < 15_000 && norm(alt.text) === norm(this.keptInterim.text)) {
            this.keptInterim = null;
            this.issue({ kind: 'duplicate_dropped', detail: alt.text.trim().slice(0, 60) });
            continue;
          }
          // A reconnect replays recent audio: the same words (same start time) must not count twice.
          const key = `${Math.round((alt.startTime ?? 0) * 10)}|${alt.text.trim()}`;
          if (this.seenFinals.includes(key)) {
            this.issue({ kind: 'duplicate_dropped', detail: alt.text.trim().slice(0, 60) });
            continue;
          }
          this.seenFinals.push(key);
          if (this.seenFinals.length > 50) this.seenFinals.shift();
          this.replay = [];
          this.replayMs = 0;
          // On a shared device a new voice starts a new utterance.
          const speaker = alt.speakerId ?? null;
          if (speaker !== null && this.buffer.length && speaker !== this.bufferSpeaker) this.flush();
          if (speaker !== null) this.bufferSpeaker = speaker;
          this.buffer.push(alt.text.trim());
          if (alt.language) this.bufferLang = alt.language;
          this.armFlush();
          this.events.onPartial?.(this.buffer.join(' '));
        } else if (ev.type === stt.SpeechEventType.INTERIM_TRANSCRIPT && alt?.text.trim()) {
          this.interim = alt.text.trim();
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
    if (this.closed || stream !== this.sttStream) return;
    // The stream ended or failed while the participant is still here: keep what was heard (also words only heard
    // as an interim transcript), reconnect, replay.
    this.keepInterim();
    this.flush();
    this.issue({ kind: 'stt_failed', detail: failure ? String((failure as Error).message ?? failure).slice(0, 200) : 'stream ended', attempt: this.sttAttempts });
    if (failure) say('error', { err: failure, who: this.participant.identity }, 'speech-to-text failed – reconnecting');
    if (this.sttAttempts >= MAX_ATTEMPTS) {
      this.issue({ kind: 'stt_gave_up', attempt: this.sttAttempts });
      say('error', { who: this.participant.identity, attempts: this.sttAttempts }, 'speech-to-text could not be restored');
      return;
    }
    await new Promise((r) => setTimeout(r, BACKOFF[Math.min(this.sttAttempts, BACKOFF.length - 1)]));
    this.sttAttempts++;
    if (this.closed) return;
    try {
      stream.close();
    } catch {
      /* already closed */
    }
    const next = this.sttEngine.stream();
    for (const f of this.replay) next.pushFrame(f);
    this.sttStream = next;
    this.issue({ kind: 'stt_restarted', attempt: this.sttAttempts, detail: `replayed ${Math.round(this.replayMs)} ms` });
    void this.readTranscripts(next);
  }

  private async readVad(): Promise<void> {
    try {
      for await (const ev of this.vadStream) {
        if (this.closed) break;
        if (ev.type === VADEventType.START_OF_SPEECH) {
          this.speechStartedAt = Date.now();
          this.events.onSpeechStart();
        } else if (ev.type === VADEventType.END_OF_SPEECH) {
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

  /** Interim words that never got a final become part of the utterance (reported, so it is visible). */
  private keepInterim(): void {
    const text = this.interim;
    this.clearInterim();
    if (!text) return;
    this.buffer.push(text);
    this.keptInterim = { text, at: Date.now() };
    // The audio is accounted for: a reconnect must not replay it into a second copy.
    this.replay = [];
    this.replayMs = 0;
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
    this.buffer = [];
    this.bufferLang = '';
    this.bufferSpeaker = null;
    if (!text) return;
    const now = Date.now();
    const speechMs = this.voicedMs + (this.speechStartedAt !== null ? now - this.speechStartedAt : 0);
    this.voicedMs = 0;
    if (this.speechStartedAt !== null) this.speechStartedAt = now;
    this.events.onUtterance(text, lang, speaker, speechMs);
  }
}
