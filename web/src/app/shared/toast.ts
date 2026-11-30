import { ChangeDetectionStrategy, Component, Injectable, inject, signal } from '@angular/core';

export interface Toast {
  id: number;
  text: string;
  kind: 'info' | 'error';
}

@Injectable({ providedIn: 'root' })
export class ToastService {
  readonly toasts = signal<Toast[]>([]);
  private nextId = 1;

  show(text: string, kind: Toast['kind'] = 'info', ms = 3000): void {
    const id = this.nextId++;
    this.toasts.update((t) => [...t, { id, text, kind }]);
    setTimeout(() => this.toasts.update((t) => t.filter((x) => x.id !== id)), ms);
  }

  error(text: string): void {
    this.show(text, 'error', 5000);
  }
}

/** Mounted once in the root component. */
@Component({
  selector: 'app-toasts',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="stack" aria-live="polite">
      @for (t of toasts.toasts(); track t.id) {
        <div class="toast" [class.error]="t.kind === 'error'">{{ t.text }}</div>
      }
    </div>
  `,
  styles: `
    .stack {
      position: fixed; left: 50%; bottom: calc(24px + env(safe-area-inset-bottom, 0px)); transform: translateX(-50%);
      z-index: 200; display: flex; flex-direction: column; gap: 8px; align-items: center; pointer-events: none;
    }
    .toast {
      padding: 12px 18px; color: var(--text); font-size: 14.5px; border-radius: 16px;
      background: linear-gradient(155deg, rgba(255, 255, 255, 0.12), rgba(255, 255, 255, 0.04)), rgba(16, 19, 23, 0.72);
      border: 1px solid rgba(255, 255, 255, 0.14); backdrop-filter: blur(24px) saturate(180%); -webkit-backdrop-filter: blur(24px) saturate(180%);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14), 0 18px 48px -12px rgba(0, 0, 0, 0.8); animation: rise 0.55s var(--spring) both;
    }
    .toast.error { border-color: rgba(255, 107, 107, 0.45); color: #ffd0d0; background: linear-gradient(155deg, rgba(255, 107, 107, 0.18), rgba(255, 107, 107, 0.05)), rgba(26, 12, 14, 0.78); }
    @keyframes rise { from { opacity: 0; transform: translateY(14px) scale(0.94); } }
    @media (prefers-reduced-motion: reduce) { .toast { animation: none; } }
  `,
})
export class Toasts {
  protected readonly toasts = inject(ToastService);
}
