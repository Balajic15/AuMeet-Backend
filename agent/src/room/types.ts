import type { voice } from '@livekit/agents';
import type { AudioFrame, RemoteTrack } from '@livekit/rtc-node';
import type { Insights } from '../intel/schema.js';

/*
 * What the meeting logic (meeting.ts) needs from the call it is in – and nothing about how the call works.
 *
 *  - room/zoom.ts    Maaya in a Zoom call (the Zoom Meeting SDK program in zoom-bot/native): the product.
 *  - room/livekit.ts AuMeet's own LiveKit rooms: kept only until those are removed.
 *
 * People are "humans in the call" (never the AI itself). Consent flags come from the call: in AuMeet rooms from what
 * each person set; in Zoom, transcription is on for everyone (Zoom shows its recording notice), and screens and
 * cameras are not looked at.
 */

export interface MeetingInfo {
  meetingCode: string;
  title: string;
  /** Host setting: may the AI speak up without being asked? */
  proactive: boolean;
}

export interface Person {
  identity: string;
  name: string;
  /** AuMeet account (only for verified AuMeet participants; never for Zoom participants). */
  userId: string | null;
  /** Their words may be transcribed and analysed. */
  transcribe: boolean;
  /** Several people speak through this device (speaker separation). */
  shared: boolean;
  /** They allowed the AI to see their shared screen / camera. */
  screenAi: boolean;
  cameraAi: boolean;
}

/** Audio frames from one person, 16 kHz mono (LiveKit's AudioStream is one; room/zoom.ts makes its own). */
export type AudioIn = ReadableStream<AudioFrame>;

export type VideoKind = 'screen' | 'camera';

/** A gap in the AI's voice: the call had nothing to play for `ms`. */
export interface PlayoutGap {
  /**
   * "late": the audio was there but was sent late; "starved": the voice had not produced it yet; "refused": the call
   * did not take it (Zoom's microphone off, an error) – lost.
   */
  kind: 'late' | 'starved' | 'refused';
  ms: number;
}

export interface RoomHandlers {
  join(p: Person): void;
  leave(p: Person): void;
  /** Consent or device flags changed (keys of Person). */
  changed(p: Person, keys: Array<keyof Person>): void;
  /** Someone's audio is available: `open` starts (and on failure re-starts) reading it. */
  audio(p: Person, open: () => AudioIn): void;
  audioEnded(identity: string): void;
  video(p: Person, kind: VideoKind, track: RemoteTrack): void;
  videoEnded(identity: string, kind: VideoKind): void;
  chat(p: Person, text: string): void;
  /** Copilot feedback from a participant: { key, kind, action }. */
  copilot(p: Person, msg: unknown): void;
  /** Host settings (aiProactive, aiReplyMode, aiFacilitator, prepVersion) as JSON. */
  settings(raw: string | undefined): void;
  /** A Jira draft changed outside the meeting (the panel): reload it. */
  issueChanged(): void;
  reconnected(): void;
  /** The AI's voice had a gap (calls that pace the voice themselves report this: Zoom). */
  playoutGap?(gap: PlayoutGap): void;
}

export interface MeetingRoom {
  readonly info: MeetingInfo;
  /** This session of the meeting (the transcript, notes and memory are keyed by it). */
  readonly sessionId: string;
  /** The AI's own identity in the transcript. */
  readonly agentIdentity: string;
  readonly kind: 'zoom' | 'livekit';
  people(): Person[];
  person(identity: string): Person | undefined;

  /** Join the call; handlers get everything from then on (including people already there). */
  connect(handlers: RoomHandlers): Promise<void>;
  /** Wire the voice session's output (Maaya's voice) to the call and start it. */
  startSession(session: voice.AgentSession, agent: voice.Agent): Promise<void>;
  /** Start listening again to someone already in the call (e.g. they opted back in). */
  relisten(identity: string): void;
  /** Receive (or stop receiving) someone's screen / camera video. */
  wantVideo(identity: string, kind: VideoKind, want: boolean): void;

  setName(name: string): void;
  sendInsights(insights: Insights, to?: string[]): Promise<void>;
  sendChat(text: string): Promise<void>;
  sendCaption(c: { id: string; identity: string; name: string; text: string; final: boolean }): void;
  /** "The AI could not answer" for the people in the call. */
  notifyStatus(state: 'error' | 'ok', reason: string): void;
  /** What the AI looks at (cameras, screens), shown to everyone. */
  setVision(state: string): void;

  onShutdown(cb: () => Promise<void> | void): void;
  /** Leave the call. `farewell`: say goodbye first (the farewell set with setFarewell), then leave. */
  shutdown(reason: string, opts?: { farewell?: boolean }): void;
  /** How the AI says goodbye when asked to leave (the meeting sets it; rooms that can be asked to leave use it). */
  setFarewell?(say: () => Promise<void>): void;
}
