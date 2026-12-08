import { MeetingModel, type MeetingDoc } from '../models/Meeting.js';
import { RecordingModel } from '../models/Recording.js';
import { setRoomSettings } from './livekit.js';
import { logger } from '../logger.js';

/** A recording that is running and hasn't been asked to stop (the file may take a while to finish). */
export const RECORDING_NOW = { status: 'active', stopRequestedAt: { $exists: false } } as const;

/**
 * Room metadata = what the agent and the browsers need to know live. A running agent reloads its preparation and
 * AI settings when prepVersion (the meeting's updatedAt) changes.
 */
export async function pushRoomState(meeting: MeetingDoc): Promise<void> {
  const recording = !!(await RecordingModel.exists({ meetingCode: meeting.code, ...RECORDING_NOW }));
  await setRoomSettings(meeting.code, {
    aiProactive: meeting.settings?.aiProactive ?? true,
    aiReplyMode: (meeting.settings?.aiReplyMode ?? 'named') as 'named' | 'any',
    aiFacilitator: meeting.settings?.aiFacilitator ?? false,
    recording,
    prepVersion: (meeting.updatedAt ?? new Date()).getTime(),
  });
}

/**
 * The host changed their account AI settings: each of their running meetings gets a new prepVersion, so the AI in it
 * reloads them now – from the room metadata in an AuMeet room, from the bot's next status report on Zoom. Best effort:
 * a meeting that cannot be reached still gets the settings when its AI next starts.
 */
export async function pushHostSettings(hostId: string): Promise<void> {
  await MeetingModel.updateMany({ host: hostId, status: 'live' }, { $set: { updatedAt: new Date() } });
  for (const meeting of await MeetingModel.find({ host: hostId, status: 'live' })) {
    await pushRoomState(meeting).catch((err) => logger.warn({ err, code: meeting.code }, 'could not push new AI settings to a running meeting'));
  }
}
