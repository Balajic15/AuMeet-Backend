import type { VAD } from '@livekit/agents';
import type { MeetingRoom } from '../room/types.js';
import { ZoomRoom } from '../room/zoom.js';
import { joinConfig, type BotApi, type ZoomJob } from './api.js';
import type { NativeBot } from './native.js';
import type { BotEvent, JoinConfig } from './protocol.js';

/*
 * One Zoom meeting for Maaya, start to finish:
 *  1. start the Zoom program (it joins with the inviter's "on behalf of" token) and the meeting (meeting.ts) on it;
 *  2. report progress to AuMeet – waiting for the host to allow recording, in the meeting – and on every heartbeat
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

  const leave = (r: ZoomSessionResult, why: string) => {
    result ??= r;
    if (leaving) return;
    leaving = true;
    if (beat) clearInterval(beat);
    d.log('leaving the Zoom call', { code: job.code, why });
    room.shutdown(why);
    const kill = setTimeout(() => native.kill(), leaveGraceMs);
    kill.unref?.();
    timers.push(kill);
  };

  const report = async (status: 'waiting_permission' | 'in_meeting') => {
    if (leaving) return;
    try {
      const live = await d.api.status(job.code, status);
      if (!live) return leave({ status: 'ended' }, 'AuMeet no longer gives this meeting to this bot');
      if (live.leave) return leave({ status: 'ended' }, 'the host asked Maaya to leave');
      room.applyLive(live);
    } catch (err) {
      d.log('could not report status', { err: String(err) });
    }
  };

  native.onEvent((e: BotEvent) => {
    if (e.event === 'log') return d.log(`zoom: ${e.msg}`, { level: e.level });
    if (e.event === 'auth' && !e.ok) return leave({ status: 'failed', error: `Zoom refused the app's credentials (code ${e.code})` }, 'auth failed');
    if (e.event !== 'status') return;
    if (e.status === 'waiting_permission') void report('waiting_permission');
    else if (e.status === 'in_meeting' && !inMeeting) {
      inMeeting = true;
      void report('in_meeting');
      beat = setInterval(() => void report('in_meeting'), heartbeatMs);
      timers.push(beat);
    } else if (e.status === 'ended') result ??= { status: 'ended' };
    else if (e.status === 'failed') {
      result ??= { status: 'failed', error: (e.reason && REASONS[e.reason]) || e.reason || `Could not join the Zoom call (code ${e.code ?? '?'})` };
    }
  });

  const joinTimer = setTimeout(() => {
    if (!inMeeting) leave({ status: 'failed', error: REASONS['timeout'] }, 'not let in within the join timeout');
  }, joinTimeoutMs);
  timers.push(joinTimer);

  const done = (async (): Promise<ZoomSessionResult> => {
    try {
      await d.runMeeting(room, d.vad);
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
    d.log('Zoom session finished', { code: job.code, ...r });
    return r;
  });

  return { done, stop: (reason) => leave({ status: 'ended' }, reason) };
}
