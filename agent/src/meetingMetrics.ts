import { telemetry } from '../../shared/telemetry/telemetry.js';

let active = 0;

/** Registers the "meetings this process is in" gauge (once, at start; a no-op while telemetry is off). */
export function registerMeetingGauge(): void {
  telemetry().gauge('meetings_active', () => active);
}

/** Runs one meeting, counted in meetings_active while it runs. */
export async function trackMeeting<T>(run: () => Promise<T>): Promise<T> {
  active++;
  try {
    return await run();
  } finally {
    active--;
  }
}

/** A meeting ended: platform livekit | zoom, outcome a fixed word (ended, failed, …). */
export function meetingFinished(platform: 'livekit' | 'zoom', outcome: string): void {
  telemetry().count('meetings_total', { platform, outcome });
}

export const activeMeetings = (): number => active;
