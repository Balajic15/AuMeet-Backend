import { describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { stt, type VAD } from '@livekit/agents';
import { ParticipantListener } from '../src/listener.js';
import { recoverSpool, TranscriptSink } from '../src/transcript.js';
import { purgeSpool, SpoolWriter, spoolName } from '../src/spool.js';
import { InsightsStore } from '../src/intel/store.js';
import { draftHash as agentHash } from '../src/jira/draftHash.js';
import { draftHash as serverHash } from '../../server/src/services/draftHash.js';

/*
 * The end of a meeting, and an agent process that dies:
 *  - the last sentence before the meeting ended is transcribed (the listener lets speech-to-text finish);
 *  - lines the database did not take survive the process dying (spool on disk) and are uploaded by the next process;
 *  - "transcript complete" is only claimed when every line is in the database.
 */

const final = (text: string, startTime: number) => ({ type: stt.SpeechEventType.FINAL_TRANSCRIPT, alternatives: [{ text, startTime, language: 'en' }] });

/** A speech-to-text stream that only produces its final words once the input ends (like a real service flushing). */
class FlushingStream {
  closed = false;
  private ended = false;
  pushFrame() {}
  endInput() {
    this.ended = true;
  }
  close() {
    this.closed = true;
  }
  async *[Symbol.asyncIterator]() {
    while (!this.ended && !this.closed) await new Promise((r) => setTimeout(r, 5));
    if (this.closed) return;
    await new Promise((r) => setTimeout(r, 200)); // the service needs a moment
    yield final('and that is the deadline, Friday', 1.0);
  }
}
const vad = { stream: () => ({ pushFrame() {}, close() {}, async *[Symbol.asyncIterator]() {} }) } as unknown as VAD;
const audio = () =>
  (() =>
    new ReadableStream({
      async pull(c) {
        await new Promise((r) => setTimeout(r, 3));
        c.enqueue({ samplesPerChannel: 160, sampleRate: 16000, data: new Int16Array(160) });
      },
    })) as never;

function listen(): { l: ParticipantListener; heard: string[] } {
  const heard: string[] = [];
  const l = new ParticipantListener({ identity: 'ravi' } as never, {} as never, { stream: () => new FlushingStream() } as unknown as stt.STT, vad, {
    onSpeechStart() {}, onSpeechEnd() {},
    onUtterance: (t) => heard.push(t),
  }, audio());
  return { l, heard };
}

describe('meeting end', () => {
  it('finish() keeps the last sentence that close() alone would cut off', async () => {
    const cut = listen();
    await new Promise((r) => setTimeout(r, 50));
    cut.l.close();
    await new Promise((r) => setTimeout(r, 300));
    expect(cut.heard).toEqual([]);

    const kept = listen();
    await new Promise((r) => setTimeout(r, 50));
    await kept.l.finish(2000);
    expect(kept.heard).toEqual(['and that is the deadline, Friday']);
  });

  it('finish() gives up after its timeout when the service never answers', async () => {
    const heard: string[] = [];
    const silent = { pushFrame() {}, endInput() {}, close() {}, async *[Symbol.asyncIterator]() { await new Promise(() => {}); } };
    const l = new ParticipantListener({ identity: 'x' } as never, {} as never, { stream: () => silent } as unknown as stt.STT, vad, {
      onSpeechStart() {}, onSpeechEnd() {}, onUtterance: (t) => heard.push(t),
    }, audio());
    const t = Date.now();
    await l.finish(300);
    expect(Date.now() - t).toBeLessThan(1500);
  });
});

/** A tiny in-memory stand-in for the parts of MongoDB used here. */
function fakeDb(opts: { failWrites?: () => boolean } = {}) {
  const data = new Map<string, Array<Record<string, unknown>>>();
  const updates: Array<{ col: string; filter: Record<string, unknown>; update: Record<string, Record<string, unknown>> }> = [];
  const db = {
    collection: (name: string) => ({
      createIndex: async () => 'ok',
      updateOne: async (filter: Record<string, unknown>, update: Record<string, Record<string, unknown>>) => {
        if (opts.failWrites?.()) throw new Error('database unreachable');
        updates.push({ col: name, filter, update });
        const rows = data.get(name) ?? [];
        data.set(name, rows);
        const hit = rows.find((r) => Object.entries(filter).every(([k, v]) => r[k] === v));
        if (!hit) rows.push({ ...filter, ...(update['$setOnInsert'] ?? {}), ...(update['$set'] ?? {}) });
        else Object.assign(hit, update['$set'] ?? {});
      },
    }),
  };
  return { db: db as never, data, updates };
}
const line = (seq: number, text: string) => ({ id: seq, speakerId: 'user:a', speakerName: 'Asha', userId: null, isAgent: false, channel: 'voice', text, language: 'en', at: Date.now() }) as never;

describe('transcript lines survive the agent process dying', () => {
  const files = (root: string) => readdirSync(root, { recursive: true }).map(String).filter((f) => f.endsWith('.jsonl'));

  it("lines the database did not take go to this process's own spool folder; once it is gone they are uploaded once", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spool-'));
    const sink = new TranscriptSink(fakeDb({ failWrites: () => true }).db, { spoolDir: dir });
    sink.write('abc-defg-hij', 'sess-1', line(1, 'We ship on Friday'));
    sink.write('abc-defg-hij', 'sess-1', line(2, 'Asha owns the release notes'));
    await new Promise((r) => setTimeout(r, 20));
    expect(await sink.drain()).toBe(2); // still not in the database ...
    expect(sink.stats.failed).toBe(0); // ... but not lost
    expect(files(dir)).toHaveLength(1);
    expect(files(dir)[0]).toMatch(/abc-defg-hij__sess-1\.jsonl$/);
    // While the process lives (fresh heartbeat), nobody else touches its folder.
    const up = fakeDb();
    expect(await recoverSpool(up.db, dir, { staleMs: 60_000 })).toEqual({ files: 0, lines: 0, skipped: 0 });
    // The process dies; later the worker (or another agent) recovers.
    const r = await recoverSpool(up.db, dir, { staleMs: 0 });
    expect(r).toEqual({ files: 1, lines: 2, skipped: 0 });
    expect(up.data.get('transcripts')!.map((d) => d['text'])).toEqual(['We ship on Friday', 'Asha owns the release notes']);
    const requeue = up.updates.find((u) => u.col === 'meeting_insights')!;
    expect(requeue.filter).toEqual({ sessionId: 'sess-1' });
    expect(Object.keys(requeue.update['$unset']!)).toEqual(expect.arrayContaining(['memoryIndexedAt', 'knowledgeAt']));
    expect(readdirSync(dir)).toEqual([]);
    expect(await recoverSpool(up.db, dir, { staleMs: 0 })).toEqual({ files: 0, lines: 0, skipped: 0 });
  });

  it('two recoverers at once (another agent and the worker): each folder is claimed by one of them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spool-'));
    const sink = new TranscriptSink(fakeDb({ failWrites: () => true }).db, { spoolDir: dir });
    for (let i = 1; i <= 5; i++) sink.write('abc-defg-hij', 's', line(i, `line ${i}`));
    await new Promise((r) => setTimeout(r, 20));
    await sink.drain();
    const a = fakeDb();
    const b = fakeDb();
    const [ra, rb] = await Promise.all([recoverSpool(a.db, dir, { staleMs: 0 }), recoverSpool(b.db, dir, { staleMs: 0 })]);
    expect(ra.lines + rb.lines).toBe(5);
    expect([ra.files, rb.files].sort()).toEqual([0, 1]);
  });

  it('a line cut off by the crash is skipped and counted, the rest is uploaded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spool-'));
    const w = new SpoolWriter(dir, 'dead-proc');
    w.append({ meetingCode: 'abc-defg-hij', sessionId: 's', seq: 1, text: 'complete', at: new Date().toISOString() });
    appendFileSync(join(dir, 'dead-proc', spoolName('abc-defg-hij', 's')), '{"meetingCode":"abc-defg-hij","seq":2,"te');
    const up = fakeDb();
    expect(await recoverSpool(up.db, dir, { staleMs: 0 })).toEqual({ files: 1, lines: 1, skipped: 1 });
  });

  it('spool files are owner-only, and deleting an account purges its meetings from every process folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spool-'));
    const w1 = new SpoolWriter(dir, 'p1');
    const w2 = new SpoolWriter(dir, 'p2');
    w1.append({ meetingCode: 'gone-mtng-abc', sessionId: 's1', seq: 1, text: 'x', at: '' });
    w2.append({ meetingCode: 'gone-mtng-abc', sessionId: 's2', seq: 1, text: 'y', at: '' });
    w2.append({ meetingCode: 'keep-mtng-abc', sessionId: 's3', seq: 1, text: 'z', at: '' });
    if (process.platform !== 'win32') expect(statSync(join(dir, 'p1', spoolName('gone-mtng-abc', 's1'))).mode & 0o077).toBe(0);
    expect(purgeSpool(dir, ['gone-mtng-abc'])).toBe(2);
    expect(files(dir).map((f) => f.split(sep).join('/'))).toEqual(['p2/keep-mtng-abc__s3.jsonl']);
    w1.close();
    w2.close();
  });

  it('once the database is back, the retry stores the lines and removes the spool folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spool-'));
    let fail = true;
    const sink = new TranscriptSink(fakeDb({ failWrites: () => fail }).db, { spoolDir: dir });
    sink.write('abc-defg-hij', 's', line(1, 'hello'));
    await new Promise((r) => setTimeout(r, 20));
    expect(files(dir)).toHaveLength(1);
    fail = false;
    expect(await sink.drain()).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('agent and server use the same spool code', () => {
    expect(readFileSync(new URL('../src/spool.ts', import.meta.url), 'utf8')).toBe(readFileSync(new URL('../../server/src/memory/spool.ts', import.meta.url), 'utf8'));
  });

  it('"transcript complete" is only claimed when every line is in the database', async () => {
    const f = fakeDb();
    const store = new InsightsStore(f.db, 'abc-defg-hij', 's', 'Weekly');
    await store.complete({ lines: 12, waiting: 2, lost: 0 });
    expect(f.updates.at(-1)!.update['$set']!['transcriptCompleteAt']).toBeUndefined();
    expect(f.updates.at(-1)!.update['$min']!['endedAt']).toBeInstanceOf(Date);
    await store.complete({ lines: 12, waiting: 0, lost: 0 });
    expect(f.updates.at(-1)!.update['$set']!['transcriptCompleteAt']).toBeInstanceOf(Date);
  });
});

describe('Jira preview fingerprint', () => {
  it('the agent and the server compute the same fingerprint, and it ignores progress but not content', () => {
    const d = {
      mode: 'create', type: 'bug', status: 'ready', updatedAt: new Date(), missing: ['x'],
      fields: { summary: 'Login fails', links: [{ url: 'https://x.test/a' }] },
      evidence: { decision: 'collected', attachments: [{ id: 'b', kind: 'screenshot', name: 'b.png', status: 'ready' }, { id: 'a', kind: 'file', name: 'a.log', status: 'uploaded' }] },
    };
    expect(agentHash(d)).toBe(serverHash(d));
    expect(agentHash({ ...d, status: 'creating', missing: [], evidence: { ...d.evidence, attachments: [...d.evidence.attachments].reverse() } })).toBe(agentHash(d));
    expect(agentHash({ ...d, fields: { ...d.fields, summary: 'Login deletes data' } })).not.toBe(agentHash(d));
    const e = { mode: 'edit', target: { key: 'SHOP-1' }, changes: { summary: 'New', resolved: { a: 1 } }, linkOps: [{ op: 'add', url: 'u', done: false }], attachmentOps: [] };
    expect(agentHash({ ...e, linkOps: [{ op: 'add', url: 'u', done: true }], changes: { summary: 'New', resolved: { a: 2 } } })).toBe(agentHash(e));
    expect(agentHash({ ...e, target: { key: 'SHOP-2' } })).not.toBe(agentHash(e));
  });
});
