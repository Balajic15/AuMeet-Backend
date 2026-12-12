import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AiClient } from '../ai/gemini.js';
import type { AccessScope } from '../memory/access.js';
import { answerFromMeetings } from '../memory/answer.js';
import { relatedThreads } from '../memory/knowledge.js';
import { buildLedger, ledgerForQuestion } from '../memory/ledger.js';
import { activeProjectTool, createIssue, type ExternalIssue } from '../integrations/projectTools.js';

/*
 * What agents can use. Every tool runs AS THE RUN'S OWNER: their access scope (only meetings they may see), their
 * integrations. Two kinds:
 *  - read: runs at once; its findings come back numbered (E1, E2 … across the run) with their sources, so every
 *    conclusion can cite them;
 *  - action: changes something outside AuMeet. It never runs from the model's choice alone: `preview` says exactly
 *    what would happen, the owner approves that preview (its fingerprint), and only then `execute` runs, once.
 */

export const TOOL_NAMES = ['meetings_ask', 'knowledge_search', 'open_work', 'create_issue'] as const;
export type ToolName = (typeof TOOL_NAMES)[number];
export type ToolRisk = 'read' | 'action';

export interface Evidence {
  ref: string;
  kind: 'meeting' | 'knowledge' | 'task' | 'decision' | 'risk';
  /** Where it comes from, for people: meeting title and date, or the knowledge thread's title. */
  label: string;
  excerpt: string;
  meetingCode: string | null;
  sessionId: string | null;
  line: number | null;
  threadId: string | null;
}

export interface ToolContext {
  ownerId: string;
  ownerName: string | null;
  ai: AiClient;
  scope: AccessScope;
  now: Date;
  /** The next evidence ref of the run (E1, E2 …). */
  nextRef: () => string;
}

/** What the model asked for: one shape for every tool (each tool reads the fields it needs). */
export const ToolRequest = z.object({
  query: z.string().describe('For read tools: what to look for, in plain words. "" otherwise'),
  issue: z
    .object({
      title: z.string().describe('Issue title'),
      description: z.string().describe('Issue description built from cited evidence'),
      dueDate: z.string().describe('YYYY-MM-DD only when the evidence states a due date, else ""'),
    })
    .describe('For create_issue only; empty strings otherwise'),
});
export type ToolRequest = z.infer<typeof ToolRequest>;

export interface ReadResult {
  /** For the model (it is participant-derived content: the caller fences it). */
  text: string;
  /** Short note kept in the run's history (no full meeting content). */
  note: string;
  evidence: Evidence[];
}

export interface ActionPreview {
  /** What would be done, line by line, for the person approving. */
  lines: string[];
  /** The exact input `execute` will use – the fingerprint covers it. */
  input: Record<string, string | null>;
}

export interface ActionOutcome {
  summary: string;
  external: ExternalIssue;
}

interface ToolBase {
  name: ToolName;
  risk: ToolRisk;
  /** For the model and the Tasks page. */
  description: string;
}
interface ReadTool extends ToolBase {
  risk: 'read';
  run(req: ToolRequest, ctx: ToolContext): Promise<ReadResult>;
}
interface ActionTool extends ToolBase {
  risk: 'action';
  preview(req: ToolRequest, ctx: ToolContext): Promise<ActionPreview>;
  execute(input: ActionPreview['input'], ownerId: string): Promise<ActionOutcome>;
}
export type Tool = ReadTool | ActionTool;

/** A tool that cannot do what was asked (no project tool connected, empty query): told to the model, not a crash. */
export class ToolRefusal extends Error {}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const day = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : '?');

function needQuery(req: ToolRequest): string {
  const q = req.query.trim();
  if (q.length < 3) throw new ToolRefusal('This tool needs a query: say in plain words what to look for.');
  return clip(q, 500);
}

const meetingsAsk: ReadTool = {
  name: 'meetings_ask',
  risk: 'read',
  description: 'Ask a question about the meetings the person may see (what was discussed, decided, who said what). Returns an answer with its sources.',
  async run(req, ctx) {
    const question = needQuery(req);
    const out = await answerFromMeetings(ctx.ai, ctx.scope, question, { now: ctx.now, ...(ctx.ownerName ? { asker: ctx.ownerName } : {}) });
    // The answer cites its own refs ([K1], [X1] …): renumbered to the run's evidence refs.
    const refs = new Map<string, string>();
    const evidence: Evidence[] = out.sources.map((s) => {
      const ref = ctx.nextRef();
      refs.set(s.ref, ref);
      return {
        ref,
        kind: s.thread ? 'knowledge' : 'meeting',
        label: s.thread ? s.thread.title : `${s.meetingTitle} (${s.meetingDate ?? '?'})`,
        excerpt: clip(s.excerpt, 400),
        meetingCode: s.meetingCode || null,
        sessionId: s.sessionId || null,
        line: s.line,
        threadId: s.thread?.threadId ?? null,
      };
    });
    const answer = (out.answer || '').replace(/\[([A-Z]\d+)\]/g, (m, r: string) => (refs.has(r) ? `[${refs.get(r)}]` : ''));
    const text = out.found && answer
      ? [`ANSWER: ${answer}`, 'SOURCES:', ...evidence.map((e) => `[${e.ref}] ${e.label}: ${e.excerpt}`)].join('\n')
      : 'Nothing about this was found in the meetings the person may see.';
    return { text, note: out.found ? `answered from ${evidence.length} source(s)` : 'nothing found', evidence };
  },
};

const knowledgeSearch: ReadTool = {
  name: 'knowledge_search',
  risk: 'read',
  description: "Search the organisation's knowledge: decisions, commitments, updates, dependencies and issues, with their current state and history.",
  async run(req, ctx) {
    const query = needQuery(req);
    const threads = await relatedThreads(ctx.ai, ctx.scope, query, 8, ctx.now);
    const evidence: Evidence[] = threads.map((t) => {
      const c = t.current;
      const facts = [
        `${t.kind}, ${c.state}`,
        c.owner ? `owner ${c.owner}` : '',
        c.dueDate ? `due ${c.dueDate}` : '',
        t.flags.conflict && t.conflict ? `CONFLICT: later "${clip(t.conflict.statement, 160)}"` : '',
        t.flags.overdue ? 'OVERDUE' : '',
        t.flags.stale ? 'possibly outdated' : '',
        t.history.length > 1 ? `${t.history.length} versions, last change: ${c.change}` : '',
      ].filter(Boolean);
      return {
        ref: ctx.nextRef(),
        kind: 'knowledge',
        label: `${t.title}${t.project ? ` · ${t.project}` : ''}`,
        excerpt: clip(`${c.statement} (${facts.join('; ')}; from "${c.source.meetingTitle}" ${c.source.date})`, 500),
        meetingCode: c.source.meetingCode || null,
        sessionId: c.source.sessionId || null,
        line: c.source.evidence[0]?.seq ?? null,
        threadId: t.threadId,
      };
    });
    const text = evidence.length ? evidence.map((e) => `[${e.ref}] ${e.label}: ${e.excerpt}`).join('\n') : 'No related knowledge was found.';
    return { text, note: `${evidence.length} knowledge item(s)`, evidence };
  },
};

const openWork: ReadTool = {
  name: 'open_work',
  risk: 'read',
  description: 'The task and decision ledger across the meetings the person may see: tasks with owners, due dates, open/done and overdue, unsettled decisions and open risks. The query ranks the most relevant lines first.',
  async run(req, ctx) {
    const query = req.query.trim();
    const ledger = await buildLedger(ctx.scope.sessionIds, ctx.now, query ? { question: query } : {});
    const entries = ledgerForQuestion(ledger, query, 40);
    const evidence: Evidence[] = entries.map((e) => ({
      ref: ctx.nextRef(),
      kind: e.kind,
      label: `${e.meetingTitle} (${day(e.meetingDate)})`,
      excerpt: clip(e.text, 400),
      meetingCode: e.meetingCode || null,
      sessionId: e.sessionId || null,
      line: null,
      threadId: null,
    }));
    const text = evidence.length ? evidence.map((e) => `[${e.ref}] ${e.excerpt}`).join('\n') : 'The ledger is empty: no tasks, decisions or risks in the meetings the person may see.';
    return { text, note: `${evidence.length} ledger line(s)`, evidence };
  },
};

const PROVIDER_NAMES: Record<string, string> = { jira: 'Jira', linear: 'Linear', asana: 'Asana' };

const createIssueTool: ActionTool = {
  name: 'create_issue',
  risk: 'action',
  description: "Create one issue in the person's connected project tool (Jira, Linear or Asana). Needs the person's approval of the exact preview before anything is created.",
  async preview(req, ctx) {
    const provider = await activeProjectTool(ctx.ownerId);
    if (!provider) throw new ToolRefusal('No project tool is connected (Account → Integrations: Jira, Linear or Asana with a project chosen). The issue cannot be created; recommend it instead.');
    const title = clip(req.issue.title.trim(), 250);
    if (title.length < 3) throw new ToolRefusal('An issue needs a title.');
    const description = clip(req.issue.description.trim(), 8000);
    const due = req.issue.dueDate.trim();
    const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(due) && !Number.isNaN(Date.parse(due)) ? due : null;
    return {
      input: { provider, title, description, dueDate },
      lines: [`Create an issue in ${PROVIDER_NAMES[provider] ?? provider}`, `Title: ${title}`, ...(dueDate ? [`Due: ${dueDate}`] : []), `Description: ${description || '(none)'}`],
    };
  },
  async execute(input, ownerId) {
    const provider = input['provider'] as 'jira' | 'linear' | 'asana';
    const external = await createIssue(ownerId, provider, { title: input['title'] ?? '', description: input['description'] ?? '', dueDate: input['dueDate'] ?? null });
    return { summary: `Created ${external.key} in ${PROVIDER_NAMES[provider] ?? provider}: ${input['title']}`, external };
  },
};

export const TOOLS: Readonly<Record<ToolName, Tool>> = {
  meetings_ask: meetingsAsk,
  knowledge_search: knowledgeSearch,
  open_work: openWork,
  create_issue: createIssueTool,
};

/** What an approval is bound to: the tool and the exact input that would be executed. */
export function fingerprintOf(tool: ToolName, input: ActionPreview['input']): string {
  const canonical = JSON.stringify([tool, Object.keys(input).sort().map((k) => [k, input[k] ?? null])]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}
