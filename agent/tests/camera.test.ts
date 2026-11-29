import { describe, expect, it } from 'vitest';
import { CAMERA_SYSTEM, CameraIntel, DEFAULT_CAMERA_POLICY, renderCamera, type CameraOutput, type CameraPolicy } from '../src/screen/camera.js';
import type { Utterance } from '../src/transcript.js';

/*
 * Camera understanding (agent/src/screen/camera.ts): looks only on request unless the host enabled continuous looks,
 * within rate limits; each look sees the previous one (what changed) and the conversation; observation and inference
 * stay labelled apart; the rules forbid identity / emotion judgements.
 */

const frame = { data: new Uint8Array(4 * 8 * 8).fill(120), width: 8, height: 8 };
const said: Utterance[] = [{ id: 1, speakerId: 'ravi', speakerName: 'Ravi', userId: null, isAgent: false, channel: 'voice', text: 'Let me draw the payment flow.', language: 'en', at: Date.UTC(2026, 10, 29, 10) } as Utterance];

function setup(policy: Partial<CameraPolicy> = {}) {
  let t = 1_000_000;
  const calls: Array<{ system: string; prompt: string; images?: unknown[]; task?: string }> = [];
  const replies: CameraOutput[] = [];
  const intel = new CameraIntel({
    call: (async (_s: unknown, opts: { system: string; prompt: string; images?: unknown[]; task?: string }) => {
      calls.push(opts);
      return replies.shift() ?? { observed: '', visibleObjects: [], visibleText: [], changedSinceLast: '', interpretation: '', relatedToDiscussion: false, confidence: 'low', nothingToReport: true };
    }) as never,
    policy: () => ({ ...DEFAULT_CAMERA_POLICY, ...policy }),
    transcript: () => said,
    now: () => t,
  });
  return { intel, calls, replies, advance: (ms: number) => (t += ms) };
}

const look = (o: Partial<CameraOutput>): CameraOutput => ({ observed: '', visibleObjects: [], visibleText: [], changedSinceLast: '', interpretation: '', relatedToDiscussion: true, confidence: 'high', nothingToReport: false, ...o });

describe('camera understanding', () => {
  it('looks on request with the picture, the conversation and the previous look, and says what changed', async () => {
    const { intel, calls, replies, advance } = setup();
    replies.push(look({ observed: 'Draws three boxes on a whiteboard', visibleText: ['API', 'Queue'] }));
    const first = await intel.analyse(frame, 'Ravi', 'request', 'what is Ravi doing?');
    expect(first?.observed).toBe('Draws three boxes on a whiteboard');
    expect(calls[0]!.task).toBe('vision');
    expect(calls[0]!.images).toHaveLength(1);
    expect(calls[0]!.prompt).toContain('Let me draw the payment flow.');
    expect(calls[0]!.prompt).toContain('PREVIOUS LOOK: none');
    expect(calls[0]!.prompt).toContain('what is Ravi doing?');

    advance(20_000);
    replies.push(look({ observed: 'Adds an arrow from API to Queue', changedSinceLast: 'A new arrow between the boxes', interpretation: 'probably showing the retry path they mention' }));
    await intel.analyse(frame, 'Ravi', 'request');
    expect(calls[1]!.prompt).toMatch(/PREVIOUS LOOK \(20s ago\)[\s\S]*Draws three boxes on a whiteboard[\s\S]*API \| Queue/);
    const text = renderCamera(intel.all('Ravi'));
    expect(text).toContain('Observed: Adds an arrow from API to Queue');
    expect(text).toContain('Changed since the previous look: A new arrow between the boxes');
    expect(text).toContain('Possible meaning (inference, not observed): probably showing the retry path');
  });

  it('does not look on picture changes unless the host enabled continuous looks, and then within the limits', async () => {
    const off = setup();
    expect(off.intel.allowed('Ravi', 'change')).toBe(false);
    expect(await off.intel.analyse(frame, 'Ravi', 'change')).toBeNull();
    expect(off.calls).toHaveLength(0);

    const on = setup({ continuous: true, minIntervalSeconds: 30, maxPerTenMinutes: 2 });
    expect(await on.intel.analyse(frame, 'Ravi', 'change')).not.toBeNull();
    on.advance(10_000);
    expect(on.intel.allowed('Ravi', 'change')).toBe(false); // too soon
    on.advance(30_000);
    await on.intel.analyse(frame, 'Ravi', 'change');
    on.advance(60_000);
    expect(on.intel.allowed('Ravi', 'change')).toBe(false); // 2 per 10 minutes used
    expect(on.intel.allowed('Ravi', 'request')).toBe(true); // someone asking still gets an answer
    on.advance(10 * 60_000);
    expect(on.intel.allowed('Ravi', 'change')).toBe(true);
  });

  it('turned off by the host: no looks at all', async () => {
    const { intel, calls } = setup({ enabled: false });
    expect(await intel.analyse(frame, 'Ravi', 'request')).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('an uneventful picture is reported as nothing notable, never as invented activity', async () => {
    const { intel, replies } = setup();
    replies.push(look({ nothingToReport: true, observed: '', confidence: 'medium' }));
    await intel.analyse(frame, 'Asha', 'request');
    expect(renderCamera(intel.all('Asha'))).toContain('Observed: nothing notable');
  });

  it('the rules keep observation apart from inference and forbid identity, emotion and intention judgements', () => {
    expect(CAMERA_SYSTEM).toMatch(/Never identify who someone is/);
    expect(CAMERA_SYSTEM).toMatch(/never judge emotions, mood, intentions/);
    expect(CAMERA_SYSTEM).toMatch(/Keep observation and inference apart/);
  });
});
