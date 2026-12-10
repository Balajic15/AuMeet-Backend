import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { buildLedger, ledgerForQuestion } from '../src/memory/ledger.js';
import { ensureMemoryIndexes } from '../src/memory/indexes.js';

let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
});
const insights = () => mongoose.connection.db!.collection('meeting_insights');
const T0 = new Date('2026-12-01T10:00:00Z');
const session = (n: number, items: Record<string, unknown>) => ({
  sessionId: `s${n}`, meetingCode: 'm1', title: `Weekly ${n}`, startedAt: new Date(Date.UTC(2026, 0, 1) + n * 86_400_000), insights: items,
});
const filler = (n: number) => session(n, { actionItems: [{ id: 'T1', task: `Routine check ${n}`, owner: 'Ben', status: 'done' }], decisions: [], risks: [] });

describe('ledger across all visible meetings', () => {
  it('keeps open work from meetings older than the newest ones, and only what is still open there', async () => {
    await insights().insertMany([
      session(1, {
        actionItems: [
          { id: 'T1', task: 'Rotate the QK-77 signing certificate', owner: 'Asha', status: 'open', dueDate: '2026-02-01' },
          { id: 'T2', task: 'Old finished task', owner: 'Asha', status: 'done' },
        ],
        decisions: [{ id: 'D1', statement: 'Move billing to Stripe', status: 'proposed' }, { id: 'D2', statement: 'Old settled decision', status: 'agreed' }],
        risks: [{ id: 'R1', kind: 'risk', description: 'Vendor may go bankrupt', status: 'open' }, { id: 'R2', kind: 'risk', description: 'Closed risk', status: 'closed' }],
      }),
      ...[2, 3, 4].map(filler),
      session(9, { actionItems: [{ id: 'T1', task: 'Someone else meeting task', owner: 'Kim', status: 'open' }], decisions: [], risks: [] }),
    ]);
    const l = await buildLedger(['s1', 's2', 's3', 's4'], T0, { maxSessions: 2 });
    expect(l.tasks.map((t) => t.task).sort()).toEqual(['Rotate the QK-77 signing certificate', 'Routine check 3', 'Routine check 4'].sort());
    expect(l.tasks.find((t) => t.task.includes('QK-77'))).toMatchObject({ status: 'open', overdue: true, sessionId: 's1' });
    expect(l.decisions.map((d) => d.statement)).toEqual(['Move billing to Stripe']);
    expect(l.risks.map((r) => r.description)).toEqual(['Vendor may go bankrupt']);
  });

  it('never reads sessions outside the given ones', async () => {
    await insights().insertMany([session(9, { actionItems: [{ id: 'T1', task: 'Secret task', owner: 'Kim', status: 'open' }] }), filler(1)]);
    const l = await buildLedger(['s1'], T0);
    expect(JSON.stringify(l)).not.toContain('Secret task');
    expect(await buildLedger([], T0)).toEqual({ tasks: [], decisions: [], risks: [] });
  });

  it('finds the items a question is about in any visible meeting, however old (text index)', async () => {
    await ensureMemoryIndexes();
    await insights().insertMany([
      session(1, { actionItems: [{ id: 'T1', task: 'Finish the QK-77 rollback', owner: 'Asha', status: 'done' }], decisions: [], risks: [] }),
      session(8, { actionItems: [{ id: 'T1', task: 'QK-77 notes from a meeting you were not in', owner: 'Kim', status: 'done' }] }),
      ...[2, 3, 4].map(filler),
    ]);
    const ids = ['s1', 's2', 's3', 's4'];
    expect(JSON.stringify(await buildLedger(ids, T0, { maxSessions: 2 }))).not.toContain('QK-77');
    const l = await buildLedger(ids, T0, { maxSessions: 2, question: 'did we finish QK-77?' });
    expect(l.tasks.filter((t) => t.task.includes('QK-77')).map((t) => [t.sessionId, t.status])).toEqual([['s1', 'done']]);
  });

  it('puts the lines a question is about first, even beyond the cap', async () => {
    await insights().insertMany([
      session(1, { actionItems: [{ id: 'T1', task: 'Rotate the QK-77 signing certificate', owner: 'Asha', status: 'open' }] }),
      ...Array.from({ length: 30 }, (_, i) => filler(i + 2)),
    ]);
    const l = await buildLedger(Array.from({ length: 31 }, (_, i) => `s${i + 1}`), T0);
    const lines = ledgerForQuestion(l, 'who owns the QK-77 certificate task?', 5);
    expect(lines).toHaveLength(5);
    expect(lines[0]!.text).toContain('QK-77');
    // a question without distinctive words keeps the ledger order
    expect(ledgerForQuestion(l, 'what is pending?', 5).map((e) => e.text)).toEqual(ledgerForQuestion(l, '', 5).map((e) => e.text));
  });
});
