/**
 * A damped spring (semi-implicit Euler, fixed sub-steps so large frame gaps stay stable).
 * Used for anything that follows the pointer, so motion has weight and settles naturally
 * instead of tracking it rigidly or easing on a fixed curve.
 */
export class Spring {
  velocity = 0;

  constructor(
    public value: number,
    public stiffness = 170,
    public damping = 26,
    public target = value,
  ) {}

  step(dt: number): number {
    const sub = Math.max(1, Math.ceil(dt / (1 / 120)));
    const h = dt / sub;
    for (let i = 0; i < sub; i++) {
      const force = -this.stiffness * (this.value - this.target) - this.damping * this.velocity;
      this.velocity += force * h;
      this.value += this.velocity * h;
    }
    return this.value;
  }

  get settled(): boolean {
    return Math.abs(this.value - this.target) < 1e-4 && Math.abs(this.velocity) < 1e-4;
  }

  snap(v: number): void {
    this.value = this.target = v;
    this.velocity = 0;
  }
}
