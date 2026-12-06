import { ChangeDetectionStrategy, Component, OnInit, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { apiErrorMessage } from '../../core/auth.service';
import { Icon } from '../../shared/icon';
import { ToastService } from '../../shared/toast';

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
interface Restriction {
  kind: 'ip_ban' | 'gate_cooling' | 'account_cooling';
  subject: string;
  until: string;
  reason?: string;
  account?: string | null;
}
interface SecEvent {
  at: string;
  action: string;
  ip: string | null;
  meta?: Record<string, unknown>;
}
interface Overview {
  status: {
    store: string;
    storeHealthy: boolean;
    gateEnabled: boolean;
    challengeEveryoneForMs: number;
    gateFailuresLastWindow: number;
    policy: {
      accountMaxFailures: number;
      accountCoolingMinutes: number;
      gateMaxFailures: number;
      gateCoolingMinutes: number[];
      banMinutes: number[];
      challengeAtScore: number;
      banAtScore: number;
      grantMinutes: number;
    };
  };
  restrictions: Restriction[];
  last24h: Record<string, number>;
  events: SecEvent[];
}


/**
 * Security administration: invitation keys and the security trail. Restrictions are automatic (only their count is shown).
 * Administrators only; every action here is recorded in the audit log by the server.
 */
@Component({
  selector: 'app-security-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ReactiveFormsModule, Icon, DatePipe],
  template: `
    <main class="page">
      <div class="head">
        <p class="eyebrow"><app-icon name="lock" [size]="14" /> Administration</p>
        <h1>Security &amp; invitations</h1>
        <p class="sub">Who may reach AuMeet's sign-in pages, and what the protections are doing right now.</p>
      </div>

      @if (error()) { <p class="err" role="alert">{{ error() }}</p> }

      @if (overview(); as o) {
        <section class="tiles">
          <div class="tile" [class.bad]="!o.status.storeHealthy"><span class="n">{{ o.status.storeHealthy ? 'OK' : 'Down' }}</span><span class="m">Protection store ({{ o.status.store }})</span></div>
          <div class="tile"><span class="n">{{ o.restrictions.length }}</span><span class="m">Active restrictions</span></div>
          <div class="tile"><span class="n">{{ count(o, 'security.invitation_failed') }}</span><span class="m">Wrong invitation keys (24 h)</span></div>
          <div class="tile"><span class="n">{{ count(o, 'auth.login_failed') }}</span><span class="m">Failed sign-ins (24 h)</span></div>
          <div class="tile" [class.warn]="o.status.challengeEveryoneForMs > 0">
            <span class="n">{{ o.status.challengeEveryoneForMs > 0 ? 'On' : 'Off' }}</span>
            <span class="m">Challenge for everyone</span>
            @if (o.status.challengeEveryoneForMs > 0) { <button type="button" class="link" (click)="endChallenge()">Turn off</button> }
          </div>
        </section>
        @if (!o.status.gateEnabled) { <p class="warn">The invitation gate is switched off on this server (development).</p> }
      }

      <section class="card">
        <h2>New invitation key</h2>
        <form [formGroup]="form" (submit)="$event.preventDefault(); create()" class="row">
          <label>Label <input class="input" formControlName="label" placeholder="e.g. Ravi (Acme)" maxlength="120" /></label>
          <label>Valid for (days) <input class="input small" type="number" formControlName="days" min="1" max="365" /></label>
          <label>Uses
            <select class="input" formControlName="uses">
              <option value="1">One person (single use)</option>
              <option value="5">5</option>
              <option value="25">25</option>
              <option value="unlimited">Unlimited until it expires</option>
            </select>
          </label>
          <button class="btn btn-primary" type="submit" [disabled]="form.invalid || busy()">Create key</button>
        </form>
        @if (newKey(); as k) {
          <div class="newkey" role="status">
            <p><strong>Copy this key now.</strong> It is shown only once and cannot be recovered – send it to the person privately.</p>
            <code>{{ k }}</code>
            <div class="row">
              <button type="button" class="btn btn-outline small" (click)="copy(k)"><app-icon name="copy" [size]="14" /> Copy</button>
              <button type="button" class="btn small" (click)="newKey.set(null)">Done</button>
            </div>
          </div>
        }
      </section>

      <section class="card">
        <h2>Invitation keys</h2>
        @if (!invitations().length) { <p class="muted">No keys yet.</p> }
        @else {
          <table>
            <thead><tr><th>Label</th><th>Status</th><th>Uses</th><th>Expires</th><th>Last used</th><th></th></tr></thead>
            <tbody>
              @for (i of invitations(); track i.id) {
                <tr>
                  <td>{{ i.label }}</td>
                  <td><span class="badge" [class.ok]="i.status === 'active'">{{ i.status.replace('_', ' ') }}</span></td>
                  <td>{{ i.uses }} / {{ i.maxUses ?? '∞' }}</td>
                  <td>{{ i.expiresAt | date: 'mediumDate' }}</td>
                  <td>{{ i.lastUsedAt ? (i.lastUsedAt | date: 'short') : '—' }}</td>
                  <td>@if (i.status === 'active') { <button type="button" class="link danger" (click)="revoke(i)">Revoke</button> }</td>
                </tr>
              }
            </tbody>
          </table>
        }
      </section>



      <section class="card">
        <h2>Security trail</h2>
        <p class="muted">Every invitation, sign-in and security event of the last year, newest first. Accounts appear as a pseudonym; keys, passwords and tokens are never recorded.</p>
        <a class="btn btn-outline export" href="/api/admin/security/events.csv" download><app-icon name="download" [size]="15" /> Export CSV</a>
      </section>
    </main>
  `,
  styles: `
    :host { display: block; min-height: 100dvh; }
    .eyebrow { display: flex; align-items: center; gap: 6px; margin: 0 0 6px; color: var(--brand); font-size: 13px; font-weight: 600; }
    h1 { margin: 0; font-size: 30px; font-weight: 600; }
    h2 { margin: 0 0 12px; font-size: 18px; }
    .sub { margin: 8px 0 0; color: var(--text-muted); font-size: 14.5px; }
    .err { color: var(--danger); }
    .warn { color: #ffcf73; }
    .muted { color: var(--text-muted); font-size: 13.5px; }
    .tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 10px; margin: 24px 0; }
    .tile { display: flex; flex-direction: column; gap: 4px; padding: 14px 16px; background: var(--card); border: 1px solid var(--card-border); border-radius: 10px; }
    .tile .n { font-size: 22px; font-weight: 600; }
    .tile .m { color: var(--text-muted); font-size: 13px; }
    .tile.bad .n { color: var(--danger); }
    .tile.warn .n { color: #ffcf73; }
    .card { margin: 0 0 18px; padding: 18px 20px; background: var(--card); border: 1px solid var(--card-border); border-radius: 12px; overflow-x: auto; }
    .row { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px; margin-top: 10px; }
    label { display: flex; flex-direction: column; gap: 4px; font-size: 13px; color: var(--text-muted); }
    .small { width: 110px; }
    table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #222; vertical-align: top; }
    th { color: var(--text-muted); font-weight: 500; }
    .badge { padding: 2px 8px; border-radius: 999px; background: #222; font-size: 12px; }
    .badge.ok { background: rgba(80, 200, 120, 0.15); color: #7ee2a0; }
    .export { display: inline-flex; align-items: center; gap: 6px; margin-top: 4px; text-decoration: none; }
    .link { background: none; border: none; padding: 0; color: var(--brand); cursor: pointer; font: inherit; }
    .link.danger { color: var(--danger); }
    .newkey { margin-top: 16px; padding: 14px 16px; border: 1px solid #5a4a1a; background: rgba(255, 207, 115, 0.06); border-radius: 10px; }
    .newkey code { display: block; margin: 8px 0; font-size: 17px; letter-spacing: 0.04em; user-select: all; word-break: break-all; }
  `,
})
export class SecurityPage implements OnInit {
  private readonly http = inject(HttpClient);
  private readonly toast = inject(ToastService);

  protected readonly overview = signal<Overview | null>(null);
  protected readonly invitations = signal<Invitation[]>([]);
  protected readonly newKey = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  protected readonly form = new FormGroup({
    label: new FormControl('', { nonNullable: true, validators: [Validators.required, Validators.maxLength(120)] }),
    days: new FormControl(14, { nonNullable: true, validators: [Validators.required, Validators.min(1), Validators.max(365)] }),
    uses: new FormControl('1', { nonNullable: true }),
  });
  ngOnInit(): void {
    void this.load();
  }

  protected count(o: Overview, action: string): number {
    return o.last24h[action] ?? 0;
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
      this.error.set(apiErrorMessage(err, 'Could not load the security overview.'));
    }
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
      this.newKey.set(r.key);
      this.form.controls.label.reset('');
    });
  }

  protected async copy(key: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(key);
      this.toast.show('Copied – paste it into a private message');
    } catch {
      this.toast.error('Could not copy – select the key and copy it by hand.');
    }
  }

  protected async revoke(i: Invitation): Promise<void> {
    if (!confirm(`Revoke "${i.label}"? Nobody can use this key any more.`)) return;
    await this.run(() => firstValueFrom(this.http.post(`/api/admin/security/invitations/${i.id}/revoke`, {})));
  }

  protected async endChallenge(): Promise<void> {
    await this.run(() => firstValueFrom(this.http.post('/api/admin/security/challenge/end', {})));
  }

  private async run(action: () => Promise<unknown>): Promise<void> {
    this.busy.set(true);
    try {
      await action();
      await this.load();
    } catch (err) {
      this.toast.error(apiErrorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
