import { ChangeDetectionStrategy, Component, ElementRef, Injector, afterNextRender, inject, signal, viewChild } from '@angular/core';
import { FormControl, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { AuthShell } from './auth-shell';
import { apiErrorMessage } from '../core/auth.service';
import { GateService } from '../core/gate.service';
import { safeReturnUrl } from '../core/return-url';

/**
 * The invitation gate: AuMeet's front door. The key goes to the server once and is never stored in the page, the
 * browser or the address bar. What comes back is a short-lived httpOnly cookie that only opens the sign-in pages.
 */
@Component({
  selector: 'app-gate',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AuthShell, ReactiveFormsModule],
  template: `
    <app-auth-shell heading="AuMeet is invitation-only">
      <p class="lead">Enter the invitation key you received to continue to sign in or create an account.</p>

      @if (error()) {
        <div class="alert" role="alert">{{ error() }}</div>
      }

      <form (submit)="$event.preventDefault(); submit()" novalidate autocomplete="off">
        <div class="field">
          <label for="invite">Invitation key</label>
          <div class="password-wrap">
            <input
              #keyInput
              id="invite"
              class="input key"
              [type]="show() ? 'text' : 'password'"
              autocomplete="off"
              autocapitalize="characters"
              spellcheck="false"
              placeholder="AUM-XXXX-XXXX-…"
              maxlength="100"
              [formControl]="key"
              [class.invalid]="key.touched && key.invalid"
            />
            <button type="button" class="reveal" (click)="show.set(!show())" [attr.aria-label]="show() ? 'Hide key' : 'Show key'">
              {{ show() ? 'Hide' : 'Show' }}
            </button>
          </div>
          @if (key.touched && key.invalid) {
            <span class="field-error">Enter your invitation key</span>
          }
        </div>
        <button class="btn btn-primary submit" type="submit" [disabled]="busy()">
          @if (busy()) { <span class="spinner"></span> }
          {{ busy() ? 'Checking…' : 'Continue' }}
        </button>
      </form>

      <p class="footer">Don't have a key? Ask the person who invited you to AuMeet.</p>
    </app-auth-shell>
  `,
  styleUrl: './auth-forms.scss',
  styles: `
    .lead { margin: 0 0 24px; color: var(--muted, #9a9a9a); line-height: 1.5; }
    .key { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.04em; }
  `,
})
export class Gate {
  private readonly gate = inject(GateService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly injector = inject(Injector);

  private readonly returnUrl = this.nextPage(this.route.snapshot.queryParamMap.get('returnUrl'));
  protected readonly key = new FormControl('', { nonNullable: true, validators: [Validators.required, Validators.maxLength(100)] });
  protected readonly busy = signal(false);
  protected readonly show = signal(false);
  protected readonly error = signal<string | null>(null);
  private readonly keyInput = viewChild<ElementRef<HTMLInputElement>>('keyInput');

  constructor() {
    afterNextRender(() => this.keyInput()?.nativeElement.focus());
    // Already through (e.g. came back with the browser's back button): straight on.
    void this.gate
      .refresh()
      .then((s) => {
        if (!s.required || s.granted) void this.router.navigateByUrl(this.returnUrl);
        else if (s.retryAfterSeconds) this.error.set(`Too many attempts. Please try again in ${Math.max(1, Math.ceil(s.retryAfterSeconds / 60))} minutes.`);
      })
      .catch((err: unknown) => this.error.set(apiErrorMessage(err)));
  }

  protected async submit(): Promise<void> {
    this.key.markAsTouched();
    if (this.key.invalid || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      await this.gate.validate(this.key.value.trim());
      this.key.reset(); // nothing of the key stays in the page
      await this.router.navigateByUrl(this.returnUrl);
    } catch (err) {
      this.key.reset();
      this.error.set(apiErrorMessage(err, 'That invitation key is not valid.'));
      afterNextRender(() => this.keyInput()?.nativeElement.focus(), { injector: this.injector });
    } finally {
      this.busy.set(false);
    }
  }

  /** Back to where they were going: only same-site paths, and never the gate itself. Default: sign in. */
  private nextPage(v: string | null): string {
    const url = safeReturnUrl(v);
    return url === '/' || url.startsWith('/gate') ? '/login' : url;
  }
}
