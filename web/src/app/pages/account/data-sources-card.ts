import { ChangeDetectionStrategy, Component, OnInit, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { apiErrorMessage } from '../../core/auth.service';
import { ToastService } from '../../shared/toast';

type Provider = 'atlas_aws' | 'atlas_azure' | 'atlas_gcp' | 'self_hosted' | 'other';

interface SourceCollection {
  name: string;
  enabled: boolean;
  description: string;
  textFields: string[];
  titleField: string;
  timeField: string;
  sync: boolean;
  lastSyncAt?: string | null;
  syncedCount?: number;
}

interface Source {
  id: string;
  name: string;
  provider: Provider;
  clusterHost: string;
  dbName: string;
  purpose: string;
  enabled: boolean;
  status: 'untested' | 'healthy' | 'degraded' | 'unavailable' | 'auth_failed';
  readOnly: boolean | null;
  owner: boolean;
  health: { checkedAt: string | null; latencyMs: number | null; error: string; coolUntil: string | null };
  collections: SourceCollection[];
  orgField?: string;
  orgValue?: string;
  access?: { emails: string[]; domains: string[] };
}

interface TestResult {
  ok: boolean;
  status: string;
  latencyMs: number | null;
  readOnly: boolean | null;
  error: string;
  collections: Array<{ name: string; count: number | null; fields: string[] }>;
}

const PROVIDERS: Array<{ id: Provider; label: string }> = [
  { id: 'atlas_aws', label: 'MongoDB Atlas · AWS' },
  { id: 'atlas_azure', label: 'MongoDB Atlas · Azure' },
  { id: 'atlas_gcp', label: 'MongoDB Atlas · Google Cloud' },
  { id: 'self_hosted', label: 'Self-hosted MongoDB' },
  { id: 'other', label: 'Other MongoDB-compatible' },
];
const STATUS: Record<Source['status'], string> = { untested: 'Not tested', healthy: 'Healthy', degraded: 'Slow / errors', unavailable: 'Unavailable', auth_failed: 'Login failed' };

const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);

/** External MongoDB databases the AI may draw on when answering (queried in place; synced only where chosen). */
@Component({
  selector: 'app-data-sources-card',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, DatePipe],
  template: `
    <div>
      <h2>Data sources</h2>
      <p class="hint">Connect other MongoDB databases – project records, tickets, CRM – and the AI can use them when answering questions,
        next to your meetings. Use a <strong>read-only</strong> database user. Connection strings are encrypted on the server and never shown again.</p>

      @for (s of sources(); track s.id) {
        <div class="src">
          <div class="src-head">
            <div>
              <strong>{{ s.name }}</strong>
              <span class="tag" [class.bad]="s.status === 'unavailable' || s.status === 'auth_failed'" [class.warn]="s.status === 'degraded' || s.status === 'untested'">{{ status(s.status) }}</span>
              @if (s.readOnly === false) { <span class="tag warn" title="These credentials can write. Use a read-only user.">can write</span> }
              @if (!s.enabled) { <span class="tag warn">paused</span> }
            </div>
            @if (s.owner) {
              <div class="btns">
                <button type="button" class="btn btn-outline small" [disabled]="busy()" (click)="test(s)">Test</button>
                <button type="button" class="btn btn-outline small" [disabled]="busy()" (click)="toggle(s)">{{ editing() === s.id ? 'Close' : 'Configure' }}</button>
              </div>
            }
          </div>
          <p class="meta">{{ provider(s.provider) }} · {{ s.clusterHost }} · database {{ s.dbName }}
            @if (s.health.latencyMs !== null) { · {{ s.health.latencyMs }} ms }
            @if (s.health.checkedAt) { · checked {{ s.health.checkedAt | date: 'short' }} }
            @if (!s.owner) { · shared with you }</p>
          @if (s.purpose) { <p class="meta">{{ s.purpose }}</p> }
          @if (s.health.error && s.owner) { <p class="error">{{ s.health.error }}</p> }
          <p class="meta">{{ enabledCount(s) }} of {{ s.collections.length }} collections used by the AI</p>

          @if (editing() === s.id && draft(); as d) {
            <div class="edit">
              <label class="check"><input type="checkbox" [(ngModel)]="d.enabled" /> Use this source</label>
              <div class="field"><label>What it holds (helps the AI decide when to look)</label>
                <input class="input" [(ngModel)]="d.purpose" maxlength="1000" placeholder="Project status and Jira tickets of the shop team" /></div>
              <div class="grid">
                <div class="field"><label>Organisation field</label><input class="input" [(ngModel)]="d.orgField" placeholder="tenantId (shared databases)" /></div>
                <div class="field"><label>Your organisation's value</label><input class="input" [(ngModel)]="d.orgValue" placeholder="acme" /></div>
              </div>
              <p class="meta">If several organisations share this database, only records whose organisation field has your value are ever read.</p>
              <div class="grid">
                <div class="field"><label>Share with emails</label><input class="input" [(ngModel)]="d.emails" placeholder="ravi@acme.com, asha@acme.com" /></div>
                <div class="field"><label>Share with email domains</label><input class="input" [(ngModel)]="d.domains" placeholder="acme.com" /></div>
              </div>
              <div class="field"><label>Replace connection string (optional)</label>
                <input class="input" type="password" autocomplete="off" [(ngModel)]="d.uri" placeholder="mongodb+srv://reader:…@cluster.mongodb.net/db" /></div>

              <h3>Collections</h3>
              @if (!d.collections.length) { <p class="meta">Press Test to discover the collections.</p> }
              @for (c of d.collections; track c.name) {
                <div class="col">
                  <label class="check"><input type="checkbox" [(ngModel)]="c.enabled" /> <strong>{{ c.name }}</strong>
                    @if (found()[c.name]; as f) { <span class="muted">{{ f.count ?? '?' }} records</span> }</label>
                  @if (c.enabled) {
                    <input class="input" [(ngModel)]="c.description" placeholder="What is in it" maxlength="500" />
                    <div class="grid3">
                      <input class="input" [ngModel]="c.textFields.join(', ')" (ngModelChange)="c.textFields = split($event)" placeholder="Text fields (comma separated)" />
                      <input class="input" [(ngModel)]="c.titleField" placeholder="Title field" />
                      <input class="input" [(ngModel)]="c.timeField" placeholder="Time field" />
                    </div>
                    @if (found()[c.name]?.fields?.length) { <p class="muted">Fields: {{ found()[c.name]!.fields.join(', ') }}</p> }
                    <label class="check small"><input type="checkbox" [(ngModel)]="c.sync" /> Copy into AuMeet's memory for meaning-based search (otherwise queried in place)
                      @if (c.sync && c.lastSyncAt) { <span class="muted"> · {{ c.syncedCount }} synced, {{ c.lastSyncAt | date: 'short' }}</span> }</label>
                  }
                </div>
              }
              <div class="btns end">
                <button type="button" class="btn btn-outline small danger" [disabled]="busy()" (click)="remove(s)">Remove</button>
                <button type="button" class="btn btn-primary small" [disabled]="busy()" (click)="save(s)">Save</button>
              </div>
            </div>
          }
        </div>
      }

      @if (adding()) {
        <form class="edit" (submit)="$event.preventDefault(); add()">
          <div class="grid">
            <div class="field"><label>Name</label><input class="input" name="n" [(ngModel)]="form.name" required maxlength="80" placeholder="Project database" /></div>
            <div class="field"><label>Hosted on</label>
              <select class="input" name="p" [(ngModel)]="form.provider">@for (p of providers; track p.id) { <option [value]="p.id">{{ p.label }}</option> }</select></div>
          </div>
          <div class="field"><label>Connection string</label>
            <input class="input" name="u" type="password" autocomplete="off" [(ngModel)]="form.uri" required placeholder="mongodb+srv://reader:password@cluster.mongodb.net/projects" /></div>
          <div class="grid">
            <div class="field"><label>Database name (if not in the string)</label><input class="input" name="d" [(ngModel)]="form.dbName" /></div>
            <div class="field"><label>What it holds</label><input class="input" name="w" [(ngModel)]="form.purpose" maxlength="1000" /></div>
          </div>
          <div class="btns end">
            <button type="button" class="btn btn-outline small" (click)="adding.set(false)">Cancel</button>
            <button type="submit" class="btn btn-primary small" [disabled]="busy() || !form.name || !form.uri">@if (busy()) { <span class="spinner"></span> } Connect and test</button>
          </div>
        </form>
      } @else {
        <button type="button" class="btn btn-outline small add" (click)="adding.set(true)">+ Add a database</button>
      }
    </div>
  `,
  styles: `
    :host { display: block; }
    h2 { margin: 0 0 18px; font-size: 18px; font-weight: 600; }
    h3 { margin: 16px 0 6px; font-size: 14px; font-weight: 600; }
    .hint { margin: -6px 0 16px; color: var(--text-muted); font-size: 14px; line-height: 1.5; }
    .src { padding: 14px 0; border-top: 1px solid rgba(255, 255, 255, 0.05); }
    .src-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; strong { font-size: 15px; } }
    .tag { margin-left: 8px; padding: 1px 8px; border: 1px solid var(--brand); color: var(--brand); font-size: 11.5px; }
    .tag.warn { border-color: #ffb020; color: #ffb020; }
    .tag.bad { border-color: var(--danger); color: var(--danger); }
    .meta { margin: 6px 0 0; color: var(--text-muted); font-size: 13px; line-height: 1.5; word-break: break-word; }
    .muted { color: var(--text-muted); font-size: 12.5px; font-weight: 400; margin-left: 6px; }
    .error { margin: 6px 0 0; color: var(--danger); font-size: 13px; }
    .edit { margin-top: 12px; padding: 14px; background: var(--surface-sunken); border: 1px solid transparent; border-radius: 12px; display: grid; gap: 10px; }
    .field { display: grid; gap: 4px; label { font-size: 13px; color: var(--text-muted); } }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    .grid3 { display: grid; grid-template-columns: 2fr 1fr 1fr; gap: 8px; }
    .col { display: grid; gap: 6px; padding: 10px 0; border-top: 1px solid rgba(255, 255, 255, 0.05); }
    .check { display: flex; gap: 8px; align-items: center; font-size: 14px; }
    .check.small { font-size: 13px; }
    .btns { display: flex; gap: 8px; flex-wrap: wrap; }
    .btns.end { justify-content: flex-end; }
    .btn.small { width: auto; height: 34px; padding: 0 12px; font-size: 13.5px; display: inline-flex; align-items: center; gap: 6px; }
    .btn.danger { color: var(--danger); border-color: #4a2020; }
    .add { margin-top: 12px; }
    @media (max-width: 640px) { .grid, .grid3 { grid-template-columns: 1fr; } }
  `,
})
export class DataSourcesCard implements OnInit {
  private readonly http = inject(HttpClient);
  private readonly toast = inject(ToastService);
  protected readonly providers = PROVIDERS;
  protected readonly sources = signal<Source[]>([]);
  protected readonly busy = signal(false);
  protected readonly adding = signal(false);
  protected readonly editing = signal<string | null>(null);
  protected readonly found = signal<Record<string, { count: number | null; fields: string[] }>>({});
  protected readonly draft = signal<{ enabled: boolean; purpose: string; orgField: string; orgValue: string; emails: string; domains: string; uri: string; collections: SourceCollection[] } | null>(null);
  protected form = { name: '', provider: 'atlas_aws' as Provider, uri: '', dbName: '', purpose: '' };

  ngOnInit(): void {
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      this.sources.set((await firstValueFrom(this.http.get<{ sources: Source[] }>('/api/data-sources'))).sources);
    } catch (err) {
      this.toast.error(apiErrorMessage(err, 'Could not load data sources.'));
    }
  }

  protected status(s: Source['status']): string {
    return STATUS[s] ?? s;
  }

  protected provider(p: Provider): string {
    return PROVIDERS.find((x) => x.id === p)?.label ?? p;
  }

  protected enabledCount(s: Source): number {
    return s.collections.filter((c) => (c as SourceCollection).enabled !== false).length;
  }

  protected split(v: string): string[] {
    return list(v);
  }

  private merge(s: Source, test?: TestResult): void {
    const found: Record<string, { count: number | null; fields: string[] }> = {};
    for (const c of test?.collections ?? []) found[c.name] = { count: c.count, fields: c.fields };
    this.found.set(found);
    const known = new Map(s.collections.map((c) => [c.name, c]));
    const names = [...new Set([...s.collections.map((c) => c.name), ...Object.keys(found)])];
    this.draft.set({
      enabled: s.enabled, purpose: s.purpose, orgField: s.orgField ?? '', orgValue: s.orgValue ?? '', uri: '',
      emails: (s.access?.emails ?? []).join(', '), domains: (s.access?.domains ?? []).join(', '),
      collections: names.map((name) => ({ name, enabled: false, description: '', textFields: [], titleField: '', timeField: '', sync: false, ...known.get(name) })),
    });
  }

  protected async toggle(s: Source): Promise<void> {
    if (this.editing() === s.id) {
      this.editing.set(null);
      return;
    }
    this.editing.set(s.id);
    this.merge(s);
    await this.test(s, true);
  }

  protected async test(s: Source, quiet = false): Promise<void> {
    this.busy.set(true);
    try {
      const { test } = await firstValueFrom(this.http.post<{ test: TestResult }>(`/api/data-sources/${s.id}/test`, {}));
      if (!quiet) test.ok ? this.toast.show(`Connected in ${test.latencyMs} ms${test.readOnly === false ? ' – these credentials can write; a read-only user is safer' : ''}`) : this.toast.error(test.error);
      await this.load();
      if (this.editing() === s.id) this.merge(this.sources().find((x) => x.id === s.id) ?? s, test);
    } catch (err) {
      this.toast.error(apiErrorMessage(err, 'Test failed.'));
    } finally {
      this.busy.set(false);
    }
  }

  protected async add(): Promise<void> {
    this.busy.set(true);
    try {
      const r = await firstValueFrom(this.http.post<{ source: Source; test: TestResult }>('/api/data-sources', { ...this.form, dbName: this.form.dbName || undefined }));
      this.form = { name: '', provider: 'atlas_aws', uri: '', dbName: '', purpose: '' };
      this.adding.set(false);
      await this.load();
      if (r.test.ok) {
        this.toast.show('Connected. Choose the collections the AI may use.');
        this.editing.set(r.source.id);
        this.merge(r.source, r.test);
      } else {
        this.toast.error(r.test.error);
      }
    } catch (err) {
      this.toast.error(apiErrorMessage(err, 'Could not add the database.'));
    } finally {
      this.busy.set(false);
    }
  }

  protected async save(s: Source): Promise<void> {
    const d = this.draft();
    if (!d) return;
    this.busy.set(true);
    try {
      await firstValueFrom(
        this.http.patch(`/api/data-sources/${s.id}`, {
          enabled: d.enabled, purpose: d.purpose, orgField: d.orgField.trim(), orgValue: d.orgValue.trim(),
          access: { emails: list(d.emails), domains: list(d.domains) },
          collections: d.collections.filter((c) => c.enabled || s.collections.some((x) => x.name === c.name)).map(({ lastSyncAt: _a, syncedCount: _b, ...c }) => c),
          ...(d.uri.trim() ? { uri: d.uri.trim() } : {}),
        }),
      );
      this.toast.show('Saved');
      this.editing.set(null);
      await this.load();
    } catch (err) {
      this.toast.error(apiErrorMessage(err, 'Could not save.'));
    } finally {
      this.busy.set(false);
    }
  }

  protected async remove(s: Source): Promise<void> {
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.delete(`/api/data-sources/${s.id}`));
      this.editing.set(null);
      await this.load();
      this.toast.show(`Removed ${s.name}`);
    } catch (err) {
      this.toast.error(apiErrorMessage(err, 'Could not remove it.'));
    } finally {
      this.busy.set(false);
    }
  }
}
