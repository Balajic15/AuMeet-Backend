/**
 * LIVE meeting audio pipeline: real speech (Cartesia TTS) published by two participants into a real LiveKit room,
 * received by the AI side exactly as the agent receives it – per-participant ParticipantListener with real Deepgram
 * speech-to-text and Silero VAD (listener.ts). Mid-sentence, the speech-to-text connection is cut (as a network
 * drop would) to measure recovery.
 *   npx tsx eval/meeting-live.ts            → eval-results/meeting-live.json
 *
 * Measures: word error rate per line, speaker attribution (who said it), lines lost, recovery after the cut, and the
 * time from the end of speech to the final transcript. Humans with real microphones are NOT part of this run.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { initializeLogger, tts as ttsNs } from '@livekit/agents';
import * as cartesia from '@livekit/agents-plugin-cartesia';
import * as deepgram from '@livekit/agents-plugin-deepgram';
import * as silero from '@livekit/agents-plugin-silero';
import { AudioSource, LocalAudioTrack, Room, RoomEvent, TrackKind, TrackPublishOptions, TrackSource, type AudioFrame, type RemoteParticipant, type RemoteTrack } from '@livekit/rtc-node';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { config } from '../src/config.js';
import { ParticipantListener, type ListenerIssue } from '../src/listener.js';

initializeLogger({ pretty: false, level: 'warn' });
const cfg = config();
const room = `aumeet-eval-meeting-${Date.now().toString(36)}`;
const token = async (identity: string, name: string) => {
  const at = new AccessToken(cfg.LIVEKIT_API_KEY, cfg.LIVEKIT_API_SECRET, { identity, name, ttl: '10m' });
  at.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true });
  return at.toJwt();
};

const script: Array<{ who: 'ravi' | 'asha'; text: string; cut?: boolean }> = [
  { who: 'ravi', text: 'Good morning everyone. The payment API is finished, but testing is blocked until the sandbox keys arrive.' },
  { who: 'asha', text: 'Thanks Ravi. Who will handle testing once the keys are here?' },
  { who: 'ravi', text: 'I will test it myself on Thursday, and I will update the Jira ticket after that.', cut: true },
  { who: 'asha', text: 'Great. Maaya, what did we decide about the launch date in our last meeting?' },
];

const tts = new cartesia.TTS({ apiKey: cfg.CARTESIA_API_KEY, model: cfg.CARTESIA_MODEL, language: 'en', ...(cfg.CARTESIA_VOICE_ID ? { voice: cfg.CARTESIA_VOICE_ID } : {}) });
/** Streaming synthesis – the same Cartesia path the agent uses for its own voice. */
async function speech(text: string): Promise<AudioFrame[]> {
  const frames: AudioFrame[] = [];
  const st = tts.stream();
  st.pushText(text);
  st.flush();
  st.endInput();
  for await (const ev of st) {
    if (ev === ttsNs.SynthesizeStream.END_OF_STREAM) break;
    frames.push(ev.frame);
  }
  st.close();
  return frames;
}

const vad = await silero.VAD.load();
const stt = new deepgram.STT({ apiKey: cfg.DEEPGRAM_API_KEY, model: 'nova-3', language: 'multi', smartFormat: true, punctuate: true });

const heard: Array<{ who: string; text: string; at: number; spokenAt: number }> = [];
let partials = 0;
const partialLog: Array<{ who: string; t: number; text: string }> = [];
let ttsFrames = 0;
const issues: Array<ListenerIssue & { who: string }> = [];
const listeners = new Map<string, ParticipantListener>();
const ai = new Room();
ai.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, pub, p: RemoteParticipant) => {
  if (track.kind !== TrackKind.KIND_AUDIO || pub.source !== TrackSource.SOURCE_MICROPHONE) return;
  listeners.set(p.identity, new ParticipantListener(p, track, stt, vad, {
    onSpeechStart() {}, onSpeechEnd() {},
    onUtterance: (text, _l, _s, _ms, spokenAt) => heard.push({ who: p.identity, text, at: Date.now(), spokenAt: spokenAt ?? Date.now() }),
    onPartial: (t) => { partials++; partialLog.push({ who: p.identity, t: Date.now(), text: t.slice(-30) }); },
    onIssue: (i) => issues.push({ ...i, who: p.identity, t: Date.now() } as never),
  }));
});
await ai.connect(cfg.LIVEKIT_URL, await token('eval-ai', 'AuMeet eval AI'), { autoSubscribe: true, dynacast: false });

const people: Record<string, { room: Room; source: AudioSource }> = {};
for (const [id, name] of [['ravi', 'Ravi'], ['asha', 'Asha']] as const) {
  const r = new Room();
  await r.connect(cfg.LIVEKIT_URL, await token(id, name), { autoSubscribe: false, dynacast: false });
  const source = new AudioSource(24_000, 1);
  const opts = new TrackPublishOptions();
  opts.source = TrackSource.SOURCE_MICROPHONE;
  await r.localParticipant!.publishTrack(LocalAudioTrack.createAudioTrack('mic', source), opts);
  people[id] = { room: r, source };
}
await new Promise((r) => setTimeout(r, 2500)); // subscriptions settle

const spokenEnd: number[] = [];
const spokenStart: number[] = [];
for (const line of script) {
  const frames = await speech(line.text);
  ttsFrames += frames.length;
  const src = people[line.who]!.source;
  spokenStart.push(Date.now());
  for (let i = 0; i < frames.length; i++) {
    // A network drop in the middle of this sentence: the speech-to-text connection is closed under the listener.
    if (line.cut && i === Math.floor(frames.length / 2)) {
      const l = listeners.get(line.who) as unknown as { sttStream?: { close(): void } };
      l?.sttStream?.close();
    }
    await src.captureFrame(frames[i]!);
  }
  await src.waitForPlayout();
  spokenEnd.push(Date.now());
  await new Promise((r) => setTimeout(r, 2500)); // a pause between speakers
}
await new Promise((r) => setTimeout(r, 4000));
for (const l of listeners.values()) l.close();
for (const p of Object.values(people)) await p.room.disconnect();
await ai.disconnect();
await new RoomServiceClient(cfg.LIVEKIT_URL.replace(/^wss?:/, 'https:'), cfg.LIVEKIT_API_KEY, cfg.LIVEKIT_API_SECRET).deleteRoom(room).catch(() => {});

const cutK = script.findIndex((l) => l.cut);
console.log('timeline (ms from cut line start)', JSON.stringify([...issues.map((i) => ({ t: (i as unknown as { t: number }).t - spokenStart[cutK]!, ev: i.kind, d: i.detail })), ...partialLog.filter((x) => x.who === 'ravi').map((x) => ({ t: x.t - spokenStart[cutK]!, ev: 'partial', d: x.text }))].sort((a, b) => a.t - b.t).filter((x) => x.t > -500 && x.t < 15000)), 'lineEnd', spokenEnd[cutK]! - spokenStart[cutK]!);
console.log('debug', { listeners: [...listeners.keys()], partials, ttsFrames, heard: heard.length, issues: issues.length });
// ---------- scoring ----------
const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, ' ').split(/\s+/).filter(Boolean);
function wer(ref: string, hyp: string): number {
  const r = words(ref), h = words(hyp);
  const d = Array.from({ length: r.length + 1 }, (_, i) => [i, ...Array(h.length).fill(0)] as number[]);
  for (let j = 1; j <= h.length; j++) d[0]![j] = j;
  for (let i = 1; i <= r.length; i++) for (let j = 1; j <= h.length; j++) d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (r[i - 1] === h[j - 1] ? 0 : 1));
  return r.length ? d[r.length]![h.length]! / r.length : 0;
}
// Each heard utterance belongs to the script line it matches best; attribution is right when the speaker matches.
const best = heard.map((h) => {
  let k = 0;
  let score = Infinity;
  script.forEach((line, i) => {
    // Compare with the part of the line it could be (an utterance may be a piece of the line).
    const ref = words(line.text);
    const hyp = words(h.text);
    const overlap = hyp.filter((w) => ref.includes(w)).length / Math.max(1, hyp.length);
    const sc = 1 - overlap;
    if (sc < score) { score = sc; k = i; }
  });
  return { ...h, line: k, matchScore: Number((1 - score).toFixed(2)) };
});
const perLine = script.map((line, k) => {
  const mine = best.filter((h) => h.line === k);
  const text = mine.map((h) => h.text).join(' ');
  return {
    who: line.who, said: line.text, heard: text, wer: Number(wer(line.text, text).toFixed(3)),
    misattributed: mine.filter((h) => h.who !== line.who).length, lost: !text,
    finalAfterSpeechMs: mine.length ? Math.max(0, mine.at(-1)!.at - spokenEnd[k]!) : null, cut: !!line.cut,
  };
});
const report = {
  at: new Date().toISOString(), kind: 'LIVE (LiveKit Cloud audio + Cartesia TTS + Deepgram STT + Silero VAD), synthetic voices – no human microphones',
  lines: perLine,
  raw: best.map((h) => ({ who: h.who, text: h.text, line: h.line, match: h.matchScore, arrivedAfterSpeechEndMs: h.at - spokenEnd[h.line]!, spokenAtVsLineStartMs: h.spokenAt - spokenStart[h.line]! })),
  // Sorted by spoken time (how notes/memory see the transcript), are the lines in the order they were said?
  inSpokenOrder: [...best].sort((a, b) => a.spokenAt - b.spokenAt).every((h, i, arr) => i === 0 || arr[i - 1]!.line <= h.line),
  inArrivalOrder: best.every((h, i, arr) => i === 0 || arr[i - 1]!.line <= h.line),
  avgWer: Number((perLine.reduce((x, l) => x + l.wer, 0) / perLine.length).toFixed(3)),
  linesLost: perLine.filter((l) => l.lost).length,
  speakerAttributionErrors: perLine.reduce((x, l) => x + l.misattributed, 0),
  recovery: { issues: issues.map((i) => `${i.who}:${i.kind}`), restarted: issues.some((i) => i.kind === 'stt_restarted'), cutLineWer: perLine.find((l) => l.cut)?.wer ?? null },
};
console.log(JSON.stringify(report, null, 2));
mkdirSync('../eval-results', { recursive: true });
writeFileSync('../eval-results/meeting-live.json', JSON.stringify(report, null, 2));
const pass = report.linesLost === 0 && report.speakerAttributionErrors === 0 && report.avgWer < 0.2 && report.recovery.restarted;
console.log(pass ? 'ALL PASS' : 'SOME CHECKS FAILED');
process.exit(pass ? 0 : 1);
