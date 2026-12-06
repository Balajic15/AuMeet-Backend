import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { decodeAudio, decodeVideo, encodeFrame, encodeJson, encodeSpeak, FrameReader, FrameType, type AudioChunk, type BotEvent, type ControlCommand, type JoinConfig, type VideoChunk, type WatchCommand } from './protocol.js';

/** About one second of Maaya's voice (32 kHz, 16-bit): more than that queued for the Zoom program means it is stuck. */
const SPEAK_BACKLOG_MAX = 64_000;

/** The native Zoom program as the session sees it (a fake in tests). */
export interface NativeBot {
  onEvent(cb: (e: BotEvent) => void): void;
  onAudio(cb: (a: AudioChunk) => void): void;
  /** Camera / screen frames asked for with watch(). */
  onVideo(cb: (v: VideoChunk) => void): void;
  /** A host control; the result comes as a `control` event with the same id. */
  control(cmd: ControlCommand): void;
  /** Start/stop receiving someone's camera or shared screen. */
  watch(cmd: WatchCommand): void;
  /** Exit code (null when killed by a signal). */
  readonly exited: Promise<number | null>;
  speak(pcm: Int16Array, sampleRate: number): void;
  chat(text: string): void;
  leave(): void;
  kill(): void;
}

/**
 * Start zoom-bot/native: frames on fd 3 (from it) and fd 4 (to it); its stdout/stderr (SDK logs) go to ours.
 * The join config is the first frame it reads.
 */
export function spawnNative(bin: string, config: JoinConfig, env: NodeJS.ProcessEnv = process.env): NativeBot {
  const child = spawn(bin, [], { stdio: ['ignore', 'inherit', 'inherit', 'pipe', 'pipe'], env });
  const fromNative = child.stdio[3] as Readable;
  const toNative = child.stdio[4] as Writable;
  const events: Array<(e: BotEvent) => void> = [];
  const audio: Array<(a: AudioChunk) => void> = [];
  const video: Array<(v: VideoChunk) => void> = [];
  const reader = new FrameReader();
  let writable = true;

  const exited = new Promise<number | null>((resolve) => {
    child.on('exit', (code) => resolve(code));
    child.on('error', (err) => {
      for (const cb of events) cb({ event: 'log', level: 'error', msg: `could not start the Zoom program: ${err.message}` });
      resolve(127);
    });
  });
  toNative.on('error', () => (writable = false));
  toNative.on('close', () => (writable = false));

  fromNative.on('data', (chunk: Buffer) => {
    let frames;
    try {
      frames = reader.push(chunk);
    } catch (err) {
      for (const cb of events) cb({ event: 'log', level: 'error', msg: String(err) });
      child.kill('SIGKILL');
      return;
    }
    for (const f of frames) {
      if (f.type === FrameType.VIDEO) {
        let v: VideoChunk;
        try {
          v = decodeVideo(f.payload);
        } catch {
          continue; // one bad picture is skipped, the stream goes on
        }
        for (const cb of video) cb(v);
      } else if (f.type === FrameType.AUDIO) {
        const a = decodeAudio(f.payload);
        for (const cb of audio) cb(a);
      } else if (f.type === FrameType.EVENT) {
        let e: BotEvent;
        try {
          e = JSON.parse(f.payload.toString('utf8')) as BotEvent;
        } catch {
          continue;
        }
        for (const cb of events) cb(e);
      }
    }
  });

  // Voice frames are never dropped for ordinary pipe backpressure: the stream's 16 KB mark is a quarter second of
  // voice, and dropping there cut words in half. The pacer (room/zoom.ts) only sends what is due plus a small lead,
  // so the pipe stays short; only if the Zoom program stops reading (more than SPEAK_BACKLOG_MAX queued) is voice
  // dropped instead of piling up – and that is reported once per episode.
  let dropping = false;
  const speak = (buf: Buffer) => {
    if (!writable) return;
    if (toNative.writableLength > SPEAK_BACKLOG_MAX) {
      if (!dropping) for (const cb of events) cb({ event: 'log', level: 'warn', msg: `the Zoom program is not taking Maaya's voice (${toNative.writableLength} bytes queued): dropping it` });
      dropping = true;
      return;
    }
    dropping = false;
    toNative.write(buf);
  };
  toNative.write(encodeJson(FrameType.CONFIG, config));

  return {
    onEvent: (cb) => events.push(cb),
    onAudio: (cb) => audio.push(cb),
    onVideo: (cb) => video.push(cb),
    control: (cmd) => {
      if (writable) toNative.write(encodeJson(FrameType.CONTROL, cmd));
    },
    watch: (cmd) => {
      if (writable) toNative.write(encodeJson(FrameType.WATCH, cmd));
    },
    exited,
    speak: (pcm, sampleRate) => speak(encodeSpeak(sampleRate, pcm)),
    chat: (text) => {
      if (writable) toNative.write(encodeJson(FrameType.CHAT, { text: text.slice(0, 4000) }));
    },
    leave: () => {
      if (writable) toNative.write(encodeFrame(FrameType.LEAVE));
    },
    kill: () => child.kill('SIGKILL'),
  };
}
