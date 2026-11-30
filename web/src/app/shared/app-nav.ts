import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterNextRender, inject, signal, viewChild } from '@angular/core';
import { NavigationEnd, Router, RouterLink, RouterLinkActive } from '@angular/router';
import { filter } from 'rxjs';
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
      <nav class="inner glass float" aria-label="Main">
        <a routerLink="/" class="brand" aria-label="AuMeet home"><img src="aumeet-logo.png" alt="AuMeet" class="wordmark" /></a>
        <div class="links" #linkBox>
          <span class="ind" aria-hidden="true"></span>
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
    <nav class="tabbar glass float" aria-label="Main">
      <a routerLink="/" routerLinkActive="on" [routerLinkActiveOptions]="{ exact: true }" ariaCurrentWhenActive="page"><app-icon name="home" [size]="22" /><span>Home</span></a>
      <a routerLink="/meetings" routerLinkActive="on" ariaCurrentWhenActive="page"><app-icon name="calendar" [size]="22" /><span>Meetings</span></a>
      <button type="button" class="plus" aria-label="New meeting" (click)="create('instant-menu')"><app-icon name="plus" [size]="22" /></button>
      <a routerLink="/memory" routerLinkActive="on" ariaCurrentWhenActive="page"><app-icon name="sparkles" [size]="22" /><span>Memory</span></a>
      <a routerLink="/analytics" routerLinkActive="on" ariaCurrentWhenActive="page"><app-icon name="chart" [size]="22" /><span>Analytics</span></a>
    </nav>

    @if (askOpen()) {
      <div class="overlay" (click)="askOpen.set(false)">
        <div class="palette glass thick am-pop" role="dialog" aria-modal="true" aria-label="Ask your meetings" (click)="$event.stopPropagation()">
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
    /* A floating glass bar: inset from the edges, content scrolls underneath it. */
    .bar { position: sticky; top: 0; z-index: 40; height: calc(var(--nav-h) + 12px); padding: 10px var(--page-pad) 0; pointer-events: none; }
    .inner {
      height: var(--nav-h); padding: 0 10px 0 14px; display: flex; align-items: center; gap: 20px; pointer-events: auto;
      border-radius: 20px; view-transition-name: app-nav;
    }
    .brand { display: flex; align-items: center; }
    .wordmark { height: 38px; width: auto; display: block; margin-left: -8px; }
    .links { position: relative; display: flex; align-items: center; gap: 2px; height: 38px; padding: 3px; border-radius: 13px; background: rgba(255, 255, 255, 0.03); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.05); }
    /* Active-page pill: slides between links on a spring, measured in placeIndicator(). */
    .ind {
      position: absolute; top: 3px; bottom: 3px; left: 0; width: var(--ind-w, 0); transform: translateX(var(--ind-x, 0)); opacity: var(--ind-o, 0);
      border-radius: 10px; pointer-events: none;
      background: linear-gradient(180deg, rgba(255, 255, 255, 0.14), rgba(255, 255, 255, 0.05));
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), inset 0 -1px 0 rgba(61, 242, 177, 0.35), 0 4px 16px -4px rgba(0, 0, 0, 0.6), 0 6px 18px -8px rgba(61, 242, 177, 0.35);
      transition: transform 0.6s var(--spring), width 0.6s var(--spring), opacity 0.3s ease;
    }
    .links a {
      position: relative; display: flex; align-items: center; height: 100%; padding: 0 14px; border-radius: 10px; color: var(--text-muted);
      font-size: 14px; font-weight: 500; text-decoration: none; transition: color 0.2s ease;
      &:hover { color: var(--text); text-decoration: none; }
      &.on { color: var(--text); font-weight: 600; }
    }
    .grow { flex: 1; }
    .ask {
      display: flex; align-items: center; gap: 10px; height: 38px; min-width: 250px; padding: 0 6px 0 12px;
      background: rgba(255, 255, 255, 0.04); border: 1px solid rgba(255, 255, 255, 0.08); border-radius: 12px; color: var(--text-muted);
      font: inherit; font-size: 13.5px; cursor: pointer; transition: border-color 0.2s ease, color 0.2s ease, background-color 0.2s ease, box-shadow 0.3s ease;
      &:hover { border-color: rgba(61, 242, 177, 0.3); color: var(--text); background: rgba(255, 255, 255, 0.06); box-shadow: 0 0 24px -8px rgba(61, 242, 177, 0.4); }
    }
    .ask-text { flex: 1; text-align: left; }
    kbd { font: inherit; font-size: 11px; padding: 2px 7px; border: 1px solid rgba(255, 255, 255, 0.12); border-radius: 7px; color: #9aa3a0; background: rgba(255, 255, 255, 0.04); }
    .new-wrap { position: relative; }
    .new { width: auto; height: 38px; padding: 0 16px; gap: 8px; font-size: 14px; display: inline-flex; align-items: center; border-radius: 12px; }
    .new-menu { position: absolute; right: 0; top: 48px; min-width: 260px; z-index: 50; }
    .tabbar { display: none; }
    .overlay {
      position: fixed; inset: 0; z-index: 60; display: flex; justify-content: center; align-items: flex-start; padding: 12vh 16px 0;
      background: rgba(2, 3, 4, 0.5); backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); animation: fade 0.25s ease both;
    }
    @keyframes fade { from { opacity: 0; } }
    .palette { width: 100%; max-width: 680px; max-height: 76vh; overflow: auto; padding: 14px 18px 18px; border-radius: 22px; }
    .pal-head { display: flex; justify-content: space-between; align-items: center; .section-label { margin: 0; } }
    .esc { height: 26px; padding: 0 9px; background: rgba(255, 255, 255, 0.06); border: 1px solid rgba(255, 255, 255, 0.1); border-radius: 8px; color: var(--text-muted); font: inherit; font-size: 12px; cursor: pointer; }
    .palette ::ng-deep .ask { margin-top: 0; padding-top: 10px; border-top: none; }
    .palette ::ng-deep .ask h2 { display: none; }
    @media (max-width: 960px) { .ask { min-width: 0; } .ask-text, kbd { display: none; } }
    @media (max-width: 760px) {
      .links, .new-wrap { display: none; }
      .inner { gap: 12px; }
      .bar { padding: 8px 12px 0; height: calc(var(--nav-h) + 8px); }
      .inner { padding: 0 8px 0 10px; border-radius: 18px; }
      /* Floating glass tab bar, lifted off the bottom edge. */
      .tabbar {
        display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); align-items: center; position: fixed; left: 10px; right: 10px; z-index: 40;
        bottom: calc(8px + env(safe-area-inset-bottom)); height: 60px; padding: 0 4px; border-radius: 22px;
      }
      .tabbar a, .tabbar button {
        height: 52px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px; border-radius: 16px;
        background: none; border: none; color: #8a938f; font: inherit; font-size: 11px; text-decoration: none; cursor: pointer;
        transition: color 0.2s ease, background-color 0.2s ease, transform 0.5s var(--spring);
        &:active { transform: scale(0.9); transition-duration: 0.08s; }
        &.on { color: var(--brand); background: rgba(61, 242, 177, 0.08); }
      }
      .tabbar .plus {
        width: 46px; height: 46px; margin: 0 auto; border-radius: 16px; color: #04120c;
        background: linear-gradient(180deg, #6bf7c6, var(--brand) 55%, #22d99a);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.55), 0 8px 24px -6px rgba(61, 242, 177, 0.6);
      }
    }
  `,
})
export class AppNav {
  private readonly router = inject(Router);
  private readonly linksEl = viewChild<ElementRef<HTMLElement>>('linkBox');
  protected readonly newOpen = signal(false);
  protected readonly askOpen = signal(false);
  protected readonly links = [
    { path: '/', label: 'Home', exact: true },
    { path: '/meetings', label: 'Meetings', exact: false },
    { path: '/memory', label: 'Memory', exact: false },
    { path: '/analytics', label: 'Analytics', exact: false },
  ];

  constructor() {
    // The active-page pill slides between links on a spring; positions are measured, not hard-coded.
    const destroyRef = inject(DestroyRef);
    afterNextRender(() => {
      const place = () => requestAnimationFrame(() => this.placeIndicator());
      const sub = this.router.events.pipe(filter((e) => e instanceof NavigationEnd)).subscribe(place);
      window.addEventListener('resize', place, { passive: true });
      void document.fonts?.ready.then(place);
      place();
      destroyRef.onDestroy(() => {
        sub.unsubscribe();
        window.removeEventListener('resize', place);
      });
    });
  }

  private placeIndicator(): void {
    const box = this.linksEl()?.nativeElement;
    if (!box) return;
    const on = box.querySelector<HTMLElement>('a.on');
    box.style.setProperty('--ind-o', on ? '1' : '0');
    if (!on) return;
    box.style.setProperty('--ind-x', `${on.offsetLeft}px`);
    box.style.setProperty('--ind-w', `${on.offsetWidth}px`);
  }

  protected openAsk(): void {
    this.newOpen.set(false);
    this.askOpen.set(true);
    setTimeout(() => (document.querySelector('.palette input') as HTMLInputElement | null)?.focus(), 30);
  }

  protected create(kind: 'instant' | 'later' | 'schedule' | 'instant-menu'): void {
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
