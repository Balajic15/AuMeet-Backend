import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { apiErrorMessage } from '../../core/auth.service';
import { Icon } from '../../shared/icon';
import { ToastService } from '../../shared/toast';
import { Modal } from '../../shared/modal';

interface Invitation {
  id: string;
  label: string;
  status: 'active' | 'expired' | 'revoked' | 'used_up';
  uses: number;
  maxUses: number | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string | null;
}
interface Overview {
  status: { storeHealthy: boolean; gateEnabled: boolean };
}
type Filter = 'all' | 'active' | 'ended';

const STATUS: Record<Invitation['status'], string> = { active: 'Active', used_up: 'Used up', expired: 'Expired', revoked: 'Revoked' };
const DAY_CHOICES = [
  { days: 1, label: '1 day' },
  { days: 7, label: '7 days' },
  { days: 30, label: '30 days' },
  { days: 90, label: '90 days' },
  { days: 365, label: '1 year' },
];
const USE_CHOICES = [
  { value: '1', label: 'One person' },
  { value: '5', label: '5 people' },
  { value: '25', label: '25 people' },
  { value: 'unlimited', label: 'Unlimited' },
];

/** "in 6 days", "today", "3 days ago". */
function relative(iso: string | null, now = Date.now()): string {
  if (!iso) return '—';
  const days = Math.round((new Date(iso).getTime() - now) / 86_400_000);
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days === -1) return 'yesterday';
  return days > 0 ? `in ${days} days` : `${-days} days ago`;
}

/**
 * Security administration: invitation keys (created in a popup) and the security log export. Restrictions are fully
 * automatic. Administrators only; every action here is recorded in the audit log by the server.
 */
@Component({
  selector: 'app-security-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ReactiveFormsModule, Icon, DatePipe, Modal],
  template: `
    <main class="page">
      <header class="hero">
        <div class="hero-text">
          <h1>Security &amp; invitations</h1>
          <p class="sub">AuMeet is invitation-only. Hand out keys here; protection against attacks runs on its own.</p>
        </div>
        @if (overview(); as o) {
          @if (!o.status.storeHealthy) {
            <span class="pill bad"><span class="dot"></span> Protection degraded</span>
          } @else {
            <span class="pill ok"><span class="dot"></span> Protected</span>
          }
        }
      </header>

      @if (error()) { <div class="alert" role="alert"><app-icon name="alert" [size]="16" /> {{ error() }}</div> }

      <section class="panel">
        <div class="panel-head">
          <div class="title">
            <h2>Invitation keys</h2>
            @if (loaded()) { <span class="count">{{ invitations().length }}</span> }
          </div>
          <div class="actions">
            <a class="btn btn-outline sm" href="/api/admin/security/events.csv" download title="Download the security log (CSV)">
              <app-icon name="download" [size]="14" /> Export logs
            </a>
            <button type="button" class="btn btn-primary sm" (click)="openCreate()"><app-icon name="plus" [size]="14" /> Create key</button>
          </div>
        </div>

        @if (invitations().length) {
          <div class="filters" role="tablist" aria-label="Show keys" [style.--i]="filterIndex()">
            <span class="slider" aria-hidden="true"></span>
            @for (f of filters; track f.id) {
              <button type="button" role="tab" [attr.aria-selected]="filter() === f.id" [class.on]="filter() === f.id" (click)="filter.set(f.id)">
                {{ f.label }} <span>{{ counts()[f.id] }}</span>
              </button>
            }
          </div>
        }

        @if (!loaded()) {
          <div class="list" aria-busy="true">
            @for (n of [1, 2, 3]; track n) { <div class="row skeleton"><span></span><span></span><span></span></div> }
          </div>
        } @else if (!invitations().length) {
          <div class="empty">
            <div class="empty-icon"><app-icon name="key" [size]="28" /></div>
            <h3>No invitation keys yet</h3>
            <p>Create a key and send it privately to the person you want to let in.</p>
            <button type="button" class="btn btn-primary" (click)="openCreate()"><app-icon name="plus" [size]="16" /> Create your first key</button>
          </div>
        } @else {
          @for (f of [filter()]; track f) {
            <div class="switch">
              @if (!shown().length) {
                <p class="none">No {{ f === 'active' ? 'active' : 'ended' }} keys.</p>
              } @else {
          <div class="list">
            <div class="row head" aria-hidden="true">
              <span>Key</span><span>Status</span><span>Uses</span><span>Expires</span><span>Last used</span><span></span>
            </div>
            @for (i of shown(); track i.id) {
              <div class="row" [class.ended]="i.status !== 'active'">
                <div class="who">
                  <span class="key-icon" [class.live]="i.status === 'active'"><app-icon name="key" [size]="16" /></span>
                  <div>
                    <div class="label">{{ i.label }}</div>
                    <div class="meta">Created {{ i.createdAt | date: 'mediumDate' }}</div>
                  </div>
                </div>
                <div><span class="status" [attr.data-s]="i.status"><span class="dot"></span>{{ statusLabel(i) }}</span></div>
                <div class="uses">
                  <span class="num">{{ i.uses }}<small> / {{ i.maxUses ?? '∞' }}</small></span>
                  @if (i.maxUses) {
                    <span class="bar"><span [style.width.%]="usePercent(i)"></span></span>
                  }
                </div>
                <div class="when" [title]="(i.expiresAt | date: 'medium') ?? ''"><span class="m-label">Expires </span>{{ rel(i.expiresAt) }}</div>
                <div class="when" [title]="(i.lastUsedAt | date: 'medium') ?? ''"><span class="m-label">Last used </span>{{ i.lastUsedAt ? rel(i.lastUsedAt) : 'never' }}</div>
                <div class="end">
                  @if (i.status === 'active') {
                    <button type="button" class="icon-btn" (click)="revoking.set(i)" [attr.aria-label]="'Revoke ' + i.label" title="Revoke">
                      <app-icon name="trash" [size]="16" />
                    </button>
                  }
                </div>
              </div>
            }
          </div>
              }
            </div>
          }
        }
      </section>

      <p class="foot"><app-icon name="lock" [size]="13" /> Keys are stored only as fingerprints and shown once. Every change here is recorded in the security log.</p>
    </main>

    @if (creating()) {
      <app-modal [heading]="newKey() ? 'Your invitation key' : 'New invitation key'" (closed)="closeCreate()">
        @if (newKey(); as k) {
          <div class="reveal">
            <div class="reveal-icon"><app-icon name="check" [size]="22" /></div>
            <p class="reveal-text">Send this key privately to <strong>{{ createdLabel() }}</strong>. It's shown only now and can't be recovered.</p>
            <button type="button" class="keybox" (click)="copy(k)" [class.copied]="copied()" title="Copy">
              <code>{{ k }}</code>
              <span class="copy-hint"><app-icon [name]="copied() ? 'check' : 'copy'" [size]="14" /> {{ copied() ? 'Copied' : 'Copy' }}</span>
            </button>
          </div>
          <div class="dlg-actions">
            <button type="button" class="btn btn-primary" (click)="closeCreate()">Done</button>
          </div>
        } @else {
          <form [formGroup]="form" (submit)="$event.preventDefault(); create()" class="stack" novalidate>
            <div class="field">
              <label for="key-label">Who is it for?</label>
              <input id="key-label" class="input" formControlName="label" placeholder="e.g. Ravi (Acme)" maxlength="120" autocomplete="off" />
            </div>
            <div class="field">
              <span class="field-label">Valid for</span>
              <div class="chips" role="radiogroup" aria-label="Valid for">
                @for (c of dayChoices; track c.days) {
                  <button type="button" role="radio" [attr.aria-checked]="form.controls.days.value === c.days" [class.on]="form.controls.days.value === c.days" (click)="form.controls.days.setValue(c.days)">{{ c.label }}</button>
                }
              </div>
            </div>
            <div class="field">
              <span class="field-label">Can be used by</span>
              <div class="chips" role="radiogroup" aria-label="Can be used by">
                @for (c of useChoices; track c.value) {
                  <button type="button" role="radio" [attr.aria-checked]="form.controls.uses.value === c.value" [class.on]="form.controls.uses.value === c.value" (click)="form.controls.uses.setValue(c.value)">{{ c.label }}</button>
                }
              </div>
            </div>
            <p class="summary"><app-icon name="clock" [size]="14" /> {{ summary() }}</p>
            <div class="dlg-actions">
              <button type="button" class="btn btn-outline" (click)="closeCreate()">Cancel</button>
              <button class="btn btn-primary" type="submit" [disabled]="form.invalid || busy()">{{ busy() ? 'Creating…' : 'Create key' }}</button>
            </div>
          </form>
        }
      </app-modal>
    }

    @if (revoking(); as r) {
      <app-modal heading="Revoke this key?" (closed)="revoking.set(null)">
        <p class="dlg-text">Nobody will be able to use <strong>{{ r.label }}</strong> any more. People who already signed in with it keep their accounts.</p>
        <div class="dlg-actions">
          <button type="button" class="btn btn-outline" (click)="revoking.set(null)">Cancel</button>
          <button type="button" class="btn btn-danger" [disabled]="busy()" (click)="revoke(r)">Revoke key</button>
        </div>
      </app-modal>
    }
  `,
  styles: `
    :host { display: block; min-height: 100dvh; }

    /* ---- header ---- */
    .hero { display: flex; align-items: center; gap: 18px; flex-wrap: wrap; margin: 4px 0 28px; }
    .hero-text { flex: 1; min-width: 240px; }
    h1 { margin: 0; font-size: 28px; font-weight: 600; letter-spacing: -0.01em; }
    .sub { margin: 6px 0 0; color: var(--text-muted); font-size: 14.5px; line-height: 1.5; }
    .pill { display: inline-flex; align-items: center; gap: 8px; padding: 7px 14px; border-radius: 999px; font-size: 13px; font-weight: 500; border: 1px solid; }
    .pill .dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; box-shadow: 0 0 0 4px color-mix(in srgb, currentColor 18%, transparent); }
    .pill.ok { color: var(--brand); border-color: rgba(61, 242, 177, 0.3); background: rgba(61, 242, 177, 0.06); }
    .pill.ok .dot { animation: pulse 2.4s ease-in-out infinite; }
    .pill.bad { color: var(--danger); border-color: rgba(255, 107, 107, 0.3); background: var(--danger-bg); }
    @keyframes pulse { 50% { box-shadow: 0 0 0 7px color-mix(in srgb, currentColor 0%, transparent); } }

    .alert { display: flex; align-items: center; gap: 8px; margin: 0 0 18px; padding: 12px 14px; border-radius: 10px; color: var(--danger); background: var(--danger-bg); border: 1px solid rgba(255, 107, 107, 0.25); }

    /* ---- panel ---- */
    .panel { padding: 22px 24px 10px; background: linear-gradient(180deg, #141414, var(--card)); border: 1px solid var(--card-border); border-radius: 16px; }
    .panel-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
    .title { display: flex; align-items: center; gap: 10px; }
    h2 { margin: 0; font-size: 18px; font-weight: 600; }
    .count { padding: 2px 9px; border-radius: 999px; background: #232323; color: var(--text-muted); font-size: 12.5px; font-weight: 600; }
    /* The app's .btn is full-width (forms); here buttons size to their text. */
    .btn { width: auto; }
    a.btn-outline { color: var(--text); }
    .actions { display: flex; flex-wrap: nowrap; gap: 8px; margin-left: auto; }
    .sm { display: inline-flex; align-items: center; gap: 6px; height: 34px; padding: 0 14px; font-size: 13px; text-decoration: none; border-radius: 8px; white-space: nowrap; flex: none; }

    .filters {
      position: relative; display: inline-grid; grid-template-columns: repeat(3, minmax(84px, auto)); margin: 18px 0 6px; padding: 4px;
      background: #0d0d0d; border: 1px solid #222; border-radius: 10px;
    }
    .slider {
      position: absolute; top: 4px; bottom: 4px; left: 4px; width: calc((100% - 8px) / 3); border-radius: 7px;
      background: #242424; box-shadow: inset 0 0 0 1px #2e2e2e;
      transform: translateX(calc(var(--i, 0) * 100%)); transition: transform 0.32s var(--ease-out);
    }
    .filters button {
      position: relative; z-index: 1; padding: 6px 14px; border: none; background: none; color: var(--text-muted);
      font: inherit; font-size: 13px; white-space: nowrap; cursor: pointer; transition: color 0.2s;
      span { margin-left: 4px; opacity: 0.7; }
      &:hover { color: var(--text); }
      &.on { color: var(--text); }
    }
    .switch { animation: switch-in 0.28s var(--ease-out); }
    @keyframes switch-in { from { opacity: 0; transform: translateY(6px); } }
    @media (prefers-reduced-motion: reduce) { .slider, .switch { transition: none; animation: none; } }

    /* ---- key list ---- */
    .list { margin-top: 8px; }
    .row {
      display: grid; grid-template-columns: minmax(200px, 2.2fr) 1.1fr 1fr 1fr 1fr 44px; align-items: center; gap: 12px;
      padding: 14px 6px; border-top: 1px solid #1f1f1f; transition: background 0.15s;
      &:not(.head):hover { background: rgba(255, 255, 255, 0.02); }
      &.head { padding: 10px 6px; border-top: none; color: var(--text-placeholder); font-size: 11.5px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; }
      &.ended { opacity: 0.6; }
    }
    .who { display: flex; align-items: center; gap: 12px; min-width: 0; }
    .key-icon { display: grid; place-items: center; width: 36px; height: 36px; flex: none; border-radius: 10px; background: #1c1c1c; color: var(--text-muted); border: 1px solid #262626; }
    .key-icon.live { color: var(--brand); background: rgba(61, 242, 177, 0.08); border-color: rgba(61, 242, 177, 0.22); }
    .label { font-weight: 500; font-size: 14.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .meta { margin-top: 2px; color: var(--text-placeholder); font-size: 12.5px; }
    .status { display: inline-flex; align-items: center; gap: 7px; padding: 4px 10px; border-radius: 999px; font-size: 12.5px; font-weight: 500; background: #1f1f1f; color: var(--text-muted); }
    .status .dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
    .status[data-s='active'] { color: var(--brand); background: rgba(61, 242, 177, 0.1); }
    .status[data-s='expired'] { color: #ffcf73; background: rgba(255, 207, 115, 0.08); }
    .status[data-s='revoked'] { color: var(--danger); background: var(--danger-bg); }
    .uses { display: flex; flex-direction: column; gap: 6px; }
    .num { font-size: 14px; font-variant-numeric: tabular-nums; small { color: var(--text-placeholder); font-size: 12.5px; } }
    .bar { width: 84px; height: 4px; border-radius: 4px; background: #262626; overflow: hidden; }
    .bar span { display: block; height: 100%; border-radius: 4px; background: linear-gradient(90deg, var(--brand), #8af7d0); }
    .when { color: var(--text-muted); font-size: 13.5px; }
    .m-label { display: none; }
    .end { display: flex; justify-content: flex-end; }
    .icon-btn {
      display: grid; place-items: center; width: 34px; height: 34px; border-radius: 8px; border: 1px solid transparent; background: none; color: var(--text-placeholder); cursor: pointer;
      &:hover { color: var(--danger); background: var(--danger-bg); border-color: rgba(255, 107, 107, 0.25); }
    }
    .skeleton { grid-template-columns: 2fr 1fr 1fr; }
    .skeleton span { height: 14px; border-radius: 6px; background: linear-gradient(90deg, #1b1b1b, #262626, #1b1b1b); background-size: 200% 100%; animation: shimmer 1.4s infinite; }
    @keyframes shimmer { to { background-position: -200% 0; } }
    .none { margin: 18px 6px 20px; color: var(--text-muted); font-size: 14px; }

    .empty { display: flex; flex-direction: column; align-items: center; text-align: center; padding: 44px 16px 40px; }
    .empty-icon { display: grid; place-items: center; width: 64px; height: 64px; margin-bottom: 16px; border-radius: 50%; color: var(--brand); background: rgba(61, 242, 177, 0.08); border: 1px dashed rgba(61, 242, 177, 0.35); }
    .empty h3 { margin: 0; font-size: 17px; font-weight: 600; }
    .empty p { margin: 6px 0 20px; color: var(--text-muted); font-size: 14px; max-width: 360px; }
    .empty .btn { display: inline-flex; align-items: center; gap: 8px; }

    .foot { display: flex; align-items: center; gap: 6px; margin: 16px 4px 0; color: var(--text-placeholder); font-size: 12.5px; }

    /* ---- dialogs ---- */
    .stack { display: grid; gap: 18px; }
    .field { display: grid; gap: 8px; }
    .field label, .field-label { font-size: 13px; font-weight: 500; color: var(--text-muted); }
    .chips { display: flex; flex-wrap: wrap; gap: 8px; }
    .chips button {
      padding: 8px 14px; border-radius: 999px; border: 1px solid #2c2c2c; background: #141414; color: var(--text-muted); font: inherit; font-size: 13.5px; cursor: pointer; transition: all 0.15s;
      &:hover { border-color: var(--border-strong); color: var(--text); }
      &.on { border-color: rgba(61, 242, 177, 0.6); background: rgba(61, 242, 177, 0.1); color: var(--brand); }
    }
    .summary { display: flex; align-items: center; gap: 8px; margin: 0; padding: 10px 12px; border-radius: 10px; background: #111; color: var(--text-muted); font-size: 13px; }
    .dlg-actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 22px; }
    .stack .dlg-actions { margin-top: 4px; }
    .dlg-text { margin: 0; color: var(--text-muted); line-height: 1.55; strong { color: var(--text); } }

    .reveal { display: flex; flex-direction: column; align-items: center; text-align: center; }
    .reveal-icon { display: grid; place-items: center; width: 48px; height: 48px; margin-bottom: 14px; border-radius: 50%; color: var(--brand-ink); background: var(--brand); box-shadow: 0 0 28px rgba(61, 242, 177, 0.35); }
    .reveal-text { margin: 0 0 18px; color: var(--text-muted); font-size: 14px; line-height: 1.55; strong { color: var(--text); } }
    .keybox {
      position: relative; width: 100%; padding: 18px 16px 34px; border-radius: 12px; cursor: pointer; text-align: center;
      background: #0b0b0b; border: 1px dashed rgba(61, 242, 177, 0.45); color: var(--text); transition: border-color 0.15s, box-shadow 0.15s;
      &:hover { border-style: solid; box-shadow: 0 0 0 4px rgba(61, 242, 177, 0.08); }
      &.copied { border-style: solid; border-color: var(--brand); }
    }
    .keybox code { display: block; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 15.5px; letter-spacing: 0.06em; line-height: 1.6; word-break: break-all; user-select: all; }
    .copy-hint { position: absolute; left: 0; right: 0; bottom: 9px; display: inline-flex; justify-content: center; align-items: center; gap: 5px; color: var(--brand); font-size: 12.5px; font-weight: 500; }

    /* ---- phones ---- */
    @media (max-width: 760px) {
      .row.head { display: none; }
      .row { grid-template-columns: 1fr auto; grid-template-areas: 'who end' 'status uses' 'exp last'; row-gap: 10px; padding: 16px 4px; }
      .row > :nth-child(1) { grid-area: who; }
      .row > :nth-child(2) { grid-area: status; }
      .row > :nth-child(3) { grid-area: uses; align-items: flex-end; }
      .row > :nth-child(4) { grid-area: exp; }
      .row > :nth-child(5) { grid-area: last; text-align: right; }
      .row > :nth-child(6) { grid-area: end; }
      .m-label { display: inline; color: var(--text-placeholder); }
      .panel { padding: 18px 16px 6px; }
    }
  `,
})
export class SecurityPage implements OnInit {
  private readonly http = inject(HttpClient);
  private readonly toast = inject(ToastService);

  protected readonly overview = signal<Overview | null>(null);
  protected readonly invitations = signal<Invitation[]>([]);
  protected readonly loaded = signal(false);
  protected readonly filter = signal<Filter>('all');
  protected readonly newKey = signal<string | null>(null);
  protected readonly createdLabel = signal('');
  protected readonly copied = signal(false);
  protected readonly creating = signal(false);
  protected readonly revoking = signal<Invitation | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  protected readonly dayChoices = DAY_CHOICES;
  protected readonly useChoices = USE_CHOICES;
  protected readonly filters: { id: Filter; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'active', label: 'Active' },
    { id: 'ended', label: 'Ended' },
  ];

  protected readonly form = new FormGroup({
    label: new FormControl('', { nonNullable: true, validators: [Validators.required, Validators.maxLength(120)] }),
    days: new FormControl(7, { nonNullable: true, validators: [Validators.required, Validators.min(1), Validators.max(365)] }),
    uses: new FormControl('1', { nonNullable: true }),
  });
  /** Bumped on every form change, so the summary (a computed) follows the chips. */
  private readonly formTick = signal(0);

  protected readonly counts = computed(() => {
    const all = this.invitations();
    const active = all.filter((i) => i.status === 'active').length;
    return { all: all.length, active, ended: all.length - active };
  });
  protected readonly filterIndex = computed(() => this.filters.findIndex((f) => f.id === this.filter()));
  protected readonly shown = computed(() => {
    const f = this.filter();
    return this.invitations().filter((i) => f === 'all' || (f === 'active') === (i.status === 'active'));
  });
  protected readonly summary = computed(() => {
    this.formTick();
    const { days, uses } = this.form.getRawValue();
    const until = new Date(Date.now() + days * 86_400_000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    const who = uses === '1' ? 'one person' : uses === 'unlimited' ? 'anyone who has it' : `up to ${uses} people`;
    return `Works for ${who} until ${until}.`;
  });

  constructor() {
    this.form.valueChanges.subscribe(() => this.formTick.update((n) => n + 1));
  }

  ngOnInit(): void {
    void this.load();
  }

  protected statusLabel(i: Invitation): string {
    return STATUS[i.status];
  }

  protected usePercent(i: Invitation): number {
    return i.maxUses ? Math.min(100, Math.round((i.uses / i.maxUses) * 100)) : 0;
  }

  protected rel(iso: string | null): string {
    return relative(iso);
  }

  private async load(): Promise<void> {
    try {
      const [o, i] = await Promise.all([
        firstValueFrom(this.http.get<Overview>('/api/admin/security/overview')),
        firstValueFrom(this.http.get<{ invitations: Invitation[] }>('/api/admin/security/invitations')),
      ]);
      this.overview.set(o);
      this.invitations.set(i.invitations);
      this.error.set(null);
    } catch (err) {
      this.error.set(apiErrorMessage(err, 'Could not load the invitation keys.'));
    } finally {
      this.loaded.set(true);
    }
  }

  protected openCreate(): void {
    this.form.reset({ label: '', days: 7, uses: '1' });
    this.newKey.set(null);
    this.copied.set(false);
    this.creating.set(true);
  }

  /** Closing forgets the key: it was shown once, as promised. */
  protected closeCreate(): void {
    this.creating.set(false);
    this.newKey.set(null);
  }

  protected async create(): Promise<void> {
    if (this.form.invalid) return;
    const v = this.form.getRawValue();
    await this.run(async () => {
      const r = await firstValueFrom(
        this.http.post<{ key: string }>('/api/admin/security/invitations', {
          label: v.label.trim(),
          expiresInDays: Number(v.days),
          maxUses: v.uses === 'unlimited' ? null : Number(v.uses),
        }),
      );
      this.createdLabel.set(v.label.trim());
      this.newKey.set(r.key);
    });
  }

  protected async copy(key: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(key);
      this.copied.set(true);
      this.toast.show('Copied – paste it into a private message');
    } catch {
      this.toast.error('Could not copy – select the key and copy it by hand.');
    }
  }

  protected async revoke(i: Invitation): Promise<void> {
    const ok = await this.run(() => firstValueFrom(this.http.post(`/api/admin/security/invitations/${i.id}/revoke`, {})));
    this.revoking.set(null);
    if (ok) this.toast.show(`"${i.label}" revoked`);
  }

  /** Runs an action, reloads the list; false (with a message) when it failed. */
  private async run(action: () => Promise<unknown>): Promise<boolean> {
    this.busy.set(true);
    try {
      await action();
      await this.load();
      return true;
    } catch (err) {
      this.toast.error(apiErrorMessage(err));
      return false;
    } finally {
      this.busy.set(false);
    }
  }
}
