import { env } from '../config/env.js';
import { logger } from '../logger.js';
import { MeetingModel, type MeetingDoc, type ZoomBotStatus } from '../models/Meeting.js';
import { UserModel } from '../models/User.js';
import { IntegrationError } from '../integrations/errors.js';
import { meetingSdkSignature, zoomObfToken } from '../integrations/zoom.js';
import { decryptSecret } from './secrets.js';
import { createBridgeListenerToken, createParticipantToken, type AgentDispatchInfo } from './livekit.js';
import { defaultBehaviour, resolve } from './aiBehaviour.js';

/*
 * The Zoom bot's side of a meeting (called through the signed internal API, never by browsers):
 *  claim   – a bot takes the oldest meeting where the host pressed "Send Maaya" and gets everything it needs to join:
 *            meeting number, passcode, the Meeting SDK signature and the inviter's "on behalf of" token. A claim left
 *            in `joining` for CLAIM_STALE_MS (crashed bot) can be claimed again.
 *  tokens  – LiveKit tokens for the bridge: one hidden listener (hears Maaya, dispatches the AI) and one per Zoom
 *            participant, so the AI hears each person on their own track, as in an AuMeet room.
 *  status  – what the bot reports (waiting for recording permission, in the meeting, ended, failed); the answer
 *            says whether the host asked Maaya to leave.
 * Zoom participants are not AuMeet accounts: identities are `zoom:<id>`, role guest – they can talk to Maaya, but
 * Jira changes need the AuMeet panel (services/issues.ts → authorizeApproval).
 */

const CLAIM_STALE_MS = 5 * 60_000;
/** Bot states in which it may mint bridge tokens. */
const ACTIVE: ZoomBotStatus[] = ['joining', 'waiting_permission', 'in_meeting'];
/** What a bot may report. */
export const BOT_REPORTS = ['waiting_permission', 'in_meeting', 'ended', 'failed'] as const;
export type BotReport = (typeof BOT_REPORTS)[number];

export interface ZoomJob {
  code: string;
  title: string;
  meetingNumber: string;
  passcode: string;
  linkPwd: string;
  /** Meeting SDK JWT (signed with the client secret, which stays on the server). */
  signature: string;
  /** Zoom's on-behalf-of token for the inviter: the join only works while they are in the call. */
  obfToken: string;
  /** Name shown in the Zoom participant list: the AI's name from its settings. */
  botName: string;
  livekitUrl: string;
}

function setBot(code: string, fields: Partial<Record<'status' | 'error' | 'claimedBy', string>> & { claimedAt?: Date }, unset: string[] = []) {
  const $set: Record<string, unknown> = { 'zoom.bot.updatedAt': new Date() };
  for (const [k, v] of Object.entries(fields)) $set[`zoom.bot.${k}`] = v;
  const $unset = Object.fromEntries(unset.map((k) => [`zoom.bot.${k}`, 1]));
  return MeetingModel.updateOne({ code, platform: 'zoom' }, { $set, ...(unset.length ? { $unset } : {}) });
}

async function aiName(meeting: MeetingDoc): Promise<string> {
  const host = await UserModel.findById(meeting.host).select({ aiBehaviour: 1 }).lean();
  return resolve(await defaultBehaviour(), (host as { aiBehaviour?: unknown } | null)?.aiBehaviour, meeting.get('aiBehaviour')).name;
}

const dispatchInfo = (m: MeetingDoc): AgentDispatchInfo | undefined =>
  m.settings?.aiEnabled === false ? undefined : { meetingTitle: m.title, proactive: m.settings?.aiProactive ?? true };

/** The next meeting to join, or null. A meeting whose join token cannot be made is marked failed (shown to the host). */
export async function claimZoomJob(botId: string): Promise<ZoomJob | null> {
  const now = new Date();
  const meeting = await MeetingModel.findOneAndUpdate(
    {
      platform: 'zoom',
      status: { $ne: 'ended' },
      $or: [{ 'zoom.bot.status': 'requested' }, { 'zoom.bot.status': 'joining', 'zoom.bot.claimedAt': { $lt: new Date(now.getTime() - CLAIM_STALE_MS) } }],
    },
    { $set: { 'zoom.bot.status': 'joining', 'zoom.bot.claimedBy': botId, 'zoom.bot.claimedAt': now, 'zoom.bot.updatedAt': now }, $unset: { 'zoom.bot.error': 1 } },
    { sort: { 'zoom.bot.updatedAt': 1 }, returnDocument: 'after' },
  ).select('+zoom.secret');
  if (!meeting) return null;

  const code = meeting.code;
  const meetingNumber = meeting.zoom?.meetingNumber ?? '';
  const inviter = meeting.zoom?.invitedBy ?? '';
  try {
    if (!meetingNumber || !inviter) throw new IntegrationError('This Zoom meeting is missing its meeting ID or inviter', false);
    const secret = meeting.zoom?.secret ? decryptSecret<{ passcode?: string; linkPwd?: string }>(meeting.zoom.secret) : {};
    const obfToken = await zoomObfToken(inviter, meetingNumber);
    return {
      code,
      title: meeting.title,
      meetingNumber,
      passcode: secret.passcode ?? '',
      linkPwd: secret.linkPwd ?? '',
      signature: meetingSdkSignature(meetingNumber),
      obfToken,
      botName: await aiName(meeting),
      livekitUrl: env.LIVEKIT_URL,
    };
  } catch (err) {
    const message =
      err instanceof IntegrationError && err.reconnect
        ? 'Zoom access for the person who invited Maaya was revoked – reconnect Zoom in Settings'
        : err instanceof IntegrationError
          ? err.message
          : 'Could not prepare the Zoom join';
    logger.warn({ err, code }, 'zoom job could not be prepared');
    await setBot(code, { status: 'failed', error: message });
    return null;
  }
}

async function activeMeeting(code: string, botId: string): Promise<MeetingDoc | null> {
  const m = await MeetingModel.findOne({ code, platform: 'zoom', 'zoom.bot.claimedBy': botId, 'zoom.bot.status': { $in: [...ACTIVE, 'leaving'] } });
  return m;
}

/** The hidden listener connection (hears Maaya; creating the room dispatches the AI). */
export async function bridgeListenerToken(code: string, botId: string): Promise<string | null> {
  const m = await activeMeeting(code, botId);
  if (!m) return null;
  return createBridgeListenerToken(code, dispatchInfo(m));
}

/** LiveKit identity for a Zoom participant: stable within the call, never mistaken for an AuMeet account. */
export const zoomIdentity = (participantId: string) => `zoom:${participantId.replace(/[^\w.-]/g, '').slice(0, 40)}`;

/** One Zoom participant's connection: their audio on its own track, named as in Zoom. */
export async function bridgeParticipantToken(code: string, botId: string, participantId: string, name: string): Promise<string | null> {
  const m = await activeMeeting(code, botId);
  if (!m) return null;
  return createParticipantToken({
    roomName: code,
    identity: zoomIdentity(participantId),
    name: name.trim().slice(0, 80) || 'Zoom participant',
    metadata: { role: 'guest', userId: null },
    agentDispatch: dispatchInfo(m),
  });
}

/** The bot reports progress; the answer tells it whether the host asked Maaya to leave. */
export async function reportZoomStatus(code: string, botId: string, status: BotReport, error?: string): Promise<{ leave: boolean } | null> {
  const m = await activeMeeting(code, botId);
  if (!m) return null;
  const leave = m.zoom?.bot?.status === 'leaving';
  if (status === 'ended' || status === 'failed') {
    await setBot(code, { status, ...(error ? { error: error.slice(0, 300) } : {}) }, ['claimedBy', 'claimedAt']);
  } else if (!leave) {
    await setBot(code, { status }, ['error']);
  }
  return { leave };
}
