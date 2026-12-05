/*
 * Frames between this process and the native Zoom program (zoom-bot/native), over two dedicated pipes – fd 3
 * (native → here) and fd 4 (here → native) – so nothing the SDK prints on stdout/stderr can corrupt them.
 *
 *   frame = [type: u8][length: u32 LE][payload]
 *
 *   native → bridge   EVENT  JSON (BotEvent)
 *                     AUDIO  [zoom user id: u32 LE][sample rate: u32 LE][channels: u16 LE][PCM s16le]
 *   bridge → native   CONFIG JSON (JoinConfig) – sent once, first
 *                     SPEAK  [sample rate: u32 LE][PCM s16le mono] – Maaya's voice into the call
 *                     LEAVE  (empty)
 *                     CHAT   JSON { text } – a message from Maaya to everyone in the Zoom chat
 * Kept in sync with native/src/frames.h.
 */

export const FrameType = { EVENT: 0x01, AUDIO: 0x02, CONFIG: 0x10, SPEAK: 0x11, LEAVE: 0x12, CHAT: 0x13 } as const;
export type FrameTypeValue = (typeof FrameType)[keyof typeof FrameType];

/** Larger than any real frame (a second of 48 kHz stereo is 192 kB); anything bigger means a broken stream. */
export const MAX_FRAME_BYTES = 1 << 20;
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
  | { event: 'user_join'; id: number; name: string }
  | { event: 'user_left'; id: number }
  | { event: 'user_name'; id: number; name: string }
  /** A Zoom chat message to everyone (or to Maaya). */
  | { event: 'chat'; from: number; name: string; text: string }
  | { event: 'log'; level: 'info' | 'warn' | 'error'; msg: string }
  /** Zoom lost the connection and is restoring it (then status in_meeting again). */
  | { event: 'reconnecting' }
  /** Maaya's voice that Zoom did not take, reported when it takes it again (ms not heard). */
  | { event: 'voice_lost'; ms: number };

export function encodeFrame(type: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  if (payload.length > MAX_FRAME_BYTES) throw new Error(`frame too large (${payload.length} bytes)`);
  const head = Buffer.allocUnsafe(HEADER);
  head.writeUInt8(type, 0);
  head.writeUInt32LE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

export const encodeJson = (type: number, value: unknown) => encodeFrame(type, Buffer.from(JSON.stringify(value), 'utf8'));

/** Reassembles frames from pipe chunks of any size. */
export class FrameReader {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Frame[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: Frame[] = [];
    while (this.buf.length >= HEADER) {
      const len = this.buf.readUInt32LE(1);
      if (len > MAX_FRAME_BYTES) throw new Error(`frame too large (${len} bytes): the stream is out of sync`);
      if (this.buf.length < HEADER + len) break;
      out.push({ type: this.buf.readUInt8(0), payload: Buffer.from(this.buf.subarray(HEADER, HEADER + len)) });
      this.buf = this.buf.subarray(HEADER + len);
    }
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
