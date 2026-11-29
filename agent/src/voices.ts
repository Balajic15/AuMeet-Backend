import { cosine } from './speakerembed.js';

/** Cosine distance under which two utterances count as the same voice (measured: same ≤ 0.27, different ≥ 0.59). */
export const SAME_VOICE = 0.42;

/**
 * Several people on one device (a conference-room laptop): voices are told apart by a speaker-embedding model
 * (speakerembed.ts) and, for utterances too short to embed, by Deepgram's diarization; this names them. Voices start as "Room laptop (voice 2)" and take a real name as soon
 * as someone introduces themselves ("I'm Priya", "this is Ravi", "my name is Mei").
 */

// Intro words in any case; the name itself must be capitalised (speech-to-text capitalises names).
const INTRO = /\b(?:[Ii] am|[Ii]'m|[Ii]m|[Tt]his is|[Mm]y name is|[Ii]t's|[Ii]t is)\s+([A-Z][a-zA-Z'-]{1,30})(?:\s+([A-Z][a-zA-Z'-]{1,30}))?\b/;
/** Words that look like names after "I'm"/"it's" but aren't. */
const NOT_NAMES = new Set([
  'Sorry', 'Sure', 'Fine', 'Good', 'Great', 'Okay', 'Ok', 'Here', 'Back', 'Done', 'Ready', 'Not', 'Just', 'Also',
  'Going', 'Happy', 'Glad', 'Late', 'Busy', 'Muted', 'Talking', 'Speaking', 'Still', 'The', 'That', 'This', 'It',
  'AuMeet', 'Maaya', 'Maya', 'Thinking', 'Working', 'Trying', 'Looking', 'Saying', 'Agreeing', 'Wondering',
]);

/** "I'm Priya" → "Priya"; null when the sentence isn't a self-introduction. */
export function selfIntroduction(text: string): string | null {
  const m = text.match(INTRO);
  if (!m) return null;
  const first = m[1]!;
  if (NOT_NAMES.has(first)) return null;
  const last = m[2] && !NOT_NAMES.has(m[2]) ? m[2] : null;
  return last ? `${first} ${last}` : first;
}

interface Voice {
  key: string;
  centroid: Float32Array | null;
  n: number;
  /** Deepgram speaker ids seen with this voice (for utterances without an embedding). */
  dg: Map<string, number>;
}

export class SharedDeviceVoices {
  /** identity → (voice key → display name) */
  private readonly names = new Map<string, Map<string, string>>();
  private readonly groups = new Map<string, Voice[]>();
  private readonly last = new Map<string, string>();

  /**
   * The stable voice key of an utterance on a shared device: the nearest known voice by embedding (or a new one),
   * else the voice Deepgram's speaker id belonged to, else Deepgram's id. null = not a shared device / no signal.
   */
  resolve(identity: string, deepgramId: string | null, embedding: Float32Array | null): string | null {
    const list = this.groups.get(identity) ?? [];
    this.groups.set(identity, list);
    let v: Voice | undefined;
    if (embedding) {
      let best: { v: Voice; d: number } | null = null;
      for (const x of list) if (x.centroid) { const d = 1 - cosine(x.centroid, embedding); if (!best || d < best.d) best = { v: x, d }; }
      if (best && best.d <= SAME_VOICE) {
        v = best.v;
        const c = v.centroid!;
        for (let i = 0; i < c.length; i++) c[i] = (c[i]! * v.n + embedding[i]!) / (v.n + 1);
      } else {
        v = { key: String(list.length), centroid: Float32Array.from(embedding), n: 0, dg: new Map() };
        list.push(v);
      }
      v.n++;
    } else if (deepgramId !== null) {
      v = [...list].sort((a, b) => (b.dg.get(deepgramId) ?? 0) - (a.dg.get(deepgramId) ?? 0)).find((x) => x.dg.has(deepgramId));
      if (!v) {
        const prev = this.last.get(identity);
        return prev ?? `dg${deepgramId}`;
      }
    }
    if (!v) return this.last.get(identity) ?? null;
    if (deepgramId !== null) v.dg.set(deepgramId, (v.dg.get(deepgramId) ?? 0) + 1);
    this.last.set(identity, v.key);
    return v.key;
  }

  /**
   * Display name for an utterance. Without a speaker id (device not shared) it's simply the
   * participant's name.
   */
  label(identity: string, deviceName: string, speakerId: string | null, text: string): string {
    if (speakerId === null) return deviceName;
    let voices = this.names.get(identity);
    if (!voices) {
      voices = new Map();
      this.names.set(identity, voices);
    }
    const intro = selfIntroduction(text);
    if (intro) voices.set(speakerId, intro);
    const n = /^dg/.test(speakerId) ? speakerId : String(Number(speakerId) + 1 || speakerId);
    return voices.get(speakerId) ?? `${deviceName} (voice ${n})`;
  }

  forget(identity: string): void {
    this.names.delete(identity);
    this.groups.delete(identity);
    this.last.delete(identity);
  }
}
