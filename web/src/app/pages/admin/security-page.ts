import { ChangeDetectionStrategy, Component, OnInit, inject, signal } from '@angular/core';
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
 * Security administration: invitation keys (created in a popup) and the security log export. Restrictions are fully automatic.
 * Administrators only; every action here is recorded in the audit log by the server.
 */
@Component({
  selector: 'app-security-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ReactiveFormsModule, Icon, DatePipe, Modal],
  template: `
    <main class="page">
      <div class="head">
        <p class="eyebrow"><app-icon name="lock" [size]="14" /> Administration</p>
        <h1>Security &amp; invitations</h1>
        <p class="sub">Who may reach AuMeet's sign-in pages. Protection against attacks runs automatically.</p>
      </div>

      @if (error()) { <p class="err" role="alert">{{ error() }}</p> }

      @if (overview(); as o) {
        @if (!o.status.gateEnabled) { <p class="warn">The invitation gate is switched off on this server (development).</p> }
      }

      <section class="card">
        <div class="card-head">
          <h2>Invitation keys</h2>
          <div class="actions">
            <a class="btn btn-outline sm" href="/api/admin/security/events.csv" download title="Download the security trail (CSV)"><app-icon name="download" [size]="14" /> Export logs</a>
            <button type="button" class="btn btn-primary sm" (click)="openCreate()"><app-icon name="plus" [size]="14" /> Create key</button>
          </div>
        </div>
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



    </main>

    @if (creating()) {
      <app-modal [heading]="newKey() ? 'Invitation key created' : 'New invitation key'" (closed)="closeCreate()">
        @if (newKey(); as k) {
          <div class="newkey" role="status">
            <p><strong>Copy this key now.</strong> It is shown only once and cannot be recovered – send it to the person privately.</p>
            <code>{{ k }}</code>
          </div>
          <div class="dlg-actions">
            <button type="button" class="btn btn-outline" (click)="copy(k)"><app-icon name="copy" [size]="14" /> Copy</button>
            <button type="button" class="btn btn-primary" (click)="closeCreate()">Done</button>
          </div>
        } @else {
          <form [formGroup]="form" (submit)="$event.preventDefault(); create()" class="stack" novalidate>
            <label>Label <input class="input" formControlName="label" placeholder="e.g. Ravi (Acme)" maxlength="120" /></label>
            <label>Valid for (days) <input class="input" type="number" formControlName="days" min="1" max="365" /></label>
            <label>Uses
              <select class="input" formControlName="uses">
                <option value="1">One person (single use)</option>
                <option value="5">5</option>
                <option value="25">25</option>
                <option value="unlimited">Unlimited until it expires</option>
              </select>
            </label>
            <div class="dlg-actions">
              <button type="button" class="btn btn-outline" (click)="closeCreate()">Cancel</button>
              <button class="btn btn-primary" type="submit" [disabled]="form.invalid || busy()">Create key</button>
            </div>
          </form>
        }
      </app-modal>
    }
  `,
  styles: `
    :host { display: block; min-height: 100dvh; }
    .eyebrow { display: flex; align-items: center; gap: 6px; margin: 0 0 6px; color: var(--brand); font-size: 13px; font-weight: 600; }
    h1 { margin: 0; font-size: 30px; font-weight: 600; }
    h2 { margin: 0 0 12px; font-size: 18px; }
    .head { margin-bottom: 24px; }
    .sub { margin: 8px 0 0; color: var(--text-muted); font-size: 14.5px; }
    .err { color: var(--danger); }
    .warn { color: #ffcf73; }
    .muted { color: var(--text-muted); font-size: 13.5px; }
    .card { margin: 0 0 18px; padding: 18px 20px; background: var(--card); border: 1px solid var(--card-border); border-radius: 12px; overflow-x: auto; }
    label { display: flex; flex-direction: column; gap: 4px; font-size: 13px; color: var(--text-muted); }
    table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #222; vertical-align: top; }
    th { color: var(--text-muted); font-weight: 500; }
    .badge { padding: 2px 8px; border-radius: 999px; background: #222; font-size: 12px; }
    .badge.ok { background: rgba(80, 200, 120, 0.15); color: #7ee2a0; }
    .card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
    .card-head h2 { margin: 0; }
    .actions { display: flex; gap: 8px; }
    .sm { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; font-size: 13px; text-decoration: none; }
    .stack { display: grid; gap: 14px; }
    .dlg-actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 18px; }
    .link { background: none; border: none; padding: 0; color: var(--brand); cursor: pointer; font: inherit; }
    .link.danger { color: var(--danger); }
    .newkey { padding: 14px 16px; border: 1px solid #5a4a1a; background: rgba(255, 207, 115, 0.06); border-radius: 10px; }
    .newkey code { display: block; margin: 8px 0; font-size: 17px; letter-spacing: 0.04em; user-select: all; word-break: break-all; }
  `,
})
export class SecurityPage implements OnInit {
  private readonly http = inject(HttpClient);
  private readonly toast = inject(ToastService);

  protected readonly overview = signal<Overview | null>(null);
  protected readonly invitations = signal<Invitation[]>([]);
  protected readonly newKey = signal<string | null>(null);
  protected readonly creating = signal(false);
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

  protected openCreate(): void {
    this.form.reset({ label: '', days: 14, uses: '1' });
    this.newKey.set(null);
    this.creating.set(true);
  }

  /** Closing forgets the key: it was shown once, as promised. */
  protected closeCreate(): void {
    this.creating.set(false);
    this.newKey.set(null);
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
