import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { apiErrorMessage } from '../../core/auth.service';
import { ToastService } from '../../shared/toast';
import { AiService } from '../../core/ai.service';
import { Modal } from '../../shared/modal';

type Provider = 'google' | 'jira' | 'linear' | 'asana' | 'zoom';
type Tool = Exclude<Provider, 'google' | 'zoom'>;

interface IntegrationInfo {
  provider: Provider;
  connected: boolean;
  status?: 'connected' | 'error';
  account?: string;
  enabled?: boolean;
  config?: Record<string, string>;
  lastError?: string | null;
  lastUsedAt?: string | null;
}

interface View {
  google: { available: boolean; redirectUri: string; scopes: string[] };
  zoom?: { available: boolean; redirectUri: string };
  integrations: IntegrationInfo[];
}

const TOOLS: Array<{ id: Tool; name: string; help: string; fields: Array<{ key: string; label: string; type: string; placeholder: string }> }> = [
  {
    id: 'jira',
    name: 'Jira',
    help: 'Create an API token at id.atlassian.com → Security → API tokens.',
    fields: [
      { key: 'site', label: 'Site', type: 'text', placeholder: 'acme.atlassian.net' },
      { key: 'email', label: 'Atlassian email', type: 'email', placeholder: 'you@acme.com' },
      { key: 'token', label: 'API token', type: 'password', placeholder: '' },
    ],
  },
  {
    id: 'linear',
    name: 'Linear',
    help: 'Create a personal API key in Linear → Settings → Account → Security & access.',
    fields: [{ key: 'apiKey', label: 'API key', type: 'password', placeholder: 'lin_api_…' }],
  },
  {
    id: 'asana',
    name: 'Asana',
    help: 'Create a personal access token in Asana → My settings → Apps → Developer apps.',
    fields: [{ key: 'token', label: 'Personal access token', type: 'password', placeholder: '' }],
  },
];

/** Everything that can be connected, in the order the "Add connector" menu lists them. */
type ConnectorId = Provider | 'webhook';
const CONNECTORS: Array<{ id: ConnectorId; name: string; what: string; group: string }> = [
  { id: 'zoom', name: 'Zoom', what: 'Maaya joins your Zoom calls', group: 'Meetings' },
  { id: 'google', name: 'Gmail & Google Calendar', what: 'Follow-up emails and invites, sent as you', group: 'Email & calendar' },
  { id: 'jira', name: 'Jira', what: 'Tasks become Jira issues', group: 'Tasks' },
  { id: 'linear', name: 'Linear', what: 'Tasks become Linear issues', group: 'Tasks' },
  { id: 'asana', name: 'Asana', what: 'Tasks become Asana tasks', group: 'Tasks' },
  { id: 'webhook', name: 'Webhook', what: 'Send tasks to Zapier, Make, n8n or Slack', group: 'Tasks' },
];

/** Account → Integrations: only what is connected is listed; "Add connector" offers the rest. */
@Component({
  selector: 'app-integrations-card',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, DatePipe, Modal],
  host: { '(document:click)': 'onDocClick($event)', '(document:keydown.escape)': 'menu.set(false)' },
  template: `
    <div class="head">
      <div>
        <h2 id="integrations">Integrations</h2>
        <p class="hint">Services AuMeet works with on your behalf. Credentials are encrypted and never shown again.</p>
      </div>
      @if (v()) {
        <div class="add-wrap">
          <button type="button" class="btn btn-primary add" (click)="menu.set(!menu())" aria-haspopup="menu" [attr.aria-expanded]="menu()" [disabled]="!available().length">
            Add connector
          </button>
          @if (menu()) {
            <div class="menu" role="menu">
              @for (g of menuGroups(); track g.name) {
                <p class="group">{{ g.name }}</p>
                @for (c of g.items; track c.id) {
                  <button type="button" role="menuitem" class="item" [disabled]="!canConnect(c.id)" (click)="add(c.id)">
                    <span class="name">{{ c.name }}</span>
                    <span class="what">{{ canConnect(c.id) ? c.what : 'Not set up on this server' }}</span>
                  </button>
                }
              }
            </div>
          }
        </div>
      }
    </div>

    @if (v(); as v) {
      @if (!connected().length) {
        <div class="empty">
          <p><strong>No connectors yet</strong></p>
          <p class="meta">Add Zoom so Maaya can join your calls, Google for follow-up emails and invites, or a project tool for tasks.</p>
        </div>
      }

      @for (c of connected(); track c.id) {
        @if (c.id === 'webhook') {
          <div class="int">
            <div class="int-head">
              <div class="grow">
                <strong>Webhook</strong>
                <p class="meta">Tasks and their progress are posted to {{ webhookHost() }}</p>
              </div>
              <button type="button" class="link danger" [disabled]="busy()" (click)="disconnectWebhook()">Disconnect</button>
            </div>
          </div>
        } @else if (info(c.id); as i) {
          <div class="int">
            <div class="int-head">
              <div class="grow">
                <strong>{{ c.name }}</strong>
                @if (i.status === 'error') { <span class="tag err">Needs reconnecting</span> }
                <p class="meta">
                  As {{ i.account }}
                  @if (i.lastUsedAt) { · {{ c.id === 'zoom' ? 'Maaya last joined' : 'last used' }} {{ i.lastUsedAt | date: 'd MMM, HH:mm' }} }
                </p>
              </div>
              @if (i.status === 'error') {
                <button type="button" class="btn btn-outline small" [disabled]="busy()" (click)="add(c.id)">Reconnect</button>
              }
              <button type="button" class="link danger" [disabled]="busy()" (click)="disconnect($any(c.id))">Disconnect</button>
            </div>
            @if (i.lastError) { <p class="error">{{ i.lastError }}</p> }

            @if (c.id === 'google' && i.status !== 'error') {
              <label class="check"><input type="checkbox" [ngModel]="i.enabled" (ngModelChange)="toggle('google', $event)" /> Enable auto follow-ups</label>
            }
            @if (isTool(c.id) && i.status !== 'error') {
              <div class="row">
                <label class="grow">
                  <span>{{ c.id === 'linear' ? 'Team' : 'Project' }} for new tasks</span>
                  <select class="input" [ngModel]="selected($any(c.id), i)" (focus)="loadChoices($any(c.id))" (ngModelChange)="configure($any(c.id), $event)">
                    <option value="" disabled>{{ choicesFor(c.id) ? 'Choose…' : 'Loading…' }}</option>
                    @for (o of choicesFor(c.id) ?? fallbackChoice($any(c.id), i); track o.id) { <option [value]="o.id">{{ o.name }}</option> }
                  </select>
                </label>
                @if (!i.enabled) {
                  <button type="button" class="btn btn-outline small" [disabled]="busy()" (click)="toggle($any(c.id), true)">Use for tasks</button>
                }
              </div>
            }
          </div>
        }
      }
      @if (toolCount() > 1) { <p class="meta foot">One project tool is used for tasks at a time.</p> }
    } @else {
      <p class="hint">Loading…</p>
    }

    @if (open() === 'webhook') {
      <app-modal heading="Connect a webhook" (closed)="open.set(null)">
        <p class="meta">An HTTPS address from Zapier, Make, n8n, Slack or similar. AuMeet posts each task, and later its progress, as JSON – the service then creates it in Trello, Monday, ClickUp or wherever you like.</p>
        <form (submit)="$event.preventDefault(); connectWebhook()" class="form" autocomplete="off">
          <label class="field"><span>Webhook URL</span>
            <input class="input" type="url" placeholder="https://hooks.zapier.com/…" name="webhook" [(ngModel)]="draft['url']" />
          </label>
          <div class="btns">
            <button type="button" class="btn btn-outline small" (click)="open.set(null)">Cancel</button>
            <button type="submit" class="btn btn-primary small" [disabled]="busy()">Connect</button>
          </div>
        </form>
      </app-modal>
    }
    @if (openTool(); as t) {
      <app-modal [heading]="'Connect ' + t.name" (closed)="open.set(null)">
        <p class="meta">{{ t.help }}</p>
        <form (submit)="$event.preventDefault(); connect(t.id)" class="form" autocomplete="off">
          @for (f of t.fields; track f.key) {
            <label class="field"><span>{{ f.label }}</span>
              <input class="input" [type]="f.type" [placeholder]="f.placeholder" autocomplete="off" [name]="f.key" [(ngModel)]="draft[f.key]" />
            </label>
          }
          <div class="btns">
            <button type="button" class="btn btn-outline small" (click)="open.set(null)">Cancel</button>
            <button type="submit" class="btn btn-primary small" [disabled]="busy()">
              @if (busy()) { <span class="spinner"></span> } Connect
            </button>
          </div>
        </form>
      </app-modal>
    }
  `,
  styles: `
    :host { display: block; }
    .head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; margin-bottom: 8px; }
    h2 { margin: 0 0 6px; font-size: 18px; font-weight: 600; }
    .hint { margin: 0; color: var(--text-muted); font-size: 14px; line-height: 1.5; }
    .add-wrap { position: relative; flex: none; }
    .btn.add { width: auto; height: 38px; padding: 0 18px; font-size: 14px; white-space: nowrap; border-radius: 8px; }
    .menu {
      position: absolute; right: 0; top: calc(100% + 8px); z-index: 20; width: 300px; max-width: calc(100vw - 32px); padding: 6px 6px 8px;
      background: #141414; border: 1px solid #2a2a2a; border-radius: 10px; box-shadow: 0 18px 48px rgba(0, 0, 0, 0.6);
      animation: pop 0.14s var(--ease-out);
    }
    .group { margin: 10px 10px 4px; color: var(--text-placeholder); font-size: 11px; font-weight: 600; letter-spacing: 0.07em; text-transform: uppercase; }
    .group:first-child { margin-top: 6px; }
    @keyframes pop { from { opacity: 0; transform: translateY(-4px); } }
    .item {
      display: block; width: 100%; padding: 8px 10px; border: none; border-radius: 6px; background: none;
      color: var(--text); text-align: left; font: inherit; cursor: pointer;
      &:hover:not(:disabled), &:focus-visible { background: #1f1f1f; outline: none; }
      &:disabled { opacity: 0.45; cursor: not-allowed; }
    }
    .name { display: block; font-size: 14px; font-weight: 500; }
    .what { display: block; margin-top: 1px; color: var(--text-muted); font-size: 12.5px; line-height: 1.4; white-space: normal; }
    .int { padding: 16px 0; border-top: 1px solid #222; }
    .head + .int, .head + .empty { margin-top: 16px; }
    .int-head { display: flex; align-items: center; gap: 12px; strong { font-size: 15px; } }
    .grow { flex: 1; min-width: 0; }
    .tag { margin-left: 8px; padding: 2px 8px; border-radius: 999px; background: rgba(61, 242, 177, 0.1); color: var(--brand); font-size: 11.5px; }
    .tag.err { background: var(--danger-bg); color: var(--danger); }
    .meta { margin: 4px 0 0; color: var(--text-muted); font-size: 13px; line-height: 1.5; }
    .foot { margin-top: 12px; }
    .error { margin: 8px 0 0; color: var(--danger); font-size: 13px; }
    .link { background: none; border: none; padding: 0; color: var(--link); font-size: 13px; cursor: pointer; white-space: nowrap; }
    .link.danger { color: var(--text-muted); &:hover { color: var(--danger); } }
    .btn.small { width: auto; height: 34px; padding: 0 14px; font-size: 13.5px; display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
    .check { display: flex; gap: 8px; align-items: center; margin: 12px 0 0; font-size: 14px; }
    .row { display: flex; align-items: flex-end; gap: 10px; margin: 12px 0 0; }
    .row label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--text-muted); }
    .row select.input { height: 34px; font-size: 13px; padding-top: 0; padding-bottom: 0; }
    .empty { display: flex; flex-direction: column; align-items: center; text-align: center; padding: 28px 16px 12px; border-top: 1px solid #222; p { margin: 0; } }
    .empty .meta { max-width: 420px; margin-top: 6px; }
    .form { display: grid; gap: 4px; margin-top: 12px; }
    .field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; font-size: 13px; color: var(--text-muted); }
    .btns { display: flex; gap: 8px; justify-content: flex-end; margin-top: 6px; }
    @media (max-width: 600px) {
      .head { flex-direction: column; }
      .menu { left: 0; right: auto; }
      .row { flex-direction: column; align-items: stretch; }
    }
  `,
})
export class IntegrationsCard {
  private readonly http = inject(HttpClient);
  private readonly toast = inject(ToastService);
  private readonly route = inject(ActivatedRoute);
  private readonly host = inject(ElementRef<HTMLElement>);
  protected readonly menu = signal(false);
  protected readonly v = signal<View | null>(null);
  protected readonly busy = signal(false);
  protected readonly open = signal<Tool | 'webhook' | null>(null);
  private readonly ai = inject(AiService);
  private readonly webhookUrl = signal<string | null>(null);
  protected readonly webhookHost = computed(() => {
    try {
      return new URL(this.webhookUrl() ?? '').host;
    } catch {
      return 'your webhook';
    }
  });
  protected readonly choices = signal<Partial<Record<Tool, Array<{ id: string; name: string; parent?: string }>>>>({});
  protected draft: Record<string, string> = {};
  private readonly byProvider = computed(() => new Map((this.v()?.integrations ?? []).map((i) => [i.provider, i])));

  constructor() {
    void this.load();
    // Back from Google's or Zoom's consent screen.
    const q = this.route.snapshot.queryParamMap;
    const back = q.get('integration');
    if (back === 'google' || back === 'zoom') {
      const label = back === 'google' ? 'Google' : 'Zoom';
      if (q.get('connected')) this.toast.show(`${label} connected as ${q.get('connected')}`);
      else if (q.get('error')) this.toast.error(q.get('error')!);
    }
  }

  /** Connected (or needing a reconnect), in menu order. */
  protected readonly connected = computed(() => CONNECTORS.filter((c) => this.isConnected(c.id)));
  /** What "Add connector" offers: everything not connected yet. */
  protected readonly available = computed(() => CONNECTORS.filter((c) => !this.isConnected(c.id)));

  private isConnected(id: ConnectorId): boolean {
    return id === 'webhook' ? !!this.webhookUrl() : !!this.byProvider().get(id)?.connected;
  }
  /** The menu, grouped (Meetings / Email & calendar / Tasks), only with what is not connected yet. */
  protected readonly menuGroups = computed(() => {
    const groups: Array<{ name: string; items: typeof CONNECTORS }> = [];
    for (const c of this.available()) {
      const g = groups.find((x) => x.name === c.group) ?? groups[groups.push({ name: c.group, items: [] }) - 1]!;
      g.items.push(c);
    }
    return groups;
  });
  protected readonly toolCount = computed(() => this.connected().filter((c) => this.isTool(c.id)).length);
  protected readonly openTool = computed(() => TOOLS.find((t) => t.id === this.open()) ?? null);

  protected choicesFor(p: ConnectorId): Array<{ id: string; name: string }> | undefined {
    return this.isTool(p) ? this.choices()[p] : undefined;
  }

  protected isTool(p: ConnectorId): p is Tool {
    return p === 'jira' || p === 'linear' || p === 'asana';
  }

  /** Zoom and Google need the server's app credentials; the project tools only need yours. */
  protected canConnect(p: ConnectorId): boolean {
    const v = this.v();
    if (p === 'google') return !!v?.google.available;
    if (p === 'zoom') return !!v?.zoom?.available;
    return true;
  }

  /** From the menu (or "Reconnect"): Zoom and Google go to their sign-in page, project tools ask for a key. */
  protected add(p: ConnectorId): void {
    this.menu.set(false);
    if (p === 'webhook') {
      this.draft = {};
      this.open.set('webhook');
      return;
    }
    if (p === 'google' || p === 'zoom') {
      location.href = `/api/integrations/${p}/start`;
      return;
    }
    this.startConnect(p);
  }

  protected onDocClick(e: MouseEvent): void {
    if (this.menu() && !(this.host.nativeElement as HTMLElement).querySelector('.add-wrap')?.contains(e.target as Node)) this.menu.set(false);
  }

  protected info(p: ConnectorId): IntegrationInfo | undefined {
    return p === 'webhook' ? undefined : this.byProvider().get(p);
  }

  protected async connectWebhook(): Promise<void> {
    const url = (this.draft['url'] ?? '').trim();
    if (!url) return;
    this.busy.set(true);
    try {
      const r = await this.ai.saveFollowThrough({ webhookUrl: url });
      this.webhookUrl.set(r.settings.webhookUrl);
      this.open.set(null);
      this.toast.show('Webhook connected');
    } catch (err) {
      this.toast.error(apiErrorMessage(err, 'That address cannot be used.'));
    } finally {
      this.busy.set(false);
    }
  }

  protected async disconnectWebhook(): Promise<void> {
    this.busy.set(true);
    try {
      const r = await this.ai.saveFollowThrough({ webhookUrl: null });
      this.webhookUrl.set(r.settings.webhookUrl);
      this.toast.show('Disconnected');
    } catch (err) {
      this.toast.error(apiErrorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }

  private async load(): Promise<void> {
    void this.ai.followThrough().then((r) => this.webhookUrl.set(r.settings.webhookUrl), () => {});
    try {
      this.v.set(await firstValueFrom(this.http.get<View>('/api/integrations')));
    } catch {
      this.v.set({ google: { available: false, redirectUri: '', scopes: [] }, integrations: [] });
    }
  }

  private async run(fn: () => Promise<View>, done: string): Promise<boolean> {
    this.busy.set(true);
    try {
      this.v.set(await fn());
      this.toast.show(done);
      return true;
    } catch (err) {
      this.toast.error(apiErrorMessage(err, 'That did not work.'));
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  protected startConnect(t: Tool): void {
    this.draft = {};
    this.open.set(t);
  }

  protected async connect(t: Tool): Promise<void> {
    const ok = await this.run(() => firstValueFrom(this.http.post<View>(`/api/integrations/${t}/connect`, this.draft)), `${t[0]!.toUpperCase()}${t.slice(1)} connected`);
    if (ok) {
      this.draft = {};
      this.open.set(null);
      void this.loadChoices(t);
    }
  }

  protected async loadChoices(t: Tool): Promise<void> {
    if (this.choices()[t]) return;
    try {
      const r = await firstValueFrom(this.http.get<{ choices: Array<{ id: string; name: string; parent?: string }> }>(`/api/integrations/${t}/choices`));
      this.choices.update((c) => ({ ...c, [t]: r.choices }));
    } catch (err) {
      this.toast.error(apiErrorMessage(err, 'Could not load the list.'));
    }
  }

  protected selected(t: Tool, i: IntegrationInfo): string {
    const c = i.config ?? {};
    return (t === 'jira' ? c['projectKey'] : t === 'linear' ? c['teamId'] : c['projectGid']) ?? '';
  }

  /** Before the list loads, show the saved choice so the select isn't empty. */
  protected fallbackChoice(t: Tool, i: IntegrationInfo): Array<{ id: string; name: string }> {
    const id = this.selected(t, i);
    return id ? [{ id, name: id }] : [];
  }

  protected configure(t: Tool, id: string): Promise<boolean> {
    const choice = this.choices()[t]?.find((c) => c.id === id);
    const body = t === 'jira' ? { projectKey: id } : t === 'linear' ? { teamId: id } : { workspaceGid: choice?.parent ?? '', projectGid: id };
    return this.run(() => firstValueFrom(this.http.put<View>(`/api/integrations/${t}/config`, body)), 'Saved');
  }

  protected toggle(p: Provider, enabled: boolean): Promise<boolean> {
    return this.run(() => firstValueFrom(this.http.patch<View>(`/api/integrations/${p}`, { enabled })), enabled ? 'Enabled' : 'Paused');
  }

  protected disconnect(p: Provider): Promise<boolean> {
    return this.run(() => firstValueFrom(this.http.delete<View>(`/api/integrations/${p}`)), 'Disconnected');
  }
}
