import { InferenceRunner } from '@livekit/agents';
import { afterEach, describe, expect, it } from 'vitest';
import { skipLocalTurnDetector } from '../src/process-budget.js';

describe('skipLocalTurnDetector', () => {
  const original = InferenceRunner.registeredRunners;
  afterEach(() => {
    InferenceRunner.registeredRunners = original;
  });

  it('ignores the local end-of-turn model, so no inference process is needed', () => {
    InferenceRunner.registeredRunners = {};
    skipLocalTurnDetector(false);
    InferenceRunner.registerRunner('lk_eot_audio', 'file:///eot.js');
    expect(Object.keys(InferenceRunner.registeredRunners)).toEqual([]);
  });

  it('keeps any other runner', () => {
    InferenceRunner.registeredRunners = {};
    skipLocalTurnDetector(false);
    InferenceRunner.registerRunner('other_model', 'file:///other.js');
    expect(InferenceRunner.registeredRunners).toEqual({ other_model: 'file:///other.js' });
  });

  it('drops an end-of-turn runner that was registered before it ran', () => {
    InferenceRunner.registeredRunners = { lk_eot_audio: 'file:///eot.js' };
    skipLocalTurnDetector(false);
    expect(Object.keys(InferenceRunner.registeredRunners)).toEqual([]);
  });

  it('changes nothing when the local turn detector is wanted', () => {
    InferenceRunner.registeredRunners = {};
    skipLocalTurnDetector(true);
    InferenceRunner.registerRunner('lk_eot_audio', 'file:///eot.js');
    expect(InferenceRunner.registeredRunners).toEqual({ lk_eot_audio: 'file:///eot.js' });
  });
});
