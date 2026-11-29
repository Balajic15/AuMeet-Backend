/**
 * LIVE end-to-end camera understanding over real video (LiveKit Cloud from agent/.env + the real vision model).
 *   npx tsx eval/video-livekit.ts
 *
 * A test participant publishes a real camera track (encoded/decoded by LiveKit) in a throw-away room: an empty
 * whiteboard, then a document held up, then sticky notes joined by arrows, with still periods in between. The
 * AI side subscribes exactly as the agent does (screen/watcher.ts sampling + settle/change detection →
 * screen/camera.ts with continuous looks), and finally answers an on-request "what is she showing?".
 * Measures frames received vs analysed (duplicates must not reach the model), what changed, latency, tokens, cost.
 * Results → eval-results/video-livekit.json. The room is deleted at the end.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { initializeLogger } from '@livekit/agents';
import { LocalVideoTrack, Room, RoomEvent, TrackKind, TrackPublishOptions, TrackSource, VideoBufferType, VideoFrame, VideoSource, VideoStream, type RemoteTrack } from '@livekit/rtc-node';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { config } from '../src/config.js';
import { geminiKeysFromEnv, type UsageEvent } from '../src/ai/pool.js';
import { geminiStructured, parseModels } from '../src/gemini.js';
import { CameraIntel, renderCamera, type CameraObservation } from '../src/screen/camera.js';
import { ScreenWatcher } from '../src/screen/watcher.js';
import type { Utterance } from '../src/transcript.js';

initializeLogger({ pretty: false, level: 'warn' });
const cfg = config();
const usage: UsageEvent[] = [];
const call = geminiStructured({ apiKeys: geminiKeysFromEnv(process.env), models: parseModels(cfg.GEMINI_MODEL, cfg.GEMINI_FALLBACK_MODELS), thinking: cfg.GEMINI_THINKING, env: process.env, onUsage: (u) => usage.push(u) });

const room = `aumeet-eval-video-${Date.now().toString(36)}`;
const token = async (identity: string, name: string) => {
  const at = new AccessToken(cfg.LIVEKIT_API_KEY, cfg.LIVEKIT_API_SECRET, { identity, name, ttl: '10m' });
  at.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true });
  return at.toJwt();
};

// ---------- the "camera": real frames ----------
const W = 640, H = 360;
type Scene = 'empty' | 'document' | 'notes';
function frame(scene: Scene, progress = 1): Uint8Array {
  const d = new Uint8Array(W * H * 4);
  const fill = (x0: number, y0: number, w: number, h: number, r: number, g: number, b: number) => {
    for (let y = Math.max(0, y0); y < Math.min(H, y0 + h); y++) for (let x = Math.max(0, x0); x < Math.min(W, x0 + w); x++) { const i = (y * W + x) * 4; d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = 255; }
  };
  fill(0, 0, W, H, 70, 70, 80); // wall
  fill(40, 30, W - 80, H - 60, 246, 246, 246); // whiteboard
  if (scene === 'document') {
    fill(170, 60, Math.round(300 * progress), 240, 30, 90, 200); // a blue document held up
    for (let k = 0; k < 6; k++) fill(195, 90 + k * 30, Math.round(240 * progress), 8, 235, 235, 255); // text lines on it
  }
  if (scene === 'notes') {
    const n = Math.max(1, Math.round(3 * progress));
    for (let k = 0; k < n; k++) fill(80 + k * 190, 120, 120, 110, 250, 215, 40); // yellow sticky notes
    for (let k = 0; k < n - 1; k++) fill(200 + k * 190, 170, 70, 10, 20, 20, 20); // thick arrows between them
  }
  return d;
}

const said: Utterance[] = [{ id: 1, speakerId: 'mia', speakerName: 'Mia', userId: null, isAgent: false, channel: 'voice', text: 'Let me show you the flow on the board: checkout, payment service, vendor.', language: 'en', at: Date.now() } as Utterance];

const publisher = new Room();
const ai = new Room();
let framesSent = 0, framesReceived = 0;
const analyses: Array<{ obs: CameraObservation; ms: number; scene: Scene }> = [];
let scene: Scene = 'empty';
const intel = new CameraIntel({
  call,
  policy: () => ({ enabled: true, continuous: true, minIntervalSeconds: 4, maxPerTenMinutes: 10, changeThreshold: 0.12, maxSide: 960 }),
  transcript: () => said,
});
let watcher: ScreenWatcher | null = null;
const subscribed = new Promise<RemoteTrack>((resolve) => {
  ai.on(RoomEvent.TrackSubscribed, (track, pub) => {
    if (track.kind === TrackKind.KIND_VIDEO && pub.source === TrackSource.SOURCE_CAMERA) resolve(track);
  });
});

const t0 = Date.now();
await ai.connect(cfg.LIVEKIT_URL, await token('eval-ai', 'AuMeet eval AI'), { autoSubscribe: true, dynacast: false });
await publisher.connect(cfg.LIVEKIT_URL, await token('eval-mia', 'Mia'), { autoSubscribe: false, dynacast: false });
const source = new VideoSource(W, H);
const track = LocalVideoTrack.createVideoTrack('camera', source);
const opts = new TrackPublishOptions();
opts.source = TrackSource.SOURCE_CAMERA;
await publisher.localParticipant!.publishTrack(track, opts);

// Timeline (10 fps): still board → document appears (2 s) and stays → notes drawn (2 s) and stay.
const timeline: Array<[number, Scene, number]> = [];
for (let i = 0; i < 70; i++) timeline.push([i, 'empty', 1]);
for (let i = 0; i < 20; i++) timeline.push([70 + i, 'document', (i + 1) / 20]);
for (let i = 0; i < 80; i++) timeline.push([90 + i, 'document', 1]);
for (let i = 0; i < 20; i++) timeline.push([170 + i, 'notes', (i + 1) / 20]);
for (let i = 0; i < 90; i++) timeline.push([190 + i, 'notes', 1]);
const sending = (async () => {
  for (const [, s, p] of timeline) {
    scene = s;
    source.captureFrame(new VideoFrame(frame(s, p), W, H, VideoBufferType.RGBA));
    framesSent++;
    await new Promise((r) => setTimeout(r, 100));
  }
})();

const remote = await subscribed;
const subscribeMs = Date.now() - t0;
// Count what really arrives (a second reader on the same track).
void (async () => {
  const r = new VideoStream(remote).getReader();
  for (;;) { const { done } = await r.read(); if (done) break; framesReceived++; }
})();
watcher = new ScreenWatcher(remote, {
  sampleMs: 1500,
  changeThreshold: () => 0.12,
  onChange: async (img) => {
    if (!intel.allowed('Mia', 'change')) return false;
    const t = Date.now();
    const sceneNow = scene;
    const obs = await intel.analyse(img, 'Mia', 'change');
    if (obs) analyses.push({ obs, ms: Date.now() - t, scene: sceneNow });
    return !!obs;
  },
});
await sending;
await new Promise((r) => setTimeout(r, 3000));
// On request, like "what is Mia showing right now?"
const tReq = Date.now();
const asked = watcher.latest ? await intel.analyse(watcher.latest, 'Mia', 'request', 'What is Mia showing right now?') : null;
const requestMs = Date.now() - tReq;
watcher.close();
await publisher.disconnect();
await ai.disconnect();
await new RoomServiceClient(cfg.LIVEKIT_URL.replace(/^wss?:/, 'https:'), cfg.LIVEKIT_API_KEY, cfg.LIVEKIT_API_SECRET).deleteRoom(room).catch(() => {});

console.log(renderCamera(intel.all('Mia'), 6));
const visionCalls = usage.filter((u) => u.task === 'vision');
const tokensIn = visionCalls.reduce((x, u) => x + u.inputTokens, 0);
const tokensOut = visionCalls.reduce((x, u) => x + u.outputTokens, 0);
// gemini flash-lite list price (USD per 1M tokens) – see server/src/config/ai-pricing.seed.json
const usd = (tokensIn * 0.1 + tokensOut * 0.4) / 1e6;
const checks: Array<[string, boolean]> = [
  ['real frames arrived through LiveKit', framesReceived > 100],
  ['duplicate / still frames are not sent to the model (≤ 4 change looks for 280 frames)', analyses.length >= 2 && analyses.length <= 4],
  ['the document was noticed', analyses.some((a) => /document|paper|sheet|page|rectangle|blue/i.test(`${a.obs.observed} ${a.obs.visibleObjects.join(' ')}`))],
  ['the sticky notes / diagram were noticed', [...analyses.map((a) => a.obs), asked].some((o) => !!o && /sticky|note|yellow|diagram|flow|arrow|box/i.test(`${o.observed} ${o.visibleObjects.join(' ')}`))],
  ['a later look says what changed', analyses.slice(1).some((a) => a.obs.changedSinceLast.trim().length > 0)],
  ['the on-request look answered from the current picture', !!asked && /sticky|note|yellow|diagram|arrow|box|flow/i.test(`${asked.observed} ${asked.visibleObjects.join(' ')}`)],
  ['no emotion / identity claims', !/happy|sad|angry|frustrat|nervous|mood|emotion|feel/i.test(JSON.stringify(intel.all('Mia')))],
];
for (const [n, ok] of checks) console.log(`${ok ? '  ✓' : '  ✗'} ${n}`);
const report = {
  at: new Date().toISOString(), kind: 'LIVE (LiveKit Cloud video + Gemini vision)', room,
  framesSent, framesReceived, subscribeMs, changeLooks: analyses.length, lookScenes: analyses.map((a) => a.scene), lookMs: analyses.map((a) => a.ms), requestMs,
  visionCalls: visionCalls.length, tokensIn, tokensOut, estimatedUsd: Number(usd.toFixed(6)), usdPerLook: Number((usd / Math.max(1, visionCalls.length)).toFixed(6)),
  checks: Object.fromEntries(checks), observations: intel.all('Mia'),
};
console.log(JSON.stringify({ ...report, observations: undefined }, null, 2));
mkdirSync('../eval-results', { recursive: true });
writeFileSync('../eval-results/video-livekit.json', JSON.stringify(report, null, 2));
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
