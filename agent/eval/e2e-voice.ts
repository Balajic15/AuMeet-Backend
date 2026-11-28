/**
 * Voice end-to-end against a REAL deployment: a test participant joins a throwaway room and SPEAKS (speech
 * synthesised with Deepgram), the agent answers by voice, and we time "end of our speech → first audio from the
 * AI" from the listener's side. Afterwards the agent's own measurement (meeting_insights.voiceMetrics) is read
 * and the test rows are deleted.
 *   AGENT_NAME=aumeet npx tsx eval/e2e-voice.ts
 */
import 'dotenv/config';
import { AudioFrame, AudioSource, AudioStream, LocalAudioTrack, ParticipantKind, Room, RoomEvent, TrackKind, TrackPublishOptions, TrackSource, type RemoteTrack } from '@livekit/rtc-node';
import { AccessToken, RoomAgentDispatch, RoomConfiguration, RoomServiceClient } from 'livekit-server-sdk';
import { config } from '../src/config.js';
import { participantSignature } from '../src/identity.js';
import { connectStores } from '../src/stores.js';

const cfg = config();
const RATE = 48_000;
const FRAME = RATE / 100; // 10 ms
const room = `e2e-voice-${Date.now().toString(36)}`;
const identity = 'guest:e2e-voice';
const name = 'Ravi';
const QUESTIONS = ['Maaya, can you hear me? Give me a one sentence answer.', 'Maaya, what is two plus two?', 'Maaya, say goodbye in one short sentence.'];

async function speech(text: string): Promise<Int16Array> {
  const res = await fetch(`https://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&sample_rate=${RATE}&container=none`, {
    method: 'POST',
    headers: { Authorization: `Token ${cfg.DEEPGRAM_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error(`TTS ${res.status}: ${await res.text()}`);
  const buf = Buffer.from(await res.arrayBuffer());
  return new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
}

const at = new AccessToken(cfg.LIVEKIT_API_KEY, cfg.LIVEKIT_API_SECRET, {
  identity, name, ttl: '10m',
  metadata: JSON.stringify({ role: 'guest', userId: null, name, sig: participantSignature(cfg.LIVEKIT_API_SECRET, identity, name, 'guest', null) }),
});
at.addGrant({ room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true });
at.roomConfig = new RoomConfiguration({ agents: [new RoomAgentDispatch({ agentName: cfg.AGENT_NAME, metadata: JSON.stringify({ meetingCode: room, title: 'Voice check', proactive: false }) })] });

const r = new Room();
let agentIn = false;
let agentAudioAt: number | null = null;
r.on(RoomEvent.ParticipantConnected, (p) => {
  if (p.kind === ParticipantKind.AGENT) agentIn = true;
});
r.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _pub, p) => {
  if (p.kind !== ParticipantKind.AGENT || track.kind !== TrackKind.KIND_AUDIO) return;
  void (async () => {
    for await (const f of new AudioStream(track, { sampleRate: RATE, numChannels: 1 })) {
      let sum = 0;
      for (let i = 0; i < f.data.length; i++) sum += f.data[i]! * f.data[i]!;
      if (Math.sqrt(sum / f.data.length) > 300 && agentAudioAt === null) agentAudioAt = Date.now();
    }
  })();
});
const wait = async (cond: () => boolean, s: number) => {
  for (let i = 0; i < s * 10 && !cond(); i++) await new Promise((x) => setTimeout(x, 100));
  return cond();
};

await r.connect(cfg.LIVEKIT_URL, await at.toJwt(), { autoSubscribe: true, dynacast: false });
const source = new AudioSource(RATE, 1);
const track = LocalAudioTrack.createAudioTrack('mic', source);
await r.localParticipant!.publishTrack(track, new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));

// Real-time pacing; silence keeps flowing between turns (the agent's VAD needs it to hear the end of speech).
let queue: Int16Array[] = [];
let talking = false;
let speechEndedAt = 0;
const silence = new Int16Array(FRAME);
const pump = setInterval(() => {
  const next = queue.shift();
  if (next) talking = true;
  else if (talking) {
    talking = false;
    speechEndedAt = Date.now();
  }
  void source.captureFrame(new AudioFrame(next ?? silence, RATE, 1, FRAME)).catch(() => {});
}, 10);

const measured: number[] = [];
if (await wait(() => agentIn, 40)) {
  await new Promise((x) => setTimeout(x, 6000)); // greeting / subscriptions settle
  for (const q of QUESTIONS) {
    const pcm = await speech(q);
    await wait(() => agentAudioAt === null || Date.now() - agentAudioAt > 4000, 1); // let any previous reply pass
    await new Promise((x) => setTimeout(x, 2500));
    agentAudioAt = null;
    const frames: Int16Array[] = [];
    for (let i = 0; i + FRAME <= pcm.length; i += FRAME) frames.push(pcm.slice(i, i + FRAME));
    queue = frames;
    await wait(() => !talking && queue.length === 0 && speechEndedAt > 0, 30);
    const end = speechEndedAt;
    const heard = await wait(() => agentAudioAt !== null && agentAudioAt > end, 25);
    const ms = heard ? agentAudioAt! - end : null;
    console.log(`  "${q}" → ${ms === null ? 'no voice reply' : `AI voice after ${(ms / 1000).toFixed(2)} s`}`);
    if (ms !== null) measured.push(ms);
    await new Promise((x) => setTimeout(x, 6000));
  }
}
clearInterval(pump);
await r.disconnect();
await new RoomServiceClient(cfg.LIVEKIT_URL.replace(/^wss?:/, 'https:'), cfg.LIVEKIT_API_KEY, cfg.LIVEKIT_API_SECRET).deleteRoom(room).catch(() => {});

// The agent saves its own measurement on shutdown.
await new Promise((x) => setTimeout(x, 15_000));
const { db, close } = await connectStores(cfg.MONGODB_URI!);
const s = await db.collection('meeting_insights').findOne({ meetingCode: room });
const vm = s?.['voiceMetrics'] as Record<string, unknown> | undefined;
if (vm) {
  const { samples: _s, ...rest } = vm;
  console.log('agent measured:', JSON.stringify(rest));
} else console.log('agent measured: (nothing saved)');
const lines = await db.collection('transcripts').find({ meetingCode: room }).sort({ seq: 1 }).project({ speakerName: 1, isAgent: 1, text: 1 }).toArray();
for (const l of lines) console.log(`    ${l['isAgent'] ? 'AI ' : 'you'}: ${l['text']}`);
let n = 0;
for (const c of ['meeting_insights', 'transcripts', 'ai_reactions', 'issue_drafts']) n += (await db.collection(c).deleteMany({ meetingCode: room })).deletedCount;
console.log(`test rows deleted: ${n}`);
await close();
const sorted = [...measured].sort((a, b) => a - b);
console.log(measured.length ? `listener side: ${measured.length}/${QUESTIONS.length} replies, median ${(sorted[Math.floor(sorted.length / 2)]! / 1000).toFixed(2)} s` : 'listener side: no replies');
console.log(measured.length === QUESTIONS.length && vm ? 'RESULT: PASS' : 'RESULT: FAIL');
process.exit(0);
