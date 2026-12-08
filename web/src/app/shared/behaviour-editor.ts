import { ChangeDetectionStrategy, Component, inject, input, output, signal } from '@angular/core';
import { AiService, type Behaviour } from '../core/ai.service';

/** Edits a full behaviour; the parent decides where it is saved (account or meeting). */
@Component({
  selector: 'app-behaviour-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let b = value();

    <section class="sec">
      <h3>Name</h3>
      <p class="hint">What people call the AI in meetings. It shows as "{{ (b.name || 'Maaya') + ' (AI)' }}" on its tile and answers to this name.</p>
      <div class="row">
        <div class="field">
          <label for="be-name">AI name</label>
          <input id="be-name" class="input" type="text" maxlength="30" [value]="b.name" (input)="set({ name: $any($event.target).value })" />
        </div>
        <div class="field grow">
          <label for="be-wake">Also responds to <span class="opt">(other spellings, comma-separated)</span></label>
          <input id="be-wake" class="input" type="text" [value]="b.wakeWords.join(', ')"
                 (change)="set({ wakeWords: splitWords($any($event.target).value) })" />
        </div>
      </div>
    </section>

    <section class="sec">
      <h3>How it talks</h3>
      <div class="row">
        <div class="field">
          <label for="be-tone">Tone</label>
          <select id="be-tone" class="input" [value]="b.tone" (change)="set({ tone: $any($event.target).value })">
            <option value="formal">Formal</option><option value="neutral">Neutral</option><option value="casual">Casual</option>
          </select>
        </div>
        <div class="field">
          <label for="be-len">Answers</label>
          <select id="be-len" class="input" [value]="b.replyLength" (change)="set({ replyLength: $any($event.target).value })">
            <option value="brief">Brief</option><option value="normal">Normal</option><option value="detailed">Detailed</option>
          </select>
        </div>
      </div>
      <div class="field">
        <label for="be-ins">Instructions <span class="opt">(optional)</span></label>
        <textarea id="be-ins" class="input area" rows="3" maxlength="2000"
                  placeholder="e.g. Mostly speak Hindi. Keep it very short. Don't joke."
                  [value]="b.customInstructions" (input)="set({ customInstructions: $any($event.target).value })"></textarea>
      </div>
    </section>

    <section class="sec">
      <h3>AI provider</h3>
      <p class="hint">Used for {{ b.name || 'Maaya' }}'s decisions, notes and answers in meetings. Her voice always uses Gemini Live. If the chosen provider fails, the others take over.</p>
      <div class="field">
        <label for="be-provider">Provider</label>
        @let chosen = b.provider || 'auto';
        <select id="be-provider" class="input" (change)="set({ provider: $any($event.target).value })">
          <option value="auto" [selected]="chosen === 'auto'">Automatic (recommended)</option>
          @for (p of providers(); track p.id) {
            <option [value]="p.id" [selected]="chosen === p.id">{{ p.label }}</option>
          }
          @if (chosen !== 'auto' && loaded() && !offered(chosen)) {
            <option [value]="chosen" selected>{{ chosen }} (not available – Automatic is used)</option>
          }
        </select>
      </div>
    </section>


  `,
  styles: `
    :host { display: block; }
    .sec { padding: 4px 0 18px; margin-bottom: 18px; border-bottom: 1px solid #222; }
    .sec:last-child { border-bottom: none; margin-bottom: 0; }
    h3 { margin: 0 0 10px; font-size: 15px; font-weight: 600; }
    .hint { margin: -4px 0 12px; color: var(--text-muted); font-size: 13.5px; line-height: 1.5; }
    .field { margin-bottom: 14px; display: flex; flex-direction: column; gap: 6px; }
    .field label { font-weight: 500; font-size: 14px; }
    .opt { color: var(--text-muted); font-weight: 400; }
    .row { display: flex; gap: 12px; flex-wrap: wrap; .field { flex: 1; min-width: 140px; } .grow { flex: 2; } }
    select.input, .input { height: 40px; font-size: 14.5px; }
    .input.area { height: auto; padding: 10px 12px; line-height: 1.5; resize: vertical; }
    input[type='range'] { width: 100%; accent-color: var(--accent, #3df2b1); }
    .scale { display: flex; justify-content: space-between; color: var(--text-muted); font-size: 12px; }
    .check { display: flex; align-items: center; gap: 8px; font-size: 14px; margin-bottom: 8px; }
    .inline { display: flex; align-items: center; gap: 8px; font-size: 14px; }
    .grid { display: grid; gap: 8px; font-size: 14px; label { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; } }
    .num { width: 84px; height: 34px; }
  `,
})
export class BehaviourEditor {
  readonly value = input.required<Behaviour>();
  readonly changed = output<Behaviour>();
  /** The providers the server has keys for. */
  protected readonly providers = signal<Array<{ id: string; label: string }>>([]);
  protected readonly loaded = signal(false);

  constructor() {
    inject(AiService)
      .providers()
      .then(
        (r) => {
          this.providers.set(r.providers);
          this.loaded.set(true);
        },
        // Without the list, only Automatic and the stored choice are shown.
        () => this.loaded.set(true),
      );
  }

  protected offered(id: string): boolean {
    return this.providers().some((p) => p.id === id);
  }

  protected set(patch: Partial<Behaviour>): void {
    this.changed.emit({ ...this.value(), ...patch });
  }

  protected splitWords(text: string): string[] {
    return [...new Set(text.split(',').map((w) => w.trim()).filter((w) => w.length >= 2))].slice(0, 30);
  }
}
