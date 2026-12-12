import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentsService, type AgentRun } from '../../core/agents.service';
import { TasksPage } from './tasks-page';

const FP = 'a'.repeat(32);
const waiting: AgentRun = {
  id: 'r1', goal: 'Create an issue for the migration', status: 'waiting_approval',
  plan: { summary: 'Find the task, then create the issue.', cannotDo: '' },
  steps: [{
    id: 's1', agent: 'project_manager', agentName: 'Project manager agent', title: 'Create issue', instruction: 'Create it', status: 'waiting_approval',
    toolCalls: [{ tool: 'open_work', input: 'migration', ok: true, note: '1 ledger line(s)', evidenceRefs: ['E1'], ms: 5, at: '2026-12-12T10:00:00Z' }],
    result: '', citations: [], unsupported: false,
    approval: { tool: 'create_issue', status: 'pending', preview: ['Create an issue in Linear', 'Title: Write the migration plan'], fingerprint: FP, decidedAt: null, executedAt: null, external: null, error: null },
    error: null,
  }],
  evidence: [{ ref: 'E1', kind: 'task', label: 'Platform weekly (2026-11-20)', excerpt: 'task [open, OVERDUE] "Write the migration plan"', meetingCode: 'abc-defg-hij', sessionId: 'sess-1', line: null, threadId: null }],
  report: null, actionsDone: [], error: null, createdAt: '2026-12-12T10:00:00Z', updatedAt: '2026-12-12T10:00:00Z', finishedAt: null,
};
const finished: AgentRun = {
  ...waiting, status: 'done',
  steps: [{ ...waiting.steps[0]!, status: 'done', result: 'Created LIN-7 in Linear: Write the migration plan', approval: { ...waiting.steps[0]!.approval!, status: 'executed', external: { provider: 'linear', key: 'LIN-7', url: 'https://linear.app/x/LIN-7' } } }],
  report: { summary: 'The issue was created [E1].', achieved: true, recommendations: [{ text: 'Ask Asha for a date', citations: ['E1'], unsupported: false }, { text: 'Hire more people', citations: [], unsupported: true }], gaps: [] },
  actionsDone: [{ stepId: 's1', summary: 'Created LIN-7 in Linear: Write the migration plan', external: { provider: 'linear', key: 'LIN-7', url: 'https://linear.app/x/LIN-7' } }],
};

describe('TasksPage', () => {
  const svc = {
    info: vi.fn(async () => ({ planner: { name: 'Maaya' }, agents: [{ key: 'research', name: 'Research agent', purpose: 'Finds facts', tools: ['meetings_ask'] }], tools: [], limits: { enabled: true, maxSteps: 5, maxToolCallsPerStep: 4, maxRunsPerDay: 20 } })),
    list: vi.fn(async () => ({ runs: [{ id: 'r1', goal: waiting.goal, status: 'waiting_approval' as const, createdAt: waiting.createdAt, finishedAt: null, achieved: null, steps: 1, waitingApproval: true }] })),
    get: vi.fn(async () => ({ run: waiting })),
    start: vi.fn(),
    cancel: vi.fn(),
    decide: vi.fn(async () => ({ run: finished })),
  };

  beforeEach(() => {
    Object.values(svc).forEach((f) => f.mockClear());
    TestBed.configureTestingModule({ imports: [TasksPage], providers: [provideRouter([]), { provide: AgentsService, useValue: svc }] });
  });

  async function open() {
    const f = TestBed.createComponent(TasksPage);
    f.detectChanges();
    await f.whenStable();
    f.detectChanges();
    (f.nativeElement.querySelector('.item') as HTMLButtonElement).click();
    await f.whenStable();
    f.detectChanges();
    return f;
  }

  it('shows the exact preview of an action waiting for approval and sends the decision with its fingerprint', async () => {
    const f = await open();
    const el = f.nativeElement as HTMLElement;
    expect(el.querySelector('.approve')?.textContent).toContain('Title: Write the migration plan');
    expect(el.querySelector('.approve')?.textContent).toContain('Nothing has been done yet');
    const approve = [...el.querySelectorAll('.approve button')].find((b) => b.textContent?.includes('Approve')) as HTMLButtonElement;
    approve.click();
    await f.whenStable();
    f.detectChanges();
    expect(svc.decide).toHaveBeenCalledWith('r1', 's1', 'approve', FP);
  });

  it('keeps what was done apart from what is recommended, and flags recommendations without evidence', async () => {
    svc.get.mockResolvedValueOnce({ run: finished });
    const f = await open();
    const report = (f.nativeElement as HTMLElement).querySelector('.report')!;
    const [done, recommended] = [...report.querySelectorAll('ul')];
    expect(done!.textContent).toContain('LIN-7');
    expect(recommended!.textContent).toContain('Ask Asha for a date');
    expect(recommended!.textContent).not.toContain('LIN-7');
    expect(recommended!.textContent).toContain('No evidence cited');
  });
});
