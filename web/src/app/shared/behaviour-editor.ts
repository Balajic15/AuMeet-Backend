import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { talkLabel, type Behaviour, type MemorySettings, type WatchKey } from '../core/ai.service';

const WATCH: Array<{ key: WatchKey; label: string }> = [
  { key: 'decisions', label: 'Unconfirmed decisions' },
  { key: 'owners', label: 'Tasks without an owner' },
  { key: 'disputes', label: 'Debates going in circles' },
  { key: 'goal', label: 'Drifting from the goal' },
  { key: 'time', label: 'Time and agenda' },
  { key: 'followUps', label: 'Open items from last meeting' },
  { key: 'contradictions', label: 'Reversing an earlier decision' },
  { key: 'risks', label: 'Conflicts, risky deadlines, blockers' },
];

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
      <h3>Speaking up</h3>
      <div class="field">
        <label for="be-talk">Speaks up on its own: <strong>{{ talk(b.talkativeness) }}</strong></label>
        <input id="be-talk" type="range" min="0" max="1" step="0.05" [value]="b.talkativeness"
               (input)="set({ talkativeness: +$any($event.target).value })" />
      </div>
      <fieldset>
        <legend>It may raise on its own</legend>
        @for (w of watch; track w.key) {
          <label class="check"><input type="checkbox" [checked]="b.watchFor[w.key]" (change)="setWatch(w.key, $any($event.target).checked)" /> {{ w.label }}</label>
        }
      </fieldset>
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
      <h3>Copilot suggestions</h3>
      <p class="hint">Quiet tips on screen during the meeting: questions to ask, things nobody has considered, links to earlier meetings, time advice.</p>
      <label class="check"><input type="checkbox" [checked]="copilot().enabled" (change)="setCopilot({ enabled: $any($event.target).checked })" /> Show copilot suggestions</label>
      @if (copilot().enabled) {
        <div class="field">
          <label for="be-rel">Show: <strong>{{ picky(copilot().minRelevance) }}</strong></label>
          <input id="be-rel" type="range" min="0.3" max="0.9" step="0.05" [value]="copilot().minRelevance"
                 (input)="setCopilot({ minRelevance: +$any($event.target).value })" />
          <span class="scale"><span>More suggestions</span><span>Only essential</span></span>
        </div>
        <label class="inline">At most
          <input class="input num" type="number" min="1" max="8" [value]="copilot().maxSuggestions" (change)="setCopilot({ maxSuggestions: clampInt($event, 1, 8) })" />
          at a time</label>
      }
    </section>

    <section class="sec">
      <h3>Screen understanding</h3>
      <p class="hint">When someone shares their screen and allows it, the AI looks at it to understand what is shown – only when the screen changes meaningfully or someone asks, never every frame.</p>
      <label class="check"><input type="checkbox" [checked]="screen().enabled" (change)="setScreen({ enabled: $any($event.target).checked })" /> Understand shared screens</label>
      @if (screen().enabled) {
        <div class="grid">
          <label>Look at most every <input class="input num" type="number" min="3" max="600" [value]="screen().minIntervalSeconds" (change)="setScreen({ minIntervalSeconds: clampInt($event, 3, 600) })" /> s</label>
          <label>At most <input class="input num" type="number" min="1" max="120" [value]="screen().maxPerTenMinutes" (change)="setScreen({ maxPerTenMinutes: clampInt($event, 1, 120) })" /> looks per 10 min</label>
        </div>
      }
    </section>

    <section class="sec">
      <h3>Camera understanding</h3>
      <p class="hint">Only for participants who allow it in the meeting. The AI looks at their camera when someone asks what they are doing or showing; it describes what is visible, never who someone is or how they feel.</p>
      <label class="check"><input type="checkbox" [checked]="camera().enabled" (change)="setCamera({ enabled: $any($event.target).checked })" /> Allow camera understanding</label>
      @if (camera().enabled) {
        <label class="check"><input type="checkbox" [checked]="camera().continuous" (change)="setCamera({ continuous: $any($event.target).checked })" /> Live visual understanding: also look when the picture changes meaningfully</label>
        <p class="hint">Cost: only changed, settled pictures are analysed – never every frame. Measured: about $0.00014 per look with a Flash-Lite vision model (≈ 1,100 tokens). At the limit below that is at most {{ camera().maxPerTenMinutes * 6 }} looks per hour (≈ {{ '$' + (camera().maxPerTenMinutes * 6 * 0.00014).toFixed(3) }}/hour) for the whole meeting. Everyone sees an indicator while the AI may look.</p>
        @if (camera().continuous) {
          <div class="grid">
            <label>Look at most every <input class="input num" type="number" min="5" max="600" [value]="camera().minIntervalSeconds" (change)="setCamera({ minIntervalSeconds: clampInt($event, 5, 600) })" /> s</label>
            <label>At most <input class="input num" type="number" min="1" max="60" [value]="camera().maxPerTenMinutes" (change)="setCamera({ maxPerTenMinutes: clampInt($event, 1, 60) })" /> looks per 10 min</label>
          </div>
        }
      }
    </section>

    <section class="sec">
      <h3>Voice speed</h3>
      <p class="hint">Every spoken reply is timed from the moment someone stops talking to the AI's voice starting, step by step. See it in a meeting's analytics.</p>
      <div class="grid">
        <label>A reply is slow after <input class="input num" type="number" min="0.3" max="60" step="0.1" [value]="voiceSpeed().slowReplyMs / 1000"
               (change)="setVoice({ slowReplyMs: Math.round(clampNum($event, 0.3, 60) * 1000) })" /> s</label>
      </div>
      <label class="check"><input type="checkbox" [checked]="voiceSpeed().alertSlow" (change)="setVoice({ alertSlow: $any($event.target).checked })" /> Email me (once per meeting) when a reply is slow, with where the time went</label>
    </section>

    <section class="sec">
      <h3>Organisational memory</h3>
      <p class="hint">Connects decisions, commitments, project updates and dependencies across meetings, tracks what changed, and flags conflicts and knowledge that may be outdated. In a meeting, the AI only uses meetings everyone present may see.</p>
      <label class="check"><input type="checkbox" [checked]="memory().enabled" (change)="setMemory({ enabled: $any($event.target).checked })" /> Build and use organisational memory</label>
      @if (memory().enabled) {
        <p class="hint sub">Flag as possibly outdated when not re-confirmed for (days, 0 = never):</p>
        <div class="grid">
          @for (k of memoryKinds; track k.key) {
            <label>{{ k.label }} <input class="input num" type="number" min="0" max="3650" [value]="memory().reviewAfterDays[k.key]" (change)="setReview(k.key, clampInt($event, 0, 3650))" /></label>
          }
        </div>
        <div class="grid">
          <label>Related items the AI keeps in mind during a meeting <input class="input num" type="number" min="0" max="60" [value]="memory().liveItems" (change)="setMemory({ liveItems: clampInt($event, 0, 60) })" /></label>
          <label>Refresh them every <input class="input num" type="number" min="1" max="60" [value]="memory().liveRefreshMinutes" (change)="setMemory({ liveRefreshMinutes: clampInt($event, 1, 60) })" /> min</label>
        </div>
      }
    </section>

    <section class="sec">
      <h3>Learning</h3>
      <label class="check"><input type="checkbox" [checked]="b.learnFromReactions" (change)="set({ learnFromReactions: $any($event.target).checked })" /> Learn from how people react to its remarks and suggestions</label>
    </section>

    <details class="sec">
      <summary>Advanced limits</summary>
      <div class="grid">
        <label>At least <input class="input num" type="number" min="5" max="900" [value]="b.limits.minGapSeconds" (change)="setLimit('minGapSeconds', $event)" /> s between remarks</label>
        <label>At most <input class="input num" type="number" min="0" max="30" [value]="b.limits.maxPerTenMinutes" (change)="setLimit('maxPerTenMinutes', $event)" /> remarks per 10 min</label>
        <label>A pause is <input class="input num" type="number" min="400" max="8000" step="100" [value]="b.limits.pauseMs" (change)="setLimit('pauseMs', $event)" /> ms of silence</label>
        <label>Quiet for the first <input class="input num" type="number" min="0" max="600" [value]="b.limits.warmupSeconds" (change)="setLimit('warmupSeconds', $event)" /> s</label>
        <label>Don't repeat an issue for <input class="input num" type="number" min="1" max="240" [value]="b.limits.repeatTopicMinutes" (change)="setLimit('repeatTopicMinutes', $event)" /> min</label>
        <label>Re-assess at most every <input class="input num" type="number" min="3" max="300" [value]="b.limits.minCheckSeconds" (change)="setLimit('minCheckSeconds', $event)" /> s</label>
      </div>
    </details>
  `,
  styles: `
    :host { display: block; }
    .sec { padding: 4px 0 18px; margin-bottom: 18px; border-bottom: 1px solid rgba(255, 255, 255, 0.05); }
    .sec:last-child { border-bottom: none; margin-bottom: 0; }
    h3 { margin: 0 0 10px; font-size: 15px; font-weight: 600; }
    .hint { margin: -4px 0 12px; color: var(--text-muted); font-size: 13.5px; line-height: 1.5; }
    .field { margin-bottom: 14px; display: flex; flex-direction: column; gap: 6px; }
    .field label, legend { font-weight: 500; font-size: 14px; }
    .opt { color: var(--text-muted); font-weight: 400; }
    .row { display: flex; gap: 12px; flex-wrap: wrap; .field { flex: 1; min-width: 140px; } .grow { flex: 2; } }
    select.input, .input { height: 40px; font-size: 14.5px; }
    .input.area { height: auto; padding: 10px 12px; line-height: 1.5; resize: vertical; }
    input[type='range'] { width: 100%; accent-color: var(--accent, #3df2b1); }
    .scale { display: flex; justify-content: space-between; color: var(--text-muted); font-size: 12px; }
    fieldset { border: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 6px 14px; }
    legend { margin-bottom: 8px; }
    .check { display: flex; align-items: center; gap: 8px; font-size: 14px; margin-bottom: 8px; }
    .inline { display: flex; align-items: center; gap: 8px; font-size: 14px; }
    details summary { cursor: pointer; font-weight: 600; font-size: 15px; margin-bottom: 10px; }
    .grid { display: grid; gap: 8px; font-size: 14px; label { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; } }
    .num { width: 84px; height: 34px; }
  `,
})
export class BehaviourEditor {
  readonly value = input.required<Behaviour>();
  readonly changed = output<Behaviour>();

  protected readonly watch = WATCH;
  protected talk = talkLabel;

  protected set(patch: Partial<Behaviour>): void {
    this.changed.emit({ ...this.value(), ...patch });
  }

  /** Older profiles may not have copilot settings yet. */
  protected copilot(): Behaviour['copilot'] {
    return this.value().copilot ?? { enabled: true, minRelevance: 0.6, maxSuggestions: 4 };
  }

  protected screen(): Behaviour['screen'] {
    return this.value().screen ?? { enabled: true, minIntervalSeconds: 20, maxPerTenMinutes: 12, changeThreshold: 0.08, maxSide: 1280 };
  }

  protected readonly memoryKinds: Array<{ key: keyof MemorySettings['reviewAfterDays']; label: string }> = [
    { key: 'decision', label: 'Decisions' },
    { key: 'commitment', label: 'Commitments' },
    { key: 'update', label: 'Project updates' },
    { key: 'dependency', label: 'Dependencies' },
    { key: 'issue', label: 'Issues' },
  ];

  protected readonly Math = Math;

  protected voiceSpeed(): { slowReplyMs: number; alertSlow: boolean } {
    return this.value().voice ?? { slowReplyMs: 2500, alertSlow: true };
  }

  protected setVoice(patch: Partial<{ slowReplyMs: number; alertSlow: boolean }>): void {
    this.set({ voice: { ...this.voiceSpeed(), ...patch } });
  }

  protected clampNum(e: Event, min: number, max: number): number {
    const v = Number((e.target as HTMLInputElement).value);
    return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : min;
  }

  /** Older profiles may not have memory settings yet. */
  protected memory(): MemorySettings {
    return (
      this.value().memory ?? {
        enabled: true, reviewAfterDays: { decision: 180, commitment: 30, update: 30, dependency: 21, issue: 45 }, candidateThreads: 150, liveItems: 20, liveRefreshMinutes: 5,
      }
    );
  }

  protected setMemory(patch: Partial<MemorySettings>): void {
    this.set({ memory: { ...this.memory(), ...patch } });
  }

  protected setReview(key: keyof MemorySettings['reviewAfterDays'], days: number): void {
    this.setMemory({ reviewAfterDays: { ...this.memory().reviewAfterDays, [key]: days } });
  }

  protected camera(): NonNullable<Behaviour['camera']> {
    return this.value().camera ?? { enabled: true, continuous: false, minIntervalSeconds: 30, maxPerTenMinutes: 10, changeThreshold: 0.12, maxSide: 960 };
  }

  protected setCamera(patch: Partial<NonNullable<Behaviour['camera']>>): void {
    this.set({ camera: { ...this.camera(), ...patch } });
  }

  protected setScreen(patch: Partial<Behaviour['screen']>): void {
    this.set({ screen: { ...this.screen(), ...patch } });
  }

  protected setCopilot(patch: Partial<Behaviour['copilot']>): void {
    this.set({ copilot: { ...this.copilot(), ...patch } });
  }

  protected picky(v: number): string {
    return v >= 0.8 ? 'only essential suggestions' : v >= 0.6 ? 'important suggestions' : 'anything that may help';
  }

  protected clampInt(e: Event, min: number, max: number): number {
    const n = Math.round(Number((e.target as HTMLInputElement).value));
    return Math.min(max, Math.max(min, Number.isFinite(n) ? n : min));
  }

  protected setWatch(key: WatchKey, on: boolean): void {
    this.set({ watchFor: { ...this.value().watchFor, [key]: on } });
  }

  protected setLimit(key: keyof Behaviour['limits'], e: Event): void {
    const n = Math.round(Number((e.target as HTMLInputElement).value));
    if (Number.isFinite(n)) this.set({ limits: { ...this.value().limits, [key]: n } });
  }

  protected splitWords(text: string): string[] {
    return [...new Set(text.split(',').map((w) => w.trim()).filter((w) => w.length >= 2))].slice(0, 30);
  }
}
