import { ChangeDetectionStrategy, Component, OnInit, inject, signal } from '@angular/core';
import { DecimalPipe } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { apiErrorMessage } from '../../core/auth.service';
import { ToastService } from '../../shared/toast';

interface Budget {
  monthlyUsd: number | null;
  alertAt: number[];
  onExceed: 'alert' | 'essential_only';
}

interface Usage {
  spend: {
    month: string;
    usd: number;
    /** Same usage at list prices, and calls that ran on free-tier keys (counted at $0 above). */
    listUsd?: number;
    freeCalls?: number;
    inputTokens: number;
    outputTokens: number;
    calls: number;
    byTask: Array<{ task: string; usd: number; calls: number; avgMs: number | null }>;
    byModel: Array<{ model: string; usd: number; calls: number; avgMs: number | null; failures: number }>;
  };
  budget: Budget;
  currency: string;
  over: boolean;
  limited: boolean;
}

const TASKS: Record<string, string> = {
  notes: 'Live notes', copilot: 'Copilot', brain: 'Speaking up', router: 'Deciding when to answer', voice: 'Voice replies', vision: 'Screen understanding',
  jira: 'Jira tickets', memory: 'Organisational memory', embed: 'Search index', default: 'Other',
};

/** Estimated AI spend for the meetings I host, and my monthly budget. */
@Component({
  selector: 'app-ai-usage-card',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, DecimalPipe],
  template: `
    <h2>AI usage and budget</h2>
    @if (u(); as u) {
      <p class="hint">Estimated at paid-tier prices for the meetings you host ({{ u.spend.month }}). Free-tier API keys cost nothing.</p>
      <div class="sum">
        <div><span class="v">\${{ u.spend.usd | number: '1.2-2' }}</span><span class="l">this month{{ u.budget.monthlyUsd ? ' of $' + (u.budget.monthlyUsd | number: '1.2-2') : '' }}</span></div>
        <div><span class="v">{{ u.spend.calls | number }}</span><span class="l">AI calls</span></div>
        <div><span class="v">{{ (u.spend.inputTokens + u.spend.outputTokens) / 1000 | number: '1.0-0' }}k</span><span class="l">tokens</span></div>
      </div>
      @if (u.spend.freeCalls) {
          <p class="hint">{{ u.spend.freeCalls | number }} calls ran on free-tier keys (counted at $0). At list prices this month would be \${{ u.spend.listUsd | number: '1.2-2' }}.</p>
        }
      @if (u.budget.monthlyUsd) {
        <div class="meter" [class.over]="u.over"><span [style.width.%]="Math.min(100, (u.spend.usd / u.budget.monthlyUsd) * 100)"></span></div>
      }
      @if (u.limited) { <p class="warn">Budget reached: optional AI features are paused in your meetings this month (notes and answers continue).</p> }
      @else if (u.over) { <p class="warn">Budget reached this month.</p> }

      @if (u.spend.byTask.length) {
        <table>
          <thead><tr><th>Used for</th><th>Calls</th><th>Avg. time</th><th>Cost</th></tr></thead>
          <tbody>
            @for (t of u.spend.byTask; track t.task) {
              <tr><td>{{ task(t.task) }}</td><td>{{ t.calls | number }}</td><td>{{ ms(t.avgMs) }}</td><td>\${{ t.usd | number: '1.2-4' }}</td></tr>
            }
          </tbody>
        </table>
        <table>
          <thead><tr><th>Model</th><th>Calls</th><th>Avg. time</th><th>Failures</th><th>Cost</th></tr></thead>
          <tbody>
            @for (m of u.spend.byModel; track m.model) {
              <tr><td>{{ m.model }}</td><td>{{ m.calls | number }}</td><td>{{ ms(m.avgMs) }}</td><td>{{ m.failures }}</td><td>\${{ m.usd | number: '1.2-4' }}</td></tr>
            }
          </tbody>
        </table>
      }

      <h3>Monthly budget</h3>
      <div class="row">
        <label>Budget (USD) <input class="input num" type="number" min="0" step="1" [(ngModel)]="draft.monthlyUsd" placeholder="none" /></label>
        <label>Email me at <input class="input" [(ngModel)]="draft.alerts" placeholder="80, 100" /> %</label>
      </div>
      <label class="check"><input type="radio" name="ex" value="alert" [(ngModel)]="draft.onExceed" /> When reached, just let me know</label>
      <label class="check"><input type="radio" name="ex" value="essential_only" [(ngModel)]="draft.onExceed" /> When reached, pause optional features (copilot, screen understanding, background memory, speaking up unprompted)</label>
      <div class="actions"><button type="button" class="btn btn-primary small" [disabled]="busy()" (click)="save()">Save budget</button></div>
    } @else {
      <p class="hint">Loading…</p>
    }
  `,
  styles: `
    :host { display: block; }
    h2 { margin: 0 0 18px; font-size: 18px; font-weight: 600; }
    h3 { margin: 20px 0 8px; font-size: 14px; font-weight: 600; }
    .hint { margin: -6px 0 14px; color: var(--text-muted); font-size: 14px; line-height: 1.5; }
    .sum { display: flex; gap: 28px; flex-wrap: wrap; div { display: grid; } }
    .v { font-size: 24px; font-weight: 600; font-variant-numeric: tabular-nums; }
    .l { color: var(--text-muted); font-size: 13px; }
    .meter { height: 6px; margin: 12px 0 0; background: #262626; span { display: block; height: 100%; background: var(--brand); } }
    .meter.over span { background: #ffb020; }
    .warn { margin: 10px 0 0; color: #ffcf73; font-size: 13.5px; }
    table { width: 100%; margin-top: 14px; border-collapse: collapse; font-size: 13.5px; }
    th { text-align: left; color: var(--text-muted); font-weight: 500; font-size: 12.5px; padding: 6px 8px 6px 0; border-bottom: 1px solid rgba(255, 255, 255, 0.05); }
    td { padding: 6px 8px 6px 0; border-bottom: 1px solid rgba(255, 255, 255, 0.05); font-variant-numeric: tabular-nums; word-break: break-word; }
    .row { display: flex; flex-wrap: wrap; gap: 16px; margin-bottom: 8px; label { display: flex; gap: 8px; align-items: center; font-size: 14px; } .input { width: 120px; } }
    .check { display: flex; gap: 8px; align-items: flex-start; font-size: 14px; margin: 6px 0; line-height: 1.4; }
    .actions { margin-top: 10px; }
    .btn.small { width: auto; height: 34px; padding: 0 14px; font-size: 13.5px; }
  `,
})
export class AiUsageCard implements OnInit {
  private readonly http = inject(HttpClient);
  private readonly toast = inject(ToastService);
  protected readonly Math = Math;
  protected readonly u = signal<Usage | null>(null);
  protected readonly busy = signal(false);
  protected draft = { monthlyUsd: null as number | null, alerts: '80, 100', onExceed: 'alert' as Budget['onExceed'] };

  ngOnInit(): void {
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      const u = await firstValueFrom(this.http.get<Usage>('/api/ai/usage'));
      this.u.set(u);
      this.draft = { monthlyUsd: u.budget.monthlyUsd, alerts: u.budget.alertAt.map((x) => Math.round(x * 100)).join(', '), onExceed: u.budget.onExceed };
    } catch (err) {
      this.toast.error(apiErrorMessage(err, 'Could not load AI usage.'));
    }
  }

  protected task(t: string): string {
    return TASKS[t] ?? t;
  }

  protected ms(v: number | null): string {
    return v === null ? '–' : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${v} ms`;
  }

  protected async save(): Promise<void> {
    const alertAt = this.draft.alerts.split(',').map((x) => Number(x.trim()) / 100).filter((x) => Number.isFinite(x) && x >= 0.05 && x <= 5).slice(0, 5);
    const raw = this.draft.monthlyUsd as unknown;
    const monthlyUsd = raw === null || raw === '' ? null : Math.max(0, Number(raw));
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.put('/api/ai/budget', { monthlyUsd: monthlyUsd || null, alertAt: alertAt.length ? alertAt : [0.8, 1], onExceed: this.draft.onExceed }));
      this.toast.show('Budget saved');
      await this.load();
    } catch (err) {
      this.toast.error(apiErrorMessage(err, 'Could not save the budget.'));
    } finally {
      this.busy.set(false);
    }
  }
}
