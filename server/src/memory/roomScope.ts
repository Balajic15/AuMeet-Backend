import { MeetingModel } from '../models/Meeting.js';
import { MeetingInsightModel } from '../models/Insights.js';
import { roomPresence } from '../services/livekit.js';
import { accessScope, type AccessScope } from './access.js';

/*
 * What the AI may SAY in a live room. Everything it says is heard by everyone present, so the limit is what EVERY
 * person present may see – not what the host (or whoever asked) may see:
 *
 *  - Who is present comes from LiveKit's own participant list, merged with the agent's view (the larger set wins:
 *    someone the agent has not noticed yet still narrows the scope). If LiveKit cannot be asked, nothing private is
 *    shared (as if someone without access were present) until it can.
 *  - Guests, phone / stream participants and shared devices count as people without access rights: on a shared
 *    laptop several people sit behind one account, and telling voices apart is never used to grant access.
 *  - Earlier sessions are said only if every signed-in person present may see them (access.ts) and nobody without
 *    access rights is present.
 *  - The host can explicitly share this meeting link's own history (and the meeting it follows up on) with everyone
 *    in the room, guests included (meeting setting `shareHistoryInRoom`). Off by default.
 *  - `withheld` counts sessions of this meeting's history left out because someone present may not see them, so the
 *    AI can say that some of it is private instead of pretending it does not exist.
 */

const ACCOUNT = /^user:([a-f0-9]{24})$/;
/** livekit ParticipantInfo.Kind */
const KIND = { STANDARD: 0, INGRESS: 1, EGRESS: 2, SIP: 3, AGENT: 4 } as const;

export interface ReportedRoom {
  userIds: string[];
  guests: boolean;
  /** A device several people share is in the room (agent's view). */
  sharedDevice?: boolean;
}

export interface Audience {
  userIds: string[];
  /** Someone without access rights to check is present (guest, phone, shared device). */
  unverifiedPeople: boolean;
  /** Presence was confirmed with LiveKit (false = only the agent's view). */
  verified: boolean;
}

export interface RoomScope extends AccessScope {
  audience: Audience;
  policy: 'attendees' | 'series';
  withheld: number;
}

export async function roomAudience(meetingCode: string, reported: ReportedRoom): Promise<Audience> {
  const ids = new Set(reported.userIds.filter(Boolean));
  let unverified = reported.guests || !!reported.sharedDevice;
  const live = await roomPresence(meetingCode);
  // Who is really there cannot be confirmed: share nothing private.
  if (live === null) unverified = true;
  for (const p of live ?? []) {
    if (p.kind === KIND.AGENT || p.kind === KIND.EGRESS) continue;
    const account = ACCOUNT.exec(p.identity)?.[1];
    if (account && p.kind === KIND.STANDARD) ids.add(account);
    else unverified = true;
    if (p.shared) unverified = true;
  }
  return { userIds: [...ids].sort(), unverifiedPeople: unverified, verified: live !== null };
}

export async function roomScope(meetingCode: string, currentSessionId: string, reported: ReportedRoom): Promise<RoomScope> {
  const meeting = await MeetingModel.findOne({ code: meetingCode }).select({ host: 1, 'prep.followUpOf': 1, 'settings.shareHistoryInRoom': 1 }).lean();
  const audience = await roomAudience(meetingCode, reported);
  const policy = (meeting as { settings?: { shareHistoryInRoom?: boolean } } | null)?.settings?.shareHistoryInRoom ? 'series' : 'attendees';
  if (!meeting) return { meetingCodes: [], sessionIds: [], audience, policy, withheld: 0 };

  const codes = [meetingCode];
  const followUpOf = (meeting as { prep?: { followUpOf?: string } }).prep?.followUpOf;
  if (followUpOf) {
    // Only a meeting the same host runs (that is what Prepare offers).
    const prev = await MeetingModel.findOne({ code: followUpOf }).select({ host: 1 }).lean();
    if (prev && String(prev.host) === String(meeting.host)) codes.push(followUpOf);
  }
  const series = (await MeetingInsightModel.find({ meetingCode: { $in: codes }, sessionId: { $ne: currentSessionId } }).select({ sessionId: 1 }).lean()).map((s) => s.sessionId);

  const allowed = new Set<string>();
  if (policy === 'series') for (const id of series) allowed.add(id);
  if (!audience.unverifiedPeople && audience.userIds.length) {
    const scopes = await Promise.all(audience.userIds.map((u) => accessScope(u)));
    let common = new Set(scopes[0]!.sessionIds);
    for (const sc of scopes.slice(1)) common = new Set(sc.sessionIds.filter((id) => common.has(id)));
    for (const id of common) if (id !== currentSessionId) allowed.add(id);
  }
  const ids = [...allowed];
  const meetingCodes = ids.length ? [...new Set((await MeetingInsightModel.find({ sessionId: { $in: ids } }).select({ meetingCode: 1 }).lean()).map((s) => s.meetingCode))] : [];
  return { meetingCodes, sessionIds: ids, audience, policy, withheld: series.filter((id) => !allowed.has(id)).length };
}
