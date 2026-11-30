import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { decodeAudio, encodeFrame, encodeJson, encodeSpeak, FrameReader, FrameType, type AudioChunk, type BotEvent, type JoinConfig } from './protocol.js';

/** The native Zoom program as the session sees it (a fake in tests). */
export interface NativeBot {
  onEvent(cb: (e: BotEvent) => void): void;
  onAudio(cb: (a: AudioChunk) => void): void;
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
      if (f.type === FrameType.AUDIO) {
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

  const send = (buf: Buffer) => {
    // Voice is real-time: if the pipe is backed up, drop rather than build latency.
    if (writable && !toNative.writableNeedDrain) toNative.write(buf);
  };
  toNative.write(encodeJson(FrameType.CONFIG, config));

  return {
    onEvent: (cb) => events.push(cb),
    onAudio: (cb) => audio.push(cb),
    exited,
    speak: (pcm, sampleRate) => send(encodeSpeak(sampleRate, pcm)),
    chat: (text) => {
      if (writable) toNative.write(encodeJson(FrameType.CHAT, { text: text.slice(0, 4000) }));
    },
    leave: () => {
      if (writable) toNative.write(encodeFrame(FrameType.LEAVE));
    },
    kill: () => child.kill('SIGKILL'),
  };
}
