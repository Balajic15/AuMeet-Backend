import { existsSync } from 'node:fs';

/*
 * Speaker embeddings with a pre-trained speaker-verification model (WeSpeaker ResNet34, trained on VoxCeleb;
 * ONNX, ~26 MB, CPU), used as a second opinion next to the speech-to-text service's diarization on shared devices:
 * that diarization separates clearly different voices but can merge two similar ones (measured: two male voices).
 *
 * Input: Kaldi-style 80-dim log-mel filterbank of 16 kHz audio (25 ms frames, 10 ms hop, Povey window,
 * pre-emphasis 0.97, DC removal), mean-normalised over time. Output: a 256-dim embedding; cosine similarity
 * compares voices. The model file comes from `npm run download-files` / the Docker build (SPEAKER_MODEL_PATH).
 */

const SR = 16_000;
const FRAME = 400;
const HOP = 160;
const NFFT = 512;
const MELS = 80;

function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < len / 2; k++) {
        const wr = Math.cos(ang * k), wi = Math.sin(ang * k);
        const ar = re[i + k + len / 2]!, ai = im[i + k + len / 2]!;
        const tr = ar * wr - ai * wi, ti = ar * wi + ai * wr;
        re[i + k + len / 2] = re[i + k]! - tr;
        im[i + k + len / 2] = im[i + k]! - ti;
        re[i + k] = re[i + k]! + tr;
        im[i + k] = im[i + k]! + ti;
      }
    }
  }
}

const mel = (h: number) => 1127 * Math.log(1 + h / 700);
const bins: Array<{ lo: number; ce: number; hi: number }> = (() => {
  const lo = mel(20), hi = mel(SR / 2);
  return Array.from({ length: MELS }, (_, m) => ({ lo: lo + ((hi - lo) * m) / (MELS + 1), ce: lo + ((hi - lo) * (m + 1)) / (MELS + 1), hi: lo + ((hi - lo) * (m + 2)) / (MELS + 1) }));
})();
const weights: Float64Array[] = bins.map(({ lo, ce, hi }) =>
  Float64Array.from({ length: NFFT / 2 + 1 }, (_, k) => {
    const m = mel((k * SR) / NFFT);
    return m > lo && m < hi ? (m <= ce ? (m - lo) / (ce - lo) : (hi - m) / (hi - ce)) : 0;
  }),
);
const povey = Float64Array.from({ length: FRAME }, (_, i) => (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1))) ** 0.85);

/** Kaldi-style fbank of 16 kHz int16 PCM: T × 80, mean-normalised. */
export function fbank(pcm: Int16Array): Float32Array[] {
  const out: Float32Array[] = [];
  for (let s = 0; s + FRAME <= pcm.length; s += HOP) {
    const re = new Float64Array(NFFT), im = new Float64Array(NFFT);
    let mean = 0;
    for (let i = 0; i < FRAME; i++) mean += pcm[s + i]!;
    mean /= FRAME;
    let prev = pcm[s]! - mean;
    for (let i = 0; i < FRAME; i++) {
      const v = pcm[s + i]! - mean;
      re[i] = (v - 0.97 * prev) * povey[i]!;
      prev = v;
    }
    fft(re, im);
    const row = new Float32Array(MELS);
    for (let m = 0; m < MELS; m++) {
      let e = 0;
      const w = weights[m]!;
      for (let k = 0; k <= NFFT / 2; k++) if (w[k]) e += w[k]! * (re[k]! * re[k]! + im[k]! * im[k]!);
      row[m] = Math.log(Math.max(e, 1.19e-7));
    }
    out.push(row);
  }
  if (out.length) {
    const avg = new Float32Array(MELS);
    for (const r of out) for (let m = 0; m < MELS; m++) avg[m]! += r[m]! / out.length;
    for (const r of out) for (let m = 0; m < MELS; m++) r[m]! -= avg[m]!;
  }
  return out;
}

/** Linear resampling to 16 kHz. */
export function to16k(pcm: Int16Array, sampleRate: number): Int16Array {
  if (sampleRate === SR) return pcm;
  const n = Math.floor((pcm.length * SR) / sampleRate);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * sampleRate) / SR;
    const a = Math.floor(x);
    const f = x - a;
    out[i] = Math.round((pcm[a] ?? 0) * (1 - f) + (pcm[a + 1] ?? pcm[a] ?? 0) * f);
  }
  return out;
}

export const cosine = (a: Float32Array | number[], b: Float32Array | number[]): number => {
  let d = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) {
    d += a[i]! * b[i]!;
    x += a[i]! * a[i]!;
    y += b[i]! * b[i]!;
  }
  return d / Math.sqrt(x * y || 1);
};

type Session = { run(feeds: Record<string, unknown>): Promise<Record<string, { data: Float32Array }>> };

/** Loads the model once; null (and the caller falls back to diarization only) when it is not available. */
export class SpeakerEmbedder {
  private session: Promise<Session | null> | null = null;

  constructor(private readonly modelPath: string) {}

  get available(): boolean {
    return existsSync(this.modelPath);
  }

  private load(): Promise<Session | null> {
    this.session ??= (async () => {
      if (!this.available) return null;
      const ort = await import('onnxruntime-node');
      return (await ort.InferenceSession.create(this.modelPath, { intraOpNumThreads: 1 })) as unknown as Session;
    })().catch(() => null);
    return this.session;
  }

  /** 256-dim embedding of an utterance (≥ 1 s of audio), or null. */
  async embed(pcm: Int16Array, sampleRate: number): Promise<Float32Array | null> {
    const s = await this.load();
    if (!s) return null;
    const x = to16k(pcm, sampleRate);
    if (x.length < SR) return null;
    // At most 8 s per utterance (enough for a stable embedding, bounded CPU).
    const feats = fbank(x.subarray(0, SR * 8));
    const ort = await import('onnxruntime-node');
    const flat = new Float32Array(feats.length * MELS);
    feats.forEach((r, i) => flat.set(r, i * MELS));
    const out = await s.run({ feats: new ort.Tensor('float32', flat, [1, feats.length, MELS]) });
    return Float32Array.from(Object.values(out)[0]!.data);
  }
}
