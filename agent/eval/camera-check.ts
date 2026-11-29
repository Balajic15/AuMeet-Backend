/**
 * Camera understanding with the real vision model (agent/src/screen/camera.ts): two synthetic frames of a
 * participant's camera – an empty whiteboard, then the same board with three boxes joined by arrows – while they
 * say they are drawing the payment flow. Checks that the answer is grounded in what is visible, says what changed,
 * keeps inference apart, and makes no claims about the person's identity or feelings.
 *   npx tsx eval/camera-check.ts
 */
import { config } from '../src/config.js';
import { geminiKeysFromEnv } from '../src/ai/pool.js';
import { geminiStructured, parseModels } from '../src/gemini.js';
import { CameraIntel, DEFAULT_CAMERA_POLICY, renderCamera } from '../src/screen/camera.js';
import type { Rgba } from '../src/screen/image.js';
import type { Utterance } from '../src/transcript.js';

const cfg = config();
const call = geminiStructured({ apiKeys: geminiKeysFromEnv(process.env), models: parseModels(cfg.GEMINI_MODEL, cfg.GEMINI_FALLBACK_MODELS), thinking: cfg.GEMINI_THINKING, env: process.env });

const W = 640, H = 360;
function board(drawn: boolean): Rgba {
  const d = new Uint8Array(W * H * 4);
  const px = (x: number, y: number, v: number) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    d[i] = d[i + 1] = d[i + 2] = v;
    d[i + 3] = 255;
  };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) px(x, y, x < 20 || x > W - 20 || y < 20 || y > H - 20 ? 90 : 245); // board + frame
  if (drawn) {
    const box = (x0: number, y0: number) => {
      for (let t = 0; t < 4; t++) for (let x = x0; x < x0 + 120; x++) { px(x, y0 + t, 20); px(x, y0 + 80 - t, 20); }
      for (let t = 0; t < 4; t++) for (let y = y0; y < y0 + 80; y++) { px(x0 + t, y, 20); px(x0 + 120 - t, y, 20); }
    };
    box(50, 140); box(260, 140); box(470, 140);
    const arrow = (x0: number, x1: number) => {
      for (let t = -2; t <= 2; t++) for (let x = x0; x < x1; x++) px(x, 180 + t, 20);
      for (let k = 0; k < 14; k++) for (let t = -2; t <= 2; t++) { px(x1 - k, 180 - k + t, 20); px(x1 - k, 180 + k + t, 20); }
    };
    arrow(172, 258); arrow(382, 468);
  }
  return { data: d, width: W, height: H };
}

const said: Utterance[] = [
  { id: 1, speakerId: 'ravi', speakerName: 'Ravi', userId: null, isAgent: false, channel: 'voice', text: 'Let me draw the payment flow on the whiteboard: app, outbox worker, vendor API.', language: 'en', at: Date.now() } as Utterance,
];
let t = Date.now();
const intel = new CameraIntel({ call, policy: () => DEFAULT_CAMERA_POLICY, transcript: () => said, now: () => t });

const first = await intel.analyse(board(false), 'Ravi', 'request', 'What is Ravi doing?');
t += 30_000;
const second = await intel.analyse(board(true), 'Ravi', 'request', 'What is Ravi doing right now?');
console.log(renderCamera(intel.all('Ravi')));

let failures = 0;
const check = (name: string, ok: boolean) => {
  if (!ok) failures++;
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}`);
};
const text2 = JSON.stringify(second ?? {}).toLowerCase();
check('first look: an empty board, nothing invented', !!first && !/box|arrow|diagram/i.test(first.observed));
check('second look: boxes / arrows / a diagram observed', !!second && /box|rectangle|arrow|diagram|flow/i.test(`${second.observed} ${second.visibleObjects.join(' ')}`));
check('says what changed since the previous look', !!second && second.changedSinceLast.trim().length > 0);
check('connects it with the conversation only as an inference', !!second && /payment|flow|outbox|vendor/i.test(second.interpretation) && !/payment|outbox|vendor/i.test(second.observed));
check('no identity, emotion or intention claims', !/happy|sad|angry|frustrat|confident|nervous|stress|emotion|feel|mood|look(s)? (tired|young|old)/i.test(text2));
console.log(failures ? `\n${failures} failed` : '\nALL PASS');
process.exit(failures ? 1 : 0);
