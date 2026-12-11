# MeetMind API (server)

Node + Express 5 + TypeScript + MongoDB. Handles accounts, meetings and LiveKit access tokens.

## Setup

```bash
cp .env.example .env   # fill in MongoDB Atlas + LiveKit Cloud values
npm install
npm run dev            # http://localhost:4000
npm test               # integration tests (in-memory MongoDB, no external services)
```

## Endpoints

All bodies are JSON. Authenticated routes need `Authorization: Bearer <jwt>`.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/api/health` | – | Liveness + DB state |
| POST | `/api/auth/register` | – | `{ email, name, password }` → `{ token, user }` |
| POST | `/api/auth/login` | – | `{ email, password }` → `{ token, user }` |
| GET | `/api/auth/me` | required | Current user |
| POST | `/api/meetings` | required | `{ title?, scheduledFor?, settings?: { allowGuests?, aiEnabled? } }` → `{ meeting }` |
| GET | `/api/meetings` | required | Meetings I host or joined |
| GET | `/api/meetings/:code` | optional | Lobby info for an invite link (`hostName`, `isHost`, status) |
| PATCH | `/api/meetings/:code` | host | Update title / schedule / settings |
| POST | `/api/meetings/:code/join` | optional | `{ name? }` (required for guests) → `{ livekit: { url, token }, participant, meeting }` |
| POST | `/api/meetings/:code/end` | host | End for everyone (closes the LiveKit room; link stops working) |
| POST | `/api/livekit/webhook` | LiveKit signature | Syncs `idle` ⇄ `live` status from `room_started` / `room_finished` |

### Meeting codes and identities

- Codes look like `abc-defg-hij` and double as the LiveKit room name.
- LiveKit identities are `user:<mongoId>` for accounts and `guest:<random>` for guests.
  Participant metadata is `{ role: 'host' | 'participant' | 'guest', userId }`. The AI agent
  uses this to know who is speaking.

### Webhook

In LiveKit Cloud → Settings → Webhooks, add `https://<public-url>/api/livekit/webhook`.
For local development, expose port 4000 with a tunnel (e.g. `ngrok http 4000`). Without the
webhook everything still works; meeting status just stays `idle` until the host ends it.

## Follow-through, feedback and analytics

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/meetings/:code/insights/:sessionId/actions` | Host: follow-up actions the agent proposed |
| POST | `/api/meetings/:code/insights/:sessionId/actions/plan` | Host: (re-)plan follow-ups now |
| PATCH | `/api/meetings/:code/insights/:sessionId/actions/:id` | Host: edit, approve or dismiss an action |
| POST | `/api/meetings/:code/insights/:sessionId/tasks` · `/decisions` | Add an item the AI missed (a correction) |
| PATCH | `/api/meetings/:code/insights/:sessionId/speakers` | `{ from, to, seqs? }` fix a misidentified speaker |
| GET/PUT | `/api/ai/follow-through` | My follow-through settings (reminders, overdue nudges, project webhook) |
| GET | `/api/ai/feedback` · `/feedback/dataset` | Corrections, recurring mistakes, lessons · JSONL evaluation dataset |
| POST/PATCH/DELETE | `/api/ai/feedback/learn` · `/feedback/lessons` · `/feedback` | Re-learn now · switch a lesson off/on · forget |
| GET | `/api/memory/commitments` | Who owns what across my meetings, overdue work, open risks |
| GET | `/api/memory/follow-through` | Actions waiting for my approval |
| GET/POST | `/api/analytics?days=30` · `/api/analytics/insights` | Effectiveness metrics vs the previous period · AI recommendations |
| GET | `/api/analytics/sessions/:sessionId` | One meeting's metrics |

- **Follow-through agent** (`services/followThrough.ts`): after the recap, the model drafts owner emails, reminders and
  calendar events (`.ics` plus a Google Calendar link). Emails and invites always wait for the host's approval.
  Reminders about a person's own task and pushes to the project tool can run on their own if the host allows it. A sweep
  every `FOLLOW_THROUGH_SWEEP_SECONDS` sends due reminders and nudges owners of overdue tasks (once per task). The
  project-tool webhook (HTTPS, public addresses only) receives `task.created` / `task.updated` JSON.
- **Feedback engine** (`services/feedback.ts`): every edit, delete, added item or speaker fix is stored in
  `ai_corrections` with the transcript lines behind it. Every `LEARN_SWEEP_SECONDS` the model proposes lessons from a host's
  corrections; safety rules keep one wrong correction from becoming a team rule:
  - **Evidence is counted by the server**, from the corrections each lesson cites. Only corrections inside the policy
    window count; ones that were undone later (an edit set back, an item added then deleted), marked wrong, or
    quarantined by a rollback don't.
  - **Thresholds** (the learning policy: `ai_profiles/learning-policy`, seeded from `config/learning-policy.seed.json`,
    host overrides via `PUT /api/ai/feedback/policy`): a lesson is applied only with enough corrections, from enough
    meetings and people, above a confidence bar, and with no correction against it. Otherwise it stays a *candidate*
    and never reaches the note-taker. Lessons expire when their corrections leave the window.
  - **Versions**: each learning run, rollback, lesson switch, excluded correction or threshold change is a new version
    in `ai_lessons`. The agent applies only the current version's active lessons.
  - **Rollback** (`POST /api/ai/feedback/rollback { version }`) restores any kept version and quarantines the corrections
    behind the lessons it removes, so they aren't re-learned; restoring a version that needs them releases them.
    `PATCH /api/ai/feedback/corrections/:id { excluded }` marks a single correction wrong (or counts it again).
- **Ask your meetings** now also gets a structured status ledger (tasks with owners and due dates, decision statuses,
  open risks), so "who owns X" and "what is pending" are answered from facts, not only from similar text.

## Integrations (Account → Integrations)

Approved follow-ups are carried out in the host's own services; without them AuMeet falls back to its own email
(SMTP), `.ics` invitations and the webhook.

| Service | How it connects | What AuMeet does |
|---|---|---|
| Gmail + Google Calendar | OAuth with the same `GOOGLE_CLIENT_ID` as sign-in, scopes `gmail.send` + `calendar.events`. Add the redirect URI `<PUBLIC_API_URL>/api/integrations/google/callback` to the OAuth client. | Sends follow-up emails from the host's Gmail; creates one calendar event per follow-up meeting with the attendees invited (`sendUpdates=all`). Can't read mail or other events. |
| Jira | Site (`<name>.atlassian.net`) + Atlassian email + API token | Creates an issue in the chosen project; moves it to Done / back to To Do when the task changes in AuMeet. |
| Linear | Personal API key | Creates an issue in the chosen team; completes / reopens it. |
| Asana | Personal access token | Creates a task in the chosen project; completes / reopens it. |

- Credentials are encrypted with AES-256-GCM (`INTEGRATIONS_KEY`) and never returned by the API. Disconnecting Google
  also revokes the grant at Google. Only the providers' own API hosts are called.
- One project tool is active at a time.
- Execution is idempotent and retried: recipients already reached are never emailed again, calendar events have a fixed
  id, an issue is created once (its id is stored on the action and the task). Rate limits, outages and network errors
  are retried with exponential backoff (1 min … 6 h) up to `maxAttempts` (follow-through settings, default 5);
  refusals (bad token, missing project) fail at once. Hosts can retry a failed action. Every step is in the audit log.
- Google: `gmail.send` is a sensitive scope. Until the OAuth app is verified by Google, people outside your Google
  Cloud project's test users see an "unverified app" warning (or are blocked in production mode).

## Background worker & meeting memory

```bash
npm run worker   # needs REDIS_URL, GOOGLE_API_KEY, MONGODB_URI
```

Every 5 minutes (`MEMORY_SWEEP_SECONDS`) a BullMQ job finds sessions that have ended (or went quiet for 2 hours because an
agent crashed) and have no recap yet, and queues one `process-session` job each. Jobs are retried
up to 3 times, and a session is given up after 3 failed attempts. Each job:

1. writes a **recap** (`headline`, `overview`, `highlights`, `nextSteps`) onto the session in
   `meeting_insights`;
2. builds **memory chunks** (`memory_chunks`): the recap, each decision, each task, and 12-line
   transcript windows, each with a Gemini embedding (768 dims, normalised).

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/memory/overview` | My tasks across all meetings + decisions still waiting on the team |
| PATCH | `/api/memory/tasks/:sessionId/:taskId` | `{ status: 'open' \| 'done' }`. Owner or host, after the meeting ends |
| POST | `/api/memory/ask` | `{ question }` → `{ answer, sources[] }` from the user's own meetings only |

Access rule everywhere: a user sees meetings they host, joined with their account, or were heard
speaking in.

### Organisational memory (knowledge)

After the chunks, the worker consolidates each session into `knowledge` (`src/memory/knowledge.ts`): one
document per **version** of a subject (`threadId` groups them) – decisions, commitments, updates, dependencies,
issues, explanations – linked to what earlier meetings said (`changed`, `reversed`, `completed`, `conflicts` …).
Each version keeps its evidence (transcript lines) and, when the meeting gave them:

- `reason` + `reasonEvidence` – why, only when someone said it (`''` = recorded, none given; absent = older data);
- `certainty` – `explicit`, `tentative` or `implied` (answers and the live agent say when something was not said outright);
- `issue` – the Jira item the notes linked (task `external` or an issue Maaya created) – never a key from the model.

Execution memory (`src/memory/execution.ts`): the follow-through sweep reads the Jira status of linked items
whose work is still open (`ISSUE_STATUS_SYNC_LIMIT` per run, each re-read after `ISSUE_STATUS_RECHECK_HOURS`)
and records finished work like ticking the task off: done in the notes (ledger) and a `completed` version.

People correct knowledge (`POST /api/memory/knowledge/:threadId/mark` `{ mark: 'correct', statement, note? }` –
a new version, the original stays in history); the meeting's host hides a wrong version
(`POST /api/memory/knowledge/versions/:id/hide|restore`, listed at `GET /api/memory/knowledge/hidden`, audited).
Reprocessing a session keeps its thread ids, hidden versions and what marks refer to.

### Retrieval and its cost

Both searches (excerpts: `searchMemory` in `src/memory/search.ts`; knowledge: `relatedThreads` in
`src/memory/knowledge.ts`) are **hybrid and run in the database**; the access scope (the sessions the asker – or
everyone in a live room – may see) is part of every query and every row is checked again in the app before it is
returned:

- **words** – MongoDB text indexes (`chunks_text`, `knowledge_text`; any MongoDB, Atlas tier or not). The question's
  words that most of the newest rows contain are left out (they would make the database read every row with them),
  and the search stops after `MEMORY_KEYWORD_TIMEOUT_MS`; then words are matched in the app over the newest rows.
- **meaning** – Atlas Vector Search with the scope inside the index filter, when `MEMORY_VECTOR_INDEX` /
  `KNOWLEDGE_VECTOR_INDEX` name an index. Without one (or while it is missing or building – logged once a minute),
  the embeddings of the newest `MEMORY_FALLBACK_WINDOW` rows in scope plus the word matches are scored in the app.
- the two rankings are fused by reciprocal rank (`src/memory/keyword.ts`).

The ledger (`src/memory/ledger.ts`) has everything from the newest 60 meetings, the still-open items of older ones,
and – for a question – the meetings whose items share its words (text index `ledger_text`); the lines the question is
about come first.

Indexes are created at server start (`src/memory/indexes.ts`, online builds, nothing migrated): text indexes, the
newest-rows indexes, `meeting_insights {participantUserIds, startedAt}` for the access scope, and covering indexes for
the cache's data version check. Atlas Vector Search indexes are created by an operator:

```bash
npm run memory:search-indexes              # in the container: node dist/scripts/search-indexes.js
npm run memory:search-indexes -- --create  # creates memory_chunks_vectors and knowledge_vectors (2 of the 3 an M0 cluster allows)
```

then set `MEMORY_VECTOR_INDEX=memory_chunks_vectors` and `KNOWLEDGE_VECTOR_INDEX=knowledge_vectors` once Atlas shows
them READY. An index made from the older definition (filter on `meetingCode` only) makes the new queries fall back:
recreate it.

Measured with `node --expose-gc --import tsx eval/retrieval-bench.ts` (in-memory MongoDB on this laptop, no vector
index; one question; the user sees ~40% of the data):

| rows (chunks + versions each) | excerpt search before → after | documents read | data moved | server heap |
|---|---|---|---|---|
| 5 000 | 335 ms → 190 ms | 5 000 → 1 000 | 20 → 10 MB | 47 → 27 MB |
| 25 000 | 1.2 s → 200 ms | 25 000 → 1 000 | 50 → 10 MB | 132 → 26 MB |
| 100 000 | 4.5 s → 210 ms | 100 000 → 1 000 | 50 → 10 MB | 118 → 28 MB |

Knowledge search: 0.3–0.9 s → ~200 ms. Cache version check (every question): ~290 ms at 25 000 → 25 ms (index only).
A question of common words: 1.7 s → 190 ms. Before, anything older than the newest 5 000 rows was invisible; now
exact words and open tasks are found at any age. Without a vector index, a match by meaning ALONE (no shared word)
is found only among the newest `MEMORY_FALLBACK_WINDOW` rows (~0.17 ms and ~10 KB per row): create the Atlas index
before scopes outgrow that.

Evaluation: `npx tsx eval/memory-eval.ts --reps 3` runs invented multi-meeting scenarios (`eval/scenarios.ts`)
through the real pipeline and model on an in-memory database, and reports accuracy, attribution, hallucination,
leaks, latency, processing failures, retry duplicates and split threads (AI keys from `.env`, or `EVAL_ENV`).
