# Maaya as an AI work platform – roadmap, and phase 1: governed agent tasks

Date: 2026-12-12 · Branch: `maaya-tasks`

## Intent

The owner wants AuMeet to grow from a meeting assistant into a platform where Maaya understands information,
coordinates specialised agents, remembers organisational knowledge and carries out real digital work with human
oversight. Every agent works through controlled permissions, keeps an execution history, backs important conclusions
with evidence, and keeps "recommended" apart from "done".

The request lists fifteen capabilities. They are separate projects of very different size and cost; this document
orders them and designs the first one in full. Each later phase gets its own design.

## Constraints (from the project, not negotiable in phase 1)

- One arm64 host with 1.8 GB RAM runs everything; it cannot even run two meeting agents at once. Anything that runs
  a browser, a desktop or untrusted code (computer use, a coding agent that executes code) does not fit on it.
- Reuse what exists: the worker (BullMQ on Redis), the four MongoDB stores, the provider router (`shared/ai/`), the
  access scopes and memory services, the audit log, integrations, AI budgets. No new services or frameworks
  without the owner's OK (CLAUDE.md, working rule 2).
- No hard-coded behaviour: what agents do is decided by the model at run time; their instructions are data;
  tunable numbers are settings.
- Jobs and AI actions survive retries and restarts without duplicate side effects (working rule 4).
- Privacy: no meeting content, goals or tool output in logs.
- Current direction: AuMeet is the control plane, Maaya joins Zoom; AuMeet's own LiveKit rooms are being removed.

## Roadmap – what exists, what each phase adds

| # | Capability (from the request) | Exists today | Phase |
|---|---|---|---|
| 1 | Autonomous task execution (plan → delegate → tools → approval → execute → verify) | follow-through planning and approval, Jira preview approval | **1** |
| 2 | Multi-agent orchestration under Maaya | – | **1** (planner + built-in specialists that need no code execution) |
| 3 | Governance: tool permissions, approvals, limits, audit | per-tool approvals in Jira/follow-through, audit log, admin role | **1** (per-agent tool lists, owner approval, run limits, audit); roles and policies in phase 3 |
| 4 | Unified brain / long-term memory for agents | meeting memory, knowledge threads, ledger, access scopes | **1** (agents read it through tools); task results become memory in phase 2 |
| 5 | Integration hub (Slack, Teams, GitHub, GitLab, Notion …) | Gmail, Calendar, Jira, Linear, Asana, Zoom | 2 (one provider at a time, each a tool) |
| 6 | Knowledge graph (people, projects, decisions, tasks, dependencies, documents) | versioned knowledge threads with projects, people, dependencies | 2 (edges between existing threads, no graph database) |
| 7 | Observability centre | `ai_usage`, provider health, `/api/health/details`, OTLP telemetry → Grafana Cloud (decided) | 2 (run/agent/tool counters into the same telemetry; a page) |
| 8 | Intelligent model router | provider router with routes per task, fallback, circuit breaker, usage per model | 3 (choose by measured latency/cost/quality per task) |
| 9 | Agent marketplace (custom agents, instructions, tools, permission profiles) | – | 3 (custom agent profiles stored per user/org; built-ins are the first entries) |
| 10 | Simulation and testing lab | `eval/` scripts with real models | 3 (replay runs against fixed scenarios before a profile is enabled) |
| 11 | Proactive intelligence (deadlines, dependencies, risks) | overdue nudges, conflict/outdated flags on knowledge | 3 (a sweep that proposes tasks; never acts on its own) |
| 12 | Visual workflow builder (node editor) | – | 4 (needs a node-editor library in the web app: owner's OK) |
| 13 | Wider visual intelligence (code, diagrams, documents, video) | shared screens and cameras in meetings, documents | 4 |
| 14 | Coding and testing agents | – | 5 (need a sandbox to run code: separate host or hosted sandbox – owner's decision and cost) |
| 15 | Computer use (browsers, desktop apps) | – | 5 (same: needs a separate machine; cannot run on the 1.8 GB host) |

## Phase 1 – governed agent tasks

### What a person can do

On a new **Tasks** page a signed-in person writes an instruction in plain language ("Find every open commitment from
the platform meetings that is overdue, summarise who owns what, and create a Linear issue for the database
migration"). Maaya:

1. makes a plan of a few steps, each given to one specialist agent;
2. runs the steps; each agent may only use the tools its profile allows, and sees only what its owner may see;
3. stops before anything that changes something outside AuMeet, shows exactly what would happen, and waits for the
   owner's approval; the approval is tied to that exact preview;
4. carries out approved actions once;
5. checks the results against the instruction and reports, separately, **what was done** (from the executed tool
   records, never from the model's claim) and **what is recommended** (with evidence).

The run's whole history (plan, steps, every tool call with a short summary, evidence, approvals, results) stays
visible to its owner. The owner can cancel a run at any time.

### Approaches considered

- **A. Runs as worker jobs, agents as stored profiles, tools as a server registry (chosen).** Reuses the worker,
  router, memory services, audit and integrations; a run is a document that the worker advances step by step, so a
  restart resumes where it stopped. Cost: runs are not live-streamed; the page polls.
- B. Run agents inside the meeting agent process. Rejected: that process is per meeting, is being reduced to the
  Zoom bot, and has no memory to spare.
- C. An agent framework (LangGraph or similar) as a new service. Rejected: a new runtime and container on a full
  host, a second provider abstraction next to `shared/ai/`, and a second permission model.

### Built-in agents (data, not code)

`server/src/config/agents.seed.json`, read at start: one planner (Maaya) and four specialists that need no code
execution: **research** (finds and connects facts in meetings and knowledge), **project manager** (owners, deadlines,
open work; may propose issues), **data analyst** (counts and compares across the ledger and knowledge),
**documentation** (writes summaries and documents from evidence). Each has a name, a purpose, instructions and a list
of tools. Coding, testing and computer-use agents come with phase 5.

### Tools (server registry, `server/src/agents/tools.ts`)

Each tool has a name, a description for the model, an input schema, a risk class and a function that runs **as
the run's owner** (their access scope, their integrations).

| Tool | Risk | Uses |
|---|---|---|
| `meetings_ask` | read | `answerFromMeetings` with the owner's access scope – the answer with its sources |
| `knowledge_search` | read | `relatedThreads` – decisions, commitments, dependencies with their history and sources |
| `open_work` | read | `buildLedger` – open and overdue tasks, owners, due dates, decision statuses |
| `create_issue` | action | `createIssue` in the owner's active project tool (Jira, Linear or Asana) |

Read tools run at once. An action tool never runs from the model's choice alone: the step stops with a preview.

### Evidence

Every read tool result is numbered (`E1`, `E2` …) with its sources (meeting, session, line or knowledge thread).
A step's result must cite those refs; refs that were not returned in that run are dropped. A result whose claims
have no valid evidence is marked *unsupported* on the page.

### Data (core store, collection `agent_runs`)

One document per run: owner, goal, status (`queued`, `running`, `waiting_approval`, `done`, `failed`, `cancelled`),
plan summary, steps (agent, title, instruction, status, tool calls with input and a short output summary, evidence,
result, approval: tool, preview, fingerprint, decision, who, when, execution record), the final report (summary,
achieved, recommendations with evidence, gaps), completed actions (from execution records), counters and errors.

Meeting-derived text in a run is visible only to its owner. Runs are deleted with the owner's account and by the
retention purge (`DATA_RETENTION_DAYS`), like follow-up actions.

### Execution (worker)

- `POST /api/agents/runs` stores the run and queues `agent-run` on the existing queue (`jobId` = run id; a
  finished job with the same id is removed first, as for sessions).
- The job advances the run: plan if there is none, then each pending step, then the check. State is saved after
  every model and tool call, so a retry continues; read tools are safe to repeat.
- An action: the step becomes `waiting_approval` with a preview and a fingerprint (hash of tool + exact input); the
  job ends. Approval (`POST …/steps/:stepId/decision`) must carry that fingerprint (409 otherwise) and comes only
  from the owner. The run is queued again; the worker **claims** the action (atomic update) before calling the
  integration and stores the result after. A claimed action without a result found on retry is never re-run: the
  step is marked *outcome unknown – check the tool* (no duplicate issue).
- A rejected action: the step is `rejected`, the run continues and the report says so.
- Cancel: the status is checked before every model or tool call.
- AI usage is billed to the owner (`withUsageHost`); a new run is refused while the owner's budget is over with
  "essential only" (tasks are optional).

### Settings and limits

System-wide (like `engine`, not overridable by accounts), new optional group `tasks` in
`shared/behaviour/schema.ts` + seed: `enabled`, `maxSteps`, `maxToolCallsPerStep`, `maxRunsPerDay`. New AI task
`agents` in `shared/ai/config.ts`, so `AI_ROUTE_AGENTS` / `GEMINI_MODELS_AGENTS` can send this work to a stronger
model (both apps compile `shared/`, so their fingerprints stay equal).

### API (all `requireAuth`, owner only)

`GET /api/agents` (agents and tools), `GET /api/agents/runs`, `POST /api/agents/runs` `{ goal }`,
`GET /api/agents/runs/:id`, `POST /api/agents/runs/:id/cancel`,
`POST /api/agents/runs/:id/steps/:stepId/decision` `{ decision: approve|reject, fingerprint }`.
Mutations are audited (readable names in `services/audit.ts`); the worker audits executed actions. Rate-limited like
other model-calling routes.

### Web

`/tasks`: an instruction box; the list of runs; a run's plan and steps (agent, status, tool calls, evidence), the
approval card (exact preview, Approve / Reject), and the report split into **Done** and **Recommended**. Polls while
a run is active. A link in the navigation.

### Tests

Server: run lifecycle with a fake AI (plan → read tools → result with evidence → check); a tool outside the agent's
list is refused; action → approval required; wrong fingerprint → 409; stranger cannot read or decide (and the
cross-user test covers the new routes); approved action runs once even when the job runs twice; claimed action
without result → outcome unknown, not re-run; reject → continues; cancel stops; limits (steps, tool calls, runs per
day); budget pause; invalid citations dropped; account deletion removes runs. Shared: `tasks` settings and the new AI
task. Web: the page renders a run and sends a decision with the fingerprint.

### Non-goals in phase 1

Custom agents, roles beyond owner, scheduled or proactive runs, workflow editor, new integrations, code execution,
computer use, meeting-time delegation by voice (Maaya in a meeting can start a task in a later phase).

### Left to the builder

Prompt wording; page layout details; exact summary lengths stored per tool call.
