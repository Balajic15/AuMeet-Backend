import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';

/** Agent tasks (server/src/agents/): Maaya plans, specialists work, actions wait for the owner's approval. */

export type RunStatus = 'queued' | 'running' | 'waiting_approval' | 'done' | 'failed' | 'cancelled';
export type StepStatus = 'pending' | 'running' | 'waiting_approval' | 'done' | 'rejected' | 'failed' | 'unknown' | 'skipped';

export interface RunEvidence {
  ref: string;
  kind: 'meeting' | 'knowledge' | 'task' | 'decision' | 'risk';
  label: string;
  excerpt: string;
  meetingCode: string | null;
  sessionId: string | null;
  line: number | null;
  threadId: string | null;
}

export interface ExternalItem {
  provider: string;
  key: string;
  url: string;
}

export interface RunStep {
  id: string;
  agent: string;
  agentName: string;
  title: string;
  instruction: string;
  status: StepStatus;
  toolCalls: Array<{ tool: string; input: string; ok: boolean; note: string; evidenceRefs: string[]; ms: number; at: string }>;
  result: string;
  citations: string[];
  unsupported: boolean;
  approval: {
    tool: string;
    status: 'pending' | 'approved' | 'rejected' | 'executing' | 'executed' | 'failed' | 'unknown';
    preview: string[];
    fingerprint: string;
    decidedAt: string | null;
    executedAt: string | null;
    external: ExternalItem | null;
    error: string | null;
  } | null;
  error: string | null;
}

export interface AgentRun {
  id: string;
  goal: string;
  status: RunStatus;
  plan: { summary: string; cannotDo: string } | null;
  steps: RunStep[];
  evidence: RunEvidence[];
  report: { summary: string; achieved: boolean; recommendations: Array<{ text: string; citations: string[]; unsupported: boolean }>; gaps: string[] } | null;
  actionsDone: Array<{ stepId: string; summary: string; external: ExternalItem | null }>;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface RunListItem {
  id: string;
  goal: string;
  status: RunStatus;
  createdAt: string;
  finishedAt: string | null;
  achieved: boolean | null;
  steps: number;
  waitingApproval: boolean;
}

export interface AgentsInfo {
  planner: { name: string };
  agents: Array<{ key: string; name: string; purpose: string; tools: string[] }>;
  tools: Array<{ name: string; risk: 'read' | 'action'; description: string }>;
  limits: { enabled: boolean; maxSteps: number; maxToolCallsPerStep: number; maxRunsPerDay: number };
}

@Injectable({ providedIn: 'root' })
export class AgentsService {
  private readonly http = inject(HttpClient);

  info(): Promise<AgentsInfo> {
    return firstValueFrom(this.http.get<AgentsInfo>('/api/agents'));
  }

  list(): Promise<{ runs: RunListItem[] }> {
    return firstValueFrom(this.http.get<{ runs: RunListItem[] }>('/api/agents/runs'));
  }

  get(id: string): Promise<{ run: AgentRun }> {
    return firstValueFrom(this.http.get<{ run: AgentRun }>(`/api/agents/runs/${encodeURIComponent(id)}`));
  }

  start(goal: string): Promise<{ run: AgentRun }> {
    return firstValueFrom(this.http.post<{ run: AgentRun }>('/api/agents/runs', { goal }));
  }

  cancel(id: string): Promise<{ run: AgentRun }> {
    return firstValueFrom(this.http.post<{ run: AgentRun }>(`/api/agents/runs/${encodeURIComponent(id)}/cancel`, {}));
  }

  /** Bound to the exact preview shown: the server refuses it if the action changed since. */
  decide(id: string, stepId: string, decision: 'approve' | 'reject', fingerprint: string): Promise<{ run: AgentRun }> {
    return firstValueFrom(
      this.http.post<{ run: AgentRun }>(`/api/agents/runs/${encodeURIComponent(id)}/steps/${encodeURIComponent(stepId)}/decision`, { decision, fingerprint }),
    );
  }
}
