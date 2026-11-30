import { log, voice } from '@livekit/agents';
import { AudioFrame, AudioResampler } from '@livekit/rtc-node';
import { SAMPLE_RATE } from '../listener.js';
import type { Insights } from '../intel/schema.js';
import type { LiveState } from '../zoom/api.js';
import type { NativeBot } from '../zoom/native.js';
import type { AudioChunk } from '../zoom/protocol.js';
import type { AudioIn, MeetingInfo, MeetingRoom, Person, RoomHandlers, VideoKind } from './types.js';

/*
 * Maaya in a Zoom call. The Zoom Meeting SDK program (zoom-bot/native) is the call: it hands over each person's
 * audio (Zoom's per-user raw audio) and plays Maaya's voice through its virtual microphone. No LiveKit.
 *
 *  - People are Zoom participants (identity zoom:<id>), never AuMeet accounts – so Jira approvals go through the
 *    AuMeet panel (server: authorizeApproval).
 *  - Transcription is on for everyone in the call: Zoom shows its recording notice, and the host allowed it.
 *  - Screens and cameras are not looked at (yet).
 *  - Live notes reach AuMeet through the database (the dashboard reads them); there are no in-call panels.
 *  - Chat: Zoom's meeting chat, both ways.
 */

/** Maaya's voice into Zoom: 32 kHz mono, in 20 ms frames paced in real time. */
export const ZOOM_SPEAK_RATE = 32_000;
const FRAME_MS = 20;
const FRAME_SAMPLES = (ZOOM_SPEAK_RATE * FRAME_MS) / 1000;

/** One person's audio: frames from Zoom, resampled to the listener's rate, as a stream that can be reopened. */
class AudioFeed {
  private controller: ReadableStreamDefaultController<AudioFrame> | null = null;
  private resampler: AudioResampler | null = null;
  private rate = 0;

  push(c: AudioChunk): void {
    if (!this.controller) return; // nobody listening (opted out, not opened yet)
    const mono = c.channels === 1 ? c.pcm : downmix(c.pcm, c.channels);
    const frame = new AudioFrame(mono, c.sampleRate, 1, mono.length);
    if (c.sampleRate === SAMPLE_RATE) return this.enqueue(frame);
    if (!this.resampler || this.rate !== c.sampleRate) {
      this.resampler = new AudioResampler(c.sampleRate, SAMPLE_RATE, 1);
      this.rate = c.sampleRate;
    }
    for (const f of this.resampler.push(frame)) this.enqueue(f);
  }

  private enqueue(f: AudioFrame): void {
    try {
      this.controller?.enqueue(f);
    } catch {
      this.controller = null; // the reader cancelled
    }
  }

  /** A fresh stream (the listener reopens it after a failure); the previous one ends. */
  open = (): AudioIn => {
    this.end();
    return new ReadableStream<AudioFrame>({
      start: (c) => {
        this.controller = c;
      },
      cancel: () => {
        this.controller = null;
      },
    });
  };

  end(): void {
    try {
      this.controller?.close();
    } catch {
      /* already closed */
    }
    this.controller = null;
  }
}

export function downmix(pcm: Int16Array, channels: number): Int16Array {
  const out = new Int16Array(Math.floor(pcm.length / channels));
  for (let i = 0; i < out.length; i++) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch++) sum += pcm[i * channels + ch]!;
    out[i] = Math.round(sum / channels);
  }
  return out;
}

interface Segment {
  chunks: Int16Array[];
  flushed: boolean;
  interrupted: boolean;
  started: boolean;
  playedMs: number;
}

/**
 * The voice session's audio output, played into Zoom. Frames are queued and sent every 20 ms (real time), so an
 * interruption (clearBuffer) stops Maaya at once and the session learns exactly how much was heard – that is what
 * the transcript keeps of an interrupted reply.
 */
export class ZoomAudioOutput extends voice.AudioOutput {
  private readonly segments: Segment[] = [];
  private resampler: AudioResampler | null = null;
  private inRate = 0;
  private carry = new Int16Array(0);
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly speak: (pcm: Int16Array, sampleRate: number) => void,
    private readonly now: () => number = Date.now,
  ) {
    super(ZOOM_SPEAK_RATE, undefined, { pause: false });
    this.timer = setInterval(() => this.tick(), FRAME_MS);
    this.timer.unref?.();
  }

  private current(): Segment {
    const last = this.segments[this.segments.length - 1];
    if (last && !last.flushed) return last;
    const s: Segment = { chunks: [], flushed: false, interrupted: false, started: false, playedMs: 0 };
    this.segments.push(s);
    return s;
  }

  override async captureFrame(frame: AudioFrame): Promise<void> {
    await super.captureFrame(frame);
    const seg = this.current();
    if (seg.interrupted) return;
    let frames = [frame];
    if (frame.sampleRate !== ZOOM_SPEAK_RATE) {
      if (!this.resampler || this.inRate !== frame.sampleRate) {
        this.resampler = new AudioResampler(frame.sampleRate, ZOOM_SPEAK_RATE, 1);
        this.inRate = frame.sampleRate;
      }
      frames = this.resampler.push(frame);
    }
    for (const f of frames) this.append(seg, f.channels === 1 ? f.data : downmix(f.data, f.channels));
  }

  /** Cut into 20 ms chunks; a remainder waits for the next frame (or is padded at flush). */
  private append(seg: Segment, pcm: Int16Array): void {
    let buf = pcm;
    if (this.carry.length) {
      buf = new Int16Array(this.carry.length + pcm.length);
      buf.set(this.carry);
      buf.set(pcm, this.carry.length);
    }
    let i = 0;
    for (; i + FRAME_SAMPLES <= buf.length; i += FRAME_SAMPLES) seg.chunks.push(buf.slice(i, i + FRAME_SAMPLES));
    this.carry = buf.slice(i);
  }

  override flush(): void {
    super.flush();
    const seg = this.segments[this.segments.length - 1];
    if (!seg || seg.flushed) return;
    if (this.carry.length && !seg.interrupted) {
      const last = new Int16Array(FRAME_SAMPLES);
      last.set(this.carry);
      seg.chunks.push(last);
    }
    this.carry = new Int16Array(0);
    seg.flushed = true;
    // Nothing left to play (empty, or already interrupted): finished now.
    if (!seg.chunks.length) this.finish(seg);
  }

  override clearBuffer(): void {
    this.carry = new Int16Array(0);
    for (const seg of [...this.segments]) {
      seg.chunks = [];
      seg.interrupted = true;
      if (seg.flushed) this.finish(seg);
    }
  }

  private finish(seg: Segment): void {
    const i = this.segments.indexOf(seg);
    if (i < 0) return;
    this.segments.splice(i, 1);
    this.onPlaybackFinished({ playbackPosition: seg.playedMs / 1000, interrupted: seg.interrupted });
  }

  /** Every 20 ms: the next chunk of the oldest segment into Zoom. */
  tick(): void {
    const seg = this.segments[0];
    if (!seg) return;
    const chunk = seg.chunks.shift();
    if (chunk) {
      if (!seg.started) {
        seg.started = true;
        this.onPlaybackStarted(this.now());
      }
      this.speak(chunk, ZOOM_SPEAK_RATE);
      seg.playedMs += FRAME_MS;
      return;
    }
    if (seg.flushed) this.finish(seg);
  }

  close(): void {
    clearInterval(this.timer);
  }
}

export interface ZoomRoomDeps {
  info: MeetingInfo;
  sessionId: string;
  native: NativeBot;
}

export class ZoomRoom implements MeetingRoom {
  readonly kind = 'zoom' as const;
  readonly info: MeetingInfo;
  readonly sessionId: string;
  readonly agentIdentity = 'maaya';
  private readonly native: NativeBot;
  private readonly members = new Map<number, Person>();
  private readonly feeds = new Map<number, AudioFeed>();
  private h: RoomHandlers | null = null;
  private output: ZoomAudioOutput | null = null;
  private readonly shutdownCallbacks: Array<() => Promise<void> | void> = [];
  private shuttingDown: Promise<void> | null = null;
  private lastIssuesAt = 0;
  private lastSettings = '';
  private readonly logger = log();

  constructor(d: ZoomRoomDeps) {
    this.info = d.info;
    this.sessionId = d.sessionId;
    this.native = d.native;
  }

  static identity(zoomUserId: number): string {
    return `zoom:${zoomUserId}`;
  }

  private personOf(id: number, name: string): Person {
    return { identity: ZoomRoom.identity(id), name: name || 'Zoom participant', userId: null, transcribe: true, shared: false, screenAi: false, cameraAi: false };
  }

  people(): Person[] {
    return [...this.members.values()];
  }

  person(identity: string): Person | undefined {
    return this.people().find((p) => p.identity === identity);
  }

  private idOf(identity: string): number | null {
    const m = /^zoom:(\d+)$/.exec(identity);
    return m ? Number(m[1]) : null;
  }

  async connect(h: RoomHandlers): Promise<void> {
    this.h = h;
    this.native.onAudio((c) => {
      let feed = this.feeds.get(c.userId);
      if (!feed) {
        // Audio before the join event: the person is known from now on.
        if (!this.members.has(c.userId)) this.addPerson(c.userId, '');
        feed = new AudioFeed();
        this.feeds.set(c.userId, feed);
        h.audio(this.members.get(c.userId)!, feed.open);
      }
      feed.push(c);
    });
    this.native.onEvent((e) => {
      if (e.event === 'user_join') this.addPerson(e.id, e.name);
      else if (e.event === 'user_name') {
        const p = this.members.get(e.id);
        if (p && e.name) p.name = e.name;
      } else if (e.event === 'user_left') {
        const p = this.members.get(e.id);
        if (!p) return;
        this.members.delete(e.id);
        this.feeds.get(e.id)?.end();
        this.feeds.delete(e.id);
        h.audioEnded(p.identity);
        h.leave(p);
      } else if (e.event === 'chat') {
        const p = this.members.get(e.from) ?? this.addPerson(e.from, e.name);
        h.chat(p, e.text);
      }
    });
  }

  private addPerson(id: number, name: string): Person {
    const existing = this.members.get(id);
    if (existing) {
      if (name) existing.name = name;
      return existing;
    }
    const p = this.personOf(id, name);
    this.members.set(id, p);
    this.h?.join(p);
    return p;
  }

  async startSession(session: voice.AgentSession, agent: voice.Agent): Promise<void> {
    this.output = new ZoomAudioOutput((pcm, rate) => this.native.speak(pcm, rate));
    session.output.audio = this.output;
    await session.start({ agent });
    this.h?.settings(JSON.stringify({ aiProactive: this.info.proactive }));
  }

  /** What the server said on the last heartbeat: the host's settings, and Jira drafts changed in the panel. */
  applyLive(live: LiveState): void {
    if (live.settings) {
      const raw = JSON.stringify(live.settings);
      if (raw !== this.lastSettings) {
        this.lastSettings = raw;
        this.h?.settings(raw);
      }
    }
    if (live.issuesAt > this.lastIssuesAt) {
      if (this.lastIssuesAt) this.h?.issueChanged();
      this.lastIssuesAt = live.issuesAt;
    }
  }

  relisten(identity: string): void {
    const id = this.idOf(identity);
    const p = id === null ? undefined : this.members.get(id);
    if (!p || !this.h) return;
    let feed = this.feeds.get(id!);
    if (!feed) {
      feed = new AudioFeed();
      this.feeds.set(id!, feed);
    }
    this.h.audio(p, feed.open);
  }

  wantVideo(_identity: string, _kind: VideoKind, _want: boolean): void {
    /* Zoom video is not looked at yet */
  }

  setName(_name: string): void {
    /* The name in Zoom is set when joining (the AI's name from its settings). */
  }

  async sendInsights(_insights: Insights, _to?: string[]): Promise<void> {
    /* Live notes reach AuMeet through the database (InsightsStore); nothing to send into Zoom. */
  }

  async sendChat(text: string): Promise<void> {
    this.native.chat(text);
  }

  sendCaption(): void {
    /* Zoom shows its own captions. */
  }

  notifyStatus(state: 'error' | 'ok', reason: string): void {
    if (state === 'error') this.logger.warn({ reason, meeting: this.info.meetingCode }, 'Maaya could not answer');
  }

  setVision(_state: string): void {
    /* nothing is looked at in Zoom yet */
  }

  onShutdown(cb: () => Promise<void> | void): void {
    this.shutdownCallbacks.push(cb);
  }

  /** The meeting is over for Maaya: leave the Zoom call (the session ends when the program exits). */
  shutdown(reason: string): void {
    this.logger.info({ reason, meeting: this.info.meetingCode }, 'leaving the Zoom call');
    this.native.leave();
  }

  /** After the call: let the meeting finish its work (last words, final notes, transcript complete). Once. */
  finish(): Promise<void> {
    this.shuttingDown ??= (async () => {
      for (const f of this.feeds.values()) f.end();
      for (const cb of this.shutdownCallbacks) {
        try {
          await cb();
        } catch (err) {
          this.logger.warn({ err }, 'shutdown step failed');
        }
      }
      this.output?.close();
    })();
    return this.shuttingDown;
  }
}
