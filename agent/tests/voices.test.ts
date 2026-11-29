import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { cosine, fbank, SpeakerEmbedder, to16k } from '../src/speakerembed.js';
import { SAME_VOICE, SharedDeviceVoices } from '../src/voices.js';

/*
 * Shared devices (several people, one microphone): voices are grouped by speaker embedding, with Deepgram's
 * diarization only as a fallback for utterances too short to embed. Live accuracy: eval/shared-device-live.ts.
 */
const unit = (v: number[]) => { const n = Math.hypot(...v); return Float32Array.from(v.map((x) => x / n)); };
const A = unit([1, 0, 0, 0]), A2 = unit([0.95, 0.1, 0, 0]), B = unit([0, 1, 0, 0]), C = unit([0.5, 0, 0.86, 0]);

describe('shared-device voices', () => {
  it('groups utterances by voice even when the diarization merges two speakers', () => {
    const v = new SharedDeviceVoices();
    // Deepgram says "0" for both A and C (similar voices it merged); the embeddings differ.
    expect(v.resolve('room', '0', A)).toBe('0');
    expect(v.resolve('room', '1', B)).toBe('1');
    expect(v.resolve('room', '0', C)).toBe('2');
    expect(v.resolve('room', '0', A2)).toBe('0'); // same voice again
    expect(1 - cosine(A, C)).toBeGreaterThan(SAME_VOICE);
  });

  it('falls back to the diarization for short utterances, and names voices from introductions', () => {
    const v = new SharedDeviceVoices();
    v.resolve('room', '0', A);
    v.resolve('room', '1', B);
    expect(v.resolve('room', '1', null)).toBe('1'); // too short to embed: the voice Deepgram's id belonged to
    expect(v.label('room', 'Room laptop', '1', "Hi, I'm Priya")).toBe('Priya');
    expect(v.label('room', 'Room laptop', '1', 'and the second point')).toBe('Priya');
    expect(v.label('room', 'Room laptop', '0', 'ok')).toBe('Room laptop (voice 1)');
    v.forget('room');
    expect(v.resolve('room', null, null)).toBeNull();
  });

  it('computes 80-dim mean-normalised filterbank features at 16 kHz', () => {
    const tone = Int16Array.from({ length: 24000 }, (_, i) => Math.round(8000 * Math.sin((2 * Math.PI * 220 * i) / 24000)));
    const x = to16k(tone, 24000);
    expect(x.length).toBe(16000);
    const f = fbank(x);
    expect(f.length).toBe(98);
    expect(f[0]!.length).toBe(80);
    const avg = f.reduce((a, r) => a + r[10]!, 0) / f.length;
    expect(Math.abs(avg)).toBeLessThan(1e-3);
  });

  it.skipIf(!existsSync('models/wespeaker-resnet34.onnx'))('the model gives a 256-dim embedding, stable for the same audio', async () => {
    const e = new SpeakerEmbedder('models/wespeaker-resnet34.onnx');
    const noise = Int16Array.from({ length: 32000 }, (_, i) => Math.round(3000 * Math.sin(i / 7) + 2000 * Math.sin(i / 29)));
    const a = await e.embed(noise, 16000);
    const b = await e.embed(noise, 16000);
    expect(a!.length).toBe(256);
    expect(cosine(a!, b!)).toBeGreaterThan(0.999);
    expect(await e.embed(noise.subarray(0, 8000), 16000)).toBeNull(); // < 1 s
  });
});
