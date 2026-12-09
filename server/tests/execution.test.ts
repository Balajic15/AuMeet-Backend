import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { syncIssueStatus } from '../src/memory/execution.js';
import { visibleThreads } from '../src/memory/knowledge.js';
import { buildLedger } from '../src/memory/ledger.js';

let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
const db = () => mongoose.connection.db!;
const host = new mongoose.Types.ObjectId();
const scope = { meetingCodes: ['ops'], sessionIds: ['s1'] };
const T0 = new Date('2026-10-19T10:00:00Z');

beforeEach(async () => {
  await db().dropDatabase();
  await mongoose.connection.syncIndexes();
  await db().collection('meetings').insertOne({ code: 'ops', title: 'Ops weekly', host, participants: [] });
  await db().collection('meeting_insights').insertOne({
    sessionId: 's1', meetingCode: 'ops', title: 'Ops weekly', startedAt: new Date('2026-10-05T08:00:00Z'), endedAt: new Date('2026-10-05T08:30:00Z'),
    insights: { actionItems: [{ id: 't1', task: 'Fix the login timeout', owner: 'Asha', ownerUserId: null, deadline: null, dueDate: '2026-10-12', status: 'open', external: { provider: 'jira', id: '1', key: 'PAY-142', url: 'https://x/browse/PAY-142' } }] },
  });
  const version = (threadId: string, itemId: string, key: string, title: string, kind = 'commitment', state = 'open') => ({
    threadId, kind, project: '', projectKey: '', title, statement: `${title}.`, state, change: 'new', changeNote: '', owner: 'Asha', ownerUserId: null, people: [], dueDate: '2026-10-12', dependsOn: [],
    source: { sessionId: 's1', meetingCode: 'ops', meetingTitle: 'Ops weekly', date: new Date('2026-10-05T08:00:00Z'), evidence: [], itemId },
    origin: 'meeting', validFrom: new Date('2026-10-05T08:00:00Z'), reviewAfter: null, embedding: [], issue: { provider: 'jira', key, url: `https://x/browse/${key}` },
  });
  await db().collection('knowledge').insertMany([
    version('th1', 't1', 'PAY-142', 'Login timeout fix'),
    version('th2', 'j1', 'PAY-150', 'Export bug', 'issue'),
    version('th3', 'j2', 'PAY-160', 'Old bug', 'issue', 'resolved'),
  ]);
});

/** A Jira stand-in: status per key; records which keys were asked for. */
function jira(statuses: Record<string, { status: string; done: boolean } | Error>) {
  const asked: string[] = [];
  return {
    asked,
    fetchStatus: async (hostId: string, key: string) => {
      expect(hostId).toBe(String(host));
      asked.push(key);
      const s = statuses[key];
      if (!s) throw new Error('not found');
      if (s instanceof Error) throw s;
      return s;
    },
  };
}

describe('execution memory: project tool status', () => {
  it('an issue done in Jira completes the task in the notes (ledger) and the knowledge thread, once', async () => {
    const j = jira({ 'PAY-142': { status: 'Done', done: true }, 'PAY-150': { status: 'In Progress', done: false } });
    expect(await syncIssueStatus(T0, { ...j, limit: 10, recheckHours: 6 })).toEqual({ checked: 2, completed: 1 });
    // never asks about work that is already finished in memory
    expect(j.asked.sort()).toEqual(['PAY-142', 'PAY-150']);

    const ledger = await buildLedger(['s1'], T0);
    expect(ledger.tasks[0]).toMatchObject({ id: 't1', status: 'done', overdue: false });
    const [t] = await visibleThreads(scope, { threadIds: ['th1'] }, T0);
    expect(t!.current).toMatchObject({ state: 'done', change: 'completed', origin: 'tool', issue: { key: 'PAY-142' } });
    expect(t!.current.changeNote).toContain('PAY-142');
    expect(t!.current.changeNote).toContain('Done');
    expect(t!.flags.open).toBe(false);
    const [still] = await visibleThreads(scope, { threadIds: ['th2'] }, T0);
    expect(still!.current.state).toBe('open');

    // a retry or the next sweep: no second version, no new calls inside the recheck window
    const again = jira({ 'PAY-142': { status: 'Done', done: true }, 'PAY-150': { status: 'In Progress', done: false } });
    expect(await syncIssueStatus(new Date(T0.getTime() + 60 * 60_000), { ...again, limit: 10, recheckHours: 6 })).toEqual({ checked: 0, completed: 0 });
    expect(again.asked).toEqual([]);
    expect(await db().collection('knowledge').countDocuments({ threadId: 'th1' })).toBe(2);

    // after the window only the still-open one is asked again
    const later = jira({ 'PAY-150': { status: 'Done', done: true } });
    expect(await syncIssueStatus(new Date(T0.getTime() + 7 * 3600_000), { ...later, limit: 10, recheckHours: 6 })).toEqual({ checked: 1, completed: 1 });
    expect(later.asked).toEqual(['PAY-150']);
    const [bug] = await visibleThreads(scope, { threadIds: ['th2'] }, T0);
    expect(bug!.current.state).toBe('resolved');
  });

  it('a Jira error changes nothing and does not stop the other issues', async () => {
    const j = jira({ 'PAY-142': new Error('Jira is not connected'), 'PAY-150': { status: 'Done', done: true } });
    expect(await syncIssueStatus(T0, { ...j, limit: 10, recheckHours: 6 })).toEqual({ checked: 1, completed: 1 });
    expect((await buildLedger(['s1'], T0)).tasks[0]!.status).toBe('open');
    expect(await db().collection('knowledge').countDocuments({ threadId: 'th1' })).toBe(1);
  });

  it('asks about at most `limit` issues per sweep, least recently checked first', async () => {
    const j = jira({ 'PAY-142': { status: 'To Do', done: false }, 'PAY-150': { status: 'To Do', done: false } });
    await syncIssueStatus(T0, { ...j, limit: 1, recheckHours: 6 });
    await syncIssueStatus(new Date(T0.getTime() + 60_000), { ...j, limit: 1, recheckHours: 6 });
    expect(j.asked).toHaveLength(2);
    expect(new Set(j.asked).size).toBe(2);
  });

  it('the completion reaches only people who may see the meeting it came from', async () => {
    await syncIssueStatus(T0, { ...jira({ 'PAY-142': { status: 'Done', done: true } }), limit: 10, recheckHours: 6 });
    expect(await visibleThreads({ meetingCodes: ['other'], sessionIds: ['s2'] }, {}, T0)).toEqual([]);
  });
});
