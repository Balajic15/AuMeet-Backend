import { describe, expect, it } from 'vitest';
import { OrgMemory, type OrgThread } from '../src/orgmemory.js';

const thread = (over: Partial<OrgThread>): OrgThread => ({
  threadId: 't', kind: 'decision', project: 'Shop', title: 'Database', state: 'agreed', statement: 'Use Postgres', owner: null, dueDate: null,
  date: '2026-03-02', meetingTitle: 'Architecture', flags: { conflict: false, changed: false, stale: false, overdue: false, open: false }, earlier: [], ...over,
});

function setup(threads: OrgThread[], people = { userIds: ['u1'], guests: false }) {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  let changes = 0;
  let topic = 'database';
  const org = new OrgMemory({
    internal: async (path, body) => {
      calls.push({ path, body: body as Record<string, unknown> });
      return { status: 200, body: { threads } };
    },
    meetingCode: 'abc', sessionId: 's1', people: () => people, topic: () => topic, onChange: () => changes++,
  });
  return { org, calls, changes: () => changes, setTopic: (t: string) => (topic = t) };
}

describe('organisational memory in a live meeting', () => {
  it('asks the server with who is present, and only again when people or the subject change', async () => {
    const s = setup([thread({})], { userIds: ['u2', 'u1', 'u1'], guests: true });
    await s.org.refresh();
    await s.org.refresh();
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]!.body).toMatchObject({ meetingCode: 'abc', sessionId: 's1', userIds: ['u1', 'u2'], guests: true, query: 'database' });
    expect(s.changes()).toBe(1);
    s.setTopic('pricing');
    await s.org.refresh();
    expect(s.calls).toHaveLength(2);
    expect(s.changes()).toBe(1); // same knowledge came back: nothing to update
  });

  it('extends the analyzer refs without repeating what the meeting history already has', async () => {
    const s = setup([
      thread({ threadId: 'a', statement: 'Use Postgres' }),
      thread({ threadId: 'b', statement: 'Launch in May' }),
      thread({ threadId: 'c', state: 'proposed', statement: 'Maybe drop IE' }),
      thread({ threadId: 'd', kind: 'commitment', state: 'open', statement: 'Ravi migrates the data', owner: 'Ravi', dueDate: '2026-04-01', flags: { conflict: false, changed: false, stale: false, overdue: true, open: true } }),
      thread({ threadId: 'e', kind: 'dependency', state: 'waiting', statement: 'Waiting for the payments API', flags: { conflict: false, changed: false, stale: false, overdue: false, open: true } }),
    ]);
    await s.org.refresh();
    const past = s.org.pastDecisions([{ ref: 'P1', statement: 'Use Postgres', date: '', title: '' }]);
    expect(past).toEqual([{ ref: 'P2', statement: '[Shop] Launch in May', date: '2026-03-02', title: 'Architecture' }]);
    const items = s.org.earlierItems([]);
    expect(items.map((i) => [i.ref, i.kind, i.owner])).toEqual([['E1', 'task', 'Ravi'], ['E2', 'risk', null]]);
    expect(s.org.render()).toContain('overdue');
  });

  it('stays quiet when the server is unavailable', async () => {
    const org = new OrgMemory({ internal: async () => ({ status: 0, body: { message: 'down' } }), meetingCode: 'abc', sessionId: 's', people: () => ({ userIds: [], guests: false }), topic: () => 'x', onChange: () => {} });
    await org.refresh();
    expect(org.render()).toBe('');
    expect((await org.ask('who owns it?')).found).toBe(false);
  });
});
