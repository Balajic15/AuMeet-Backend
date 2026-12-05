import { describe, expect, it } from 'vitest';
import { VoiceMeter } from '../src/voicemetrics.js';
import { applyBudget, type Behaviour } from '../src/behaviour.js';

function clock() {
  let t = 0;
  return { now: () => t, at: (ms: number) => void (t = ms) };
}

describe('voice feel', () => {
  it('measures speech end → AI voice, split into deciding and speaking', () => {
    const c = clock();
    const m = new VoiceMeter(c.now);
    c.at(1000); m.humanSpeechStart('ravi');
    c.at(3000); m.humanSpeechEnd('ravi');
    c.at(3600); m.replyRequested('answer', 'ravi');
    c.at(4800); m.agentSpeaking();
    c.at(7000); m.agentStopped();
    const s = m.summary();
    expect(s).toMatchObject({ replies: 1, p50Ms: 1800, decideP50Ms: 600, speakP50Ms: 1200, agentSpeakingMs: 2200, interrupted: 0, talkedOver: 0 });
  });

  it('measures speech-to-text: end of speech → its final transcript (0 when the transcript came first)', () => {
    const c = clock();
    const m = new VoiceMeter(c.now);
    c.at(1000); m.humanSpeechStart('ravi');
    c.at(3000); m.humanSpeechEnd('ravi');
    c.at(3350); m.transcribed('ravi');
    c.at(3400); m.replyRequested('answer', 'ravi');
    c.at(4400); m.agentSpeaking();
    m.agentStopped();
    c.at(5000); m.humanSpeechStart('asha');
    c.at(5900); m.transcribed('asha'); // the transcript came before voice activity ended
    c.at(6000); m.humanSpeechEnd('asha');
    c.at(6100); m.replyRequested('answer', 'asha');
    c.at(7000); m.agentSpeaking();
    const s = m.summary();
    expect(s.samples.map((x) => x.sttMs)).toEqual([350, 0]);
    expect(s.sttP50Ms).toBe(350);
  });

  it('reports p50, p95 and p99 of the response time, not an average', () => {
    const c = clock();
    const m = new VoiceMeter(c.now);
    // 100 replies: 1 s … 100 ms steps up to 10.9 s.
    for (let i = 0; i < 100; i++) {
      const t = i * 100_000;
      c.at(t); m.humanSpeechEnd('ravi');
      c.at(t + 10); m.replyRequested('answer', 'ravi');
      c.at(t + 1000 + i * 100); m.agentSpeaking();
      m.agentStopped();
    }
    const s = m.summary();
    expect(s).toMatchObject({ replies: 100, p50Ms: 6000, p95Ms: 10_500, p99Ms: 10_900, maxMs: 10_900 });
  });

  it('counts gaps in the voice during playback', () => {
    const m = new VoiceMeter(() => 0);
    m.playoutGap({ kind: 'late', ms: 120 });
    m.playoutGap({ kind: 'late', ms: 60 });
    m.playoutGap({ kind: 'starved', ms: 0 });
    m.playoutGap({ kind: 'refused', ms: 400 });
    expect(m.summary().playout).toEqual({ late: 2, lateMs: 180, starved: 1, refused: 1, refusedMs: 400 });
    expect(m.takeDirty()).toBe(true);
  });

  it('counts interruptions (and how far in), talking over someone, and replies never heard', () => {
    const c = clock();
    const m = new VoiceMeter(c.now);
    c.at(0); m.humanSpeechEnd('a');
    c.at(500); m.replyRequested('answer', 'a');
    c.at(1500); m.agentSpeaking();
    c.at(2500); m.humanSpeechStart('b'); // cuts in 1 s into the reply
    m.agentStopped();
    // The AI starts while b is still talking.
    c.at(3000); m.replyRequested('proactive');
    c.at(3200); m.agentSpeaking();
    m.agentStopped();
    m.humanSpeechEnd('b');
    // Requested, then cancelled before any audio.
    c.at(5000); m.replyRequested('answer', 'b');
    m.replyCancelled();
    const s = m.summary();
    expect(s).toMatchObject({ interrupted: 1, interruptedAfterP50Ms: 1000, talkedOver: 1, abandoned: 1, replies: 1 });
    expect(m.takeDirty()).toBe(true);
    expect(m.takeDirty()).toBe(false);
  });

  it('times from the end of the current utterance when the transcript beats voice activity', () => {
    const c = clock();
    const m = new VoiceMeter(c.now);
    c.at(0); m.humanSpeechStart('a');
    c.at(2000); m.humanSpeechEnd('a'); // earlier sentence
    c.at(10_000); m.humanSpeechStart('a');
    c.at(12_000); m.replyRequested('answer', 'a'); // final transcript arrived first
    c.at(12_400); m.humanSpeechEnd('a'); // voice activity confirms the end
    c.at(13_400); m.agentSpeaking();
    expect(m.summary()).toMatchObject({ replies: 1, p50Ms: 1000, decideP50Ms: 0, speakP50Ms: 1000 });
  });

  it('does not time a reply against speech from long ago', () => {
    const c = clock();
    const m = new VoiceMeter(c.now);
    c.at(0); m.humanSpeechEnd('a');
    c.at(120_000); m.replyRequested('answer', 'a');
    m.agentSpeaking();
    expect(m.summary().replies).toBe(0);
  });
});

describe('monthly AI budget', () => {
  const b = { talkativeness: 0.6, copilot: { enabled: true, minRelevance: 0.6, maxSuggestions: 4 }, screen: { enabled: true }, memory: { enabled: true } } as unknown as Behaviour;
  const month = new Date().toISOString().slice(0, 7);

  it('over budget with "essential only": extras pause, notes and answers stay', () => {
    const r = applyBudget(b, { aiBudget: { onExceed: 'essential_only' }, aiBudgetState: { month, over: true } });
    expect(r.limited).toBe(true);
    expect(r.behaviour).toMatchObject({ talkativeness: 0, copilot: { enabled: false }, screen: { enabled: false }, memory: { enabled: false } });
  });

  it('alert-only budgets, last month\'s overrun and no budget change nothing', () => {
    expect(applyBudget(b, { aiBudget: { onExceed: 'alert' }, aiBudgetState: { month, over: true } }).limited).toBe(false);
    expect(applyBudget(b, { aiBudget: { onExceed: 'essential_only' }, aiBudgetState: { month: '2000-01', over: true } }).limited).toBe(false);
    expect(applyBudget(b, null).behaviour).toBe(b);
  });
});

describe('per-step timing and slow replies', () => {
  it('splits the speaking time into model and voice, and reports replies over the limit', () => {
    const c = clock();
    const slow: number[] = [];
    const m = new VoiceMeter({ now: c.now, slowMs: () => 2000, onSlow: (s) => slow.push(s.totalMs) });
    c.at(0); m.humanSpeechEnd('a');
    c.at(500); m.replyRequested('answer', 'a');
    m.stage('llm', 700);
    m.stage('llm', 9999); // only the first counts
    m.stage('tts', 150);
    c.at(1500); m.agentSpeaking();
    m.agentStopped();
    c.at(3000); m.humanSpeechEnd('a');
    c.at(3100); m.replyRequested('answer', 'a');
    c.at(6000); m.agentSpeaking();
    expect(m.summary()).toMatchObject({ replies: 2, llmP50Ms: 700, ttsP50Ms: 150, slow: 1 });
    expect(slow).toEqual([3000]);
    expect(m.summary().samples[0]).toMatchObject({ llmMs: 700, ttsMs: 150 });
  });
});

describe('pipeline diagnostics', () => {
  it('counts what happened to lines and replies, and attaches late voice timing to the last reply', () => {
    const c = clock();
    const m = new VoiceMeter({ now: c.now });
    m.note('utterance');
    m.note('utterance');
    m.note('not_addressed');
    c.at(0); m.humanSpeechEnd('a');
    c.at(100); m.replyRequested('answer', 'a');
    c.at(900); m.agentSpeaking();
    m.stage('tts', 240); // arrives after the audio started
    const s = m.summary();
    expect(s.pipeline).toEqual({ utterance: 2, not_addressed: 1 });
    expect(s.samples[0]!.ttsMs).toBe(240);
    expect(s.ttsP50Ms).toBe(240);
  });
});
