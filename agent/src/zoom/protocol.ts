/*
 * Frames between this process and the native Zoom program (zoom-bot/native), over two dedicated pipes – fd 3
 * (native → here) and fd 4 (here → native) – so nothing the SDK prints on stdout/stderr can corrupt them.
 *
 *   frame = [type: u8][length: u32 LE][payload]
 *
 *   native → bridge   EVENT  JSON (BotEvent)
 *                     AUDIO  [zoom user id: u32 LE][sample rate: u32 LE][channels: u16 LE][PCM s16le]
 *                     VIDEO  [zoom user id: u32 LE][kind: u8, 0 camera / 1 screen][width: u16 LE][height: u16 LE][I420]
 *   bridge → native   CONFIG JSON (JoinConfig) – sent once, first
 *                     SPEAK  [sample rate: u32 LE][PCM s16le mono] – Maaya's voice into the call
 *                     LEAVE  (empty)
 *                     CHAT   JSON { text } – a message from Maaya to everyone in the Zoom chat
 *                     CONTROL JSON ControlCommand – a host control (Zoom checks Maaya's role)
 *                     WATCH  JSON WatchCommand – start/stop receiving someone's camera or shared screen
 * Kept in sync with native/src/frames.h.
 */

export const FrameType = { EVENT: 0x01, AUDIO: 0x02, VIDEO: 0x03, CONFIG: 0x10, SPEAK: 0x11, LEAVE: 0x12, CHAT: 0x13, CONTROL: 0x14, WATCH: 0x15 } as const;
export type FrameTypeValue = (typeof FrameType)[keyof typeof FrameType];

/** Larger than any real frame (a 720p shared screen in I420 is 1.4 MB); anything bigger means a broken stream. */
export const MAX_FRAME_BYTES = 4 << 20;
const HEADER = 5;

export interface Frame {
  type: number;
  payload: Buffer;
}

export interface JoinConfig {
  /** Meeting SDK JWT (made on the server). */
  signature: string;
  meetingNumber: string;
  /** Passcode typed by the host, else the invite link's pwd. */
  passcode: string;
  obfToken: string;
  botName: string;
}

export type BotEvent =
  | { event: 'auth'; ok: boolean; code: number }
  /** connecting | waiting_host | waiting_room | waiting_permission (in the call, asked the host to allow recording) | in_meeting (audio flowing) | ended | failed */
  | { event: 'status'; status: 'connecting' | 'waiting_host' | 'waiting_room' | 'waiting_permission' | 'in_meeting' | 'ended' | 'failed'; code?: number; reason?: string }
  /** role: host / cohost / none (older native programs send none). */
  | { event: 'user_join'; id: number; name: string; role?: ZoomRole }
  /** Someone's role changed (self: Maaya's own). */
  | { event: 'role'; id: number; role: ZoomRole; self: boolean }
  | { event: 'hand'; id: number; raised: boolean }
  | { event: 'waiting_join'; id: number; name: string }
  | { event: 'waiting_left'; id: number }
  /** The waiting room was switched on/off for new arrivals. */
  | { event: 'waiting_room'; on: boolean }
  /** Someone started/stopped sharing their screen (source: Zoom's share source id). */
  | { event: 'share'; id: number; source: number; on: boolean }
  /** The result of a CONTROL command (code: Zoom's SDKError). */
  | { event: 'control'; id: string; ok: boolean; code: number }
  | { event: 'user_left'; id: number }
  | { event: 'user_name'; id: number; name: string }
  /** A Zoom chat message to everyone (or to Maaya). */
  | { event: 'chat'; from: number; name: string; text: string }
  | { event: 'log'; level: 'info' | 'warn' | 'error'; msg: string }
  /** Zoom lost the connection and is restoring it (then status in_meeting again). */
  | { event: 'reconnecting' }
  /** Maaya's voice that Zoom did not take, reported when it takes it again (ms not heard). */
  | { event: 'voice_lost'; ms: number };

export type ZoomRole = 'host' | 'cohost' | 'none';

export interface ControlCommand {
  id: string;
  action: string;
  userId?: number;
  on?: boolean;
  name?: string;
}

export interface WatchCommand {
  userId: number;
  kind: 'camera' | 'screen';
  /** Screens: Zoom's share source id. */
  source?: number;
  everyMs: number;
  on: boolean;
}

export function encodeFrame(type: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  if (payload.length > MAX_FRAME_BYTES) throw new Error(`frame too large (${payload.length} bytes)`);
  const head = Buffer.allocUnsafe(HEADER);
  head.writeUInt8(type, 0);
  head.writeUInt32LE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

export const encodeJson = (type: number, value: unknown) => encodeFrame(type, Buffer.from(JSON.stringify(value), 'utf8'));

/**
 * Reassembles frames from pipe chunks of any size. Chunks are collected and joined once a whole frame is there –
 * a video frame of a megabyte or more arrives in dozens of chunks, and joining on every chunk copied it over and over.
 */
export class FrameReader {
  private chunks: Buffer[] = [];
  private length = 0;

  push(chunk: Buffer): Frame[] {
    this.chunks.push(chunk);
    this.length += chunk.length;
    const out: Frame[] = [];
    for (;;) {
      if (this.length < HEADER) break;
      const head = this.peek(HEADER);
      const len = head.readUInt32LE(1);
      if (len > MAX_FRAME_BYTES) throw new Error(`frame too large (${len} bytes): the stream is out of sync`);
      if (this.length < HEADER + len) break;
      const all = this.take(HEADER + len);
      out.push({ type: all.readUInt8(0), payload: all.subarray(HEADER) });
    }
    return out;
  }

  /** The first n bytes, without consuming them. */
  private peek(n: number): Buffer {
    if (this.chunks[0]!.length >= n) return this.chunks[0]!;
    const joined = Buffer.concat(this.chunks);
    this.chunks = [joined];
    return joined;
  }

  /** Consume the first n bytes (a fresh buffer: the frame owns its bytes). */
  private take(n: number): Buffer {
    const out = Buffer.allocUnsafe(n);
    let o = 0;
    while (o < n) {
      const c = this.chunks[0]!;
      const k = Math.min(c.length, n - o);
      c.copy(out, o, 0, k);
      o += k;
      if (k === c.length) this.chunks.shift();
      else this.chunks[0] = c.subarray(k);
    }
    this.length -= n;
    return out;
  }
}

export interface AudioChunk {
  userId: number;
  sampleRate: number;
  channels: number;
  pcm: Int16Array;
}

export function encodeAudio(a: AudioChunk): Buffer {
  const head = Buffer.allocUnsafe(10);
  head.writeUInt32LE(a.userId, 0);
  head.writeUInt32LE(a.sampleRate, 4);
  head.writeUInt16LE(a.channels, 8);
  return encodeFrame(FrameType.AUDIO, Buffer.concat([head, Buffer.from(a.pcm.buffer, a.pcm.byteOffset, a.pcm.byteLength)]));
}

const pcmOf = (b: Buffer) => {
  // Copy into an aligned buffer: Int16Array needs an even byte offset.
  const even = b.length - (b.length % 2);
  const copy = new Int16Array(even / 2);
  Buffer.from(copy.buffer).set(b.subarray(0, even));
  return copy;
};

export function decodeAudio(payload: Buffer): AudioChunk {
  if (payload.length < 10) throw new Error('short audio frame');
  return { userId: payload.readUInt32LE(0), sampleRate: payload.readUInt32LE(4), channels: payload.readUInt16LE(8), pcm: pcmOf(payload.subarray(10)) };
}

export function encodeSpeak(sampleRate: number, pcm: Int16Array): Buffer {
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32LE(sampleRate, 0);
  return encodeFrame(FrameType.SPEAK, Buffer.concat([head, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)]));
}

export function decodeSpeak(payload: Buffer): { sampleRate: number; pcm: Int16Array } {
  if (payload.length < 4) throw new Error('short speak frame');
  return { sampleRate: payload.readUInt32LE(0), pcm: pcmOf(payload.subarray(4)) };
}

export interface VideoChunk {
  userId: number;
  kind: 'camera' | 'screen';
  width: number;
  height: number;
  /** I420: Y (width×height), then U and V (width/2 × height/2 each). */
  i420: Uint8Array;
}

export function encodeVideo(v: VideoChunk): Buffer {
  const head = Buffer.allocUnsafe(9);
  head.writeUInt32LE(v.userId, 0);
  head.writeUInt8(v.kind === 'screen' ? 1 : 0, 4);
  head.writeUInt16LE(v.width, 5);
  head.writeUInt16LE(v.height, 7);
  return encodeFrame(FrameType.VIDEO, Buffer.concat([head, Buffer.from(v.i420.buffer, v.i420.byteOffset, v.i420.byteLength)]));
}

export function decodeVideo(payload: Buffer): VideoChunk {
  if (payload.length < 9) throw new Error('short video frame');
  const width = payload.readUInt16LE(5);
  const height = payload.readUInt16LE(7);
  const size = width * height + 2 * (width / 2) * (height / 2);
  if (!width || !height || width % 2 || height % 2 || payload.length < 9 + size) throw new Error('bad video frame');
  return { userId: payload.readUInt32LE(0), kind: payload.readUInt8(4) === 1 ? 'screen' : 'camera', width, height, i420: new Uint8Array(payload.buffer, payload.byteOffset + 9, size) };
}

/** I420 → RGBA (BT.601 limited range, what Zoom sends): the vision code works on RGBA. */
export function i420ToRgba(v: { width: number; height: number; i420: Uint8Array }): { data: Uint8Array; width: number; height: number } {
  const { width: w, height: h, i420 } = v;
  const uOff = w * h;
  const vOff = uOff + (w / 2) * (h / 2);
  const out = new Uint8Array(w * h * 4);
  const clamp = (x: number) => (x < 0 ? 0 : x > 255 ? 255 : Math.round(x));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = (i420[y * w + x]! - 16) * 1.164383;
      const ci = (y >> 1) * (w >> 1) + (x >> 1);
      const d = i420[uOff + ci]! - 128;
      const e = i420[vOff + ci]! - 128;
      const o = (y * w + x) * 4;
      out[o] = clamp(c + 1.596 * e);
      out[o + 1] = clamp(c - 0.392 * d - 0.813 * e);
      out[o + 2] = clamp(c + 2.017 * d);
      out[o + 3] = 255;
    }
  }
  return { data: out, width: w, height: h };
}
