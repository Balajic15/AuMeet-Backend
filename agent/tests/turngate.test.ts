import { describe, expect, it } from 'vitest';
import { finishedSentence, TurnGate } from '../src/turngate.js';

function setup(pauseMs = 1800) {
  const timers: Array<{ fn: () => void; ms: number; on: boolean }> = [];
  const gate = new TurnGate({
    pauseMs: () => pauseMs,
    setTimer: (fn, ms) => {
      const t = { fn, ms, on: true };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => void ((t as { on: boolean }).on = false),
  });
  const fire = () => timers.filter((t) => t.on).forEach((t) => ((t.on = false), t.fn()));
  return { gate, fire, timers };
}

describe('waiting for the end of the turn before answering', () => {
  it('answers a finished sentence at once when the person is silent', () => {
    const { gate } = setup();
    let answered = 0;
    gate.utterance('ravi', 'Maaya, can you hear me?');
    gate.request('ravi', () => answered++);
    expect(answered).toBe(1);
  });

  it('holds "Maaya," until the rest of the sentence, then answers once', () => {
    const { gate, fire } = setup();
    let answered = 0;
    gate.speechStart('ravi');
    gate.utterance('ravi', 'Maya,');
    gate.request('ravi', () => answered++);
    expect(answered).toBe(0); // still talking
    gate.speechEnd('ravi');
    expect(answered).toBe(0); // trailing off: waits for the pause
    gate.speechStart('ravi'); // … and continues
    gate.utterance('ravi', 'can you hear me?');
    expect(answered).toBe(0);
    gate.speechEnd('ravi');
    expect(answered).toBe(1);
    fire();
    expect(answered).toBe(1);
  });

  it('answers a trailing-off line after the configured pause if nothing follows', () => {
    const { gate, fire, timers } = setup(1200);
    let answered = 0;
    gate.utterance('asha', 'Maaya so the thing is');
    gate.request('asha', () => answered++);
    expect(answered).toBe(0);
    expect(timers.at(-1)!.ms).toBe(1200);
    fire();
    expect(answered).toBe(1);
  });

  it('knows finished sentences in other scripts', () => {
    expect(finishedSentence('क्या तुम सुन सकती हो?')).toBe(true);
    expect(finishedSentence('ठीक है।')).toBe(true);
    expect(finishedSentence('“Done.”')).toBe(true);
    expect(finishedSentence('Maya,')).toBe(false);
    expect(finishedSentence('so I think')).toBe(false);
  });
});

describe('never waiting forever', () => {
  it('goes ahead after the maximum wait even if voice activity never reports the end', () => {
    const timers: Array<{ fn: () => void; ms: number; on: boolean }> = [];
    const gate = new TurnGate({
      pauseMs: () => 1800,
      maxWaitMs: () => 8000,
      setTimer: (fn, ms) => { const t = { fn, ms, on: true }; timers.push(t); return t; },
      clearTimer: (t) => void ((t as { on: boolean }).on = false),
    });
    let answered = 0;
    gate.speechStart('ravi');
    gate.utterance('ravi', 'Maaya, so');
    gate.request('ravi', () => answered++);
    expect(answered).toBe(0);
    const deadline = timers.find((t) => t.ms === 8000 && t.on)!;
    deadline.fn();
    expect(answered).toBe(1);
  });
});
