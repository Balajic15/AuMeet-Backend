import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { NavigationEnd, Router, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs';
import { AuthService } from './core/auth.service';
import { AppNav } from './shared/app-nav';
import { MEETING_CODE_RE } from './core/meetings.service';
import { Toasts } from './shared/toast';

/** Pages without the app's navigation: the meeting room itself and the sign-in / account-recovery screens. */
const AUTH_PAGES = /^\/(login|signup|forgot-password|verify-email|reset-password)(\/|\?|$)/;
const isBare = (url: string) => AUTH_PAGES.test(url) || MEETING_CODE_RE.test(url.split(/[?#]/)[0]!.replace(/^\//, ''));

@Component({
  selector: 'app-root',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterOutlet, Toasts, AppNav],
  template: `
    @if (showNav()) { <app-nav /> }
    <router-outlet />
    <app-toasts />
  `,
})
export class App {
  private readonly auth = inject(AuthService);
  private readonly url = signal(typeof location !== 'undefined' ? location.pathname : '/');
  protected readonly showNav = () => !!this.auth.user() && !isBare(this.url());

  constructor() {
    inject(Router)
      .events.pipe(filter((e): e is NavigationEnd => e instanceof NavigationEnd))
      .subscribe((e) => this.url.set(e.urlAfterRedirects));
  }
}
