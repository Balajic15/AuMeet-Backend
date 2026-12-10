import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { apiErrorMessage } from '../../core/auth.service';
import {
  MemoryService,
  type KnowledgeKind,
  type KnowledgeMark,
  type KnowledgeOverview,
  type KnowledgeQuery,
  type KnowledgeThread,
  type KnowledgeVersion,
  type HiddenVersion,
} from '../../core/memory.service';
import { Icon } from '../../shared/icon';
import { ToastService } from '../../shared/toast';
import { AskBox } from '../dashboard/ask-box';

type Tab = 'attention' | 'decision' | 'commitment' | 'projects' | 'people' | 'all';

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'attention', label: 'Needs attention' },
  { id: 'decision', label: 'Decisions' },
  { id: 'commitment', label: 'Commitments' },
  { id: 'projects', label: 'Projects' },
  { id: 'people', label: 'People' },
  { id: 'all', label: 'Everything' },
];

const KIND: Record<KnowledgeKind, string> = { decision: 'Decision', commitment: 'Commitment', update: 'Update', dependency: 'Dependency', issue: 'Issue', explanation: 'Explanation' };
const STATE: Record<string, string> = {
  agreed: 'Agreed', proposed: 'Proposed', disputed: 'Disputed', rejected: 'Rejected', reversed: 'Reversed', open: 'Open', done: 'Done', blocked: 'Blocked',
  postponed: 'Postponed', dropped: 'Dropped', waiting: 'Waiting', resolved: 'Resolved', current: 'Current', outdated: 'Outdated',
};
const CHANGE: Record<string, string> = {
  new: 'First recorded', confirmed: 'Confirmed', changed: 'Changed', reversed: 'Reversed', progressed: 'Progress', completed: 'Completed', conflicts: 'Conflicts with earlier',
};

/** Organisational memory: what the team decided, committed to and depends on – current, its history, and its sources. */
@Component({
  selector: 'app-memory-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, AskBox],
  template: `
    <main class="page">
      <div class="head">
        <p class="eyebrow"><app-icon name="sparkles" [size]="14" /> Memory</p>
        <h1>What your team knows</h1>
        <p class="sub">Decisions, commitments, project updates and dependencies from the meetings you were in – what is valid now, what changed, and where it was said.</p>
      </div>

      <app-ask-box />

      @if (data(); as o) {
        <div class="attn" role="group" aria-label="Needs attention">
          <button type="button" (click)="open('attention')" [class.hot]="o.attention.conflicts"><b>{{ o.attention.conflicts }}</b> conflicts</button>
          <button type="button" (click)="open('attention')" [class.hot]="o.attention.overdue"><b>{{ o.attention.overdue }}</b> overdue</button>
          <button type="button" (click)="open('attention')" [class.hot]="o.attention.blocked"><b>{{ o.attention.blocked }}</b> blocked / waiting</button>
          <button type="button" (click)="open('attention')"><b>{{ o.attention.stale }}</b> possibly outdated</button>
        </div>
      }

      <nav class="tabs" role="tablist">
        @for (t of tabs; track t.id) {
          <button type="button" role="tab" [attr.aria-selected]="tab() === t.id" [class.active]="tab() === t.id" (click)="open(t.id)">{{ t.label }}</button>
        }
        <label class="mine"><input type="checkbox" [checked]="mine()" (change)="mine.set($any($event.target).checked)" /> Only mine</label>
      </nav>

      @if (project() || person()) {
        <p class="filter">
          Showing {{ project() ? 'project “' + project() + '”' : '' }}{{ project() && person() ? ' · ' : '' }}{{ person() ? person() + '’s items' : '' }}
          <button type="button" class="link" (click)="project.set(null); person.set(null)">Clear</button>
        </p>
      }

      @if (loading() && !data()) {
        <div class="center"><span class="spinner"></span></div>
      } @else if (error()) {
        <p class="err">{{ error() }}</p>
      } @else if (data(); as o) {
        @if (tab() === 'projects' && !project()) {
          @if (!o.projects.length) { <div class="empty">No projects recognised yet. They appear as meetings are processed.</div> }
          <ul class="grid">
            @for (p of o.projects; track p.key) {
              <li><button type="button" class="tile" (click)="project.set(p.project); tab.set('all')">
                <span class="t">{{ p.project }}</span>
                <span class="m">{{ p.threads }} items · {{ p.open }} open@if (p.conflicts) { · <em class="warn">{{ p.conflicts }} conflicts</em> }@if (p.stale) { · {{ p.stale }} possibly outdated }</span>
                <span class="m">Last discussed {{ date(p.lastActivity) }}</span>
              </button></li>
            }
          </ul>
        } @else if (tab() === 'people' && !person()) {
          @if (!o.people.length) { <div class="empty">No commitments with an owner yet.</div> }
          <ul class="grid">
            @for (p of o.people; track p.name) {
              <li><button type="button" class="tile" (click)="person.set(p.name); tab.set('commitment')">
                <span class="t">{{ p.name }}</span>
                <span class="m">{{ p.open }} open · {{ p.done }} done@if (p.overdue) { · <em class="warn">{{ p.overdue }} overdue</em> }@if (p.blocked) { · {{ p.blocked }} blocked }</span>
              </button></li>
            }
          </ul>
        } @else {
          @if (!o.threads.length) {
            <div class="empty">{{ tab() === 'attention' ? 'Nothing needs attention. 🎉' : 'Nothing here yet. Knowledge is built from meetings after they end.' }}</div>
          }
          <ul class="threads">
            @for (t of o.threads; track t.threadId) {
              <li class="th am-in" [class.conflict]="t.flags.conflict" [style.--i]="$index">
                <div class="row1">
                  <span class="kind">{{ kind(t.kind) }}</span>
                  @if (t.project) { <button type="button" class="proj" (click)="project.set(t.project)">{{ t.project }}</button> }
                  <span class="state" [attr.data-s]="t.current.state">{{ state(t.current.state) }}</span>
                  @if (t.current.certainty === 'implied') { <span class="flag" title="Nobody said this in so many words; it follows from the discussion">implied</span> }
                  @if (t.current.certainty === 'tentative') { <span class="flag" title="An idea or a condition, not a firm commitment">tentative</span> }
                  @if (t.flags.conflict) { <span class="flag warn"><app-icon name="alert" [size]="12" /> conflicts with earlier</span> }
                  @if (t.flags.overdue) { <span class="flag warn"><app-icon name="clock" [size]="12" /> overdue</span> }
                  @if (t.flags.stale) { <span class="flag"><app-icon name="clock" [size]="12" /> possibly outdated</span> }
                  @if (t.flags.changed) { <span class="flag">changed over time</span> }
                </div>
                <p class="title">{{ t.title }}</p>
                <p class="stmt">{{ t.current.statement }}</p>
                @if (t.current.changeNote) { <p class="note">{{ change(t.current.change) }}: {{ t.current.changeNote }}</p> }
                @if (t.current.reason) { <p class="note">Why: {{ t.current.reason }}@if (t.current.reasonEvidence[0]; as e) { <q>{{ e.speaker }}: {{ e.quote }}</q> }</p> }
                @if (t.conflict; as x) {
                  <div class="clash">
                    <p><app-icon name="alert" [size]="13" /> <b>Contradicted on {{ date(x.validFrom) }}</b> in
                      <a [routerLink]="['/', x.source.meetingCode, 'insights']" [queryParams]="link(x)">{{ x.source.meetingTitle }}</a>: {{ x.statement }}</p>
                    @if (x.changeNote) { <p class="muted">{{ x.changeNote }}</p> }
                    <p class="muted">Not resolved yet. Confirm what stands with “Still valid”, or mark it outdated.</p>
                  </div>
                }
                <p class="meta">
                  @if (t.current.owner) { <button type="button" class="link" (click)="person.set(t.current.owner)">{{ t.current.owner }}</button> }
                  @if (t.current.dueDate) { · due {{ t.current.dueDate }} }
                  @if (issueOf(t); as i) { · @if (i.url) { <a [href]="i.url" target="_blank" rel="noopener">{{ i.key }}</a> } @else { {{ i.key }} } }
                  @if (t.dependsOn.length) { · depends on @for (d of t.dependsOn; track d.threadId) { “{{ d.title }}” ({{ state(d.state) }}){{ $last ? '' : ', ' }} } }
                </p>
                <div class="src">
                  <a [routerLink]="['/', t.current.source.meetingCode, 'insights']" [queryParams]="link(t.current)">{{ t.current.source.meetingTitle }}</a>
                  <span class="muted">{{ date(t.current.source.date) }}@if (t.current.origin === 'person') { · marked by a participant } @else if (t.current.origin === 'tool') { · status from the project tool }</span>
                  @if (t.current.source.evidence[0]; as e) { <q>{{ e.speaker }}: {{ e.quote }}</q> }
                </div>
                <div class="actions">
                  @if (t.history.length > 1) {
                    <button type="button" class="link" (click)="toggle(t.threadId)">{{ expanded().has(t.threadId) ? 'Hide history' : 'History (' + t.history.length + ')' }}</button>
                  }
                  <span class="sp"></span>
                  <button type="button" class="btn btn-outline small" [disabled]="busy()" (click)="mark(t, 'still_valid')" title="Confirm it is still true">Still valid</button>
                  @if (t.current.state !== 'outdated') { <button type="button" class="btn btn-outline small" [disabled]="busy()" (click)="mark(t, 'outdated')">Outdated</button> }
                  <button type="button" class="btn btn-outline small" [disabled]="busy()" (click)="startCorrect(t)" title="Record what is right instead – the original stays in the history">Correct</button>
                  @if (t.kind !== 'decision' && t.kind !== 'update') {
                    @if (t.flags.open) { <button type="button" class="btn btn-outline small" [disabled]="busy()" (click)="mark(t, 'done')">Done</button> }
                    @else { <button type="button" class="btn btn-outline small" [disabled]="busy()" (click)="mark(t, 'reopen')">Reopen</button> }
                  }
                </div>
                @if (correcting() === t.threadId) {
                  <form class="correct" (submit)="$event.preventDefault(); saveCorrect(t)">
                    <label>What is right instead<textarea rows="2" maxlength="600" [value]="draft()" (input)="draft.set($any($event.target).value)"></textarea></label>
                    <label>What was wrong (optional)<input maxlength="300" [value]="draftNote()" (input)="draftNote.set($any($event.target).value)" /></label>
                    <div class="actions"><span class="sp"></span>
                      <button type="button" class="btn btn-outline small" (click)="correcting.set(null)">Cancel</button>
                      <button type="submit" class="btn small" [disabled]="busy() || !draft().trim()">Save correction</button>
                    </div>
                  </form>
                }
                @if (expanded().has(t.threadId)) {
                  <ol class="timeline">
                    @for (v of t.history; track v.id) {
                      <li>
                        <span class="when">{{ date(v.validFrom) }}</span>
                        <div>
                          <span class="chg" [attr.data-c]="v.change">{{ change(v.change) }}</span> <span class="state small" [attr.data-s]="v.state">{{ state(v.state) }}</span>
                          <p class="stmt">{{ v.statement }}</p>
                          @if (v.changeNote) { <p class="note">{{ v.changeNote }}</p> }
                          @if (v.reason) { <p class="note">Why: {{ v.reason }}</p> }
                          <a class="muted" [routerLink]="['/', v.source.meetingCode, 'insights']" [queryParams]="link(v)">{{ v.source.meetingTitle }}</a>
                          @if (v.source.evidence[0]; as e) { <q>{{ e.speaker }}: {{ e.quote }}</q> }
                          @if (v.canHide && v.origin === 'meeting') { <button type="button" class="link small" [disabled]="busy()" (click)="hide(v)" title="Wrong or not to keep: hidden for everyone, can be restored">Hide</button> }
                        </div>
                      </li>
                    }
                  </ol>
                }
              </li>
            }
          </ul>
          @if (o.total > o.threads.length) {
            <p class="muted">
              Showing the {{ o.threads.length }} most recent of {{ o.total }}.
              <button type="button" class="link" [disabled]="loadingMore()" (click)="loadMore()">{{ loadingMore() ? 'Loading…' : 'Show more' }}</button>
            </p>
          }
          <section class="hidden-items">
            <button type="button" class="link" (click)="toggleHidden()">{{ hidden() ? 'Close hidden items' : 'Hidden items' }}</button>
            @if (hidden(); as hs) {
              @if (!hs.length) { <p class="muted">Nothing hidden in meetings you host.</p> }
              <ul>
                @for (h of hs; track h.id) {
                  <li><b>{{ h.title }}</b>: {{ h.statement }} <span class="muted">– {{ h.meetingTitle }}, {{ date(h.date) }}@if (h.hiddenReason) { · {{ h.hiddenReason }} }</span>
                    <button type="button" class="link" [disabled]="busy()" (click)="restore(h)">Restore</button></li>
                }
              </ul>
            }
          </section>
        }
      }
    </main>
  `,
  styles: `
    :host { display: block; min-height: 100dvh; }
    .head { margin: 0; }
    .eyebrow { display: flex; align-items: center; gap: 6px; margin: 0 0 6px; color: var(--brand); font-size: 13px; font-weight: 600; }
    h1 { margin: 0; font-size: 30px; font-weight: 600; }
    .sub { margin: 8px 0 0; color: var(--text-muted); font-size: 14.5px; line-height: 1.5; max-width: 680px; }
    app-ask-box { display: block; margin-top: -12px; }
    .attn { display: flex; flex-wrap: wrap; gap: 8px; margin: 24px 0 0; }
    .attn button { padding: 8px 12px; background: var(--card); border: 1px solid #262626; border-radius: 999px; color: var(--text-muted); font-size: 13.5px; cursor: pointer; b { color: var(--text); margin-right: 4px; } }
    .attn button.hot b { color: #ffcf73; }
    .tabs { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; margin: 24px 0 14px; border-bottom: 1px solid #222; }
    .tabs button { padding: 10px 12px; background: none; border: none; border-bottom: 2px solid transparent; color: var(--text-muted); font-size: 14px; cursor: pointer; }
    .tabs button.active { color: var(--text); border-bottom-color: var(--brand); }
    .mine { margin-left: auto; display: inline-flex; gap: 6px; align-items: center; color: var(--text-muted); font-size: 13.5px; cursor: pointer; }
    .filter { margin: 0 0 12px; font-size: 14px; color: var(--text-muted); }
    .link { background: none; border: none; padding: 0; color: var(--brand); cursor: pointer; font: inherit; }
    .link.small { font-size: 12.5px; margin-left: 8px; }
    .correct { display: grid; gap: 8px; margin: 10px 0 0; label { display: grid; gap: 4px; font-size: 13px; color: var(--text-muted); } textarea, input { font: inherit; padding: 8px; background: var(--bg, #111); color: var(--text); border: 1px solid #333; border-radius: 6px; } }
    .hidden-items { margin: 24px 0 0; ul { list-style: none; padding: 0; margin: 8px 0 0; display: grid; gap: 6px; font-size: 13.5px; } }
    .center { display: flex; justify-content: center; padding: 60px 0; }
    .err { color: var(--danger); }
    .empty { padding: 44px 24px; text-align: center; color: var(--text-muted); background: var(--card); border: 1px solid var(--card-border); border-radius: 10px; }
    .muted { color: var(--text-muted); font-size: 13px; }
    .warn { color: #ffcf73; font-style: normal; }
    .grid { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 10px; }
    .tile { width: 100%; display: flex; flex-direction: column; gap: 4px; padding: 14px 16px; background: var(--card); border: 1px solid var(--card-border); border-radius: 10px; color: inherit; text-align: left; cursor: pointer; &:hover { border-color: var(--border-strong); } }
    .tile .t { font-weight: 600; font-size: 15px; }
    .tile .m { color: var(--text-muted); font-size: 13px; }
    .threads { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
    .th { padding: 14px 16px; background: var(--card); border: 1px solid var(--card-border); border-radius: 10px; min-width: 0; }
    .th.conflict { border-color: #4a3d1c; }
    .row1 { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 12px; }
    .kind { font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: #9db4ff; }
    .proj { background: none; border: 1px solid #2c2c2c; padding: 1px 7px; color: var(--text-muted); font-size: 12px; cursor: pointer; }
    .state { padding: 1px 7px; border: 1px solid #333; color: var(--text); }
    .state[data-s='agreed'], .state[data-s='done'], .state[data-s='resolved'] { border-color: var(--brand); color: var(--brand); }
    .state[data-s='blocked'], .state[data-s='disputed'], .state[data-s='waiting'] { border-color: #ffb020; color: #ffb020; }
    .state[data-s='outdated'], .state[data-s='rejected'], .state[data-s='dropped'], .state[data-s='reversed'] { color: var(--text-muted); }
    .state.small { font-size: 11.5px; }
    .flag { display: inline-flex; gap: 4px; align-items: center; color: var(--text-muted); }
    .title { margin: 8px 0 2px; font-weight: 600; font-size: 15px; }
    .stmt { margin: 2px 0 0; font-size: 14.5px; line-height: 1.5; color: #e4e4e4; }
    .note { margin: 4px 0 0; font-size: 13px; color: #ffcf73; }
    .clash { margin: 8px 0 0; padding: 8px 10px; border: 1px solid #4a3d1c; background: rgba(255, 207, 115, 0.06); font-size: 13.5px; p { margin: 2px 0; line-height: 1.45; } b { color: #ffcf73; } }
    .meta { margin: 6px 0 0; font-size: 13px; color: var(--text-muted); &:empty { display: none; } }
    .src { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: baseline; font-size: 13px; }
    q { display: block; width: 100%; color: #bdbdbd; font-size: 13px; line-height: 1.45; quotes: '“' '”';
      overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
    .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 10px; font-size: 13px; }
    .sp { flex: 1; }
    .btn.small { width: auto; height: 30px; padding: 0 10px; font-size: 12.5px; }
    .timeline { list-style: none; margin: 12px 0 0; padding: 12px 0 0; border-top: 1px solid #262626; display: grid; gap: 12px; }
    .timeline li { display: grid; grid-template-columns: 92px 1fr; gap: 10px; }
    .timeline .when { color: var(--text-muted); font-size: 12.5px; font-variant-numeric: tabular-nums; }
    .chg { font-size: 12px; font-weight: 600; color: var(--text-muted); }
    .chg[data-c='changed'], .chg[data-c='reversed'] { color: #9db4ff; }
    .chg[data-c='conflicts'] { color: #ffcf73; }
    .chg[data-c='completed'] { color: var(--brand); }
    @media (max-width: 640px) {
      .timeline li { grid-template-columns: 1fr; gap: 2px; }
      .mine { margin-left: 0; padding: 8px 0; }
    }
  `,
})
export class MemoryPage {
  /** The work item of a thread: the newest version that names one. */
  protected issueOf(t: KnowledgeThread) {
    return [...t.history].reverse().find((v) => v.issue)?.issue ?? null;
  }

  private readonly memory = inject(MemoryService);
  private readonly toast = inject(ToastService);

  protected readonly tabs = TABS;
  protected readonly tab = signal<Tab>('attention');
  protected readonly mine = signal(false);
  protected readonly project = signal<string | null>(null);
  protected readonly person = signal<string | null>(null);
  protected readonly data = signal<KnowledgeOverview | null>(null);
  protected readonly loading = signal(true);
  protected readonly loadingMore = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly expanded = signal(new Set<string>());

  private readonly query = computed<KnowledgeQuery>(() => {
    const t = this.tab();
    return {
      view: t === 'attention' ? 'attention' : 'all',
      kind: t === 'decision' || t === 'commitment' ? t : undefined,
      project: this.project() ?? undefined,
      person: this.person() ?? undefined,
      mine: this.mine(),
    };
  });

  constructor() {
    effect(() => {
      const q = this.query();
      untracked(() => void this.load(q));
    });
  }

  private async load(q: KnowledgeQuery): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      this.data.set(await this.memory.knowledge(q));
    } catch (err) {
      this.error.set(apiErrorMessage(err, 'Could not load your team’s memory.'));
    } finally {
      this.loading.set(false);
    }
  }

  /** The next page of threads, appended (same filters). */
  protected async loadMore(): Promise<void> {
    const cur = this.data();
    if (!cur || this.loadingMore()) return;
    this.loadingMore.set(true);
    try {
      const next = await this.memory.knowledge({ ...this.query(), offset: cur.threads.length });
      const seen = new Set(cur.threads.map((t) => t.threadId));
      this.data.set({ ...cur, total: next.total, threads: [...cur.threads, ...next.threads.filter((t) => !seen.has(t.threadId))] });
    } catch (err) {
      this.error.set(apiErrorMessage(err, 'Could not load more.'));
    } finally {
      this.loadingMore.set(false);
    }
  }

  protected open(t: Tab): void {
    this.tab.set(t);
    if (t === 'projects') this.project.set(null);
    if (t === 'people') this.person.set(null);
  }

  protected toggle(id: string): void {
    const next = new Set(this.expanded());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.expanded.set(next);
  }

  protected readonly correcting = signal<string | null>(null);
  protected readonly draft = signal('');
  protected readonly draftNote = signal('');
  protected readonly hidden = signal<HiddenVersion[] | null>(null);

  protected startCorrect(t: KnowledgeThread): void {
    this.draft.set(t.current.statement);
    this.draftNote.set('');
    this.correcting.set(t.threadId);
  }

  protected async saveCorrect(t: KnowledgeThread): Promise<void> {
    await this.mark(t, 'correct', { statement: this.draft().trim(), note: this.draftNote().trim() || undefined });
    this.correcting.set(null);
  }

  protected async hide(v: KnowledgeVersion): Promise<void> {
    this.busy.set(true);
    try {
      await this.memory.setKnowledgeHidden(v.id, true);
      this.toast.show('Hidden for everyone – you can restore it under “Hidden items”.');
      this.hidden.set(null);
      await this.load(this.query());
    } catch (err) {
      this.toast.error(apiErrorMessage(err, 'Could not hide it.'));
    } finally {
      this.busy.set(false);
    }
  }

  protected async toggleHidden(): Promise<void> {
    if (this.hidden()) return this.hidden.set(null);
    try {
      this.hidden.set((await this.memory.hiddenKnowledge()).versions);
    } catch (err) {
      this.toast.error(apiErrorMessage(err, 'Could not load hidden items.'));
    }
  }

  protected async restore(h: HiddenVersion): Promise<void> {
    this.busy.set(true);
    try {
      await this.memory.setKnowledgeHidden(h.id, false);
      this.hidden.set((this.hidden() ?? []).filter((x) => x.id !== h.id));
      this.toast.show('Restored');
      await this.load(this.query());
    } catch (err) {
      this.toast.error(apiErrorMessage(err, 'Could not restore it.'));
    } finally {
      this.busy.set(false);
    }
  }

  protected async mark(t: KnowledgeThread, mark: KnowledgeMark, correction?: { statement: string; note?: string }): Promise<void> {
    this.busy.set(true);
    try {
      const { thread } = await this.memory.markKnowledge(t.threadId, mark, correction);
      const o = this.data();
      if (o) this.data.set({ ...o, threads: o.threads.map((x) => (x.threadId === thread.threadId ? thread : x)) });
      this.toast.show(mark === 'still_valid' ? 'Confirmed as still valid' : mark === 'outdated' ? 'Marked as outdated' : mark === 'done' ? 'Marked as done' : mark === 'correct' ? 'Correction saved' : 'Reopened');
    } catch (err) {
      this.toast.error(apiErrorMessage(err, 'Could not update it.'));
    } finally {
      this.busy.set(false);
    }
  }

  protected link(v: KnowledgeVersion): Record<string, string | number> {
    const e = v.source.evidence[0];
    return e ? { at: v.source.sessionId, line: e.seq } : { at: v.source.sessionId };
  }

  protected kind(k: KnowledgeKind): string {
    return KIND[k] ?? k;
  }

  protected state(s: string): string {
    return STATE[s] ?? s;
  }

  protected change(c: string): string {
    return CHANGE[c] ?? c;
  }

  protected date(d: string | null | undefined): string {
    return d ? new Date(d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  }
}
