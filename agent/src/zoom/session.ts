import type { VAD } from '@livekit/agents';
import { meetingFinished, trackMeeting } from '../meetingMetrics.js';
import { telemetry } from '../../../shared/telemetry/telemetry.js';
import type { MeetingRoom } from '../room/types.js';
import { FAREWELL_MAX_MS, ZoomRoom } from '../room/zoom.js';
import { joinConfig, type BotApi, type StatusReport, type ZoomJob } from './api.js';
import type { NativeBot } from './native.js';
import type { BotEvent, JoinConfig } from './protocol.js';

/*
 * One Zoom meeting for Maaya, start to finish:
 *  1. start the Zoom program (it joins with the inviter's "on behalf of" token) and the meeting (meeting.ts) on it;
 *  2. report progress to AuMeet – waiting for the meeting to start, in Zoom's waiting room, waiting for the host to
 *     allow recording, in the meeting – and on every heartbeat (also while waiting)
 *     learn whether the host pressed "Leave", their settings, and Jira changes from the panel;
 *  3. end: Zoom ended the meeting, the host asked, nobody let Maaya in within the join timeout, everyone left, or
 *     the program died. Then the meeting finishes its work (last words, final notes, transcript complete) and the
 *     final status goes to AuMeet.
 */

export interface ZoomSessionDeps {
  api: BotApi;
  vad: VAD;
  startNative: (config: JoinConfig) => NativeBot;
  /** meeting.ts's runMeeting (a fake in tests). */
  runMeeting: (room: MeetingRoom, vad: VAD) => Promise<void>;
  log: (msg: string, extra?: Record<string, unknown>) => void;
  joinTimeoutMs?: number;
  heartbeatMs?: number;
  /** After asking the program to leave, kill it if it hasn't exited by then. */
  leaveGraceMs?: number;
  sessionId?: () => string;
}

export interface ZoomSessionResult {
  status: 'ended' | 'failed';
  error?: string;
}

export interface RunningZoomSession {
  done: Promise<ZoomSessionResult>;
  /** Ask Maaya to leave (e.g. this process is shutting down). */
  stop(reason: string): void;
}

const REASONS: Record<string, string> = {
  timeout: 'Maaya was not let into the Zoom call in time (admit her from the waiting room and allow recording)',
  recording_denied: 'The host did not allow Maaya to record, so she cannot hear the meeting',
  obf_missing: 'The person who sent Maaya must be in the Zoom call when she joins',
};

export function runZoomSession(job: ZoomJob, d: ZoomSessionDeps): RunningZoomSession {
  const joinTimeoutMs = d.joinTimeoutMs ?? 15 * 60_000;
  const heartbeatMs = d.heartbeatMs ?? 15_000;
  const leaveGraceMs = d.leaveGraceMs ?? 20_000;
  const native = d.startNative(joinConfig(job));
  const room = new ZoomRoom({
    info: { meetingCode: job.code, title: job.title, proactive: job.proactive },
    sessionId: d.sessionId?.() ?? `ZM_${job.code}_${Date.now().toString(36)}`,
    native,
  });
  let result: ZoomSessionResult | null = null;
  let inMeeting = false;
  let leaving = false;
  let beat: NodeJS.Timeout | null = null;
  const timers: NodeJS.Timeout[] = [];

  /** `farewell`: she says goodbye first (the host asked her to leave while she is in the call). */
  const leave = (r: ZoomSessionResult, why: string, farewell = false) => {
    result ??= r;
    if (leaving) return;
    leaving = true;
    if (beat) clearInterval(beat);
    const goodbye = farewell && inMeeting;
    d.log('leaving the Zoom call', { code: job.code, why, goodbye });
    room.shutdown(why, { farewell: goodbye });
    const kill = setTimeout(() => native.kill(), leaveGraceMs + (goodbye ? FAREWELL_MAX_MS : 0));
    kill.unref?.();
    timers.push(kill);
  };

  const report = async (status: Exclude<StatusReport, 'ended' | 'failed'>) => {
    if (leaving) return;
    try {
      const live = await d.api.status(job.code, status);
      if (!live) return leave({ status: 'ended' }, 'AuMeet no longer gives this meeting to this bot');
      if (live.leave) return leave({ status: 'ended' }, 'the host asked Maaya to leave', true);
      room.applyLive(live);
    } catch (err) {
      d.log('could not report status', { err: String(err) });
    }
  };

  // Where she is, reported on every heartbeat from the start – also while Zoom is still connecting – so the host sees
  // it and "Ask Maaya to leave" works at any point, not only once she is in the call.
  let phase: Exclude<StatusReport, 'ended' | 'failed'> = 'joining';
  beat = setInterval(() => void report(phase), heartbeatMs);
  timers.push(beat);
  const enter = (status: typeof phase) => {
    phase = status;
    void report(status);
  };

  native.onEvent((e: BotEvent) => {
    if (e.event === 'log') return d.log(`zoom: ${e.msg}`, { level: e.level });
    // Every step of the join is in the log: where she got stuck is the first question when she does.
    if (e.event === 'auth' || e.event === 'status') d.log(`zoom ${e.event}`, { code: job.code, ...e });
    if (e.event === 'auth' && !e.ok) telemetry().count('zoom_joins_total', { outcome: 'auth_failed' });
    if (e.event === 'auth' && !e.ok) return leave({ status: 'failed', error: `Zoom refused the app's credentials (code ${e.code})` }, 'auth failed');
    if (e.event !== 'status') return;
    if (inMeeting && e.status !== 'ended' && e.status !== 'failed') return;
    if (e.status === 'waiting_host' || e.status === 'waiting_room' || e.status === 'waiting_permission') enter(e.status);
    else if (e.status === 'in_meeting') {
      if (!inMeeting) telemetry().count('zoom_joins_total', { outcome: 'joined' });
      inMeeting = true;
      enter('in_meeting');
    } else if (e.status === 'ended') result ??= { status: 'ended' };
    else if (e.status === 'failed') {
      if (!inMeeting) telemetry().count('zoom_joins_total', { outcome: 'failed' });
      result ??= { status: 'failed', error: (e.reason && REASONS[e.reason]) || e.reason || `Could not join the Zoom call (code ${e.code ?? '?'})` };
    }
  });

  const joinTimer = setTimeout(() => {
    if (!inMeeting) {
      telemetry().count('zoom_joins_total', { outcome: 'not_admitted' });
      leave({ status: 'failed', error: REASONS['timeout'] }, 'not let in within the join timeout');
    }
  }, joinTimeoutMs);
  timers.push(joinTimer);

  const done = (async (): Promise<ZoomSessionResult> => {
    try {
      await trackMeeting(() => d.runMeeting(room, d.vad));
    } catch (err) {
      leave({ status: 'failed', error: `Maaya could not start: ${err instanceof Error ? err.message : String(err)}` }, 'meeting failed to start');
    }
    const code = await native.exited;
    for (const t of timers) clearTimeout(t), clearInterval(t);
    // The meeting finishes its work after the call: last words, final notes, transcript marked complete.
    await room.finish();
    return result ?? { status: 'failed', error: `The Zoom program stopped unexpectedly (exit ${code ?? 'signal'})` };
  })().then(async (r) => {
    try {
      await d.api.status(job.code, r.status, r.error);
    } catch (err) {
      d.log('could not report the end', { err: String(err) });
    }
    meetingFinished('zoom', r.status);
    d.log('Zoom session finished', { code: job.code, ...r });
    return r;
  });

  return { done, stop: (reason) => leave({ status: 'ended' }, reason) };
}
