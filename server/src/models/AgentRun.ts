import { Schema, type InferSchemaType } from 'mongoose';
import { connectionFor } from '../db/stores.js';

/*
 * One agent task (server/src/agents/runner.ts): what the owner asked for, Maaya's plan, every step with the agent
 * that did it, each tool call, the evidence found, approvals of actions and what they did, and the final report.
 * The whole execution history of a run, visible to its owner only. Deleted with the owner's account and by the
 * retention purge.
 */

export const RUN_STATUSES = ['queued', 'running', 'waiting_approval', 'done', 'failed', 'cancelled'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const STEP_STATUSES = ['pending', 'running', 'waiting_approval', 'done', 'rejected', 'failed', 'unknown', 'skipped'] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];
/** pending → approved | rejected; approved → executing (claimed) → executed | failed; executing found on retry → unknown. */
export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'executing', 'executed', 'failed', 'unknown'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

const EvidenceSchema = new Schema(
  {
    ref: { type: String, required: true },
    kind: { type: String, required: true },
    label: { type: String, default: '' },
    excerpt: { type: String, default: '' },
    meetingCode: { type: String, default: null },
    sessionId: { type: String, default: null },
    line: { type: Number, default: null },
    threadId: { type: String, default: null },
  },
  { _id: false },
);

const ToolCallSchema = new Schema(
  {
    tool: { type: String, required: true },
    /** What was asked (the query, or the issue title) – short. */
    input: { type: String, default: '' },
    ok: { type: Boolean, required: true },
    /** A short note of the outcome ("3 knowledge items", "not permitted for this agent"). */
    note: { type: String, default: '' },
    /** What the tool told the agent (clipped), so a resumed step sees the same context. Owner-only. */
    output: { type: String, default: '' },
    evidenceRefs: { type: [String], default: [] },
    ms: { type: Number, default: 0 },
    at: { type: Date, required: true },
  },
  { _id: false },
);

const ApprovalSchema = new Schema(
  {
    tool: { type: String, required: true },
    status: { type: String, enum: APPROVAL_STATUSES, required: true },
    /** The exact input execute() will use. */
    input: { type: Schema.Types.Mixed, required: true },
    preview: { type: [String], default: [] },
    fingerprint: { type: String, required: true },
    requestedAt: { type: Date, required: true },
    decidedBy: { type: String, default: null },
    decidedAt: { type: Date, default: null },
    claimedAt: { type: Date, default: null },
    executedAt: { type: Date, default: null },
    /** What the action created (provider, id, key, url). */
    external: { type: Schema.Types.Mixed, default: null },
    error: { type: String, default: null },
  },
  { _id: false },
);

const StepSchema = new Schema(
  {
    id: { type: String, required: true },
    agent: { type: String, required: true },
    title: { type: String, required: true },
    instruction: { type: String, required: true },
    status: { type: String, enum: STEP_STATUSES, required: true, default: 'pending' },
    toolCalls: { type: [ToolCallSchema], default: [] },
    /** The step's finding (read work) or what its action did. */
    result: { type: String, default: '' },
    /** Evidence refs the result cites (only refs this run really found). */
    citations: { type: [String], default: [] },
    /** True when the result states findings without any valid evidence. */
    unsupported: { type: Boolean, default: false },
    approval: { type: ApprovalSchema, default: null },
    error: { type: String, default: null },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
  },
  { _id: false },
);

const RecommendationSchema = new Schema(
  { text: { type: String, required: true }, citations: { type: [String], default: [] }, unsupported: { type: Boolean, default: false } },
  { _id: false },
);

const AgentRunSchema = new Schema(
  {
    ownerId: { type: String, required: true },
    goal: { type: String, required: true },
    status: { type: String, enum: RUN_STATUSES, required: true, default: 'queued' },
    plan: {
      type: new Schema({ summary: { type: String, default: '' }, cannotDo: { type: String, default: '' }, at: Date }, { _id: false }),
      default: null,
    },
    steps: { type: [StepSchema], default: [] },
    evidence: { type: [EvidenceSchema], default: [] },
    report: {
      type: new Schema(
        {
          summary: { type: String, default: '' },
          achieved: { type: Boolean, default: false },
          recommendations: { type: [RecommendationSchema], default: [] },
          gaps: { type: [String], default: [] },
          at: Date,
        },
        { _id: false },
      ),
      default: null,
    },
    error: { type: String, default: null },
    finishedAt: { type: Date, default: null },
  },
  { collection: 'agent_runs', timestamps: true },
);
AgentRunSchema.index({ ownerId: 1, createdAt: -1 });
AgentRunSchema.index({ status: 1, updatedAt: 1 });

export type AgentRun = InferSchemaType<typeof AgentRunSchema> & { _id: unknown };
export const AgentRunModel = connectionFor('agent_runs').model('AgentRun', AgentRunSchema);
