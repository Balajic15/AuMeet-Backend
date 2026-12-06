import { describe, expect, it, vi, afterEach } from 'vitest';
import { AudioFrame } from '@livekit/rtc-node';
import { initializeLogger } from '@livekit/agents';
import { decodeAudio, decodeSpeak, decodeVideo, encodeAudio, encodeFrame, encodeJson, encodeSpeak, encodeVideo, FrameReader, FrameType, i420ToRgba, MAX_FRAME_BYTES, type AudioChunk, type BotEvent, type ControlCommand, type VideoChunk, type WatchCommand } from '../src/zoom/protocol.js';
import { joinConfig, type BotApi, type LiveState, type ZoomJob } from '../src/zoom/api.js';
import type { NativeBot } from '../src/zoom/native.js';
import { runZoomSession } from '../src/zoom/session.js';
import { ZoomAudioOutput, ZoomRoom, ZOOM_SPEAK_RATE } from '../src/room/zoom.js';
import { isFrameFeed, type MeetingRoom, type Person, type RoomHandlers, type VideoSource } from '../src/room/types.js';
import type { Rgba } from '../src/screen/image.js';

// The bot initialises the framework's logger at start (zoom/main.ts); so do the tests.
initializeLogger({ pretty: false, level: 'error' });
afterEach(() => vi.useRealTimers());

const pcm = (n: number, v = 1000) => new Int16Array(n).fill(v);

describe('frames between the bot and the Zoom program', () => {
  it('survive arbitrary pipe chunking', () => {
    const audio: AudioChunk = { userId: 16778240, sampleRate: 32000, channels: 1, pcm: pcm(320, 7) };
    const stream = Buffer.concat([encodeJson(FrameType.EVENT, { event: 'user_join', id: 16778240, name: 'Ravi' }), encodeAudio(audio), encodeFrame(FrameType.LEAVE)]);
    const reader = new FrameReader();
    const frames = [];
    for (let i = 0; i < stream.length; i += 7) frames.push(...reader.push(stream.subarray(i, i + 7)));
    expect(frames.map((f) => f.type)).toEqual([FrameType.EVENT, FrameType.AUDIO, FrameType.LEAVE]);
    expect(JSON.parse(frames[0]!.payload.toString())).toEqual({ event: 'user_join', id: 16778240, name: 'Ravi' });
    const back = decodeAudio(frames[1]!.payload);
    expect(back).toMatchObject({ userId: 16778240, sampleRate: 32000, channels: 1 });
    expect([...back.pcm]).toEqual([...audio.pcm]);
    const speak = decodeSpeak(encodeSpeak(32000, pcm(640, -3)).subarray(5));
    expect(speak.sampleRate).toBe(32000);
    expect(speak.pcm.length).toBe(640);
  });

  it('refuse a broken stream instead of allocating without bound', () => {
    const head = Buffer.alloc(5);
    head.writeUInt8(FrameType.AUDIO, 0);
    head.writeUInt32LE(MAX_FRAME_BYTES + 1, 1);
    expect(() => new FrameReader().push(head)).toThrow(/out of sync/);
  });

  it('carry video pictures (a megabyte and more) through arbitrary chunking', () => {
    const w = 1280, h = 720;
    const i420 = new Uint8Array(w * h * 1.5).map((_, i) => i % 251);
    const stream = Buffer.concat([encodeVideo({ userId: 7, kind: 'screen', width: w, height: h, i420 }), encodeJson(FrameType.EVENT, { event: 'log', level: 'info', msg: 'x' })]);
    const reader = new FrameReader();
    const frames = [];
    for (let i = 0; i < stream.length; i += 65536) frames.push(...reader.push(stream.subarray(i, i + 65536)));
    expect(frames.map((f) => f.type)).toEqual([FrameType.VIDEO, FrameType.EVENT]);
    const v = decodeVideo(frames[0]!.payload);
    expect(v).toMatchObject({ userId: 7, kind: 'screen', width: w, height: h });
    expect(Buffer.from(v.i420).equals(Buffer.from(i420))).toBe(true);
    expect(() => decodeVideo(Buffer.alloc(9))).toThrow();
  });

  it('turn I420 into RGBA (white, black, red)', () => {
    const px = (y: number, u: number, v: number) => [...i420ToRgba({ width: 2, height: 2, i420: new Uint8Array([y, y, y, y, u, v]) }).data.slice(0, 4)];
    expect(px(235, 128, 128)).toEqual([255, 255, 255, 255]);
    expect(px(16, 128, 128)).toEqual([0, 0, 0, 255]);
    const [r, g, b] = px(81, 90, 240);
    expect(r).toBeGreaterThan(240);
    expect(g).toBeLessThan(15);
    expect(b).toBeLessThan(15);
  });

  it('use the passcode the host typed, else the invite link pwd', () => {
    const job = { signature: 's', meetingNumber: '1', passcode: '', linkPwd: 'pwd', obfToken: 'o', botName: 'Maaya' } as ZoomJob;
    expect(joinConfig(job).passcode).toBe('pwd');
    expect(joinConfig({ ...job, passcode: '4242' }).passcode).toBe('4242');
  });
});

describe("Maaya's voice into Zoom", () => {
  /** A clock the test moves by hand. */
  const clock = () => {
    let t = 1_000;
    return { now: () => t, advance: (ms: number) => (t += ms) };
  };

  it('starts at once with a small lead, then follows the clock in 20 ms frames, and reports the segment as played', async () => {
    const c = clock();
    const sent: number[] = [];
    const out = new ZoomAudioOutput((p) => sent.push(p.length), { now: c.now, leadMs: 40 });
    const finished: Array<{ playbackPosition: number; interrupted: boolean }> = [];
    out.on('playbackFinished', (e) => finished.push(e));
    await out.captureFrame(new AudioFrame(pcm(6400), ZOOM_SPEAK_RATE, 1, 6400)); // 200 ms
    out.flush();
    // The first frame plus 40 ms of lead go out as soon as the audio exists – no waiting for a timer.
    expect(sent).toEqual([640, 640, 640]);
    c.advance(20);
    out.tick();
    expect(sent.length).toBe(4);
    for (let i = 0; i < 20; i++) {
      c.advance(10);
      out.tick();
    }
    expect(sent.length).toBe(10);
    expect(sent.every((n) => n === 640)).toBe(true);
    expect(finished).toEqual([{ playbackPosition: 0.2, interrupted: false }]);
    out.close();
  });

  it('catches up after a late timer without losing audio, and reports the gap', async () => {
    const c = clock();
    const sent: number[] = [];
    const gaps: Array<{ kind: string; ms: number }> = [];
    const out = new ZoomAudioOutput((p) => sent.push(p.length), { now: c.now, leadMs: 40, onGap: (g) => gaps.push(g) });
    await out.captureFrame(new AudioFrame(pcm(16_000), ZOOM_SPEAK_RATE, 1, 16_000)); // 500 ms
    out.flush();
    expect(sent.length).toBe(3);
    // Ticks that come late but within the lead: no gap.
    c.advance(45);
    out.tick();
    expect(gaps).toEqual([]);
    // The event loop was busy for 200 ms: Zoom ran dry; the rest goes on from now, nothing skipped.
    c.advance(200);
    out.tick();
    expect(gaps).toHaveLength(1);
    expect(gaps[0]!.kind).toBe('late');
    expect(gaps[0]!.ms).toBeGreaterThan(100);
    for (let i = 0; i < 60; i++) {
      c.advance(10);
      out.tick();
    }
    expect(sent.length).toBe(25); // every frame of the 500 ms
    expect(gaps).toHaveLength(1);
    out.close();
  });

  it('reports when the voice could not keep up mid-reply, and resumes without a burst', async () => {
    const c = clock();
    const sent: number[] = [];
    const gaps: Array<{ kind: string }> = [];
    const out = new ZoomAudioOutput((p) => sent.push(p.length), { now: c.now, leadMs: 40, onGap: (g) => gaps.push(g) });
    await out.captureFrame(new AudioFrame(pcm(1280), ZOOM_SPEAK_RATE, 1, 1280)); // 40 ms, then nothing for a while
    for (let i = 0; i < 10; i++) {
      c.advance(10);
      out.tick();
    }
    expect(gaps.map((g) => g.kind)).toEqual(['starved']);
    await out.captureFrame(new AudioFrame(pcm(6400), ZOOM_SPEAK_RATE, 1, 6400)); // 200 ms more
    // Resumes with the lead only, not everything at once (an interruption must still be able to stop it).
    expect(sent.length).toBe(2 + 3);
    out.close();
  });

  it('stops at once when interrupted, reporting what was heard', async () => {
    const c = clock();
    const sent: number[] = [];
    const out = new ZoomAudioOutput((p) => sent.push(p.length), { now: c.now, leadMs: 0 });
    const finished: Array<{ playbackPosition: number; interrupted: boolean }> = [];
    out.on('playbackFinished', (e) => finished.push(e));
    await out.captureFrame(new AudioFrame(pcm(6400), ZOOM_SPEAK_RATE, 1, 6400)); // 200 ms
    out.flush();
    c.advance(20);
    out.tick();
    out.clearBuffer();
    c.advance(20);
    out.tick();
    expect(sent.length).toBe(2);
    expect(finished).toEqual([{ playbackPosition: 0.04, interrupted: true }]);
    out.close();
  });

  it('resamples voices at other rates (the TTS speaks 24 kHz)', async () => {
    const c = clock();
    const sent: Int16Array[] = [];
    const out = new ZoomAudioOutput(
      (p, rate) => {
        expect(rate).toBe(ZOOM_SPEAK_RATE);
        sent.push(p);
      },
      { now: c.now },
    );
    for (let i = 0; i < 10; i++) await out.captureFrame(new AudioFrame(pcm(480), 24000, 1, 480)); // 10 × 20 ms
    out.flush();
    for (let i = 0; i < 30; i++) {
      c.advance(10);
      out.tick();
    }
    const samples = sent.reduce((n, p) => n + p.length, 0);
    expect(samples).toBeGreaterThanOrEqual(5800); // ~200 ms at 32 kHz (resampler latency aside)
    expect(sent.every((p) => p.length === 640)).toBe(true);
    out.close();
  });
});

/** The Zoom program as the session sees it. */
function fakeNative() {
  const events: Array<(e: BotEvent) => void> = [];
  const audio: Array<(a: AudioChunk) => void> = [];
  const video: Array<(v: VideoChunk) => void> = [];
  let exit!: (code: number | null) => void;
  const n = {
    spoken: 0,
    chats: [] as string[],
    controls: [] as ControlCommand[],
    watches: [] as WatchCommand[],
    onVideo: (cb: (v: VideoChunk) => void) => video.push(cb),
    control: (c: ControlCommand) => void n.controls.push(c),
    watch: (c: WatchCommand) => void n.watches.push(c),
    sendVideo: (v: VideoChunk) => video.forEach((cb) => cb(v)),
    leaves: 0,
    killed: false,
    exited: new Promise<number | null>((r) => (exit = r)),
    onEvent: (cb: (e: BotEvent) => void) => events.push(cb),
    onAudio: (cb: (a: AudioChunk) => void) => audio.push(cb),
    speak: () => void n.spoken++,
    chat: (t: string) => void n.chats.push(t),
    leave: () => {
      n.leaves++;
    },
    kill: () => {
      n.killed = true;
      exit(null);
    },
    emit: (e: BotEvent) => events.forEach((cb) => cb(e)),
    sendAudio: (a: AudioChunk) => audio.forEach((cb) => cb(a)),
    exit: (code: number) => exit(code),
  };
  return n;
}

function recorder() {
  const log: string[] = [];
  const h: RoomHandlers = {
    join: (p) => log.push(`join ${p.identity} ${p.name}`),
    leave: (p) => log.push(`leave ${p.identity}`),
    changed: () => {},
    audio: (p, open) => {
      log.push(`audio ${p.identity}`);
      void (async () => {
        const reader = open().getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          log.push(`frame ${value.sampleRate} ${value.samplesPerChannel}`);
        }
      })();
    },
    audioEnded: (id) => log.push(`audioEnded ${id}`),
    video: () => {},
    videoEnded: () => {},
    chat: (p, t) => log.push(`chat ${p.name}: ${t}`),
    copilot: () => {},
    settings: (raw) => log.push(`settings ${raw}`),
    issueChanged: () => log.push('issueChanged'),
    reconnected: () => {},
  };
  return { log, h };
}

describe('a Zoom call as a meeting room', () => {
  it('turns Zoom participants into people (never AuMeet accounts) with their own 16 kHz audio', async () => {
    const native = fakeNative();
    const room = new ZoomRoom({ info: { meetingCode: 'abc-defg-hij', title: 'Sync', proactive: true }, sessionId: 'ZM_1', native: native as unknown as NativeBot });
    const { log, h } = recorder();
    await room.connect(h);
    native.emit({ event: 'user_join', id: 16778240, name: 'Ravi' });
    // 500 ms of 32 kHz audio (the resampler keeps its first few milliseconds back).
    for (let i = 0; i < 50; i++) native.sendAudio({ userId: 16778240, sampleRate: 32000, channels: 1, pcm: pcm(320) });
    await new Promise((r) => setTimeout(r, 20));
    expect(room.people()).toEqual<Person[]>([{ identity: 'zoom:16778240', name: 'Ravi', userId: null, transcribe: true, shared: false, screenAi: false, cameraAi: false }]);
    expect(log[0]).toBe('join zoom:16778240 Ravi');
    expect(log[1]).toBe('audio zoom:16778240');
    const frames = log.filter((l) => l.startsWith('frame '));
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((f) => f.startsWith('frame 16000 '))).toBe(true);

    native.emit({ event: 'chat', from: 16778240, name: 'Ravi', text: 'Maaya, what did we decide?' });
    await room.sendChat('We decided to ship on Friday.');
    expect(log).toContain('chat Ravi: Maaya, what did we decide?');
    expect(native.chats).toEqual(['We decided to ship on Friday.']);

    native.emit({ event: 'user_left', id: 16778240 });
    expect(log.slice(-2)).toEqual(['audioEnded zoom:16778240', 'leave zoom:16778240']);
    expect(room.people()).toEqual([]);
  });

  it('passes on the host settings once, and Jira changes made in the panel', async () => {
    const native = fakeNative();
    const room = new ZoomRoom({ info: { meetingCode: 'abc-defg-hij', title: 'Sync', proactive: true }, sessionId: 'ZM_1', native: native as unknown as NativeBot });
    const { log, h } = recorder();
    await room.connect(h);
    const live = (issuesAt: number): LiveState => ({ leave: false, settings: { aiProactive: false, aiReplyMode: 'any', aiFacilitator: false, prepVersion: 1 }, issuesAt });
    room.applyLive(live(100));
    room.applyLive(live(100));
    room.applyLive(live(200));
    expect(log.filter((l) => l.startsWith('settings')).length).toBe(1);
    expect(log.filter((l) => l === 'issueChanged').length).toBe(1);
  });
});

const zoomRoom = (native: ReturnType<typeof fakeNative>) =>
  new ZoomRoom({ info: { meetingCode: 'abc-defg-hij', title: 'Sync', proactive: true }, sessionId: 'ZM_1', native: native as unknown as NativeBot });
const settings = (aiVision: boolean): LiveState => ({ leave: false, settings: { aiProactive: true, aiReplyMode: 'named', aiFacilitator: false, prepVersion: 1, aiVision }, issuesAt: 0 });

describe('Maaya seeing cameras and shared screens in Zoom', () => {
  it('sees nobody until the host allows it, then everyone (and stops when switched off)', async () => {
    const native = fakeNative();
    const room = zoomRoom(native);
    const changed: string[] = [];
    const { h } = recorder();
    await room.connect({ ...h, changed: (p, keys) => changed.push(`${p.name} ${keys.join(',')} ${p.cameraAi}`) });
    native.emit({ event: 'user_join', id: 1, name: 'Ravi' });
    expect(room.person('zoom:1')).toMatchObject({ screenAi: false, cameraAi: false });
    room.applyLive(settings(true));
    expect(changed).toEqual(['Ravi screenAi,cameraAi true']);
    native.emit({ event: 'user_join', id: 2, name: 'Asha' });
    expect(room.person('zoom:2')).toMatchObject({ screenAi: true, cameraAi: true });
    room.applyLive(settings(false));
    expect(room.people().every((p) => !p.cameraAi && !p.screenAi)).toBe(true);
  });

  it("receives a camera only when asked, as RGBA pictures, and ends it when they leave", async () => {
    const native = fakeNative();
    const room = zoomRoom(native);
    const got: Array<{ who: string; kind: string; source: VideoSource }> = [];
    const ended: string[] = [];
    const { h } = recorder();
    await room.connect({ ...h, video: (p, kind, source) => got.push({ who: p.identity, kind, source }), videoEnded: (id, kind) => ended.push(`${id} ${kind}`) });
    native.emit({ event: 'user_join', id: 1, name: 'Ravi' });
    const pic: VideoChunk = { userId: 1, kind: 'camera', width: 2, height: 2, i420: new Uint8Array([235, 235, 235, 235, 128, 128]) };
    native.sendVideo(pic);
    expect(got).toEqual([]); // not asked for: ignored
    room.wantVideo('zoom:1', 'camera', true);
    expect(native.watches).toEqual([{ userId: 1, kind: 'camera', everyMs: 1500, on: true }]);
    native.sendVideo(pic);
    native.sendVideo(pic);
    expect(got.length).toBe(1);
    expect(isFrameFeed(got[0]!.source)).toBe(true);
    const reader = (got[0]!.source as { frames: ReadableStream<Rgba> }).frames.getReader();
    const first = await reader.read();
    expect(first.value).toMatchObject({ width: 2, height: 2 });
    expect([...first.value!.data.slice(0, 4)]).toEqual([255, 255, 255, 255]);
    native.emit({ event: 'user_left', id: 1 });
    expect(native.watches.at(-1)).toMatchObject({ userId: 1, kind: 'camera', on: false });
    expect(ended).toEqual(['zoom:1 camera']);
  });

  it('receives a shared screen once they share, from the share source Zoom names', async () => {
    const native = fakeNative();
    const room = zoomRoom(native);
    const ended: string[] = [];
    const { h } = recorder();
    await room.connect({ ...h, videoEnded: (id, kind) => ended.push(`${id} ${kind}`) });
    native.emit({ event: 'user_join', id: 1, name: 'Ravi' });
    room.wantVideo('zoom:1', 'screen', true);
    expect(native.watches).toEqual([]); // not sharing yet
    native.emit({ event: 'share', id: 1, source: 99, on: true });
    expect(native.watches).toEqual([{ userId: 1, kind: 'screen', source: 99, everyMs: 1000, on: true }]);
    native.sendVideo({ userId: 1, kind: 'screen', width: 2, height: 2, i420: new Uint8Array(6) });
    native.emit({ event: 'share', id: 1, source: 99, on: false });
    expect(native.watches.at(-1)).toMatchObject({ userId: 1, kind: 'screen', on: false });
    expect(ended).toEqual(['zoom:1 screen']);
  });
});

describe('Maaya running a Zoom call (host controls)', () => {
  it('refuses without asking Zoom when she is not host or co-host, and says how to fix it', async () => {
    const native = fakeNative();
    const room = zoomRoom(native);
    await room.connect(recorder().h);
    native.emit({ event: 'user_join', id: 1, name: 'Ravi', role: 'host' });
    const r = await room.controls.run('mute_all', {});
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/co-host/);
    expect(native.controls).toEqual([]);
  });

  it('knows roles and hands, runs a control on a person and reports Zoom\'s answer in words', async () => {
    const native = fakeNative();
    const room = zoomRoom(native);
    const notes: string[] = [];
    await room.connect({ ...recorder().h, controlsChanged: (n) => notes.push(n) });
    native.emit({ event: 'user_join', id: 1, name: 'Ravi', role: 'host' });
    native.emit({ event: 'user_join', id: 2, name: 'Asha', role: 'none' });
    native.emit({ event: 'role', id: 50, role: 'cohost', self: true });
    native.emit({ event: 'hand', id: 2, raised: true });
    expect(room.controls.state()).toEqual({
      selfRole: 'cohost',
      people: [
        { identity: 'zoom:1', name: 'Ravi', role: 'host', handRaised: false },
        { identity: 'zoom:2', name: 'Asha', role: 'none', handRaised: true },
      ],
      waiting: [],
    });
    expect(notes).toEqual([expect.stringMatching(/co-host/), 'Asha raised their hand']);

    const muted = room.controls.run('mute', { identity: 'zoom:2' });
    expect(native.controls[0]).toEqual({ id: 'c1', action: 'mute', userId: 2 });
    native.emit({ event: 'control', id: 'c1', ok: true, code: 0 });
    expect(await muted).toEqual({ ok: true, code: 0 });

    const locked = room.controls.run('lock', {}, { on: true });
    expect(native.controls[1]).toEqual({ id: 'c2', action: 'lock', on: true });
    native.emit({ event: 'control', id: 'c2', ok: false, code: 12 });
    expect((await locked).error).toMatch(/host/);

    expect((await room.controls.run('remove', { identity: 'zoom:9' })).error).toMatch(/not in the meeting/);
  });

  it('tells the meeting who is waiting, and admits them by their waiting-room id', async () => {
    const native = fakeNative();
    const room = zoomRoom(native);
    const notes: string[] = [];
    await room.connect({ ...recorder().h, controlsChanged: (n, kind) => notes.push(`${kind}: ${n}`) });
    native.emit({ event: 'role', id: 50, role: 'host', self: true });
    native.emit({ event: 'waiting_join', id: 77, name: 'Priya' });
    native.emit({ event: 'waiting_join', id: 77, name: 'Priya' }); // a rename re-announces: told once
    expect(notes.filter((n) => n.startsWith('waiting_join'))).toEqual(['waiting_join: Priya is waiting in the Zoom waiting room']);
    expect(room.controls.state().waiting).toEqual([{ id: 77, name: 'Priya' }]);
    const admitted = room.controls.run('admit', { waitingId: 77 });
    expect(native.controls[0]).toEqual({ id: 'c1', action: 'admit', userId: 77 });
    native.emit({ event: 'control', id: 'c1', ok: true, code: 0 });
    expect((await admitted).ok).toBe(true);
    native.emit({ event: 'waiting_left', id: 77 });
    expect(room.controls.state().waiting).toEqual([]);
  });

  it('reports a control Zoom never answers as failed', async () => {
    vi.useFakeTimers();
    const native = fakeNative();
    const room = zoomRoom(native);
    await room.connect(recorder().h);
    native.emit({ event: 'role', id: 50, role: 'host', self: true });
    const r = room.controls.run('mute_all', {});
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await r).toMatchObject({ ok: false, error: 'Zoom did not answer' });
  });
});

describe('leaving a Zoom call', () => {
  const info = { meetingCode: 'abc-defg-hij', title: 'Sync', proactive: true };
  /** Enough of a voice session for the room to wire its output. */
  const fakeSession = () => ({ output: { audio: null as unknown }, start: async () => {} }) as never;

  it('says goodbye first when the host asks her to leave, and leaves once it has been heard', async () => {
    const native = fakeNative();
    const room = new ZoomRoom({ info, sessionId: 'ZM_1', native: native as unknown as NativeBot, farewellTailMs: 0 });
    await room.connect(recorder().h);
    await room.startSession(fakeSession(), {} as never);
    let said = 0;
    let heard!: () => void;
    room.setFarewell(() => new Promise<void>((r) => ((said += 1), (heard = r))));
    room.shutdown('the host asked Maaya to leave', { farewell: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(said).toBe(1);
    expect(native.leaves).toBe(0); // still saying goodbye
    heard();
    await vi.waitFor(() => expect(native.leaves).toBe(1));
    room.shutdown('asked again');
    expect(native.leaves).toBe(1); // once
    await room.finish();
  });

  it('leaves anyway when the goodbye takes too long or fails', async () => {
    for (const say of [() => new Promise<void>(() => {}), () => Promise.reject(new Error('model down'))]) {
      const native = fakeNative();
      const room = new ZoomRoom({ info, sessionId: 'ZM_1', native: native as unknown as NativeBot, farewellMaxMs: 30, farewellTailMs: 0 });
      await room.connect(recorder().h);
      await room.startSession(fakeSession(), {} as never);
      room.setFarewell(say);
      room.shutdown('the host asked Maaya to leave', { farewell: true });
      await vi.waitFor(() => expect(native.leaves).toBe(1));
      await room.finish();
    }
  });

  it('leaves at once when there is nothing to say goodbye with (no voice yet) or no goodbye was asked for', async () => {
    const native = fakeNative();
    const room = new ZoomRoom({ info, sessionId: 'ZM_1', native: native as unknown as NativeBot });
    await room.connect(recorder().h);
    let said = 0;
    room.setFarewell(async () => void (said += 1));
    room.shutdown('the host asked Maaya to leave', { farewell: true }); // not in the call with a voice yet
    expect(native.leaves).toBe(1);
    expect(said).toBe(0);
  });

  it('counts voice Zoom did not take, and carries on in the same meeting after Zoom reconnects', async () => {
    const native = fakeNative();
    const room = new ZoomRoom({ info, sessionId: 'ZM_1', native: native as unknown as NativeBot });
    const gaps: Array<{ kind: string; ms: number }> = [];
    let reconnected = 0;
    const { h } = recorder();
    await room.connect({ ...h, playoutGap: (g) => gaps.push(g), reconnected: () => void (reconnected += 1) });
    native.emit({ event: 'voice_lost', ms: 240 });
    expect(gaps).toEqual([{ kind: 'refused', ms: 240 }]);
    native.emit({ event: 'status', status: 'in_meeting' }); // the first join: not a reconnect
    expect(reconnected).toBe(0);
    native.emit({ event: 'reconnecting' });
    native.emit({ event: 'status', status: 'in_meeting' });
    expect(reconnected).toBe(1);
    expect(native.leaves).toBe(0);
  });
});

describe('a Zoom session', () => {
  const job: ZoomJob = { code: 'abc-defg-hij', title: 'Sync', meetingNumber: '81234567890', passcode: '1', linkPwd: '', signature: 's', obfToken: 'o', botName: 'Maaya', proactive: true };

  function fakeApi(answers: Array<LiveState | null> = []) {
    const calls: Array<{ status: string; error?: string }> = [];
    const api: BotApi = {
      claim: async () => null,
      status: async (_code, status, error) => {
        calls.push({ status, ...(error ? { error } : {}) });
        if (status === 'ended' || status === 'failed') return null;
        return answers.shift() ?? { leave: false, issuesAt: 0 };
      },
    };
    return { api, calls };
  }

  it('reports progress, leaves when the host asks, and finishes the meeting before reporting the end', async () => {
    const native = fakeNative();
    // waiting_permission, in_meeting, then a heartbeat that says the host pressed Leave.
    const { api, calls } = fakeApi([{ leave: false, issuesAt: 0 }, { leave: false, issuesAt: 0 }, { leave: true, issuesAt: 0 }]);
    let finished = false;
    const s = runZoomSession(job, {
      api,
      vad: {} as never,
      startNative: () => native as unknown as NativeBot,
      runMeeting: async (room: MeetingRoom) => {
        room.onShutdown(() => {
          finished = true;
        });
      },
      log: () => {},
      heartbeatMs: 5,
    });
    native.emit({ event: 'status', status: 'waiting_permission' });
    native.emit({ event: 'status', status: 'in_meeting' });
    await vi.waitFor(() => expect(native.leaves).toBe(1));
    native.emit({ event: 'status', status: 'ended' });
    native.exit(0);
    expect(await s.done).toEqual({ status: 'ended' });
    expect(finished).toBe(true);
    expect(calls.map((c) => c.status)).toEqual(['waiting_permission', 'in_meeting', 'in_meeting', 'ended']);
  });

  it('reports waiting for the host / in the waiting room, keeps reporting while she waits, and leaves if asked then', async () => {
    const native = fakeNative();
    // waiting_host, waiting_room, then a heartbeat (still in the waiting room) that says the host pressed Leave.
    const { api, calls } = fakeApi([{ leave: false, issuesAt: 0 }, { leave: false, issuesAt: 0 }, { leave: true, issuesAt: 0 }]);
    const logged: string[] = [];
    const s = runZoomSession(job, {
      api,
      vad: {} as never,
      startNative: () => native as unknown as NativeBot,
      runMeeting: async () => {},
      log: (msg, extra) => logged.push(`${msg} ${String(extra?.['status'] ?? extra?.['ok'] ?? '')}`),
      heartbeatMs: 5,
      leaveGraceMs: 10,
    });
    native.emit({ event: 'auth', ok: true, code: 0 });
    native.emit({ event: 'status', status: 'connecting' });
    native.emit({ event: 'status', status: 'waiting_host' });
    native.emit({ event: 'status', status: 'waiting_room' });
    await vi.waitFor(() => expect(native.leaves).toBe(1));
    native.exit(0);
    expect(await s.done).toEqual({ status: 'ended' });
    expect(calls.map((c) => c.status)).toEqual(['waiting_host', 'waiting_room', 'waiting_room', 'ended']);
    // Every step of the join is in the log.
    expect(logged).toEqual(expect.arrayContaining(['zoom auth true', 'zoom status connecting', 'zoom status waiting_host', 'zoom status waiting_room']));
  });

  it('checks in from the start, so she leaves when asked while Zoom is still connecting', async () => {
    const native = fakeNative();
    const { api, calls } = fakeApi([{ leave: true, issuesAt: 0 }]);
    const s = runZoomSession(job, { api, vad: {} as never, startNative: () => native as unknown as NativeBot, runMeeting: async () => {}, log: () => {}, heartbeatMs: 5, leaveGraceMs: 10 });
    native.emit({ event: 'auth', ok: true, code: 0 });
    native.emit({ event: 'status', status: 'connecting' });
    await vi.waitFor(() => expect(native.leaves).toBe(1));
    native.exit(0);
    expect(await s.done).toEqual({ status: 'ended' });
    expect(calls.map((c) => c.status)).toEqual(['joining', 'ended']);
  });

  it('gives up with a readable reason when nobody lets Maaya in', async () => {
    const native = fakeNative();
    const { api, calls } = fakeApi();
    const s = runZoomSession(job, { api, vad: {} as never, startNative: () => native as unknown as NativeBot, runMeeting: async () => {}, log: () => {}, joinTimeoutMs: 10, leaveGraceMs: 10 });
    expect(await s.done).toMatchObject({ status: 'failed', error: expect.stringMatching(/not let into the Zoom call/) });
    expect(native.leaves).toBe(1);
    expect(native.killed).toBe(true);
    expect(calls.at(-1)).toMatchObject({ status: 'failed' });
  });

  it('reports why Zoom refused the join', async () => {
    const native = fakeNative();
    const { api } = fakeApi();
    const s = runZoomSession(job, { api, vad: {} as never, startNative: () => native as unknown as NativeBot, runMeeting: async () => {}, log: () => {} });
    native.emit({ event: 'status', status: 'failed', reason: 'recording_denied' });
    native.exit(0);
    expect(await s.done).toEqual({ status: 'failed', error: 'The host did not allow Maaya to record, so she cannot hear the meeting' });
  });

  it('notices when the Zoom program dies', async () => {
    const native = fakeNative();
    const { api } = fakeApi();
    const s = runZoomSession(job, { api, vad: {} as never, startNative: () => native as unknown as NativeBot, runMeeting: async () => {}, log: () => {} });
    native.exit(139);
    expect(await s.done).toEqual({ status: 'failed', error: 'The Zoom program stopped unexpectedly (exit 139)' });
  });
});
