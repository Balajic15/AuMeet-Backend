/**
 * LIVE speaker separation on a SHARED device (one microphone, several people): three different voices (Cartesia)
 * take turns on ONE LiveKit audio track; the AI side listens as the agent does for a device marked shared
 * (Deepgram with diarization, listener.ts, voices.ts labels).
 *   npx tsx eval/shared-device-live.ts      → eval-results/shared-device-live.json
 * Scored: each turn must come out as its own utterance with a speaker label consistent with the real voice.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { initializeLogger, tts as ttsNs } from '@livekit/agents';
import * as cartesia from '@livekit/agents-plugin-cartesia';
import * as deepgram from '@livekit/agents-plugin-deepgram';
import * as silero from '@livekit/agents-plugin-silero';
import { AudioSource, AudioStream, LocalAudioTrack, Room, RoomEvent, TrackKind, TrackPublishOptions, TrackSource, type AudioFrame, type RemoteParticipant, type RemoteTrack } from '@livekit/rtc-node';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { config } from '../src/config.js';
import { ParticipantListener } from '../src/listener.js';
import { SharedDeviceVoices } from '../src/voices.js';
import { SpeakerEmbedder } from '../src/speakerembed.js';
const embedder = new SpeakerEmbedder(new URL('../models/wespeaker-resnet34.onnx', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'));
const MODE = process.env['MODE'] ?? 'embeddings'; // 'diarization' = Deepgram only (before)

initializeLogger({ pretty: false, level: 'warn' });
const cfg = config();
const VOICES = { daniel: '47c38ca4-5f35-497b-b1a3-415245fb35e1', skylar: 'db6b0ed5-d5d3-463d-ae85-518a07d3c2b4', parker: '30894953-bcce-41fe-892c-15ce19c843ff' } as const;
type Who = keyof typeof VOICES;
const turns: Array<[Who, string]> = [
  ['daniel', 'Okay, let us start. The checkout page is live on staging since this morning.'],
  ['skylar', 'Nice. I saw one bug: the pay button stays grey on Safari.'],
  ['parker', 'I can take that one, I already looked at the CSS for it yesterday.'],
  ['skylar', 'Great, then I will retest it on Thursday afternoon.'],
  ['daniel', 'And the release notes, who writes them this time?'],
  ['parker', 'Me again. I will have a draft ready by Wednesday.'],
];
const room = `aumeet-eval-shared-${Date.now().toString(36)}`;
const token = async (identity: string) => {
  const at = new AccessToken(cfg.LIVEKIT_API_KEY, cfg.LIVEKIT_API_SECRET, { identity, ttl: '10m' });
  at.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true });
  return at.toJwt();
};
async function speech(who: Who, text: string): Promise<AudioFrame[]> {
  const t = new cartesia.TTS({ apiKey: cfg.CARTESIA_API_KEY, model: cfg.CARTESIA_MODEL, language: 'en', voice: VOICES[who] });
  const st = t.stream();
  st.pushText(text);
  st.flush();
  st.endInput();
  const frames: AudioFrame[] = [];
  for await (const ev of st) {
    if (ev === ttsNs.SynthesizeStream.END_OF_STREAM) break;
    frames.push(ev.frame);
  }
  st.close();
  return frames;
}

const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, ' ').split(/\s+/).filter(Boolean);
const vad = await silero.VAD.load();
const stt = new deepgram.STT({ apiKey: cfg.DEEPGRAM_API_KEY, model: 'nova-3', language: 'multi', smartFormat: true, punctuate: true, diarize: true });
const voices = new SharedDeviceVoices();
const heard: Array<{ text: string; speakerId: string | null; label: string; at: number }> = [];
let listener: ParticipantListener | null = null;
let framesIn = 0;
const loudFrames: number[] = [];
const issueLog: Array<{ t: number; kind: string; detail: string }> = [];
const partialLog: Array<{ t: number; text: string }> = [];
const ai = new Room();
ai.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, pub, p: RemoteParticipant) => {
  if (track.kind !== TrackKind.KIND_AUDIO || pub.source !== TrackSource.SOURCE_MICROPHONE) return;
  void (async () => {
    const rd = new AudioStream(track, { sampleRate: 16000, numChannels: 1 }).getReader();
    for (;;) { const { done, value } = await rd.read(); if (done) break; framesIn++; const d = (value as AudioFrame).data; let e = 0; for (let k = 0; k < d.length; k += 8) e += Math.abs(d[k]!); if (e / (d.length / 8) > 300) loudFrames.push(Date.now()); }
  })();
  listener = new ParticipantListener(p, track, stt, vad, {
    onSpeechStart() {}, onSpeechEnd() {},
    onIssue: (i) => issueLog.push({ t: Date.now(), kind: i.kind, detail: i.detail ?? '' }),
    onPartial: (t) => partialLog.push({ t: Date.now(), text: t.slice(-40) }),
    onUtterance: (text, _l, speakerId, _ms, _at, audio) => {
      // Exactly as the agent does (main.ts onUtterance for a shared device).
      void (async () => {
        const emb = MODE === 'embeddings' && audio ? await embedder.embed(audio.pcm, audio.sampleRate) : null;
        const key = MODE === 'embeddings' ? voices.resolve(p.identity, speakerId, emb) : speakerId;
        heard.push({ text, speakerId: key, label: voices.label(p.identity, 'Room laptop', key, text), at: Date.now() });
      })();
    },
  }, undefined, true);
});
await ai.connect(cfg.LIVEKIT_URL, await token('eval-ai'), { autoSubscribe: true, dynacast: false });
const device = new Room();
await device.connect(cfg.LIVEKIT_URL, await token('room-laptop'), { autoSubscribe: false, dynacast: false });
const source = new AudioSource(24_000, 1);
const opts = new TrackPublishOptions();
opts.source = TrackSource.SOURCE_MICROPHONE;
await device.localParticipant!.publishTrack(LocalAudioTrack.createAudioTrack('mic', source), opts);
await new Promise((r) => setTimeout(r, 2500));
// One at a time (parallel synthesis returned truncated audio), and every turn must really have audio.
const audio: AudioFrame[][] = [];
for (const [w, t] of turns) {
  let fr = await speech(w, t);
  const secs = () => fr.reduce((x, f) => x + f.samplesPerChannel / f.sampleRate, 0);
  if (secs() < words(t).length * 0.2) fr = await speech(w, t);
  if (secs() < words(t).length * 0.2) throw new Error(`speech synthesis returned only ${secs().toFixed(1)} s for "${t}"`);
  audio.push(fr);
}
const turnEnd: number[] = [];
for (let i = 0; i < turns.length; i++) {
  for (const f of audio[i]!) await source.captureFrame(f);
  await source.waitForPlayout();
  turnEnd.push(Date.now());
  await new Promise((r) => setTimeout(r, 1200)); // a short gap between people, as in a room
}
await new Promise((r) => setTimeout(r, 4000));
(listener as ParticipantListener | null)?.close();
await device.disconnect();
await ai.disconnect();
await new RoomServiceClient(cfg.LIVEKIT_URL.replace(/^wss?:/, 'https:'), cfg.LIVEKIT_API_KEY, cfg.LIVEKIT_API_SECRET).deleteRoom(room).catch(() => {});

// ---------- scoring ----------
const matchTurn = (text: string) => {
  let best = 0, score = -1;
  turns.forEach(([, t], i) => { const r = words(t); const h = words(text); const o = h.filter((w) => r.includes(w)).length / Math.max(1, h.length); if (o > score) { score = o; best = i; } });
  return best;
};
const rows = heard.map((h) => ({ ...h, turn: matchTurn(h.text), voice: turns[matchTurn(h.text)]![0] }));
// The label a voice got most often is "its" label; a turn is right when it carries its voice's label alone.
const labelOf = new Map<Who, string>();
for (const w of Object.keys(VOICES) as Who[]) {
  const counts = new Map<string, number>();
  for (const r of rows.filter((x) => x.voice === w)) counts.set(r.label, (counts.get(r.label) ?? 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  if (top) labelOf.set(w, top[0]);
}
const distinct = new Set(labelOf.values()).size === labelOf.size;
const perTurn = turns.map(([w], i) => {
  const mine = rows.filter((r) => r.turn === i);
  return { voice: w, heard: mine.map((r) => r.text).join(' '), labels: [...new Set(mine.map((r) => r.label))], correct: mine.length > 0 && mine.every((r) => r.label === labelOf.get(w)) && distinct };
});
const report = {
  at: new Date().toISOString(), kind: `LIVE (one LiveKit track, three Cartesia voices; ${MODE === 'embeddings' ? 'speaker embeddings + Deepgram diarization' : 'Deepgram diarization only'})`, mode: MODE,
  turns: perTurn, accuracy: perTurn.filter((t) => t.correct).length / perTurn.length, voicesDistinct: distinct,
  mixedUtterances: rows.filter((r) => words(r.text).length > 3 && turns.filter(([, t]) => words(r.text).filter((w) => words(t).includes(w)).length >= 3).length > 1).length,
  issues: issueLog.map((i) => ({ ...i, t: i.t - turnEnd[0]! })),
  framesIn, turnEndsRel: turnEnd.map((t) => t - turnEnd[0]!),
  loudBySecond: Object.entries(loudFrames.reduce<Record<number, number>>((a, t) => { const k = Math.floor((t - turnEnd[0]!) / 2000) * 2; a[k] = (a[k] ?? 0) + 1; return a; }, {})),
  partials: partialLog.map((x) => [x.t - turnEnd[0]!, x.text]),
  raw: rows.map((r) => ({ label: r.label, speakerId: r.speakerId, voice: r.voice, text: r.text })),
};
console.log(JSON.stringify(report, null, 2));
mkdirSync('../eval-results', { recursive: true });
writeFileSync(`../eval-results/shared-device-live${MODE === 'embeddings' ? '' : '-diarization'}.json`, JSON.stringify(report, null, 2));
