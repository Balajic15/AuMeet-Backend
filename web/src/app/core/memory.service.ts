import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import type { FollowAction, SessionMetrics } from './insights';

export interface AnalyticsSummary {
  meetings: number;
  hours: number;
  avgMinutes: number | null;
  avgParticipants: number | null;
  avgBalance: number | null;
  agendaCompletion: number | null;
  decisionsPerMeeting: number | null;
  avgMinutesToDecide: number | null;
  unresolvedPerMeeting: number | null;
  taskCompletion: number | null;
  tasks: number;
  overdueTasks: number;
  goalMetRate: number | null;
  meetingsWithoutOutcome: number;
}

export interface AnalyticsOverview {
  days: number;
  summary: AnalyticsSummary;
  previous: AnalyticsSummary;
  weeks: Array<{ week: string; meetings: number; hours: number; decisions: number; tasks: number; tasksDone: number }>;
  people: Array<{ name: string; meetings: number; minutes: number; avgShare: number }>;
  recurringTopics: Array<{ title: string; meetings: number }>;
  sessions: SessionMetrics[];
  aiEnabled: boolean;
  /** The AI's voice across these meetings. */
  voice?: {
    meetings: number; replies: number; p50Ms: number | null; p90Ms: number | null; p95Ms?: number | null; decideP50Ms: number | null; speakP50Ms: number | null;
    llmP50Ms?: number | null; ttsP50Ms?: number | null; sttP50Ms?: number | null; p99Ms?: number | null; playout?: { late: number; lateMs: number; starved: number; refused?: number; refusedMs?: number }; slow?: number; interrupted: number; talkedOver: number; abandoned: number;
  };
}

export interface AnalyticsInsight {
  kind: 'win' | 'issue' | 'suggestion';
  title: string;
  detail: string;
}

@Injectable({ providedIn: 'root' })
export class AnalyticsService {
  private readonly http = inject(HttpClient);

  overview(days: number): Promise<AnalyticsOverview> {
    return firstValueFrom(this.http.get<AnalyticsOverview>(`/api/analytics?days=${days}`));
  }

  insights(days: number): Promise<{ insights: AnalyticsInsight[] }> {
    return firstValueFrom(this.http.post<{ insights: AnalyticsInsight[] }>('/api/analytics/insights', { days }));
  }
}

export interface MyTask {
  sessionId: string;
  meetingCode: string;
  meetingTitle: string;
  meetingDate: string | null;
  /** False while the meeting is still running (the live note-taker owns it). */
  editable: boolean;
  id: string;
  task: string;
  deadline: string | null;
  dueDate: string | null;
  status: 'open' | 'done';
}

export interface OpenDecision {
  sessionId: string;
  meetingCode: string;
  meetingTitle: string;
  meetingDate: string | null;
  id: string;
  statement: string;
  status: 'disputed' | 'proposed';
  options: string[];
  confirmationNeeded: string | null;
}

export interface Overview {
  tasks: MyTask[];
  openDecisions: OpenDecision[];
  askEnabled: boolean;
}

export interface AskSource {
  /** The ref the answer cites inline ("K2", "X1"). */
  ref: string;
  meetingCode: string;
  sessionId: string;
  meetingTitle: string;
  meetingDate: string | null;
  kind: string;
  excerpt: string;
  /** Transcript line the evidence is on (opens the transcript there). */
  line: number | null;
  speaker: string | null;
  thread: { threadId: string; title: string; state: string; change: string } | null;
}

export interface AskResult {
  answer: string;
  found: boolean;
  sources: AskSource[];
}

export type KnowledgeKind = 'decision' | 'commitment' | 'update' | 'dependency' | 'issue' | 'explanation';

export interface KnowledgeVersion {
  id: string;
  statement: string;
  state: string;
  change: string;
  changeNote: string;
  /** Why, as said in its meeting: '' = no reason was given; null = not recorded (older knowledge). */
  reason: string | null;
  reasonEvidence: Array<{ seq: number; speaker: string; quote: string }>;
  /** The project-tool item (Jira …) the notes linked this to. */
  issue: { provider: string; key: string; url: string } | null;
  owner: string | null;
  ownerUserId: string | null;
  dueDate: string | null;
  people: string[];
  /** Said outright, tentatively, or only implied; null = not recorded (older knowledge). */
  certainty: 'explicit' | 'tentative' | 'implied' | null;
  /** The viewer hosts the meeting this came from, so may hide it. */
  canHide?: boolean;
  /** person = marked by someone; tool = status read from the project tool (Jira). */
  origin: 'meeting' | 'person' | 'tool';
  validFrom: string;
  source: { sessionId: string; meetingCode: string; meetingTitle: string; date: string; itemId: string | null; evidence: Array<{ seq: number; speaker: string; quote: string }> };
}

export interface KnowledgeThread {
  threadId: string;
  kind: KnowledgeKind;
  project: string;
  projectKey: string;
  title: string;
  /** What is valid now. */
  current: KnowledgeVersion;
  /** A later statement that contradicts it and is not resolved yet. */
  conflict: KnowledgeVersion | null;
  history: KnowledgeVersion[];
  dependsOn: Array<{ threadId: string; title: string; state: string }>;
  flags: { conflict: boolean; changed: boolean; stale: boolean; overdue: boolean; open: boolean };
}

export interface KnowledgeOverview {
  projects: Array<{ project: string; key: string; threads: number; open: number; conflicts: number; stale: number; lastActivity: string }>;
  people: Array<{ name: string; userId: string | null; open: number; overdue: number; blocked: number; done: number }>;
  attention: { conflicts: number; stale: number; overdue: number; blocked: number };
  threads: KnowledgeThread[];
  /** Threads matching the filters; `threads` is the page starting at `offset`. */
  total: number;
  offset?: number;
}

export interface KnowledgeQuery {
  project?: string;
  person?: string;
  mine?: boolean;
  kind?: KnowledgeKind;
  view?: 'all' | 'attention' | 'changed';
  /** Paging: where the page starts (the server sends up to 200 threads per page). */
  offset?: number;
}

export type KnowledgeMark = 'still_valid' | 'outdated' | 'done' | 'reopen' | 'correct';

/** A version the host hid (wrong / not to keep), for restoring. */
export interface HiddenVersion {
  id: string;
  threadId: string;
  kind: KnowledgeKind;
  title: string;
  statement: string;
  meetingCode: string;
  meetingTitle: string;
  date: string;
  hiddenAt: string | null;
  hiddenReason: string;
}

@Injectable({ providedIn: 'root' })
export class MemoryService {
  private readonly http = inject(HttpClient);

  overview(): Promise<Overview> {
    return firstValueFrom(this.http.get<Overview>('/api/memory/overview'));
  }

  setTaskStatus(sessionId: string, taskId: string, status: 'open' | 'done'): Promise<unknown> {
    return firstValueFrom(
      this.http.patch(`/api/memory/tasks/${encodeURIComponent(sessionId)}/${encodeURIComponent(taskId)}`, { status }),
    );
  }

  ask(question: string): Promise<AskResult> {
    return firstValueFrom(this.http.post<AskResult>('/api/memory/ask', { question }));
  }

  /** Organisational knowledge I may see (projects, people, decision history, conflicts, outdated items). */
  knowledge(q: KnowledgeQuery = {}): Promise<KnowledgeOverview> {
    const params = new URLSearchParams();
    if (q.project) params.set('project', q.project);
    if (q.person) params.set('person', q.person);
    if (q.mine) params.set('mine', '1');
    if (q.kind) params.set('kind', q.kind);
    if (q.view && q.view !== 'all') params.set('view', q.view);
    if (q.offset) params.set('offset', String(q.offset));
    const qs = params.toString();
    return firstValueFrom(this.http.get<KnowledgeOverview>('/api/memory/knowledge' + (qs ? '?' + qs : '')));
  }

  /** For "correct": the corrected statement and, optionally, what was wrong. */
  markKnowledge(threadId: string, mark: KnowledgeMark, correction?: { statement: string; note?: string }): Promise<{ thread: KnowledgeThread }> {
    return firstValueFrom(this.http.post<{ thread: KnowledgeThread }>('/api/memory/knowledge/' + encodeURIComponent(threadId) + '/mark', { mark, ...correction }));
  }

  /** Hide one version (host of its meeting only) – or restore it. */
  setKnowledgeHidden(versionId: string, hide: boolean): Promise<{ ok: boolean }> {
    return firstValueFrom(this.http.post<{ ok: boolean }>(`/api/memory/knowledge/versions/${encodeURIComponent(versionId)}/${hide ? 'hide' : 'restore'}`, {}));
  }

  hiddenKnowledge(): Promise<{ versions: HiddenVersion[] }> {
    return firstValueFrom(this.http.get<{ versions: HiddenVersion[] }>('/api/memory/knowledge/hidden'));
  }

  /** Who owns what across all my meetings. */
  commitments(): Promise<Commitments> {
    return firstValueFrom(this.http.get<Commitments>('/api/memory/commitments'));
  }

  /** Follow-up actions waiting for my approval. */
  pendingActions(): Promise<{ actions: FollowAction[] }> {
    return firstValueFrom(this.http.get<{ actions: FollowAction[] }>('/api/memory/follow-through'));
  }
}

export interface CommitmentTask {
  sessionId: string;
  meetingCode: string;
  meetingTitle: string;
  meetingDate: string | null;
  id: string;
  task: string;
  owner: string | null;
  dueDate: string | null;
  status: 'open' | 'done';
  overdue: boolean;
}

export interface Commitments {
  owners: Array<{ owner: string | null; open: number; overdue: number; tasks: CommitmentTask[] }>;
  totals: { open: number; overdue: number; done: number; unowned: number };
  risks: Array<{ sessionId: string; meetingCode: string; meetingTitle: string; meetingDate: string | null; id: string; kind: string; description: string; severity: string }>;
}
