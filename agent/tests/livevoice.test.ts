import { describe, expect, it, vi } from 'vitest';
import { initializeLogger, voice } from '@livekit/agents';
import { liveVoiceAvailable, MeetingVoiceSession } from '../src/livevoice.js';

initializeLogger({ pretty: false, level: 'silent' });

const opts = { apiKey: 'k', model: 'gemini-3.8-live', voice: 'Aoede' };

describe('live voice check before a meeting', () => {
  it('a session the server accepts is closed again and reported as available', async () => {
    const close = vi.fn();
    const r = await liveVoiceAvailable(opts, 1000, async () => ({ close }));
    expect(r).toEqual({ ok: true });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('a rejected model or key is unavailable, with the reason', async () => {
    const r = await liveVoiceAvailable(opts, 1000, async () => {
      throw new Error('models/x is not found for API version v1beta');
    });
    expect(r).toEqual({ ok: false, reason: 'models/x is not found for API version v1beta' });
  });

  it('no answer in time is unavailable, and a session that opens later is closed', async () => {
    vi.useFakeTimers();
    const close = vi.fn();
    let open!: (s: { close: () => void }) => void;
    let signal!: { closed: boolean };
    const r = liveVoiceAvailable(opts, 500, (_o, s) => {
      signal = s;
      return new Promise((res) => (open = res));
    });
    await vi.advanceTimersByTimeAsync(500);
    await expect(r).resolves.toEqual({ ok: false, reason: 'no answer within 500 ms' });
    expect(signal.closed).toBe(true); // the connector closes a session that still opens
    open({ close });
    vi.useRealTimers();
  });
});

describe('voice session: a broken live voice does not end the meeting', () => {
  const liveError = (recoverable: boolean) =>
    ({ type: 'realtime_model_error', recoverable, error: new Error('Precondition check failed.'), timestamp: Date.now(), label: 'gemini' }) as never;

  it('an unrecoverable live-voice error goes to onLiveFailure instead of closing the session', () => {
    const closeOnError = vi.spyOn(voice.AgentSession.prototype, '_onError').mockImplementation(() => {});
    const s = new MeetingVoiceSession({ vad: null, turnDetection: 'manual' });
    const onLiveFailure = vi.fn(() => true);
    s.onLiveFailure = onLiveFailure;
    s._onError(liveError(false));
    expect(onLiveFailure).toHaveBeenCalledTimes(1);
    expect(closeOnError).not.toHaveBeenCalled();
    closeOnError.mockRestore();
  });

  it('when nothing could be switched (already on the standard voice), the library handles it as before', () => {
    const closeOnError = vi.spyOn(voice.AgentSession.prototype, '_onError').mockImplementation(() => {});
    const s = new MeetingVoiceSession({ vad: null, turnDetection: 'manual' });
    s.onLiveFailure = () => false;
    s._onError(liveError(false));
    expect(closeOnError).toHaveBeenCalledTimes(1);
    closeOnError.mockRestore();
  });

  it('recoverable errors and other kinds of errors never reach onLiveFailure', () => {
    const closeOnError = vi.spyOn(voice.AgentSession.prototype, '_onError').mockImplementation(() => {});
    const s = new MeetingVoiceSession({ vad: null, turnDetection: 'manual' });
    const onLiveFailure = vi.fn(() => true);
    s.onLiveFailure = onLiveFailure;
    s._onError(liveError(true));
    s._onError({ type: 'llm_error', recoverable: false, error: new Error('x'), timestamp: Date.now(), label: 'llm' } as never);
    expect(onLiveFailure).not.toHaveBeenCalled();
    expect(closeOnError).toHaveBeenCalledTimes(2);
    closeOnError.mockRestore();
  });
});
