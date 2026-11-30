import { Mesh, OrthographicCamera, PlaneGeometry, Scene, ShaderMaterial, Vector2, WebGLRenderer } from 'three';
import { FRAG, VERT } from './liquid-shader';
import { Spring } from './spring';

export interface LiquidOptions {
  /** prefers-reduced-motion: one still frame, redrawn only on resize. */
  still: boolean;
  /** Fine pointer (mouse / pen): the glass lens follows it. Touch screens get the ambient field only. */
  lens: boolean;
}

/**
 * Renders the backdrop shader (lazy-loaded together with three.js).
 *
 * GPU budget: drawn at reduced resolution (the field is soft by nature), 60 fps only while the pointer is
 * moving or a spring is still settling, 24 fps while ambient, and it stops completely after a quiet minute,
 * while the tab is hidden, while paused (the meeting room), and under reduced motion.
 */
export class LiquidEngine {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly material: ShaderMaterial;
  private readonly geometry = new PlaneGeometry(2, 2);

  private readonly mx = new Spring(0.62, 90, 15);
  private readonly my = new Spring(0.7, 90, 15);
  private readonly vx = new Spring(0, 60, 14);
  private readonly vy = new Spring(0, 60, 14);
  private readonly lensAmt = new Spring(0, 70, 16);
  private rawVx = 0;
  private rawVy = 0;
  private lastPointer = { x: 0, y: 0, t: 0 };

  private time = 24; // start mid-flow so the first frame already looks composed
  private raf = 0;
  private lastFrame = 0;
  private lastInput = performance.now();
  private paused = false;
  private disposed = false;
  private readonly off: Array<() => void> = [];

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly opts: LiquidOptions,
    private readonly onLost: () => void,
  ) {
    this.renderer = new WebGLRenderer({
      canvas,
      antialias: false,
      alpha: false,
      depth: false,
      stencil: false,
      powerPreference: 'low-power',
      preserveDrawingBuffer: false,
    });
    this.material = new ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uTime: { value: this.time },
        uRes: { value: new Vector2(1, 1) },
        uMouse: { value: new Vector2(this.mx.value, this.my.value) },
        uVel: { value: new Vector2() },
        uLens: { value: 0 },
        uLensR: { value: 0.15 },
      },
    });
    this.scene.add(new Mesh(this.geometry, this.material));

    this.listen(window, 'resize', () => this.resize());
    this.listen(document, 'visibilitychange', () => (document.hidden ? this.stop() : this.wake()));
    this.listen(canvas, 'webglcontextlost', (e) => {
      e.preventDefault();
      this.dispose();
      this.onLost();
    });
    if (!opts.still) {
      this.listen(window, 'pointermove', (e) => this.onPointer(e as PointerEvent), { passive: true });
      this.listen(document, 'pointerleave', () => (this.lensAmt.target = 0));
      this.listen(window, 'scroll', () => this.wake(), { passive: true });
      this.listen(window, 'keydown', () => this.wake());
    }
    this.resize();
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    paused ? this.stop() : this.wake();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
    this.off.forEach((f) => f());
    this.geometry.dispose();
    this.material.dispose();
    this.renderer.dispose();
  }

  private listen(t: EventTarget, type: string, fn: (e: Event) => void, o?: AddEventListenerOptions): void {
    t.addEventListener(type, fn, o);
    this.off.push(() => t.removeEventListener(type, fn, o));
  }

  private resize(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    // The field is soft, so ~0.6x of CSS pixels is indistinguishable and a fraction of the fill cost.
    const ratio = Math.min(window.devicePixelRatio || 1, 1.5) * (w * h > 2_000_000 ? 0.5 : 0.62);
    this.renderer.setPixelRatio(ratio);
    this.renderer.setSize(w, h, false);
    const size = this.renderer.getDrawingBufferSize(new Vector2());
    (this.material.uniforms['uRes']!.value as Vector2).copy(size);
    this.material.uniforms['uLensR']!.value = Math.min(0.15, 120 / Math.max(h, 1));
    if (this.opts.still || this.paused) this.draw(0);
    else this.wake();
  }

  private onPointer(e: PointerEvent): void {
    const x = e.clientX / window.innerWidth;
    const y = 1 - e.clientY / window.innerHeight;
    const now = performance.now();
    const dt = Math.max((now - this.lastPointer.t) / 1000, 1 / 240);
    if (now - this.lastPointer.t < 100) {
      const aspect = window.innerWidth / window.innerHeight;
      this.rawVx = Math.max(-4, Math.min(4, ((x - this.lastPointer.x) * aspect) / dt));
      this.rawVy = Math.max(-4, Math.min(4, (y - this.lastPointer.y) / dt));
    }
    this.lastPointer = { x, y, t: now };
    this.mx.target = x;
    this.my.target = y;
    if (this.opts.lens && e.pointerType !== 'touch') this.lensAmt.target = 1;
    this.wake();
  }

  private wake(): void {
    this.lastInput = performance.now();
    if (this.raf || this.paused || this.disposed || this.opts.still || document.hidden) return;
    this.lastFrame = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  private stop(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  private readonly frame = (now: number): void => {
    this.raf = 0;
    if (this.paused || this.disposed || document.hidden) return;

    const quiet = now - this.lastInput;
    const springsBusy = !(this.mx.settled && this.my.settled && this.vx.settled && this.vy.settled && this.lensAmt.settled);
    if (quiet > 2500) this.lensAmt.target = 0;
    if (quiet > 60_000 && !springsBusy) return; // sleep until the next pointer / scroll / key

    const interactive = quiet < 2500 || springsBusy;
    const interval = 1000 / (interactive ? 60 : 24);
    const elapsed = now - this.lastFrame;
    if (elapsed >= interval - 2) {
      this.lastFrame = now;
      this.draw(Math.min(elapsed / 1000, 0.1));
    }
    this.raf = requestAnimationFrame(this.frame);
  };

  private draw(dt: number): void {
    this.time += dt;
    const decay = Math.exp(-dt * 5);
    this.rawVx *= decay;
    this.rawVy *= decay;
    this.vx.target = this.rawVx;
    this.vy.target = this.rawVy;
    [this.mx, this.my, this.vx, this.vy, this.lensAmt].forEach((s) => s.step(dt));
    if (Math.abs(this.vx.value) < 1e-4 && Math.abs(this.vx.target) < 1e-4) this.vx.snap(0);
    if (Math.abs(this.vy.value) < 1e-4 && Math.abs(this.vy.target) < 1e-4) this.vy.snap(0);

    const u = this.material.uniforms;
    u['uTime']!.value = this.time;
    (u['uMouse']!.value as Vector2).set(this.mx.value, this.my.value);
    (u['uVel']!.value as Vector2).set(this.vx.value, this.vy.value);
    u['uLens']!.value = Math.max(0, Math.min(1, this.lensAmt.value));
    this.renderer.render(this.scene, this.camera);
  }
}
