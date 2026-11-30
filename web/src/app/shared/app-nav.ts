import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { Router, RouterLink, RouterLinkActive } from '@angular/router';
import { AskBox } from '../pages/dashboard/ask-box';
import { Icon } from './icon';
import { UserMenu } from './user-menu';

/**
 * The app shell's navigation: a slim top bar on wide screens and a bottom tab bar on phones, with
 * "New meeting" (handled by the home page: /?new=instant|later|schedule) and "Ask your meetings" (Ctrl/⌘ K).
 */
@Component({
  selector: 'app-nav',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, RouterLinkActive, Icon, UserMenu, AskBox],
  host: {
    '(document:keydown)': 'onKey($event)',
    '(document:click)': 'onDocClick($event)',
  },
  template: `
    <header class="bar">
      <nav class="inner" aria-label="Main">
        <a routerLink="/" class="brand" aria-label="AuMeet home"><img src="aumeet-logo.png" alt="AuMeet" class="wordmark" /></a>
        <div class="links">
          @for (l of links; track l.path) {
            <a [routerLink]="l.path" routerLinkActive="on" [routerLinkActiveOptions]="{ exact: l.exact }" ariaCurrentWhenActive="page">{{ l.label }}</a>
          }
        </div>
        <span class="grow"></span>
        <button type="button" class="ask" (click)="openAsk()" aria-label="Ask your meetings (Ctrl K)">
          <app-icon name="search" [size]="15" />
          <span class="ask-text">Ask your meetings…</span>
          <kbd>Ctrl K</kbd>
        </button>
        <div class="new-wrap">
          <button type="button" class="btn btn-brand new" (click)="newOpen.set(!newOpen())" aria-haspopup="menu" [attr.aria-expanded]="newOpen()">
            <app-icon name="plus" [size]="16" /> <span>New meeting</span>
          </button>
          @if (newOpen()) {
            <div class="menu new-menu am-pop" role="menu">
              <button type="button" role="menuitem" (click)="create('zoom')"><app-icon name="sparkles" /> Add Maaya to a Zoom meeting</button>
              <button type="button" role="menuitem" (click)="create('instant')"><app-icon name="video" /> Start an instant meeting</button>
              <button type="button" role="menuitem" (click)="create('later')"><app-icon name="link" /> Create a meeting for later</button>
              <button type="button" role="menuitem" (click)="create('schedule')"><app-icon name="calendar" /> Schedule a meeting</button>
            </div>
          }
        </div>
        <app-user-menu />
      </nav>
    </header>

    <!-- Phones: bottom tab bar -->
    <nav class="tabbar" aria-label="Main">
      <a routerLink="/" routerLinkActive="on" [routerLinkActiveOptions]="{ exact: true }" ariaCurrentWhenActive="page"><app-icon name="home" [size]="22" /><span>Home</span></a>
      <a routerLink="/meetings" routerLinkActive="on" ariaCurrentWhenActive="page"><app-icon name="calendar" [size]="22" /><span>Meetings</span></a>
      <button type="button" class="plus" aria-label="New meeting" (click)="create('instant-menu')"><app-icon name="plus" [size]="22" /></button>
      <a routerLink="/memory" routerLinkActive="on" ariaCurrentWhenActive="page"><app-icon name="sparkles" [size]="22" /><span>Memory</span></a>
      <a routerLink="/analytics" routerLinkActive="on" ariaCurrentWhenActive="page"><app-icon name="chart" [size]="22" /><span>Analytics</span></a>
    </nav>

    @if (askOpen()) {
      <div class="overlay" (click)="askOpen.set(false)">
        <div class="palette am-pop" role="dialog" aria-modal="true" aria-label="Ask your meetings" (click)="$event.stopPropagation()">
          <div class="pal-head">
            <span class="section-label">Ask your meetings</span>
            <button type="button" class="esc" (click)="askOpen.set(false)">Esc</button>
          </div>
          <app-ask-box />
        </div>
      </div>
    }
  `,
  styles: `
    :host { display: contents; }
    .bar { position: sticky; top: 0; z-index: 40; height: var(--nav-h); background: rgba(0, 0, 0, 0.85); backdrop-filter: blur(10px); border-bottom: 1px solid #1c1c1c; }
    .inner { height: 100%; padding: 0 var(--page-pad); display: flex; align-items: center; gap: 24px; }
    .brand { display: flex; align-items: center; }
    .wordmark { height: 40px; width: auto; display: block; margin-left: -10px; }
    .links { display: flex; align-self: stretch; gap: 2px; }
    .links a {
      display: flex; align-items: center; padding: 0 12px; border-bottom: 2px solid transparent; color: var(--text-muted);
      font-size: 14.5px; font-weight: 500; text-decoration: none; transition: color 0.15s ease, border-color 0.15s ease;
      &:hover { color: var(--text); }
      &.on { color: var(--text); font-weight: 600; border-bottom-color: var(--brand); }
    }
    .grow { flex: 1; }
    .ask {
      display: flex; align-items: center; gap: 10px; height: 36px; min-width: 240px; padding: 0 8px 0 12px;
      background: var(--surface-sunken); border: 1px solid #262626; border-radius: 6px; color: var(--text-muted);
      font: inherit; font-size: 13.5px; cursor: pointer; transition: border-color 0.15s ease, color 0.15s ease;
      &:hover { border-color: #3a3a3a; color: var(--text); }
    }
    .ask-text { flex: 1; text-align: left; }
    kbd { font: inherit; font-size: 11.5px; padding: 1px 6px; border: 1px solid #333; border-radius: 4px; color: #8a8a8a; }
    .new-wrap { position: relative; }
    .new { width: auto; height: 36px; padding: 0 14px; gap: 8px; font-size: 14px; display: inline-flex; align-items: center; border-radius: 6px; }
    .new-menu { position: absolute; right: 0; top: 44px; min-width: 260px; z-index: 50; }
    .tabbar { display: none; }
    .overlay { position: fixed; inset: 0; z-index: 60; background: rgba(0, 0, 0, 0.6); display: flex; justify-content: center; align-items: flex-start; padding: 12vh 16px 0; }
    .palette { width: 100%; max-width: 680px; max-height: 76vh; overflow: auto; padding: 14px 18px 18px; background: #161616; border: 1px solid #2c2c2c; border-radius: 12px; box-shadow: 0 24px 80px rgba(0, 0, 0, 0.7); }
    .pal-head { display: flex; justify-content: space-between; align-items: center; .section-label { margin: 0; } }
    .esc { height: 26px; padding: 0 8px; background: #222; border: 1px solid #333; border-radius: 4px; color: var(--text-muted); font: inherit; font-size: 12px; cursor: pointer; }
    .palette ::ng-deep .ask { margin-top: 0; padding-top: 10px; border-top: none; }
    .palette ::ng-deep .ask h2 { display: none; }
    @media (max-width: 960px) { .ask { min-width: 0; } .ask-text, kbd { display: none; } }
    @media (max-width: 760px) {
      .links, .new-wrap { display: none; }
      .inner { gap: 12px; }
      .tabbar {
        display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); align-items: center; position: fixed; left: 0; right: 0; bottom: 0; z-index: 40;
        height: var(--tabbar-h); padding: 0 4px env(safe-area-inset-bottom); background: rgba(10, 10, 10, 0.95); backdrop-filter: blur(10px); border-top: 1px solid #1c1c1c;
      }
      .tabbar a, .tabbar button {
        height: 56px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px;
        background: none; border: none; color: #8a8a8a; font: inherit; font-size: 11px; text-decoration: none; cursor: pointer;
        &.on { color: var(--brand); }
      }
      .tabbar .plus { width: 44px; height: 44px; margin: 0 auto; border-radius: 50%; background: var(--brand); color: #04120c; }
    }
  `,
})
export class AppNav {
  private readonly router = inject(Router);
  protected readonly newOpen = signal(false);
  protected readonly askOpen = signal(false);
  protected readonly links = [
    { path: '/', label: 'Home', exact: true },
    { path: '/meetings', label: 'Meetings', exact: false },
    { path: '/memory', label: 'Memory', exact: false },
    { path: '/analytics', label: 'Analytics', exact: false },
  ];

  protected openAsk(): void {
    this.newOpen.set(false);
    this.askOpen.set(true);
    setTimeout(() => (document.querySelector('.palette input') as HTMLInputElement | null)?.focus(), 30);
  }

  protected create(kind: 'zoom' | 'instant' | 'later' | 'schedule' | 'instant-menu'): void {
    this.newOpen.set(false);
    // The home page owns meeting creation (its dialogs); the phone "+" shows the same three choices there.
    void this.router.navigate(['/'], { queryParams: { new: kind === 'instant-menu' ? 'menu' : kind } });
  }

  protected onKey(e: KeyboardEvent): void {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      this.askOpen() ? this.askOpen.set(false) : this.openAsk();
    } else if (e.key === 'Escape') {
      this.askOpen.set(false);
      this.newOpen.set(false);
    }
  }

  protected onDocClick(e: MouseEvent): void {
    if (!(e.target as HTMLElement).closest('.new-wrap')) this.newOpen.set(false);
  }
}
