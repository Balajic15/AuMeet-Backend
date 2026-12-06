import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';

export type MeetingStatus = 'idle' | 'live' | 'ended';

export interface MeetingSettings {
  allowGuests: boolean;
  aiEnabled: boolean;
  /** AI may speak up without being asked. */
  aiProactive: boolean;
  /** Nobody new can join (except the host). */
  locked: boolean;
  /** People wait in the lobby until the host admits them. */
  waitingRoom: boolean;
  /** The AI may talk about earlier sessions of this meeting in front of everyone present (guests included). */
  shareHistoryInRoom?: boolean;
  /** 'named' = AI answers when called by name; 'any' = also answers questions asked to the room. */
  aiReplyMode: 'named' | 'any';
  /** AI facilitates: opens the meeting, announces agenda transitions, wraps up. */
  aiFacilitator: boolean;
  /** Zoom: Maaya may look at everyone's camera and shared screen. */
  aiVision?: boolean;
  /** Recap (and each person's tasks) emailed to attendees afterwards. */
  followUpEmail: boolean;
}

export interface AgendaItem {
  id: string;
  title: string;
  minutes: number | null;
}

export interface MeetingPrep {
  goal: string;
  agenda: AgendaItem[];
  /** Code of an earlier meeting (same host) whose open items carry over. */
  followUpOf: string | null;
}

/** What carries over from the previous meeting. */
export interface Carryover {
  fromTitle: string;
  fromDate: string;
  decisions: Array<{ statement: string; options: string[] }>;
  tasks: Array<{ task: string; owner: string | null; dueDate: string | null; overdue: boolean }>;
}

export interface MeetingDocumentInfo {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  pages: number | null;
  chars: number;
  truncated: boolean;
  indexed: boolean;
  createdAt: string | null;
}

export const ACCEPTED_DOCUMENTS = '.pdf,.docx,.pptx,.txt,.md,.csv';
export const MAX_DOCUMENT_MB = 10;

export interface Meeting {
  id: string;
  code: string;
  title: string;
  hostId: string;
  status: MeetingStatus;
  settings: MeetingSettings;
  prep: MeetingPrep;
  scheduledFor: string | null;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  /** Where the call happens: an AuMeet room, or a Zoom meeting Maaya joins. */
  platform?: 'aumeet' | 'zoom';
  zoom?: ZoomInfo | null;
}

/**
 * Maaya in a Zoom meeting: idle → requested (sent) → joining → [waiting_host (meeting not started) | waiting_room
 * (someone must admit her)] → waiting_permission (the host must allow recording)
 * → in_meeting → ended; leaving = asked to leave; failed = see error.
 */
export type ZoomBotStatus = 'idle' | 'requested' | 'joining' | 'waiting_host' | 'waiting_room' | 'waiting_permission' | 'in_meeting' | 'leaving' | 'ended' | 'failed';

export interface ZoomInfo {
  meetingNumber: string;
  joinUrl: string;
  bot: { status: ZoomBotStatus; error: string | null; updatedAt: string | null };
}

export interface LobbyMeeting extends Meeting {
  hostName: string;
  isHost: boolean;
  /** What the AI is called in this meeting (from the AI settings), e.g. "Maaya". */
  aiName?: string;
  /** The server has recording storage configured. */
  recordingAvailable?: boolean;
  /** Number of documents prepared for the AI. */
  documents?: number;
}

export interface RecordingInfo {
  id: string;
  status: 'active' | 'complete' | 'failed';
  startedAt: string;
  endedAt: string | null;
  durationSec: number | null;
  sizeBytes: number | null;
}

export type ParticipantRole = 'host' | 'participant' | 'guest';

export interface JoinResponse {
  livekit: { url: string; token: string };
  participant: { identity: string; name: string; role: ParticipantRole };
  meeting: Meeting;
}

/** Returned instead of a token when the meeting has a waiting room. */
export interface WaitingResponse {
  waiting: true;
  requestId: string;
  secret: string;
}

export type JoinRequestStatus =
  | { status: 'pending' }
  | { status: 'denied' }
  | ({ status: 'admitted' } & JoinResponse);

export interface PendingJoin {
  requestId: string;
  name: string;
  guest: boolean;
  createdAt: string;
}

export interface PrepInput {
  followUpOf?: string | null;
  goal?: string;
  agenda?: Array<{ id?: string; title: string; minutes?: number | null }>;
}

export interface CreateMeetingInput {
  prep?: PrepInput;
  title?: string;
  scheduledFor?: string;
  settings?: Partial<MeetingSettings>;
}

export interface UpdateMeetingInput {
  prep?: PrepInput;
  title?: string;
  scheduledFor?: string | null;
  settings?: Partial<MeetingSettings>;
}

export const MEETING_CODE_RE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;

/** Accepts `abc-defg-hij`, `abcdefghij`, or any link containing a code. */
export function parseMeetingCode(input: string): string | null {
  const s = input.trim().toLowerCase();
  const dashed = s.match(/([a-z]{3}-[a-z]{4}-[a-z]{3})(?![a-z])/);
  if (dashed) return dashed[1]!;
  if (/^[a-z]{10}$/.test(s)) return `${s.slice(0, 3)}-${s.slice(3, 7)}-${s.slice(7)}`;
  return null;
}

export function meetingLink(code: string): string {
  return `${window.location.origin}/${code}`;
}

@Injectable({ providedIn: 'root' })
export class MeetingsService {
  private readonly http = inject(HttpClient);

  /** Add a Zoom meeting by its invite link (same meeting again → the existing one). */
  async addZoom(input: { link: string; passcode?: string; title?: string }): Promise<{ meeting: Meeting; existing?: boolean }> {
    return firstValueFrom(this.http.post<{ meeting: Meeting; existing?: boolean }>('/api/zoom/meetings', input));
  }

  /** Maaya joins now (you need to be in the Zoom call). */
  async sendMaaya(code: string): Promise<Meeting> {
    return (await firstValueFrom(this.http.post<{ meeting: Meeting }>(`/api/zoom/meetings/${code}/send`, {}))).meeting;
  }

  async maayaLeave(code: string): Promise<Meeting> {
    return (await firstValueFrom(this.http.post<{ meeting: Meeting }>(`/api/zoom/meetings/${code}/leave`, {}))).meeting;
  }

  async list(): Promise<Meeting[]> {
    return (await firstValueFrom(this.http.get<{ meetings: Meeting[] }>('/api/meetings'))).meetings;
  }

  async create(input: CreateMeetingInput = {}): Promise<Meeting> {
    return (await firstValueFrom(this.http.post<{ meeting: Meeting }>('/api/meetings', input))).meeting;
  }

  async get(code: string): Promise<LobbyMeeting> {
    return (await firstValueFrom(this.http.get<{ meeting: LobbyMeeting }>(`/api/meetings/${code}`))).meeting;
  }

  async update(code: string, input: UpdateMeetingInput): Promise<Meeting> {
    return (await firstValueFrom(this.http.patch<{ meeting: Meeting }>(`/api/meetings/${code}`, input))).meeting;
  }

  join(code: string, opts: { name?: string; transcribe?: boolean } = {}): Promise<JoinResponse | WaitingResponse> {
    return firstValueFrom(this.http.post<JoinResponse | WaitingResponse>(`/api/meetings/${code}/join`, opts));
  }

  /** Waiting room: ask whether the host has let us in yet. */
  pollJoinRequest(code: string, requestId: string, secret: string): Promise<JoinRequestStatus> {
    return firstValueFrom(
      this.http.get<JoinRequestStatus>(`/api/meetings/${code}/join-requests/${requestId}`, { params: { secret } }),
    );
  }

  /** Host only. Open items that would carry over; `from` previews a "follow-up to" choice. */
  async carryover(code: string, from?: string | null): Promise<Carryover | null> {
    const params: Record<string, string> = from ? { from } : {};
    return (await firstValueFrom(this.http.get<{ carryover: Carryover | null }>(`/api/meetings/${code}/carryover`, { params }))).carryover;
  }

  async documents(code: string): Promise<MeetingDocumentInfo[]> {
    return (await firstValueFrom(this.http.get<{ documents: MeetingDocumentInfo[] }>(`/api/meetings/${code}/documents`))).documents;
  }

  /** Host only. The server extracts the text for the AI and discards the file. */
  async uploadDocument(code: string, file: File): Promise<MeetingDocumentInfo> {
    const form = new FormData();
    form.append('file', file, file.name);
    return (await firstValueFrom(this.http.post<{ document: MeetingDocumentInfo }>(`/api/meetings/${code}/documents`, form))).document;
  }

  /** Host only. */
  deleteDocument(code: string, id: string): Promise<unknown> {
    return firstValueFrom(this.http.delete(`/api/meetings/${code}/documents/${id}`));
  }

  /** Ask the server to bring the AI in if it isn't in the meeting yet (safe to repeat). */
  ensureAi(code: string): Promise<{ result: 'dispatched' | 'present' | 'pending' | 'no-room' }> {
    return firstValueFrom(this.http.post<{ result: 'dispatched' | 'present' | 'pending' | 'no-room' }>(`/api/meetings/${code}/ai/ensure`, {}));
  }

  /** Host only. */
  startRecording(code: string): Promise<unknown> {
    return firstValueFrom(this.http.post(`/api/meetings/${code}/recording/start`, {}));
  }

  /** Host only. */
  stopRecording(code: string): Promise<unknown> {
    return firstValueFrom(this.http.post(`/api/meetings/${code}/recording/stop`, {}));
  }

  async recordings(code: string): Promise<RecordingInfo[]> {
    return (await firstValueFrom(this.http.get<{ recordings: RecordingInfo[] }>(`/api/meetings/${code}/recordings`))).recordings;
  }

  /** Same-origin link; the server redirects to a short-lived signed URL. */
  recordingDownloadUrl(code: string, id: string): string {
    return `/api/meetings/${code}/recordings/${id}/download`;
  }

  /** Host only. */
  async pendingJoins(code: string): Promise<PendingJoin[]> {
    return (await firstValueFrom(this.http.get<{ requests: PendingJoin[] }>(`/api/meetings/${code}/join-requests`))).requests;
  }

  /** Host only. */
  decideJoin(code: string, requestId: string, action: 'admit' | 'deny'): Promise<unknown> {
    return firstValueFrom(this.http.post(`/api/meetings/${code}/join-requests/${requestId}`, { action }));
  }

  /** Host only. Emails a join link (and a calendar file for scheduled meetings). */
  invite(code: string, emails: string[], message?: string): Promise<{ sent: number }> {
    return firstValueFrom(this.http.post<{ sent: number }>(`/api/meetings/${code}/invite`, { emails, message }));
  }

  /** Host only. */
  muteParticipant(code: string, identity: string, source: 'microphone' | 'camera' | 'screen' = 'microphone'): Promise<unknown> {
    return firstValueFrom(this.http.post(`/api/meetings/${code}/participants/${encodeURIComponent(identity)}/mute`, { source }));
  }

  /** Host only. */
  removeParticipant(code: string, identity: string): Promise<unknown> {
    return firstValueFrom(this.http.post(`/api/meetings/${code}/participants/${encodeURIComponent(identity)}/remove`, {}));
  }

  async end(code: string): Promise<Meeting> {
    return (await firstValueFrom(this.http.post<{ meeting: Meeting }>(`/api/meetings/${code}/end`, {}))).meeting;
  }
}
