import { describe, expect, it, vi } from 'vitest';
import { TranscriptSink } from '../src/transcript.js';

describe('transcript storage', () => {
  it('retries a failed write instead of losing the line, and never stores it twice', async () => {
    vi.useFakeTimers();
    const writes: unknown[] = [];
    let fail = 2;
    const col = {
      createIndex: async () => 'ok',
      updateOne: async (filter: unknown, update: unknown, opts: unknown) => {
        if (fail-- > 0) throw new Error('not primary');
        writes.push({ filter, update, opts });
      },
    };
    const sink = new TranscriptSink({ collection: () => col } as never);
    sink.write('abc', 's1', { id: 7, speakerId: 'p', speakerName: 'Ravi', userId: null, isAgent: false, channel: 'voice', text: 'Hello', language: 'en', at: 1 } as never);
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ filter: { sessionId: 's1', seq: 7 }, opts: { upsert: true } });
    expect(sink.stats.retried).toBe(1);
  });
});
