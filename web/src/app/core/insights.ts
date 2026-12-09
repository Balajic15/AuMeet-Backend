import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import type { Meeting } from './meetings.service';

/* Mirrors agent/src/intel/schema.ts (Insights). */

export type DecisionStatus = 'proposed' | 'agreed' | 'disputed' | 'rejected' | 'superseded';

/** When it was said and by whom. */
export interface Trace {
  firstAt: string | null;
  lastAt: string | null;
  speakers: string[];
}

export interface Decision {
  id: string;
  topic: string;
  statement: string;
  status: DecisionStatus;
  options: string[];
  proposedBy: string[];
  supporters: string[];
  objectors: string[];
  confirmationNeeded: string | null;
  /** An earlier meeting's agreed decision that this one goes against. */
  contradicts?: { ref: string; statement: string; date: string; title: string } | null;
  evidence: number[];
  finality?: 'final' | 'conditional' | 'tentative';
  condition?: string | null;
  reversed?: boolean;
  history?: Array<{ at: string; status: DecisionStatus; statement: string; finality: string }>;
  supersededBy?: string | null;
  confidence?: number | null;
  trace?: Trace;
}

export interface ActionItem {
  id: string;
  task: string;
  owner: string | null;
  ownerUserId: string | null;
  deadline: string | null;
  dueDate: string | null;
  status: 'open' | 'done';
  commitment?: 'firm' | 'tentative';
  evidence: number[];
  confidence?: number | null;
  trace?: Trace;
}

export interface OpenQuestion {
  id: string;
  question: string;
  askedBy: string | null;
  status: 'open' | 'answered';
  answer?: string | null;
  evidence: number[];
  confidence?: number | null;
  trace?: Trace;
}

export interface StatementChange {
  id: string;
  person: string;
  kind: 'changed_position' | 'corrected';
  topic: string;
  before: string;
  after: string;
  evidence: number[];
  confidence?: number | null;
  trace?: Trace;
}

export interface Topic {
  id: string;
  title: string;
  status: 'active' | 'closed';
}

export type AgendaStatus = 'not_started' | 'in_progress' | 'done' | 'skipped';
export type GoalStatus = 'no_goal' | 'on_track' | 'drifting' | 'off_track' | 'achieved';

export interface AgendaProgress {
  id: string;
  title: string;
  minutes: number | null;
  status: AgendaStatus;
  note: string;
  startedAt: string | null;
  doneAt: string | null;
}

export interface GoalProgress {
  text: string;
  status: GoalStatus;
  reason: string;
  since: string;
}

export interface KeyPoint {
  id: string;
  point: string;
  importance: 'high' | 'normal';
  kind?: 'fact' | 'opinion' | 'idea';
  evidence: number[];
  confidence?: number | null;
  trace?: Trace;
}

export interface Assumption {
  id: string;
  statement: string;
  madeBy: string | null;
  status: 'unverified' | 'confirmed' | 'invalidated';
  evidence: number[];
}

export type RiskKind = 'conflict' | 'dependency' | 'deadline' | 'blocker' | 'contradiction' | 'other';

export interface Risk {
  id: string;
  kind: RiskKind;
  description: string;
  involves: string[];
  relatedItems: string[];
  earlier: { ref: string; kind: 'task' | 'risk'; text: string; date: string; title: string } | null;
  severity: 'low' | 'medium' | 'high';
  suggestedQuestion: string | null;
  status: 'open' | 'resolved';
  evidence: number[];
}

export type SuggestionKind = 'question' | 'missing_consideration' | 'next_topic' | 'agenda' | 'from_history' | 'unanswered';

export interface CopilotSuggestion {
  key: string;
  kind: SuggestionKind;
  text: string;
  why: string;
  relevance: number;
  relatedItems: string[];
}

/** Live guidance from the copilot (replaced on every analysis). */
export interface Copilot {
  currentFocus: string;
  offTopic: boolean;
  offTopicNote: string;
  repeating?: boolean;
  repetitionNote?: string;
  suggestions?: CopilotSuggestion[];
  missingInfo: string[];
  suggestedQuestions: string[];
  discussNext: string;
  agendaAdvice: string;
  updatedAt: string;
}

export interface ScreenObservation {
  id: string;
  at: string;
  sharer: string;
  app: string;
  summary: string;
  visibleErrors: string[];
  keyText: string[];
  focus: string;
  issue: { suspected: boolean; description: string; actual: string; expected: string; steps: string[] };
}

/** A Jira ticket the AI prepares in the meeting (agent/src/jira/flow.ts DraftView). */
export interface IssueDraftView {
  id: string;
  /** Fingerprint of what this draft shows; approving sends it back so only this exact version is approved. */
  previewHash?: string;
  type: 'bug' | 'story' | 'task';
  status: 'drafting' | 'ready' | 'creating' | 'created' | 'applying' | 'applied' | 'cancelled' | 'failed';
  fields: Record<string, string | string[] | undefined> & { summary?: string; links?: Array<{ url: string; label?: string }> };
  missing: string[];
  evidence: { decision: string; attachments: Array<{ id: string; kind: string; name: string; status: string }> };
  requestedBy: string | null;
  jira: { key: string; url: string } | null;
  error: string | null;
  duplicateOf?: { key: string; url: string; summary: string } | null;
  /** What the Jira project still requires before this can be created (with the options Jira has). */
  jiraRequires?: Array<{ field: string; name: string; options?: string[] }>;
  /** create = a new issue; edit = changing an existing one (only the requested fields). */
  mode?: 'create' | 'edit';
  /** Edit: issues the request may mean (several → the participants choose). */
  candidates?: Array<{ key: string; summary: string; status: string; created: string; url?: string }>;
  target?: { key: string; url: string; summary: string } | null;
  original?: { summary?: string; priority?: string | null; assignee?: string | null; labels?: string[]; attachments?: Array<{ id: string; filename: string }> } | null;
  changes?: { summary?: string; priority?: string; assignee?: string; labels?: string[]; description?: string; sections?: Record<string, string | string[]> };
  linkOps?: Array<{ op: string; url: string; oldUrl?: string | null; label?: string | null; done?: boolean }>;
  attachmentOps?: Array<{ op: string; jiraAttachmentId?: string | null; filename?: string | null; done?: boolean }>;
  /** What Jira could not match (unknown person, several versions …) – settled before saving. */
  problems?: Array<{ field: string; message: string; options: string[] }>;
}

export interface Insights {
  summary: string;
  issues?: IssueDraftView[];
  /** What the AI saw on a shared screen (only with the sharer's consent). */
  screen?: { sharing: string | null; observations: ScreenObservation[] } | null;
  keyPoints?: KeyPoint[];
  statementChanges?: StatementChange[];
  assumptions?: Assumption[];
  risks?: Risk[];
  copilot?: Copilot | null;
  /** Only when the host prepared a goal / agenda (older notes may not have these). */
  goal?: GoalProgress | null;
  agenda?: AgendaProgress[];
  /** Left open at the previous meeting. */
  carryover?: {
    fromTitle: string;
    fromDate: string;
    decisions: Array<{ statement: string; options: string[] }>;
    tasks: Array<{ task: string; owner: string | null; dueDate: string | null; overdue: boolean }>;
  } | null;
  topics: Topic[];
  decisions: Decision[];
  actionItems: ActionItem[];
  openQuestions: OpenQuestion[];
  analyzedThrough: number;
  updatedAt: string;
}

export interface Recap {
  headline: string;
  overview: string;
  highlights: string[];
  nextSteps: string[];
  goalOutcome?: { status: 'met' | 'partly_met' | 'not_met'; summary: string } | null;
  /** What the meeting set out to do but didn't finish. */
  unfinished?: string[];
  generatedAt: string;
}

export interface InsightSession {
  sessionId: string;
  startedAt: string | null;
  updatedAt: string | null;
  endedAt: string | null;
  participants: string[];
  insights: Insights | null;
  /** Written by the server worker after the session ends. */
  recap: Recap | null;
}

export interface TranscriptLine {
  seq: number;
  speakerName: string;
  isAgent: boolean;
  channel: 'voice' | 'chat';
  text: string;
  at: string;
}

export type FollowActionKind = 'email' | 'reminder' | 'calendar' | 'task_sync';

export interface FollowAction {
  id: string;
  sessionId: string;
  meetingCode: string;
  meetingTitle?: string;
  kind: FollowActionKind;
  status: 'proposed' | 'approved' | 'done' | 'dismissed' | 'failed';
  needsApproval: boolean;
  taskId: string | null;
  recipients: Array<{ name: string; userId: string | null }>;
  title: string;
  body: string;
  when: string | null;
  durationMinutes: number | null;
  reason: string;
  result: string | null;
  error: string | null;
  /** gmail, smtp, google_calendar, ics, jira, linear, asana, webhook */
  channel: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  external: { provider: string; key: string; url: string } | null;
  executedAt: string | null;
  createdAt: string | null;
}

export interface ActionsResponse {
  actions: FollowAction[];
  planned: boolean;
  canPlan: boolean;
  mail: boolean;
}

export interface SpeakerStat {
  name: string;
  lines: number;
  words: number;
  seconds: number;
  share: number;
}

export interface SessionMetrics {
  sessionId: string;
  meetingCode: string;
  title: string;
  startedAt: string | null;
  durationMinutes: number;
  participants: number;
  speakers: SpeakerStat[];
  balance: number | null;
  agenda: { total: number; done: number; skipped: number; completion: number | null };
  goal: string | null;
  decisions: { total: number; agreed: number; open: number; avgMinutesToDecide: number | null };
  tasks: { total: number; done: number; open: number; overdue: number; unowned: number; completion: number | null };
  unresolved: number;
  risks: number;
  /** How the AI's voice felt (response time from end of speech, interruptions); null before measured. */
  voice?: VoiceFeel | null;
}

export interface VoiceFeel {
  replies: number;
  p50Ms: number | null;
  p90Ms: number | null;
  p95Ms?: number | null;
  maxMs: number | null;
  decideP50Ms: number | null;
  speakP50Ms: number | null;
  llmP50Ms?: number | null;
  ttsP50Ms?: number | null;
  sttP50Ms?: number | null;
  p99Ms?: number | null;
  playout?: { late: number; lateMs: number; starved: number; refused?: number; refusedMs?: number };
  slow?: number;
  interrupted: number;
  interruptedAfterP50Ms: number | null;
  talkedOver: number;
  abandoned: number;
  agentSpeakingMs: number;
}

export function isEmptyInsights(i: Insights | null | undefined): boolean {
  return (
    !i ||
    (!i.summary && !i.decisions?.length && !i.actionItems?.length && !i.openQuestions?.length && !i.risks?.length && !i.copilot?.currentFocus)
  );
}

@Injectable({ providedIn: 'root' })
export class InsightsService {
  private readonly http = inject(HttpClient);

  get(code: string): Promise<{ meeting: Meeting; sessions: InsightSession[] }> {
    return firstValueFrom(this.http.get<{ meeting: Meeting; sessions: InsightSession[] }>(`/api/meetings/${code}/insights`));
  }

  editDecision(code: string, sessionId: string, id: string, body: { statement?: string; status?: DecisionStatus }): Promise<unknown> {
    return firstValueFrom(this.http.patch(`/api/meetings/${code}/insights/${encodeURIComponent(sessionId)}/decisions/${encodeURIComponent(id)}`, body));
  }

  editTask(
    code: string,
    sessionId: string,
    id: string,
    body: { task?: string; owner?: string | null; dueDate?: string | null; status?: 'open' | 'done' },
  ): Promise<unknown> {
    return firstValueFrom(this.http.patch(`/api/meetings/${code}/insights/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(id)}`, body));
  }

  deleteItem(code: string, sessionId: string, kind: 'decisions' | 'tasks' | 'questions', id: string): Promise<unknown> {
    return firstValueFrom(this.http.delete(`/api/meetings/${code}/insights/${encodeURIComponent(sessionId)}/${kind}/${encodeURIComponent(id)}`));
  }

  addTask(code: string, sessionId: string, body: { task: string; owner?: string | null; dueDate?: string | null }): Promise<unknown> {
    return firstValueFrom(this.http.post(`${this.base(code, sessionId)}/tasks`, body));
  }

  addDecision(code: string, sessionId: string, body: { statement: string; status: DecisionStatus }): Promise<unknown> {
    return firstValueFrom(this.http.post(`${this.base(code, sessionId)}/decisions`, body));
  }

  /** Correct a misidentified speaker (all their lines, or only `seqs`). */
  fixSpeaker(code: string, sessionId: string, body: { from: string; to: string; seqs?: number[] }): Promise<{ lines: number }> {
    return firstValueFrom(this.http.patch<{ lines: number }>(`${this.base(code, sessionId)}/speakers`, body));
  }

  actions(code: string, sessionId: string): Promise<ActionsResponse> {
    return firstValueFrom(this.http.get<ActionsResponse>(`${this.base(code, sessionId)}/actions`));
  }

  planActions(code: string, sessionId: string): Promise<{ actions: FollowAction[] }> {
    return firstValueFrom(this.http.post<{ actions: FollowAction[] }>(`${this.base(code, sessionId)}/actions/plan`, {}));
  }

  decideAction(
    code: string,
    sessionId: string,
    id: string,
    body: { status?: 'approved' | 'dismissed'; title?: string; body?: string; when?: string },
  ): Promise<{ action: FollowAction }> {
    return firstValueFrom(this.http.patch<{ action: FollowAction }>(`${this.base(code, sessionId)}/actions/${encodeURIComponent(id)}`, body));
  }

  retryAction(code: string, sessionId: string, id: string): Promise<{ action: FollowAction }> {
    return firstValueFrom(this.http.post<{ action: FollowAction }>(`${this.base(code, sessionId)}/actions/${encodeURIComponent(id)}/retry`, {}));
  }

  sessionMetrics(sessionId: string): Promise<{ metrics: SessionMetrics }> {
    return firstValueFrom(this.http.get<{ metrics: SessionMetrics }>(`/api/analytics/sessions/${encodeURIComponent(sessionId)}`));
  }

  private base(code: string, sessionId: string): string {
    return `/api/meetings/${code}/insights/${encodeURIComponent(sessionId)}`;
  }

  /** Same-origin link; the session cookie authorises the download. */
  transcriptDownloadUrl(code: string, sessionId: string): string {
    return `/api/meetings/${code}/insights/${encodeURIComponent(sessionId)}/transcript?format=txt`;
  }

  async transcript(code: string, sessionId: string): Promise<TranscriptLine[]> {
    const res = await firstValueFrom(
      this.http.get<{ lines: TranscriptLine[] }>(`/api/meetings/${code}/insights/${encodeURIComponent(sessionId)}/transcript`),
    );
    return res.lines;
  }
}
