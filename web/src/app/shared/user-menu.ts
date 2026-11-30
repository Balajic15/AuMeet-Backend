import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AuthService } from '../core/auth.service';
import { Icon } from './icon';

export function initials(name: string | undefined | null): string {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts[parts.length - 1]![0] : '')).toUpperCase() || '?';
}

/** Avatar button in the top bar with name, email and sign-out. */
@Component({
  selector: 'app-user-menu',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, RouterLink],
  host: { '(document:click)': 'onDocClick($event)', '(document:keydown.escape)': 'open.set(false)' },
  template: `
    @if (auth.user(); as u) {
      <button type="button" class="avatar" (click)="open.set(!open())" [attr.aria-expanded]="open()"
              aria-haspopup="menu" [attr.aria-label]="'Account: ' + u.name">
        @if (u.avatarUrl) {
          <img [src]="u.avatarUrl" alt="" referrerpolicy="no-referrer" />
        } @else {
          {{ initials() }}
        }
      </button>
      @if (open()) {
        <div class="menu" role="menu">
          <div class="who">
            <div class="name">{{ u.name }}</div>
            <div class="email">{{ u.email }}</div>
          </div>
          <a role="menuitem" class="item" routerLink="/account" (click)="open.set(false)">
            <app-icon name="settings" [size]="18" /> Account settings
          </a>
          <button type="button" role="menuitem" class="item" (click)="auth.logout()">
            <app-icon name="logout" [size]="18" /> Sign out
          </button>
        </div>
      }
    }
  `,
  styles: `
    :host { position: relative; display: inline-flex; }
    .avatar {
      width: 38px; height: 38px; border-radius: 50%; border: none; padding: 0; overflow: hidden; cursor: pointer;
      background: linear-gradient(160deg, #7df8cc, var(--brand) 60%, #1fc890); color: var(--brand-ink); font-weight: 600; font-size: 14px;
      box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.08), 0 0 0 3px rgba(61, 242, 177, 0.25); transition: box-shadow 0.3s ease, transform 0.5s var(--spring);
      &:hover { box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.16), 0 0 0 4px rgba(61, 242, 177, 0.35), 0 0 20px -2px rgba(61, 242, 177, 0.5); }
      &:active { transform: scale(0.93); transition-duration: 0.08s; }
      img { width: 100%; height: 100%; object-fit: cover; display: block; }
    }
    .menu { position: absolute; right: 0; left: auto; top: calc(100% + 10px); z-index: 50; min-width: 250px; animation: am-pop 0.42s var(--spring) both; }
    .who { padding: 10px 12px 12px; margin-bottom: 4px; border-bottom: 1px solid var(--border); }
    .name { font-weight: 600; }
    .email { color: var(--text-muted); font-size: 14px; margin-top: 2px; word-break: break-all; }
    .item {
      display: flex; align-items: center; gap: 10px; width: 100%; padding: 10px 12px; border-radius: 9px;
      background: none; border: none; text-align: left; cursor: pointer; font-size: 15px; color: var(--text);
      &:hover { text-decoration: none; }
      &:hover { background: rgba(255, 255, 255, 0.07); }
    }
  `,
})
export class UserMenu {
  protected readonly auth = inject(AuthService);
  private readonly host = inject(ElementRef<HTMLElement>);
  protected readonly open = signal(false);
  protected readonly initials = computed(() => initials(this.auth.user()?.name));

  protected onDocClick(e: MouseEvent): void {
    if (this.open() && !(this.host.nativeElement as HTMLElement).contains(e.target as Node)) this.open.set(false);
  }
}
