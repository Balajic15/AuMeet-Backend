import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { z } from 'zod';
import { tokenFrom } from './session.js';

/*
 * Agent tasks (src/agents/): plan → specialists with their own tools → evidence → approval of the exact preview →
 * the action carried out once → the check, which reports what was DONE apart from what is RECOMMENDED.
 * The model is scripted; the project tool is faked.
 */

const issueCalls: unknown[] = [];
let projectTool: 'linear' | null = 'linear';
vi.mock('../src/integrations/projectTools.js', async (orig) => ({
  ...(await orig<typeof import('../src/integrations/projectTools.js')>()),
  activeProjectTool: vi.fn(async () => projectTool),
  createIssue: vi.fn(async (userId: string, provider: string, t: unknown) => {
    issueCalls.push({ userId, provider, t });
    return { provider, id: 'i-1', key: 'LIN-7', url: 'https://linear.app/team/issue/LIN-7' };
  }),
}));

const { createApp } = await import('../src/app.js');
const { setAiForTests } = await import('../src/ai/gemini.js');
const { advanceRun, setRunQueueForTests, staleRuns } = await import('../src/agents/runner.js');
const { AgentRunModel } = await import('../src/models/AgentRun.js');
const { MeetingModel } = await import('../src/models/Meeting.js');
const { UserModel } = await import('../src/models/User.js');
const { deleteAccount } = await import('../src/services/account.js');

type Call = { system: string; prompt: string; task?: string };
interface Script {
  plan: unknown;
  steps: Record<string, unknown[]>;
  verify: unknown;
}
let script: Script;
let calls: Call[] = [];

const fakeAi = {
  async structured<T>(schema: z.ZodType<T>, opts: Call): Promise<T> {
    calls.push(opts);
    if (opts.system.includes('Use at most')) return schema.parse(script.plan);
    const step = /YOUR STEP \((s\d+)\)/.exec(opts.prompt)?.[1];
    if (step) {
      const next = script.steps[step]?.shift();
      if (!next) throw new Error(`no scripted decision left for ${step}`);
      return schema.parse(next);
    }
    if (opts.system.includes('You check the work')) return schema.parse(script.verify);
    throw new Error('unexpected model call');
  },
  async embed(texts: string[]) {
    return texts.map(() => new Array(8).fill(0.1));
  },
};

const blank = { query: '', issue: { title: '', description: '', dueDate: '' } };
const useTool = (tool: string, query = '') => ({ action: 'tool', tool, request: { ...blank, query }, result: '', citations: [] });
const proposeIssue = (title: string, description = 'Owner Asha, from the ledger [E1]', dueDate = '') => ({
  action: 'tool', tool: 'create_issue', request: { query: '', issue: { title, description, dueDate } }, result: '', citations: [],
});
const finish = (result: string, citations: string[] = []) => ({ action: 'finish', tool: '', request: blank, result, citations });
const verifyWith = (summary = 'Done [E1].', achieved = true, recommendations: Array<{ text: string; citations: string[] }> = []) => ({ summary, achieved, recommendations, gaps: [] });

const app = createApp();
let mongo: MongoMemoryServer;
const queued: string[] = [];

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  setAiForTests(fakeAi);
  setRunQueueForTests(async (id) => void queued.push(id));
});
afterAll(async () => {
  setAiForTests(null);
  setRunQueueForTests(null);
  await mongoose.disconnect();
  await mongo.stop();
});

let asha: { id: string; token: string };
let bob: { id: string; token: string };
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

async function register(email: string, name: string) {
  const res = await request(app).post('/api/auth/register').send({ email, name, password: 'password123' });
  expect(res.status).toBe(201);
  return { id: (res.body as { user: { id: string } }).user.id, token: tokenFrom(res) };
}

beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  calls = [];
  queued.length = 0;
  issueCalls.length = 0;
  projectTool = 'linear';
  asha = await register('asha@test.dev', 'Asha');
  bob = await register('bob@test.dev', 'Bob');
  await MeetingModel.create({ code: 'abc-defg-hij', title: 'Platform weekly', host: asha.id });
  await mongoose.connection.db!.collection('meeting_insights').insertOne({
    sessionId: 'sess-1', meetingCode: 'abc-defg-hij', title: 'Platform weekly', startedAt: new Date('2026-11-20T10:00:00Z'), endedAt: new Date('2026-11-20T11:00:00Z'),
    insights: {
      actionItems: [{ id: 'T1', task: 'Write the database migration plan', owner: 'Asha', ownerUserId: asha.id, status: 'open', dueDate: '2026-12-01' }],
      decisions: [{ id: 'D1', statement: 'Move to PostgreSQL', status: 'agreed' }],
      risks: [],
    },
  });
});

async function start(goal = 'Find overdue work and create an issue for the migration', token = asha.token) {
  const res = await request(app).post('/api/agents/runs').set(bearer(token)).send({ goal });
  expect(res.status).toBe(201);
  return res.body.run.id as string;
}
const stored = async (id: string) => (await AgentRunModel.findById(id).lean())!;

describe('agent tasks: plan, specialists, evidence, report', () => {
  it('runs read-only work end to end, cites only evidence it found, and keeps recommendations apart from actions', async () => {
    script = {
      plan: {
        summary: 'Find overdue work, then write it up.', cannotDo: '',
        steps: [
          { agent: 'project_manager', title: 'Find overdue work', instruction: 'List overdue tasks with owners' },
          { agent: 'documentation', title: 'Write the summary', instruction: 'Summarise the overdue work' },
        ],
      },
      steps: {
        s1: [useTool('open_work', 'overdue migration'), finish('Asha owns the overdue migration plan [E1].', ['E1'])],
        s2: [finish('Summary: the migration plan is overdue [E1] and also [E99].', ['E1', 'E99'])],
      },
      verify: verifyWith('The migration plan is overdue [E1] [E42].', true, [
        { text: 'Ask Asha for a new date [E1]', citations: ['E1'] },
        { text: 'Hire more people', citations: ['E77'] },
      ]),
    };
    const id = await start('Find overdue work and summarise it');
    expect(queued).toEqual([id]);
    expect(await advanceRun(id, fakeAi)).toEqual({ status: 'done' });

    const run = await stored(id);
    expect(run.status).toBe('done');
    expect(run.evidence.find((e) => e.ref === 'E1')).toMatchObject({ kind: 'task', sessionId: 'sess-1', meetingCode: 'abc-defg-hij' });
    expect(run.evidence[0]!.excerpt).toContain('OVERDUE');
    expect(run.steps[0]).toMatchObject({ status: 'done', citations: ['E1'], unsupported: false });
    expect(run.steps[0]!.toolCalls[0]).toMatchObject({ tool: 'open_work', ok: true, evidenceRefs: expect.arrayContaining(['E1']) });
    // Refs the run never found are dropped from results and the report.
    expect(run.steps[1]!.citations).toEqual(['E1']);
    expect(run.steps[1]!.result).not.toContain('E99');
    expect(run.report!.summary).not.toContain('E42');
    expect(run.report!.recommendations).toEqual([
      { text: 'Ask Asha for a new date [E1]', citations: ['E1'], unsupported: false },
      { text: 'Hire more people', citations: [], unsupported: true },
    ]);

    // Tool output reaches the model fenced as data; the work is routed as the "agents" task.
    const s2 = calls.find((c) => c.prompt.includes('YOUR STEP (s2)'))!;
    expect(s2.prompt).toContain('<<<MEETING_CONTENT>>>');
    expect(s2.prompt).toContain('Asha owns the overdue migration plan');
    expect(calls.every((c) => c.task === 'agents')).toBe(true);

    const res = await request(app).get(`/api/agents/runs/${id}`).set(bearer(asha.token));
    expect(res.status).toBe(200);
    expect(res.body.run).toMatchObject({ status: 'done', actionsDone: [], report: { achieved: true } });
    expect(JSON.stringify(res.body.run)).not.toContain('"output"');
  });

  it('refuses a tool outside the agent’s profile and an unknown tool, and the step goes on', async () => {
    script = {
      plan: { summary: 'Research.', cannotDo: '', steps: [{ agent: 'research', title: 'Look', instruction: 'Look for tasks' }] },
      steps: { s1: [useTool('open_work', 'tasks'), useTool('delete_everything', 'x'), finish('Nothing found.')] },
      verify: verifyWith('Nothing found.', false),
    };
    const id = await start();
    await advanceRun(id, fakeAi);
    const calls0 = (await stored(id)).steps[0]!.toolCalls;
    expect(calls0.map((c) => [c.tool, c.ok])).toEqual([['open_work', false], ['delete_everything', false]]);
    expect(calls0[0]!.note).toMatch(/not permitted/);
    expect((await stored(id)).evidence).toEqual([]);
  });

  it('leaves out steps for unknown agents and keeps to the step limit', async () => {
    const steps = [{ agent: 'hacker', title: 'Break in', instruction: 'x' }, ...Array.from({ length: 7 }, (_, n) => ({ agent: 'research', title: `R${n}`, instruction: 'look' }))];
    script = { plan: { summary: 'Many steps.', cannotDo: '', steps }, steps: {}, verify: verifyWith() };
    for (let n = 1; n <= 5; n++) script.steps[`s${n}`] = [finish('ok')];
    const id = await start();
    await advanceRun(id, fakeAi);
    const run = await stored(id);
    expect(run.steps.map((s) => s.agent)).toEqual(['research', 'research', 'research', 'research', 'research']);
    expect(run.plan!.cannotDo).toContain('Break in');
  });

  it('stops a step at the tool-call limit', async () => {
    script = {
      plan: { summary: 'Loop.', cannotDo: '', steps: [{ agent: 'research', title: 'Loop', instruction: 'look' }] },
      steps: { s1: Array.from({ length: 6 }, () => useTool('knowledge_search', 'migration')) },
      verify: verifyWith('Stopped.', false),
    };
    const id = await start();
    await advanceRun(id, fakeAi);
    const step = (await stored(id)).steps[0]!;
    expect(step.toolCalls).toHaveLength(4);
    expect(step.status).toBe('done');
    expect(step.result).toMatch(/tool-call limit/);
  });

  it('finishes with the planner’s reason when there is nothing the agents can do', async () => {
    script = { plan: { summary: '', cannotDo: 'Deploying code needs a coding agent.', steps: [] }, steps: {}, verify: verifyWith() };
    const id = await start('Deploy the app');
    await advanceRun(id, fakeAi);
    const run = await stored(id);
    expect(run.report).toMatchObject({ achieved: false, summary: 'Deploying code needs a coding agent.' });
    expect(calls.some((c) => c.system.includes('You check the work'))).toBe(false);
  });
});

describe('agent tasks: actions need the owner’s approval of the exact preview', () => {
  const actionScript = (): Script => ({
    plan: { summary: 'Create the issue.', cannotDo: '', steps: [{ agent: 'project_manager', title: 'Create issue', instruction: 'Create an issue for the migration plan' }] },
    steps: { s1: [useTool('open_work', 'migration'), proposeIssue('Write the database migration plan', 'Overdue since 2026-12-01 [E1]', '2026-12-20')] },
    verify: verifyWith('Created the issue [E1].'),
  });

  async function waiting() {
    script = actionScript();
    const id = await start();
    expect(await advanceRun(id, fakeAi)).toEqual({ status: 'waiting_approval' });
    return id;
  }

  it('stops with a preview, then carries out the approved action exactly once', async () => {
    const id = await waiting();
    let run = await stored(id);
    expect(run.status).toBe('waiting_approval');
    expect(run.steps[0]!.approval).toMatchObject({ tool: 'create_issue', status: 'pending' });
    expect(run.steps[0]!.approval!.preview.join('\n')).toMatch(/Linear[\s\S]*Write the database migration plan[\s\S]*2026-12-20/);
    expect(issueCalls).toHaveLength(0);
    // Advancing again while it waits does nothing.
    expect(await advanceRun(id, fakeAi)).toEqual({ status: 'waiting_approval' });

    const fp = run.steps[0]!.approval!.fingerprint;
    const url = `/api/agents/runs/${id}/steps/s1/decision`;
    expect((await request(app).post(url).set(bearer(bob.token)).send({ decision: 'approve', fingerprint: fp })).status).toBe(404);
    expect((await request(app).post(url).set(bearer(asha.token)).send({ decision: 'approve', fingerprint: 'f'.repeat(32) })).status).toBe(409);
    const ok = await request(app).post(url).set(bearer(asha.token)).send({ decision: 'approve', fingerprint: fp });
    expect(ok.status).toBe(200);
    expect(ok.body.run.status).toBe('queued');
    expect(queued).toEqual([id, id]);
    expect((await request(app).post(url).set(bearer(asha.token)).send({ decision: 'approve', fingerprint: fp })).status).toBe(409);

    expect(await advanceRun(id, fakeAi)).toEqual({ status: 'done' });
    expect(await advanceRun(id, fakeAi)).toEqual({ status: 'done' });
    expect(issueCalls).toEqual([{ userId: asha.id, provider: 'linear', t: { title: 'Write the database migration plan', description: 'Overdue since 2026-12-01 [E1]', dueDate: '2026-12-20' } }]);
    run = await stored(id);
    expect(run.steps[0]).toMatchObject({ status: 'done', result: expect.stringContaining('LIN-7') });
    expect(run.steps[0]!.approval).toMatchObject({ status: 'executed', decidedBy: asha.id, external: { key: 'LIN-7' } });

    const res = await request(app).get(`/api/agents/runs/${id}`).set(bearer(asha.token));
    expect(res.body.run.actionsDone).toEqual([{ stepId: 's1', summary: expect.stringContaining('LIN-7'), external: { provider: 'linear', key: 'LIN-7', url: 'https://linear.app/team/issue/LIN-7' } }]);
    expect(JSON.stringify(res.body.run.steps[0].approval)).not.toContain('"input"');
    const events = await mongoose.connection.db!.collection('audit_events').find({ action: { $in: ['agent.action_executed', 'agent.action_decided'] } }).toArray();
    expect(events.map((e) => e['action']).sort()).toEqual(['agent.action_decided', 'agent.action_executed']);
  });

  it('never re-runs an action that was claimed but has no recorded result', async () => {
    const id = await waiting();
    const fp = (await stored(id)).steps[0]!.approval!.fingerprint;
    await request(app).post(`/api/agents/runs/${id}/steps/s1/decision`).set(bearer(asha.token)).send({ decision: 'approve', fingerprint: fp });
    // A worker claimed it and died before saving the outcome.
    await AgentRunModel.updateOne({ _id: id }, { $set: { 'steps.0.approval.status': 'executing', 'steps.0.approval.claimedAt': new Date() } });
    await advanceRun(id, fakeAi);
    const run = await stored(id);
    expect(issueCalls).toHaveLength(0);
    expect(run.steps[0]).toMatchObject({ status: 'unknown', approval: { status: 'unknown' } });
    expect(run.report!.achieved).toBe(false);
  });

  it('a rejected action is not carried out and the report is not "achieved"', async () => {
    const id = await waiting();
    const fp = (await stored(id)).steps[0]!.approval!.fingerprint;
    await request(app).post(`/api/agents/runs/${id}/steps/s1/decision`).set(bearer(asha.token)).send({ decision: 'reject', fingerprint: fp });
    await advanceRun(id, fakeAi);
    const run = await stored(id);
    expect(issueCalls).toHaveLength(0);
    expect(run.steps[0]).toMatchObject({ status: 'rejected', approval: { status: 'rejected' } });
    expect(run.report!.achieved).toBe(false);
    const verify = calls.find((c) => c.system.includes('You check the work'))!;
    expect(verify.prompt).toContain('COMPLETED ACTIONS (execution records):\n(none)');
  });

  it('without a connected project tool the action is refused to the agent, not previewed', async () => {
    projectTool = null;
    script = actionScript();
    script.steps['s1']!.push(finish('Recommend creating the issue by hand [E1].', ['E1']));
    const id = await start();
    expect(await advanceRun(id, fakeAi)).toEqual({ status: 'done' });
    const step = (await stored(id)).steps[0]!;
    expect(step.approval).toBeNull();
    expect(step.toolCalls[1]).toMatchObject({ tool: 'create_issue', ok: false, note: expect.stringContaining('No project tool') });
  });
});

describe('agent tasks: owner control and limits', () => {
  it('cancel stops the run; a cancelled run takes no decisions', async () => {
    script = { plan: { summary: 'x', cannotDo: '', steps: [{ agent: 'research', title: 'x', instruction: 'x' }] }, steps: { s1: [finish('x')] }, verify: verifyWith() };
    const id = await start();
    expect((await request(app).post(`/api/agents/runs/${id}/cancel`).set(bearer(bob.token))).status).toBe(404);
    expect((await request(app).post(`/api/agents/runs/${id}/cancel`).set(bearer(asha.token))).status).toBe(200);
    expect(await advanceRun(id, fakeAi)).toEqual({ status: 'cancelled' });
    expect(calls).toHaveLength(0);
    expect((await request(app).post(`/api/agents/runs/${id}/cancel`).set(bearer(asha.token))).status).toBe(409);
  });

  it('only the owner sees a run; bad ids are not found', async () => {
    const id = await start();
    expect((await request(app).get(`/api/agents/runs/${id}`).set(bearer(bob.token))).status).toBe(404);
    expect((await request(app).get('/api/agents/runs/not-an-id').set(bearer(asha.token))).status).toBe(404);
    expect((await request(app).get('/api/agents/runs').set(bearer(bob.token))).body.runs).toEqual([]);
    const mine = await request(app).get('/api/agents/runs').set(bearer(asha.token));
    expect(mine.body.runs).toMatchObject([{ id, status: 'queued' }]);
    expect((await request(app).get('/api/agents').set(bearer(asha.token))).body).toMatchObject({ planner: { name: 'Maaya' }, limits: { maxSteps: 5 } });
  });

  it('refuses more runs than the daily limit, and new runs while the budget pauses optional features', async () => {
    await AgentRunModel.insertMany(Array.from({ length: 20 }, () => ({ ownerId: asha.id, goal: 'old', status: 'done' })));
    const res = await request(app).post('/api/agents/runs').set(bearer(asha.token)).send({ goal: 'one more task' });
    expect(res.status).toBe(429);
    await UserModel.updateOne({ _id: bob.id }, { $set: { aiBudget: { monthlyUsd: 1, alertAt: [1], onExceed: 'essential_only' }, aiBudgetState: { over: true } } });
    expect((await request(app).post('/api/agents/runs').set(bearer(bob.token)).send({ goal: 'a task' })).status).toBe(403);
    expect((await request(app).post('/api/agents/runs').set(bearer(asha.token)).send({ goal: 'x' })).status).toBe(400);
  });

  it('finds runs whose job was lost, and deletes runs with the account', async () => {
    const id = await start();
    await AgentRunModel.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { updatedAt: new Date(Date.now() - 60 * 60_000) } });
    expect(await staleRuns()).toEqual([id]);
    await deleteAccount(asha.id);
    expect(await AgentRunModel.countDocuments({ ownerId: asha.id })).toBe(0);
  });
});
