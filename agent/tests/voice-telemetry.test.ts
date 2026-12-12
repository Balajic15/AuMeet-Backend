import { afterEach, describe, expect, it } from 'vitest';
import { VoiceMeter } from '../src/voicemetrics.js';
import { activeMeetings, trackMeeting } from '../src/meetingMetrics.js';
import { recordTelemetry } from '../../shared/telemetry/testing.js';
import { setTelemetry } from '../../shared/telemetry/telemetry.js';

afterEach(() => setTelemetry(null));

describe("Maaya's voice in telemetry (the numbers VoiceMeter already measures, no content)", () => {
  it('time to first audio by voice path, speech-to-text delay, and reply outcomes', () => {
    const t = recordTelemetry();
    let now = 0;
    const m = new VoiceMeter(() => now);
    m.humanSpeechStart('user:a');
    now = 1000;
    m.humanSpeechEnd('user:a');
    now = 1300;
    m.transcribed('user:a');
    now = 1400;
    m.replyRequested('asked', 'user:a');
    now = 2200;
    m.agentSpeaking();
    // she is interrupted, then a second reply is abandoned before any audio
    now = 2500;
    m.humanSpeechStart('user:a');
    m.agentStopped();
    m.replyRequested('asked', 'user:a');
    m.replyCancelled();

    expect(t.points.filter((p) => p.name === 'first_audio_seconds')).toEqual([{ name: 'first_audio_seconds', value: 1.2, labels: { path: 'live' } }]);
    expect(t.points.filter((p) => p.name === 'stt_final_seconds').map((p) => p.value)).toEqual([0.3]);
    expect(t.sum('replies_total', { outcome: 'spoken' })).toBe(1);
    expect(t.sum('replies_total', { outcome: 'interrupted' })).toBe(1);
    expect(t.sum('replies_total', { outcome: 'abandoned' })).toBe(1);
  });

  it('counts meetings while they run, also when one fails', async () => {
    expect(activeMeetings()).toBe(0);
    let during = -1;
    await trackMeeting(async () => {
      during = activeMeetings();
    });
    await expect(trackMeeting(async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(during).toBe(1);
    expect(activeMeetings()).toBe(0);
  });
});
