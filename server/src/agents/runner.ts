import { Queue } from 'bullmq';
import mongoose from 'mongoose';
import { z } from 'zod';
import type { AiClient } from '../ai/gemini.js';
import { fence, UNTRUSTED_RULES } from '../ai/untrusted.js';
import { withUsageHost } from '../ai/usageContext.js';
import { env } from '../config/env.js';
import { logger } from '../logger.js';
import { accessScope } from '../memory/access.js';
import { AgentRunModel, type ApprovalStatus, type RunStatus, type StepStatus } from '../models/AgentRun.js';
import { UserModel } from '../models/User.js';
import { MEMORY_QUEUE, redisConnection } from '../queue.js';
import { defaultBehaviour } from '../services/aiBehaviour.js';
import { budgetOf } from '../services/aiBudget.js';
import { audit } from '../services/audit.js';
import { conflict, forbidden, notFound, tooMany } from '../utils/httpError.js';
import { SEED } from '../../../shared/behaviour/schema.js';
import { AGENTS, agentByKey, PLANNER, type AgentProfile } from './profiles.js';
import { fingerprintOf, ToolRefusal, ToolRequest, TOOL_NAMES, TOOLS, type Evidence, type ToolContext, type ToolName } from './tools.js';

/*
 * Agent tasks: the owner gives an instruction; Maaya plans steps and gives each to a specialist agent; agents use
 * the tools their profile allows, as the owner; anything that changes something outside AuMeet waits for the owner's
 * approval of the exact preview; approved actions run once; at the end Maaya checks the results against the
 * instruction and reports what was DONE (from execution records, never from the model's word) apart from what is
 * RECOMMENDED (with evidence).
 *
 * The worker advances a run (job "agent-run"); state is saved after every model and tool call, so a retry or restart
 * continues where it stopped. Read tools are safe to repeat; an action is claimed before it runs, and a claimed action
 * without a recorded result is never run again (its outcome is reported as unknown).
 */

const TERMINAL_RUN: readonly RunStatus[] = ['done', 'failed', 'cancelled'];
const TERMINAL_STEP: readonly StepStatus[] = ['done', 'rejected', 'failed', 'unknown', 'skipped'];
const OUTPUT_MAX = 4000;

export type TaskLimits = NonNullable<typeof SEED.tasks>;

/** The system-wide limits (stored default profile, else the seed). */
export async function taskLimits(): Promise<TaskLimits> {
  const b = await defaultBehaviour();
  return b.tasks ?? SEED.tasks!;
}

// ---------- types of the stored run, as the runner uses them ----------

interface ToolCallDoc {
  tool: string;
  input: string;
  ok: boolean;
  note: string;
  output: string;
  evidenceRefs: string[];
  ms: number;
  at: Date;
}
interface ApprovalDoc {
  tool: ToolName;
  status: ApprovalStatus;
  input: Record<string, string | null>;
  preview: string[];
  fingerprint: string;
  requestedAt: Date;
  decidedBy: string | null;
  decidedAt: Date | null;
  claimedAt: Date | null;
  executedAt: Date | null;
  external: { provider: string; id: string; key: string; url: string } | null;
  error: string | null;
}
interface StepDoc {
  id: string;
  agent: string;
  title: string;
  instruction: string;
  status: StepStatus;
  toolCalls: ToolCallDoc[];
  result: string;
  citations: string[];
  unsupported: boolean;
  approval: ApprovalDoc | null;
  error: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
}
interface RunDoc {
  _id: mongoose.Types.ObjectId;
  ownerId: string;
  goal: string;
  status: RunStatus;
  plan: { summary: string; cannotDo: string; at?: Date } | null;
  steps: StepDoc[];
  evidence: Evidence[];
  report: { summary: string; achieved: boolean; recommendations: Array<{ text: string; citations: string[]; unsupported: boolean }>; gaps: string[]; at?: Date } | null;
  error: string | null;
  createdAt?: Date;
  updatedAt?: Date;
  finishedAt: Date | null;
}

/** The run was cancelled while the worker had it: stop without writing anything else. */
class Cancelled extends Error {}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const isId = (id: string) => mongoose.isValidObjectId(id) && /^[a-f0-9]{24}$/i.test(id);

/** Save fields of the run unless it was cancelled meanwhile. */
async function save(runId: mongoose.Types.ObjectId, set: Record<string, unknown>): Promise<void> {
  const r = await AgentRunModel.updateOne({ _id: runId, status: { $ne: 'cancelled' } }, { $set: set });
  if (!r.matchedCount) throw new Cancelled();
}

// ---------- the queue ----------

let queue: Queue | null = null;
let queueOverride: ((runId: string) => Promise<void>) | null = null;

/** Ask the worker to advance a run. Without Redis (or if it fails), the worker's sweep picks the run up later. */
export async function requestRun(runId: string): Promise<void> {
  if (queueOverride) return queueOverride(runId);
  if (!env.REDIS_URL) return;
  try {
    queue ??= new Queue(MEMORY_QUEUE, { connection: redisConnection(env.REDIS_URL) });
    await enqueueRun(queue, runId);
  } catch (err) {
    logger.warn({ err, runId }, 'could not queue the agent run (the sweep retries)');
  }
}

/** One job per run: the jobId de-duplicates while it waits or runs; a finished one is removed first. */
export async function enqueueRun(q: Queue, runId: string): Promise<void> {
  const jobId = `run-${runId}`;
  const old = await q.getJob(jobId);
  if (old && ((await old.isCompleted()) || (await old.isFailed()))) await old.remove().catch(() => {});
  await q.add('agent-run', { runId }, { jobId, attempts: 3, backoff: { type: 'exponential', delay: 10_000 }, removeOnComplete: true, removeOnFail: 200 });
}

/** Tests: run requests go here instead of Redis. */
export function setRunQueueForTests(fn: ((runId: string) => Promise<void>) | null): void {
  queueOverride = fn;
}

/** Runs waiting or interrupted for a while (Redis was down, a worker died): queued again by the worker's sweep. */
export async function staleRuns(now = new Date(), olderThanMs = 10 * 60_000): Promise<string[]> {
  const rows = await AgentRunModel.find({ status: { $in: ['queued', 'running'] }, updatedAt: { $lt: new Date(now.getTime() - olderThanMs) } })
    .select({ _id: 1 })
    .limit(50)
    .lean();
  return rows.map((r) => String(r._id));
}

// ---------- the API's side ----------

export async function createRun(ownerId: string, goal: string, now = new Date()): Promise<RunDoc> {
  const limits = await taskLimits();
  if (!limits.enabled) throw forbidden('Agent tasks are turned off on this server.');
  const user = await UserModel.findById(ownerId).select({ aiBudget: 1, aiBudgetState: 1 }).lean();
  const state = (user as { aiBudgetState?: { over?: boolean } } | null)?.aiBudgetState;
  if (state?.over && budgetOf(user as { aiBudget?: unknown }).onExceed === 'essential_only') {
    throw forbidden('Your AI budget for this month is used up and optional features are paused (Settings → AI usage and budget).');
  }
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const today = await AgentRunModel.countDocuments({ ownerId, createdAt: { $gte: dayStart } });
  if (today >= limits.maxRunsPerDay) {
    throw tooMany(`You can start ${limits.maxRunsPerDay} tasks a day; try again tomorrow.`, dayStart.getTime() + 86_400_000 - now.getTime());
  }
  const run = await AgentRunModel.create({ ownerId, goal, status: 'queued' });
  await requestRun(String(run._id));
  return run.toObject() as unknown as RunDoc;
}

async function ownRun(ownerId: string, runId: string): Promise<RunDoc> {
  if (!isId(runId)) throw notFound('Task not found');
  const run = (await AgentRunModel.findOne({ _id: runId, ownerId }).lean()) as RunDoc | null;
  if (!run) throw notFound('Task not found');
  return run;
}

export async function getRun(ownerId: string, runId: string) {
  return publicRun(await ownRun(ownerId, runId));
}

export async function listRuns(ownerId: string, limit = 30, before?: Date) {
  const rows = (await AgentRunModel.find({ ownerId, ...(before ? { createdAt: { $lt: before } } : {}) })
    .sort({ createdAt: -1 })
    .limit(limit)
    .select({ goal: 1, status: 1, createdAt: 1, updatedAt: 1, finishedAt: 1, 'report.achieved': 1, 'steps.status': 1 })
    .lean()) as Array<Pick<RunDoc, '_id' | 'goal' | 'status' | 'createdAt' | 'updatedAt' | 'finishedAt' | 'report'> & { steps: Array<{ status: StepStatus }> }>;
  return rows.map((r) => ({
    id: String(r._id),
    goal: r.goal,
    status: r.status,
    createdAt: r.createdAt,
    finishedAt: r.finishedAt ?? null,
    achieved: r.report?.achieved ?? null,
    steps: r.steps.length,
    waitingApproval: r.steps.some((s) => s.status === 'waiting_approval'),
  }));
}

/** The owner approves or rejects the action a step waits on – bound to the exact preview they saw. */
export async function decideStep(ownerId: string, runId: string, stepId: string, decision: 'approve' | 'reject', fingerprint: string, now = new Date()) {
  const run = await ownRun(ownerId, runId);
  const i = run.steps.findIndex((s) => s.id === stepId);
  const step = run.steps[i];
  if (!step || step.approval?.status !== 'pending' || run.status === 'cancelled') throw conflict('Nothing in this step is waiting for approval.');
  if (step.approval.fingerprint !== fingerprint) throw conflict('The action changed since you saw it: read the preview again.');
  const res = await AgentRunModel.updateOne(
    { _id: run._id, ownerId, status: 'waiting_approval', [`steps.${i}.approval.status`]: 'pending', [`steps.${i}.approval.fingerprint`]: fingerprint },
    {
      $set: {
        status: 'queued',
        [`steps.${i}.approval.status`]: decision === 'approve' ? 'approved' : 'rejected',
        [`steps.${i}.approval.decidedBy`]: ownerId,
        [`steps.${i}.approval.decidedAt`]: now,
      },
    },
  );
  if (!res.modifiedCount) throw conflict('This approval was already decided.');
  await requestRun(runId);
  return getRun(ownerId, runId);
}

export async function cancelRun(ownerId: string, runId: string, now = new Date()) {
  const run = await ownRun(ownerId, runId);
  const res = await AgentRunModel.updateOne({ _id: run._id, ownerId, status: { $in: ['queued', 'running', 'waiting_approval'] } }, { $set: { status: 'cancelled', finishedAt: now } });
  if (!res.modifiedCount) throw conflict('This task has already finished.');
  return getRun(ownerId, runId);
}

/** The worker gave up on a run (retries used up). */
export async function failRun(runId: string, message: string, now = new Date()): Promise<void> {
  if (!isId(runId)) return;
  await AgentRunModel.updateOne({ _id: runId, status: { $nin: TERMINAL_RUN } }, { $set: { status: 'failed', error: clip(message, 300), finishedAt: now } });
}

/** What the owner sees: the run's history, without the raw tool output and action input. */
export function publicRun(r: RunDoc) {
  return {
    id: String(r._id),
    goal: r.goal,
    status: r.status,
    plan: r.plan ? { summary: r.plan.summary, cannotDo: r.plan.cannotDo } : null,
    steps: r.steps.map((s) => ({
      id: s.id,
      agent: s.agent,
      agentName: agentByKey(s.agent)?.name ?? s.agent,
      title: s.title,
      instruction: s.instruction,
      status: s.status,
      toolCalls: s.toolCalls.map((c) => ({ tool: c.tool, input: c.input, ok: c.ok, note: c.note, evidenceRefs: c.evidenceRefs, ms: c.ms, at: c.at })),
      result: s.result,
      citations: s.citations,
      unsupported: s.unsupported,
      approval: s.approval
        ? {
          tool: s.approval.tool,
          status: s.approval.status,
          preview: s.approval.preview,
          fingerprint: s.approval.fingerprint,
          decidedAt: s.approval.decidedAt,
          executedAt: s.approval.executedAt,
          external: s.approval.external ? { provider: s.approval.external.provider, key: s.approval.external.key, url: s.approval.external.url } : null,
          error: s.approval.error,
        }
        : null,
      error: s.error,
    })),
    evidence: r.evidence,
    report: r.report ? { summary: r.report.summary, achieved: r.report.achieved, recommendations: r.report.recommendations, gaps: r.report.gaps } : null,
    /** Completed actions: only what an execution record says was done. */
    actionsDone: r.steps
      .filter((s) => s.approval?.status === 'executed')
      .map((s) => ({ stepId: s.id, summary: s.result, external: s.approval!.external ? { provider: s.approval!.external.provider, key: s.approval!.external.key, url: s.approval!.external.url } : null })),
    error: r.error,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    finishedAt: r.finishedAt,
  };
}

// ---------- the worker's side ----------

const PlanOutput = z.object({
  summary: z.string().describe('One or two sentences: how the team will achieve the instruction'),
  cannotDo: z.string().describe('What the instruction asks that no specialist can do with its tools; "" if nothing'),
  steps: z
    .array(
      z.object({
        agent: z.string().describe('The specialist key from SPECIALISTS'),
        title: z.string().describe('Short title of the step'),
        instruction: z.string().describe('Exactly what this specialist must find out or produce'),
      }),
    )
    .describe('In order; later steps can use the results of earlier ones'),
});

const StepDecision = z.object({
  action: z.enum(['tool', 'finish']).describe('"tool" to use one of your tools now, "finish" when the step is done'),
  tool: z.string().describe('The tool name when action is "tool", else ""'),
  request: ToolRequest,
  result: z.string().describe('When finishing: what you found or produced, citing evidence refs like [E2]; say plainly what you could not find. "" otherwise'),
  citations: z.array(z.string()).describe('When finishing: the evidence refs (E1, E2 …) the result relies on'),
});

const VerifyOutput = z.object({
  summary: z.string().describe('What the team achieved for the instruction, in a few sentences, citing evidence refs'),
  achieved: z.boolean().describe('true only if the instruction was fully carried out'),
  recommendations: z
    .array(z.object({ text: z.string(), citations: z.array(z.string()) }))
    .describe('Things the owner should do or decide, each backed by evidence refs'),
  gaps: z.array(z.string()).describe('What was not done or could not be found, and why'),
});

const toolCatalog = (names: readonly ToolName[]) => names.map((n) => `- ${n} (${TOOLS[n].risk}): ${TOOLS[n].description}`).join('\n');

function plannerSystem(limits: TaskLimits): string {
  return `${PLANNER.instructions}

Use at most ${limits.maxSteps} steps. Each step goes to exactly one specialist from SPECIALISTS, by key.
Action tools change something outside AuMeet; they always wait for the person's approval of an exact preview.`;
}

function agentSystem(agent: AgentProfile): string {
  return `You are the ${agent.name} in a team coordinated by ${PLANNER.name}. ${agent.instructions}

Rules:
- Use only your tools. Each tool result lists evidence with refs ([E1], [E2] …); cite the refs every statement rests on.
- Never present something as done unless a tool did it. A suggestion is a recommendation, and you say so.
- Action tools do not act immediately: the person sees a preview and decides. Propose an action only when the step asks for it.
- No invented owners, dates, numbers or decisions. If the evidence does not say it, say you could not find it.

${UNTRUSTED_RULES}`;
}

const VERIFY_SYSTEM = `You check the work of an agent team against the person's instruction and write the final report.
- COMPLETED ACTIONS lists every action that was really carried out (from execution records). Never say anything else
  was done, created or sent.
- Findings and suggestions are recommendations; each must cite evidence refs ([E1] …) from EVIDENCE.
- achieved is true only if every part of the instruction was carried out.
- Name what is missing (gaps): steps that failed, actions that were rejected or not carried out, facts not found.

${UNTRUSTED_RULES}`;

function renderEvidence(ev: Evidence[], max = 80): string {
  return ev.slice(-max).map((e) => `[${e.ref}] ${e.label}: ${e.excerpt}`).join('\n');
}

/** Refs in a result: the listed ones plus [E7]-style mentions, kept only if the run really found them. */
function validCitations(listed: string[], text: string, known: Set<string>): string[] {
  const mentioned = [...text.matchAll(/\[(E\d+)\]/g)].map((m) => m[1]!);
  return [...new Set([...listed.map((r) => r.replace(/[[\]\s]/g, '')), ...mentioned])].filter((r) => known.has(r));
}
const stripUnknownRefs = (text: string, known: Set<string>) => text.replace(/\[(E\d+)\]/g, (m, r: string) => (known.has(r) ? m : ''));

/**
 * Advance a run as far as it can go: plan, run steps, stop at an action waiting for approval, carry out approved
 * actions, then check and report. Safe to call again at any point.
 */
export async function advanceRun(runId: string, ai: AiClient, clock: () => Date = () => new Date()): Promise<{ status: RunStatus | 'missing' }> {
  if (!isId(runId)) return { status: 'missing' };
  const run = (await AgentRunModel.findById(runId).lean()) as RunDoc | null;
  if (!run) return { status: 'missing' };
  if (TERMINAL_RUN.includes(run.status)) return { status: run.status };
  if (run.steps.some((s) => s.approval?.status === 'pending')) return { status: 'waiting_approval' };
  const owner = await UserModel.findById(run.ownerId).select({ name: 1 }).lean();
  if (!owner) {
    await failRun(runId, 'The owner of this task no longer exists.');
    return { status: 'failed' };
  }
  return withUsageHost(run.ownerId, async () => {
    try {
      return await advance(run, ai, clock, owner.name ?? null);
    } catch (err) {
      if (err instanceof Cancelled) return { status: 'cancelled' as const };
      throw err;
    }
  });
}

async function advance(run: RunDoc, ai: AiClient, clock: () => Date, ownerName: string | null): Promise<{ status: RunStatus }> {
  const limits = await taskLimits();
  await save(run._id, { status: 'running' });
  const scope = await accessScope(run.ownerId);
  let counter = run.evidence.length;
  const ctx: ToolContext = { ownerId: run.ownerId, ownerName, ai, scope, now: clock(), nextRef: () => `E${++counter}` };

  if (!run.plan) await plan(run, ai, limits, clock);

  for (let i = 0; i < run.steps.length; i++) {
    const step = run.steps[i]!;
    if (TERMINAL_STEP.includes(step.status)) continue;
    if (step.approval) {
      await settleApproval(run, i, clock);
      continue;
    }
    const outcome = await runStep(run, i, ai, ctx, limits, clock);
    if (outcome === 'paused') {
      await save(run._id, { status: 'waiting_approval' });
      return { status: 'waiting_approval' };
    }
  }

  await verify(run, ai, clock);
  return { status: 'done' };
}

async function plan(run: RunDoc, ai: AiClient, limits: TaskLimits, clock: () => Date): Promise<void> {
  const specialists = AGENTS.map((a) => `- ${a.key} (${a.name}): ${a.purpose}\n  Tools:\n${toolCatalog(a.tools).replace(/^/gm, '    ')}`).join('\n');
  const out = await ai.structured(PlanOutput, {
    system: plannerSystem(limits),
    prompt: `TODAY: ${clock().toISOString().slice(0, 10)}\n\nINSTRUCTION (from the person who owns this task):\n${run.goal}\n\nSPECIALISTS:\n${specialists}`,
    task: 'agents',
  });
  const unknown = out.steps.filter((s) => !agentByKey(s.agent)).map((s) => s.title);
  const steps: StepDoc[] = out.steps
    .filter((s) => agentByKey(s.agent))
    .slice(0, limits.maxSteps)
    .map((s, n) => ({
      id: `s${n + 1}`, agent: s.agent, title: clip(s.title.trim() || `Step ${n + 1}`, 120), instruction: clip(s.instruction.trim(), 1500),
      status: 'pending', toolCalls: [], result: '', citations: [], unsupported: false, approval: null, error: null, startedAt: null, finishedAt: null,
    }));
  const cannotDo = [out.cannotDo.trim(), unknown.length ? `Steps for unknown specialists were left out: ${unknown.join('; ')}` : '']
    .filter(Boolean)
    .join(' ');
  run.plan = { summary: clip(out.summary.trim(), 1000), cannotDo: clip(cannotDo, 1000), at: clock() };
  run.steps = steps;
  await save(run._id, { plan: run.plan, steps });
}

async function runStep(run: RunDoc, i: number, ai: AiClient, ctx: ToolContext, limits: TaskLimits, clock: () => Date): Promise<'done' | 'paused'> {
  const step = run.steps[i]!;
  const agent = agentByKey(step.agent);
  const persist = () => save(run._id, { [`steps.${i}`]: step, evidence: run.evidence });
  if (!agent) {
    Object.assign(step, { status: 'failed', error: 'This specialist no longer exists.', finishedAt: clock() });
    await persist();
    return 'done';
  }
  if (step.status !== 'running') Object.assign(step, { status: 'running', startedAt: step.startedAt ?? clock() });

  const earlier = run.steps
    .slice(0, i)
    .filter((s) => s.result)
    .map((s) => `${s.id} ${s.title} (${agentByKey(s.agent)?.name ?? s.agent}, ${s.status}): ${s.result}`)
    .join('\n');

  for (;;) {
    const remaining = limits.maxToolCallsPerStep - step.toolCalls.length;
    const calls = step.toolCalls.map((c) => `${c.tool} "${c.input}" → ${c.ok ? '' : 'FAILED: '}${c.note}${c.output ? `\n${c.output}` : ''}`).join('\n\n');
    const decision = await ai.structured(StepDecision, {
      system: agentSystem(agent),
      prompt: [
        `TODAY: ${ctx.now.toISOString().slice(0, 10)}`,
        `THE PERSON'S INSTRUCTION:\n${run.goal}`,
        `PLAN: ${run.plan?.summary ?? ''}`,
        `YOUR STEP (${step.id}): ${step.title}\n${step.instruction}`,
        `YOUR TOOLS:\n${toolCatalog(agent.tools)}`,
        remaining > 0 ? `Tool calls left for this step: ${remaining}.` : 'No tool calls left: finish now with what you have.',
        earlier ? fence('RESULTS OF EARLIER STEPS', earlier) : '',
        run.evidence.length ? fence('EVIDENCE FOUND SO FAR', renderEvidence(run.evidence)) : '',
        calls ? fence('YOUR TOOL CALLS IN THIS STEP', calls) : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      task: 'agents',
    });

    if (decision.action === 'finish' || remaining <= 0) {
      const known = new Set(run.evidence.map((e) => e.ref));
      const result = stripUnknownRefs(decision.result.trim(), known);
      const citations = validCitations(decision.citations, result, known);
      Object.assign(step, {
        status: 'done',
        result: clip(result || (remaining <= 0 ? 'Stopped at the tool-call limit without a result.' : 'No result.'), 4000),
        citations,
        unsupported: !!result && !citations.length && run.evidence.length > 0,
        finishedAt: clock(),
      });
      await persist();
      return 'done';
    }

    const started = Date.now();
    const name = decision.tool.trim() as ToolName;
    const record = (c: Partial<ToolCallDoc>) =>
      step.toolCalls.push({ tool: name || '(none)', input: clip(decision.request.query || decision.request.issue.title || '', 300), ok: false, note: '', output: '', evidenceRefs: [], ms: Date.now() - started, at: clock(), ...c });

    if (!(TOOL_NAMES as readonly string[]).includes(name) || !agent.tools.includes(name)) {
      record({ note: `not permitted: ${agent.name} may use ${agent.tools.join(', ')}` });
      await persist();
      continue;
    }
    const tool = TOOLS[name];
    if (tool.risk === 'read') {
      try {
        const res = await tool.run(decision.request, ctx);
        run.evidence.push(...res.evidence);
        record({ ok: true, note: res.note, output: clip(res.text, OUTPUT_MAX), evidenceRefs: res.evidence.map((e) => e.ref) });
      } catch (err) {
        if (err instanceof ToolRefusal) record({ note: err.message });
        else {
          logger.warn({ err, runId: String(run._id), tool: name }, 'agent tool failed');
          record({ note: 'the tool failed; try another way or finish with what you have' });
        }
      }
      await persist();
      continue;
    }

    // An action: stop here with the exact preview; nothing is done until the owner approves it.
    try {
      const preview = await tool.preview(decision.request, ctx);
      step.approval = {
        tool: name, status: 'pending', input: preview.input, preview: preview.lines, fingerprint: fingerprintOf(name, preview.input),
        requestedAt: clock(), decidedBy: null, decidedAt: null, claimedAt: null, executedAt: null, external: null, error: null,
      };
      step.status = 'waiting_approval';
      record({ ok: true, note: 'waiting for the owner’s approval' });
      await persist();
      return 'paused';
    } catch (err) {
      if (err instanceof ToolRefusal) record({ note: err.message });
      else {
        logger.warn({ err, runId: String(run._id), tool: name }, 'agent action preview failed');
        record({ note: 'the action could not be prepared' });
      }
      await persist();
    }
  }
}

/** A step whose action was decided: carry it out once (approved), or record the outcome. */
async function settleApproval(run: RunDoc, i: number, clock: () => Date): Promise<void> {
  const step = run.steps[i]!;
  const a = step.approval!;
  const path = `steps.${i}`;
  if (a.status === 'rejected') {
    Object.assign(step, { status: 'rejected', result: 'The owner rejected this action; nothing was done.', finishedAt: clock() });
    await save(run._id, { [path]: step });
    return;
  }
  if (a.status === 'executing' || a.status === 'unknown') {
    // Claimed by an earlier attempt that never recorded a result: it may or may not have happened. Never re-run it.
    a.status = 'unknown';
    Object.assign(step, { status: 'unknown', result: 'The action was started but its result was not recorded: check the project tool before trying again.', finishedAt: clock() });
    await save(run._id, { [path]: step });
    return;
  }
  if (a.status === 'executed' || a.status === 'failed') {
    step.status = a.status === 'executed' ? 'done' : 'failed';
    await save(run._id, { [path]: step });
    return;
  }
  if (a.status !== 'approved') return;

  // Claim before acting: only one attempt ever calls the integration.
  const claimed = await AgentRunModel.updateOne(
    { _id: run._id, status: { $ne: 'cancelled' }, [`${path}.approval.status`]: 'approved', [`${path}.approval.fingerprint`]: a.fingerprint },
    { $set: { [`${path}.approval.status`]: 'executing', [`${path}.approval.claimedAt`]: clock() } },
  );
  if (!claimed.modifiedCount) throw new Cancelled();
  const tool = TOOLS[a.tool];
  if (tool.risk !== 'action') throw new Error(`tool ${a.tool} is not an action`);
  try {
    const out = await tool.execute(a.input, run.ownerId);
    Object.assign(a, { status: 'executed', executedAt: clock(), external: out.external, claimedAt: a.claimedAt ?? clock() });
    Object.assign(step, { status: 'done', result: out.summary, finishedAt: clock() });
    await audit(null, 'agent.action_executed', { actorId: run.ownerId, target: String(run._id), meta: { step: step.id, tool: a.tool, provider: out.external.provider, key: out.external.key } });
  } catch (err) {
    logger.warn({ err, runId: String(run._id), tool: a.tool }, 'approved agent action failed');
    Object.assign(a, { status: 'failed', error: clip((err as Error).message || 'failed', 300) });
    Object.assign(step, { status: 'failed', result: 'The approved action failed; nothing was created.', error: a.error, finishedAt: clock() });
  }
  // Recorded even if the run was cancelled meanwhile: what happened outside AuMeet must never be lost.
  await AgentRunModel.updateOne({ _id: run._id }, { $set: { [path]: step } });
}

async function verify(run: RunDoc, ai: AiClient, clock: () => Date): Promise<void> {
  const known = new Set(run.evidence.map((e) => e.ref));
  const done = run.steps.filter((s) => s.approval?.status === 'executed');
  let report: NonNullable<RunDoc['report']>;
  if (!run.steps.length) {
    report = { summary: run.plan?.cannotDo || run.plan?.summary || 'There was nothing the agents could do for this instruction.', achieved: false, recommendations: [], gaps: run.plan?.cannotDo ? [run.plan.cannotDo] : [], at: clock() };
  } else {
    const steps = run.steps
      .map((s) => `${s.id} ${s.title} (${agentByKey(s.agent)?.name ?? s.agent}) – ${s.status}${s.approval ? `, action ${s.approval.tool}: ${s.approval.status}` : ''}\n${s.result}`)
      .join('\n\n');
    const out = await ai.structured(VerifyOutput, {
      system: VERIFY_SYSTEM,
      prompt: [
        `INSTRUCTION:\n${run.goal}`,
        `PLAN: ${run.plan?.summary ?? ''}${run.plan?.cannotDo ? `\nNOT POSSIBLE: ${run.plan.cannotDo}` : ''}`,
        `COMPLETED ACTIONS (execution records):\n${done.length ? done.map((s) => `- ${s.result}`).join('\n') : '(none)'}`,
        fence('STEPS AND THEIR RESULTS', steps),
        run.evidence.length ? fence('EVIDENCE', renderEvidence(run.evidence)) : 'EVIDENCE: (none)',
      ].join('\n\n'),
      task: 'agents',
    });
    report = {
      summary: clip(stripUnknownRefs(out.summary.trim(), known), 3000),
      achieved: out.achieved && run.steps.every((s) => s.status === 'done'),
      recommendations: out.recommendations.slice(0, 12).map((r) => {
        const text = clip(stripUnknownRefs(r.text.trim(), known), 1000);
        const citations = validCitations(r.citations, text, known);
        return { text, citations, unsupported: !citations.length };
      }).filter((r) => r.text),
      gaps: out.gaps.map((g) => clip(g.trim(), 500)).filter(Boolean).slice(0, 12),
      at: clock(),
    };
  }
  await save(run._id, { report, status: 'done', finishedAt: clock() });
  logger.info({ runId: String(run._id), steps: run.steps.length, actions: done.length, evidence: run.evidence.length }, 'agent task finished');
}
