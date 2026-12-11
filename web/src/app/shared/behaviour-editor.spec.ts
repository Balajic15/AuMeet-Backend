import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AiService, behaviourDiff, talkLabel, type Behaviour } from '../core/ai.service';
import { BehaviourEditor } from './behaviour-editor';

const base: Behaviour = {
  name: 'Maaya', wakeWords: ['Maya'], talkativeness: 0.5, tone: 'neutral', replyLength: 'brief',
  watchFor: { decisions: true, owners: true, disputes: true, goal: true, time: true, followUps: true, contradictions: true, risks: true },
  customInstructions: '', learnFromReactions: true, copilot: { enabled: true, minRelevance: 0.6, maxSuggestions: 4 },
  screen: { enabled: true, minIntervalSeconds: 20, maxPerTenMinutes: 12, changeThreshold: 0.08, maxSide: 1280 },
  voice: { slowReplyMs: 2500, alertSlow: true, replyTimeoutMs: 15000, maxTurnWaitMs: 8000 },
  memory: { enabled: true, reviewAfterDays: { decision: 180, commitment: 30, update: 30, dependency: 21, issue: 45 }, candidateThreads: 150, liveItems: 20, liveRefreshMinutes: 5 },
  limits: { minGapSeconds: 60, maxPerTenMinutes: 4, pauseMs: 1800, warmupSeconds: 20, repeatTopicMinutes: 15, minCheckSeconds: 8 },
  engine: { analysisBatchLines: 4, analysisIdleSeconds: 12, analysisMinIntervalSeconds: 15, contextLines: 30 },
};

/** The providers the server has keys for (GET /api/ai/providers). */
const providers = vi.fn(async () => ({ providers: [{ id: 'gemini', label: 'Gemini' }, { id: 'groq', label: 'Groq' }], liveVoice: 'gemini' }));
beforeEach(() => {
  providers.mockClear();
  TestBed.configureTestingModule({ imports: [BehaviourEditor], providers: [{ provide: AiService, useValue: { providers } }] });
});

describe('AI behaviour editing', () => {
  it('saves only what differs from the layer below', () => {
    expect(behaviourDiff(base, base)).toEqual({});
    const changed: Behaviour = { ...base, tone: 'casual', watchFor: { ...base.watchFor, time: false }, limits: { ...base.limits, minGapSeconds: 120 }, engine: { ...base.engine, contextLines: 99 } };
    expect(behaviourDiff(changed, base)).toEqual({ tone: 'casual', watchFor: { time: false }, limits: { minGapSeconds: 120 } });
    expect(behaviourDiff({ ...base, wakeWords: ['Au Meet', 'Oh Meet'] }, base)).toEqual({ wakeWords: ['Au Meet', 'Oh Meet'] });
  });

  it('describes talkativeness in words', () => {
    expect([0, 0.2, 0.5, 0.8, 1].map(talkLabel)).toEqual(['Only when asked', 'Rarely', 'When it helps', 'Often', 'Very active']);
  });

  it('emits the full updated behaviour when a control changes', async () => {
    const f = TestBed.createComponent(BehaviourEditor);
    f.componentRef.setInput('value', base);
    const out: Behaviour[] = [];
    f.componentInstance.changed.subscribe((b) => out.push(b));
    await f.whenStable();
    f.detectChanges();
    const el = f.nativeElement as HTMLElement;

    const tone = el.querySelector<HTMLSelectElement>('#be-tone')!;
    tone.value = 'formal';
    tone.dispatchEvent(new Event('change'));
    const time = [...el.querySelectorAll<HTMLLabelElement>('.check')].find((l) => l.textContent?.includes('Time and agenda'))!.querySelector('input')!;
    time.checked = false;
    time.dispatchEvent(new Event('change'));
    const wake = el.querySelector<HTMLInputElement>('#be-wake')!;
    wake.value = 'Au Meet, Oh Meet, Au Meet, x';
    wake.dispatchEvent(new Event('change'));

    expect(out[0]!.tone).toBe('formal');
    expect(out[1]!.watchFor.time).toBe(false);
    expect(out[2]!.wakeWords).toEqual(['Au Meet', 'Oh Meet']);
    expect(el.textContent).toContain('When it helps');
  });
});

/** The "AI provider" dropdown: the providers the server has keys for, Automatic first. */
describe('BehaviourEditor – AI provider', () => {
  async function render(provider: string | undefined) {
    const fixture = TestBed.createComponent(BehaviourEditor);
    fixture.componentRef.setInput('value', { ...base, provider });
    const emitted: Behaviour[] = [];
    fixture.componentInstance.changed.subscribe((b) => emitted.push(b));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const select = (fixture.nativeElement as HTMLElement).querySelector('#be-provider') as HTMLSelectElement;
    return { fixture, select, emitted };
  }
  const options = (s: HTMLSelectElement) => Array.from(s.options).map((o) => o.textContent!.trim());

  it('lists Automatic and the configured providers, with the stored one selected', async () => {
    const { select } = await render('groq');
    expect(options(select)).toEqual(['Automatic (recommended)', 'Gemini', 'Groq']);
    expect(select.value).toBe('groq');
  });

  it('no choice shows Automatic', async () => {
    const { select } = await render(undefined);
    expect(select.value).toBe('auto');
  });

  it('choosing a provider emits it', async () => {
    const { select, emitted } = await render('groq');
    select.value = 'gemini';
    select.dispatchEvent(new Event('change'));
    expect(emitted.at(-1)?.provider).toBe('gemini');
  });

  it('a stored provider that is no longer available is shown as such', async () => {
    const { select } = await render('cerebras');
    expect(options(select)).toContain('cerebras (not available – Automatic is used)');
    expect(select.value).toBe('cerebras');
  });

  it('explains what the choice covers', async () => {
    const { fixture } = await render(undefined);
    expect((fixture.nativeElement as HTMLElement).textContent).toContain(
      "Used for Maaya's decisions, notes and answers in meetings. Her voice always uses Gemini Live. If the chosen provider fails, the others take over.",
    );
  });
});
