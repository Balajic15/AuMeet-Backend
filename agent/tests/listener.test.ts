import { describe, expect, it } from 'vitest';
import { stt, type VAD } from '@livekit/agents';
import { ParticipantListener, type ListenerIssue } from '../src/listener.js';

/*
 * The listener must never silently lose speech: a speech-to-text connection that fails mid-sentence is reopened and
 * the recent audio replayed; duplicate finals after a replay are dropped; utterances keep flowing afterwards.
 */

type Ev = { type: stt.SpeechEventType; alternatives?: Array<{ text: string; language?: string; startTime?: number; speakerId?: string | null }> };

/** A scripted speech-to-text stream: yields its events, then ends or throws. */
class FakeStream {
  frames: unknown[] = [];
  closed = false;
  constructor(private readonly script: Array<Ev | Error>, private readonly hold = false) {}
  pushFrame(f: unknown) {
    this.frames.push(f);
  }
  close() {
    this.closed = true;
  }
  async *[Symbol.asyncIterator]() {
    for (const e of this.script) {
      await new Promise((r) => setTimeout(r, 5));
      if (e instanceof Error) throw e;
      yield e;
    }
    // A healthy stream stays open until closed.
    while (this.hold && !this.closed) await new Promise((r) => setTimeout(r, 10));
  }
}

const final = (text: string, startTime: number): Ev => ({ type: stt.SpeechEventType.FINAL_TRANSCRIPT, alternatives: [{ text, startTime, language: 'en' }] });
const eos: Ev = { type: stt.SpeechEventType.END_OF_SPEECH };

function audio(frames: number) {
  let n = 0;
  return () =>
    new ReadableStream({
      async pull(c) {
        // Real time-ish: a frame every few ms, so audio keeps arriving after the first transcript.
        await new Promise((r) => setTimeout(r, 3));
        if (n++ < frames) c.enqueue({ samplesPerChannel: 160, sampleRate: 16000, data: new Int16Array(160) });
        else return new Promise(() => {}); // the track stays open
      },
    }) as never;
}

const vad = { stream: () => ({ pushFrame() {}, close() {}, async *[Symbol.asyncIterator]() {} }) } as unknown as VAD;

describe('participant listener', () => {
  it('reopens speech-to-text after a failure, replays recent audio and keeps the words', async () => {
    const streams: FakeStream[] = [
      new FakeStream([final('Maaya, can you', 0.1), new Error('socket closed')]),
      // The replayed audio produces the same first words again (same start time) plus the rest.
      new FakeStream([final('Maaya, can you', 0.1), final('hear me?', 1.2), eos], true),
    ];
    let i = 0;
    const engine = { stream: () => streams[i++]! } as unknown as stt.STT;
    const heard: string[] = [];
    const issues: ListenerIssue[] = [];
    const l = new ParticipantListener({ identity: 'ravi' } as never, {} as never, engine, vad, {
      onSpeechStart() {}, onSpeechEnd() {},
      onUtterance: (t) => heard.push(t),
      onIssue: (x) => issues.push(x),
    }, audio(30));
    await new Promise((r) => setTimeout(r, 1200));
    l.close();
    expect(issues.map((x) => x.kind)).toEqual(expect.arrayContaining(['stt_failed', 'stt_restarted', 'duplicate_dropped']));
    // Nothing lost, nothing doubled.
    expect(heard.join(' ')).toBe('Maaya, can you hear me?');
    expect(streams[1]!.frames.length).toBeGreaterThan(0); // audio was replayed into the new stream
  });

  it('reports when speech-to-text cannot be restored instead of going quiet', async () => {
    const engine = { stream: () => new FakeStream([new Error('auth failed')]) } as unknown as stt.STT;
    const issues: ListenerIssue[] = [];
    const l = new ParticipantListener({ identity: 'asha' } as never, {} as never, engine, vad, {
      onSpeechStart() {}, onSpeechEnd() {}, onUtterance() {}, onIssue: (x) => issues.push(x),
    }, audio(5));
    // 12 attempts with backoff would take long; the first failures and restarts are what matter here.
    await new Promise((r) => setTimeout(r, 900));
    l.close();
    expect(issues.filter((x) => x.kind === 'stt_failed').length).toBeGreaterThanOrEqual(2);
    expect(issues.some((x) => x.kind === 'stt_restarted')).toBe(true);
  });
});

describe('participant listener – words that never get a final transcript', () => {
  const interim = (text: string): Ev => ({ type: stt.SpeechEventType.INTERIM_TRANSCRIPT, alternatives: [{ text, language: 'en' }] });

  it('keeps interim words when the connection drops before they were finalised, without doubling a late final', async () => {
    const streams: FakeStream[] = [
      new FakeStream([interim('create a jira bug'), new Error('socket closed')]),
      // After the reconnect the service sends the late final for the same words: dropped as a duplicate.
      new FakeStream([final('Create a Jira bug.', 0.1), eos], true),
    ];
    let i = 0;
    const engine = { stream: () => streams[i++]! } as unknown as stt.STT;
    const heard: string[] = [];
    const issues: ListenerIssue[] = [];
    const l = new ParticipantListener({ identity: 'ravi' } as never, {} as never, engine, vad, {
      onSpeechStart() {}, onSpeechEnd() {}, onUtterance: (t) => heard.push(t), onIssue: (x) => issues.push(x),
    }, audio(10));
    await new Promise((r) => setTimeout(r, 900));
    l.close();
    expect(heard).toEqual(['create a jira bug']);
    expect(issues.map((x) => x.kind)).toEqual(expect.arrayContaining(['interim_kept', 'duplicate_dropped']));
  });

  it('keeps interim words when the participant leaves mid-sentence', async () => {
    const engine = { stream: () => new FakeStream([interim('one more thing')], true) } as unknown as stt.STT;
    const heard: string[] = [];
    const l = new ParticipantListener({ identity: 'asha' } as never, {} as never, engine, vad, {
      onSpeechStart() {}, onSpeechEnd() {}, onUtterance: (t) => heard.push(t),
    }, audio(5));
    await new Promise((r) => setTimeout(r, 100));
    l.close();
    expect(heard).toEqual(['one more thing']);
  });
});
