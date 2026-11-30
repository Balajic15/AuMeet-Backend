import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterNextRender, effect, inject, input, signal, viewChild } from '@angular/core';
import type { LiquidEngine } from './liquid-engine';

/**
 * The fixed layer behind every page: a static CSS aurora (always there – the fallback and the first paint),
 * with the WebGL shader fading in over it once three.js has loaded in the background.
 *
 * It also feeds the glass surfaces: the pointer position relative to the hovered `.glass` element goes into
 * `--mx` / `--my`, which the specular highlight in styles.scss follows.
 */
@Component({
  selector: 'app-liquid-backdrop',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { 'aria-hidden': 'true', '[class.live]': 'live()', '[class.paused]': 'paused()' },
  template: `<canvas #canvas></canvas>`,
  styles: `
    :host {
      position: fixed; inset: 0; z-index: -1; pointer-events: none; contain: strict;
      background:
        radial-gradient(60% 50% at 82% 4%, rgba(61, 242, 177, 0.16), transparent 70%),
        radial-gradient(50% 45% at 18% 0%, rgba(15, 120, 163, 0.20), transparent 72%),
        radial-gradient(40% 40% at 100% 60%, rgba(84, 66, 230, 0.10), transparent 70%),
        radial-gradient(120% 80% at 50% 120%, #020304, transparent),
        #030405;
    }
    canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; opacity: 0; transition: opacity 1.4s var(--ease-out); }
    :host(.live) canvas { opacity: 1; }
    :host(.paused) canvas { opacity: 0; transition-duration: 0.3s; }
  `,
})
export class LiquidBackdrop {
  /** Stop rendering (the meeting room: the GPU belongs to video there). */
  readonly paused = input(false);
  protected readonly live = signal(false);

  private readonly canvas = viewChild.required<ElementRef<HTMLCanvasElement>>('canvas');
  private engine: LiquidEngine | null = null;

  constructor() {
    const destroy = inject(DestroyRef);
    effect(() => this.engine?.setPaused(this.paused()));

    afterNextRender(() => {
      const stopSpecular = trackSpecular();
      destroy.onDestroy(() => {
        stopSpecular();
        this.engine?.dispose();
      });
      if (!canRunShader()) return;
      const boot = () => void this.boot(destroy);
      'requestIdleCallback' in window ? requestIdleCallback(boot, { timeout: 2500 }) : setTimeout(boot, 600);
    });
  }

  private async boot(destroy: DestroyRef): Promise<void> {
    try {
      const { LiquidEngine } = await import('./liquid-engine');
      if (destroy.destroyed) return;
      const mq = (q: string) => window.matchMedia(q).matches;
      this.engine = new LiquidEngine(
        this.canvas().nativeElement,
        { still: mq('(prefers-reduced-motion: reduce)'), lens: mq('(pointer: fine)') },
        () => this.live.set(false),
      );
      this.engine.setPaused(this.paused());
      this.live.set(true);
    } catch {
      this.live.set(false); // the CSS aurora stays
    }
  }
}

/** WebGL2 present and the device is not asking us to save power or data. */
function canRunShader(): boolean {
  const nav = navigator as Navigator & { deviceMemory?: number; connection?: { saveData?: boolean } };
  if (nav.connection?.saveData) return false;
  if ((nav.deviceMemory ?? 8) < 4 || (nav.hardwareConcurrency ?? 8) <= 2) return false;
  if (window.matchMedia('(prefers-reduced-transparency: reduce)').matches) return false;
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return !!gl;
  } catch {
    return false;
  }
}

/** Pointer → `--mx` / `--my` on the glass surface under it (rAF-batched, outside change detection). */
function trackSpecular(): () => void {
  if (!window.matchMedia('(hover: hover)').matches) return () => {};
  let frame = 0;
  let last: PointerEvent | null = null;
  const apply = () => {
    frame = 0;
    const e = last;
    const el = (e?.target as Element | null)?.closest?.('.glass, .btn, .ctl') as HTMLElement | null;
    if (!e || !el) return;
    const r = el.getBoundingClientRect();
    el.style.setProperty('--mx', `${e.clientX - r.left}px`);
    el.style.setProperty('--my', `${e.clientY - r.top}px`);
  };
  const move = (e: PointerEvent) => {
    last = e;
    if (!frame) frame = requestAnimationFrame(apply);
  };
  window.addEventListener('pointermove', move, { passive: true });
  return () => {
    window.removeEventListener('pointermove', move);
    if (frame) cancelAnimationFrame(frame);
  };
}
