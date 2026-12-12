import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { apiErrorMessage } from '../../core/auth.service';
import { AgentsService, type AgentRun, type AgentsInfo, type RunEvidence, type RunListItem, type RunStatus, type RunStep } from '../../core/agents.service';
import { Icon } from '../../shared/icon';
import { ToastService } from '../../shared/toast';

const RUN_STATUS: Record<RunStatus, string> = {
  queued: 'Queued', running: 'Working', waiting_approval: 'Needs your approval', done: 'Finished', failed: 'Failed', cancelled: 'Cancelled',
};
const STEP_STATUS: Record<string, string> = {
  pending: 'Waiting', running: 'Working', waiting_approval: 'Needs your approval', done: 'Done', rejected: 'Rejected', failed: 'Failed', unknown: 'Outcome unknown', skipped: 'Skipped',
};
const ACTIVE: RunStatus[] = ['queued', 'running'];
const POLL_MS = 3000;

/**
 * Tasks: give Maaya an instruction; she plans steps for specialist agents, they work with the tools they are allowed,
 * and anything that would change something outside AuMeet waits here for your approval of the exact preview. The report
 * keeps what was DONE (from execution records) apart from what is RECOMMENDED (with evidence).
 */
@Component({
  selector: 'app-tasks-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon],
  template: `
    <main class="page">
      <div class="head">
        <p class="eyebrow"><app-icon name="sparkles" [size]="14" /> Tasks</p>
        <h1>Give {{ info()?.planner?.name ?? 'Maaya' }} a task</h1>
        <p class="sub">She plans the work, hands each step to a specialist agent and shows you the evidence. Nothing outside AuMeet changes until you approve the exact action.</p>
      </div>

      <form class="new" (submit)="start($event)">
        <label for="goal" class="sr-only">What should Maaya do?</label>
        <textarea id="goal" rows="3" maxlength="2000" [value]="goal()" (input)="goal.set($any($event.target).value)"
          placeholder="e.g. Find overdue commitments from the platform meetings, summarise who owns what, and create an issue for the database migration"></textarea>
        <div class="new-row">
          @if (info(); as i) {
            <span class="muted">Agents: @for (a of i.agents; track a.key) { <span class="chip" [title]="a.purpose">{{ a.name }}</span> }</span>
          }
          <span class="sp"></span>
          <button type="submit" class="btn btn-brand" [disabled]="busy() || goal().trim().length < 3">Start</button>
        </div>
      </form>

      <div class="cols">
        <aside class="list" aria-label="Your tasks">
          @if (!runs().length) { <p class="muted pad">No tasks yet.</p> }
          @for (r of runs(); track r.id) {
            <button type="button" class="item" [class.on]="r.id === selectedId()" (click)="select(r.id)">
              <span class="goal">{{ r.goal }}</span>
              <span class="row"><span class="st" [attr.data-s]="r.status">{{ status(r.status) }}</span><span class="muted">{{ date(r.createdAt) }}</span></span>
            </button>
          }
        </aside>

        <section class="detail" aria-live="polite">
          @if (error()) { <p class="err">{{ error() }}</p> }
          @if (run(); as r) {
            <div class="top">
              <p class="goal-big">{{ r.goal }}</p>
              <span class="st" [attr.data-s]="r.status">{{ status(r.status) }}</span>
              @if (cancellable()) { <button type="button" class="btn small" [disabled]="busy()" (click)="cancel(r)">Cancel</button> }
            </div>
            @if (r.plan; as p) {
              <p class="plan"><b>Plan:</b> {{ p.summary }}</p>
              @if (p.cannotDo) { <p class="warn-box"><app-icon name="alert" [size]="13" /> {{ p.cannotDo }}</p> }
            } @else if (r.status === 'queued' || r.status === 'running') {
              <p class="muted"><span class="spinner small"></span> Planning…</p>
            }
            @if (r.error) { <p class="err">{{ r.error }}</p> }

            <ol class="steps">
              @for (s of r.steps; track s.id) {
                <li class="step" [attr.data-s]="s.status">
                  <div class="row1">
                    <span class="agent">{{ s.agentName }}</span>
                    <span class="title">{{ s.title }}</span>
                    <span class="sp"></span>
                    <span class="st small" [attr.data-s]="s.status">{{ stepStatus(s) }}</span>
                  </div>
                  <p class="muted">{{ s.instruction }}</p>
                  @if (s.toolCalls.length) {
                    <ul class="calls">
                      @for (c of s.toolCalls; track $index) {
                        <li [class.bad]="!c.ok"><code>{{ c.tool }}</code>@if (c.input) { “{{ c.input }}” } → {{ c.note }}</li>
                      }
                    </ul>
                  }
                  @if (s.approval; as a) {
                    @if (a.status === 'pending') {
                      <div class="approve" role="group" aria-label="Approval needed">
                        <p><app-icon name="shield" [size]="14" /> <b>Approve this action?</b> Nothing has been done yet.</p>
                        <ul>@for (l of a.preview; track $index) { <li>{{ l }}</li> }</ul>
                        <div class="actions">
                          <button type="button" class="btn btn-brand small" [disabled]="busy()" (click)="decide(r, s, 'approve')">Approve</button>
                          <button type="button" class="btn small" [disabled]="busy()" (click)="decide(r, s, 'reject')">Reject</button>
                        </div>
                      </div>
                    } @else if (a.external; as x) {
                      <p class="done-line"><app-icon name="check" [size]="13" /> Done: <a [href]="x.url" target="_blank" rel="noopener">{{ x.key }}</a></p>
                    } @else if (a.status === 'failed' && a.error) {
                      <p class="err">{{ a.error }}</p>
                    }
                  }
                  @if (s.result) {
                    <p class="result">{{ s.result }}</p>
                    <p class="cites">
                      @for (c of s.citations; track c) { <button type="button" class="ref" (click)="showRef(c)">{{ c }}</button> }
                      @if (s.unsupported) { <span class="warn">No evidence cited</span> }
                    </p>
                  }
                </li>
              }
            </ol>

            @if (r.report; as rep) {
              <div class="report">
                <h2>Report @if (rep.achieved) { <span class="ok">done as asked</span> } @else { <span class="warn">not fully done</span> }</h2>
                <p>{{ rep.summary }}</p>
                <h3>Done</h3>
                @if (r.actionsDone.length) {
                  <ul>
                    @for (d of r.actionsDone; track d.stepId) {
                      <li>{{ d.summary }}@if (d.external; as x) { · <a [href]="x.url" target="_blank" rel="noopener">{{ x.key }}</a> }</li>
                    }
                  </ul>
                } @else {
                  <p class="muted">Nothing was changed outside AuMeet.</p>
                }
                <h3>Recommended</h3>
                @if (rep.recommendations.length) {
                  <ul>
                    @for (rec of rep.recommendations; track $index) {
                      <li>{{ rec.text }}
                        @for (c of rec.citations; track c) { <button type="button" class="ref" (click)="showRef(c)">{{ c }}</button> }
                        @if (rec.unsupported) { <span class="warn">No evidence cited</span> }
                      </li>
                    }
                  </ul>
                } @else {
                  <p class="muted">No recommendations.</p>
                }
                @if (rep.gaps.length) {
                  <h3>Not done or not found</h3>
                  <ul>@for (g of rep.gaps; track $index) { <li>{{ g }}</li> }</ul>
                }
              </div>
            }

            @if (r.evidence.length) {
              <details class="evidence" [open]="!!openRef()">
                <summary>Evidence ({{ r.evidence.length }})</summary>
                <ul>
                  @for (e of r.evidence; track e.ref) {
                    <li [id]="'ev-' + e.ref" [class.hl]="openRef() === e.ref">
                      <b>{{ e.ref }}</b>
                      @if (e.meetingCode) { <a [routerLink]="['/', e.meetingCode, 'insights']" [queryParams]="link(e)">{{ e.label }}</a> } @else { {{ e.label }} }
                      <span class="muted">{{ e.excerpt }}</span>
                    </li>
                  }
                </ul>
              </details>
            }
          } @else if (!error()) {
            <p class="muted pad">Choose a task, or start a new one.</p>
          }
        </section>
      </div>
    </main>
  `,
  styles: `
    :host { display: block; min-height: 100dvh; }
    .head { margin: 0; }
    .eyebrow { display: flex; align-items: center; gap: 6px; margin: 0 0 6px; color: var(--brand); font-size: 13px; font-weight: 600; }
    h1 { margin: 0; font-size: 30px; font-weight: 600; }
    .sub { margin: 8px 0 0; color: var(--text-muted); font-size: 14.5px; line-height: 1.5; max-width: 680px; }
    .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
    .new { margin: 20px 0 0; display: grid; gap: 8px; }
    .new textarea { font: inherit; font-size: 14.5px; padding: 10px 12px; background: var(--card); color: var(--text); border: 1px solid var(--card-border); border-radius: 10px; resize: vertical; }
    .new-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .new-row .btn { width: auto; padding: 0 18px; }
    .chip { display: inline-block; margin: 0 4px 0 0; padding: 1px 8px; border: 1px solid #2c2c2c; border-radius: 999px; font-size: 12px; }
    .cols { display: grid; grid-template-columns: minmax(220px, 300px) 1fr; gap: 16px; margin: 20px 0 40px; }
    @media (max-width: 820px) { .cols { grid-template-columns: 1fr; } }
    .list { display: grid; gap: 6px; align-content: start; }
    .item { display: grid; gap: 4px; padding: 10px 12px; background: var(--card); border: 1px solid var(--card-border); border-radius: 10px; color: inherit; text-align: left; cursor: pointer; }
    .item.on { border-color: var(--brand); }
    .item .goal { font-size: 13.5px; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
    .row { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; }
    .detail { min-width: 0; padding: 16px; background: var(--card); border: 1px solid var(--card-border); border-radius: 10px; }
    .top { display: flex; align-items: flex-start; gap: 10px; }
    .goal-big { flex: 1; margin: 0; font-size: 16px; font-weight: 600; line-height: 1.4; }
    .st { padding: 1px 8px; border: 1px solid #333; border-radius: 999px; font-size: 12px; white-space: nowrap; }
    .st[data-s='done'] { border-color: var(--brand); color: var(--brand); }
    .st[data-s='waiting_approval'] { border-color: #ffb020; color: #ffb020; }
    .st[data-s='failed'], .st[data-s='rejected'], .st[data-s='unknown'] { border-color: var(--danger); color: var(--danger); }
    .st[data-s='cancelled'] { color: var(--text-muted); }
    .st.small { font-size: 11.5px; }
    .plan { margin: 12px 0 0; font-size: 14px; line-height: 1.5; }
    .warn-box { margin: 8px 0 0; padding: 8px 10px; border: 1px solid #4a3d1c; background: rgba(255, 207, 115, 0.06); font-size: 13.5px; color: #ffcf73; }
    .steps { margin: 16px 0 0; padding: 0 0 0 20px; display: grid; gap: 12px; }
    .step { padding: 0 0 12px; border-bottom: 1px solid #222; }
    .row1 { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .agent { font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: #9db4ff; }
    .title { font-weight: 600; font-size: 14.5px; }
    .sp { flex: 1; }
    .calls { margin: 6px 0 0; padding: 0; list-style: none; font-size: 12.5px; color: var(--text-muted); display: grid; gap: 2px; }
    .calls li.bad { color: #ffcf73; }
    code { font-size: 12px; color: var(--text); }
    .approve { margin: 10px 0 0; padding: 10px 12px; border: 1px solid #ffb020; border-radius: 8px; background: rgba(255, 176, 32, 0.06); font-size: 13.5px; p { margin: 0 0 6px; } ul { margin: 0 0 8px; padding-left: 18px; white-space: pre-wrap; } }
    .actions { display: flex; gap: 8px; }
    .btn.small { width: auto; height: 30px; padding: 0 12px; font-size: 12.5px; }
    .done-line { margin: 8px 0 0; color: var(--brand); font-size: 13.5px; }
    .result { margin: 8px 0 0; font-size: 14px; line-height: 1.5; white-space: pre-wrap; }
    .cites { margin: 4px 0 0; display: flex; gap: 4px; flex-wrap: wrap; align-items: center; &:empty { display: none; } }
    .ref { padding: 0 6px; background: none; border: 1px solid #2c2c2c; border-radius: 4px; color: var(--brand); font-size: 11.5px; cursor: pointer; }
    .report { margin: 18px 0 0; h2 { margin: 0 0 6px; font-size: 17px; display: flex; gap: 8px; align-items: baseline; } h3 { margin: 14px 0 4px; font-size: 14px; } p { margin: 0; font-size: 14px; line-height: 1.5; } ul { margin: 0; padding-left: 18px; font-size: 14px; line-height: 1.55; } }
    .ok { color: var(--brand); font-size: 13px; font-weight: 500; }
    .warn { color: #ffcf73; font-size: 12.5px; font-style: normal; }
    .evidence { margin: 18px 0 0; font-size: 13.5px; summary { cursor: pointer; } ul { margin: 8px 0 0; padding: 0; list-style: none; display: grid; gap: 6px; } li { display: grid; gap: 2px; } li.hl { outline: 1px solid var(--brand); outline-offset: 3px; } }
    .muted { color: var(--text-muted); font-size: 13px; }
    .pad { padding: 20px 4px; }
    .err { color: var(--danger); }
  `,
})
export class TasksPage {
  private readonly agents = inject(AgentsService);
  private readonly toast = inject(ToastService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);

  protected readonly info = signal<AgentsInfo | null>(null);
  protected readonly runs = signal<RunListItem[]>([]);
  protected readonly run = signal<AgentRun | null>(null);
  protected readonly selectedId = signal<string | null>(null);
  protected readonly goal = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly openRef = signal<string | null>(null);
  protected readonly cancellable = computed(() => {
    const s = this.run()?.status;
    return s === 'queued' || s === 'running' || s === 'waiting_approval';
  });
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    inject(DestroyRef).onDestroy(() => this.stopPolling());
    void this.agents.info().then((i) => this.info.set(i)).catch(() => {});
    void this.refreshList();
    const id = this.route.snapshot.queryParamMap.get('run');
    if (id) void this.select(id);
  }

  protected status(s: RunStatus): string {
    return RUN_STATUS[s] ?? s;
  }

  protected stepStatus(s: RunStep): string {
    return STEP_STATUS[s.status] ?? s.status;
  }

  protected date(d: string): string {
    return new Date(d).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }

  protected link(e: RunEvidence): Record<string, string | number> {
    return e.sessionId ? (e.line != null ? { at: e.sessionId, line: e.line } : { at: e.sessionId }) : {};
  }

  protected showRef(ref: string): void {
    this.openRef.set(ref);
    setTimeout(() => document.getElementById(`ev-${ref}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 30);
  }

  protected async start(ev: Event): Promise<void> {
    ev.preventDefault();
    const goal = this.goal().trim();
    if (goal.length < 3 || this.busy()) return;
    this.busy.set(true);
    try {
      const { run } = await this.agents.start(goal);
      this.goal.set('');
      await this.refreshList();
      this.show(run);
    } catch (err) {
      this.toast.error(apiErrorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected async select(id: string): Promise<void> {
    this.selectedId.set(id);
    this.openRef.set(null);
    void this.router.navigate([], { queryParams: { run: id }, replaceUrl: true });
    try {
      this.show((await this.agents.get(id)).run);
    } catch (err) {
      this.run.set(null);
      this.error.set(apiErrorMessage(err, 'This task could not be loaded.'));
    }
  }

  protected async decide(r: AgentRun, s: RunStep, decision: 'approve' | 'reject'): Promise<void> {
    if (!s.approval || this.busy()) return;
    this.busy.set(true);
    try {
      this.show((await this.agents.decide(r.id, s.id, decision, s.approval.fingerprint)).run);
      void this.refreshList();
    } catch (err) {
      this.toast.error(apiErrorMessage(err));
      void this.select(r.id);
    } finally {
      this.busy.set(false);
    }
  }

  protected async cancel(r: AgentRun): Promise<void> {
    this.busy.set(true);
    try {
      this.show((await this.agents.cancel(r.id)).run);
      void this.refreshList();
    } catch (err) {
      this.toast.error(apiErrorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }

  private show(run: AgentRun): void {
    this.error.set(null);
    this.selectedId.set(run.id);
    this.run.set(run);
    this.stopPolling();
    // While the worker has it, look again shortly; a run waiting for approval waits for you.
    if (ACTIVE.includes(run.status)) {
      this.timer = setTimeout(() => {
        if (this.selectedId() !== run.id) return;
        void this.agents.get(run.id).then(({ run: next }) => {
          if (this.selectedId() !== run.id) return;
          if (next.status !== run.status) void this.refreshList();
          this.show(next);
        }).catch(() => {});
      }, POLL_MS);
    }
  }

  private stopPolling(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private async refreshList(): Promise<void> {
    try {
      this.runs.set((await this.agents.list()).runs);
    } catch {
      /* the list is a convenience; the detail shows errors */
    }
  }
}
