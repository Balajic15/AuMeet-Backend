# AuMeet

Video meetings with an AI that actually participates. People meet in the browser (audio, video,
screen share, chat). AuMeet AI joins as a participant: it knows who is speaking, answers when
addressed, can be interrupted at any moment, follows the conversation across languages, tracks
decisions and tasks, speaks up when a decision is left unresolved, and remembers past meetings.

> "Let's use MongoDB." — "I think PostgreSQL is better." — "Okay, let's proceed."
> AuMeet doesn't record MongoDB as the decision. It marks it *Needs confirmation* and, at a natural
> pause, asks: *"Can we confirm which database the team has agreed to use?"*

## What the AI does

| | |
|---|---|
| **Live notes** | Decisions (*Confirmed*, *Suggested*, *Needs confirmation*), tasks with owners and deadlines, open questions, key points, assumptions, and risks and conflicts, all updated during the meeting with transcript evidence. |
| **Copilot** | A quiet panel in the meeting: what's being discussed, off-topic warnings, missing information, questions to ask, what to discuss next, and agenda and time advice. |
| **Speaking up** | At natural pauses it may ask to confirm a decision, find an owner, or clear up a conflict, depending on your settings. |
| **Memory** | Continuity between sessions, earlier decisions and blockers, and "who owns…?" / "what's pending?" across all your meetings (Dashboard → Team, Ask). |
| **Follow-through** | After the meeting: drafted emails, reminders, calendar invites and project-tool tasks. You approve external actions. It also nudges owners about overdue work. |
| **Learning** | Every correction you make (owner, deadline, status, speaker, a missed or wrong item) becomes training data. Recurring mistakes become lessons the note-taker follows, but only with enough independent evidence. Lessons are versioned, expire, and can be rolled back. |
| **Tasks** | Give Maaya an instruction (Tasks page): she plans steps for specialist agents (research, project manager, data analyst, documentation), each using only the tools its profile allows and only what you may see; anything that changes something outside AuMeet (an issue in Jira / Linear / Asana) waits for your approval of the exact preview and runs once. The report keeps what was done apart from what is recommended, with evidence. Design and roadmap: `docs/superpowers/specs/2026-12-12-maaya-tasks-design.md`. |
| **Analytics** | Participation balance, speaking time, agenda completion, time to decide, unresolved items, and task completion over time, with AI recommendations. |

## Operations

- **Backups:** nightly (`BACKUP_CRON`, default 02:30 UTC) the worker writes every collection of every store to
  S3 (`BACKUP_S3_BUCKET`, else the recording bucket) as gzip'd Extended JSON with a manifest, server-side encrypted,
  keeping `BACKUP_RETENTION_DAYS` (14). Run one now: `node dist/scripts/backup-now.js`. Restore:
  `node dist/scripts/restore-backup.js --list`, `--day YYYY-MM-DD` (into separate `*_restore_<day>` databases), or
  `--into-live --yes`.
- **Alerts:** set `ALERT_EMAILS` and/or `ALERT_WEBHOOK_URL` (Slack / Discord / Teams). The worker checks every minute
  that the API answers healthy (`HEALTH_URL`), every store is connected, Redis answers, and the agent worker's heartbeat
  is fresh (`AGENT_HEARTBEAT_MINUTES`); failed background jobs (after retries) alert too. A check alerts after
  `ALERT_AFTER_FAILURES` failures in a row, reminds every `ALERT_REPEAT_MINUTES`, and sends a recovery notice.
- **AI budget:** AI usage is recorded per meeting host (agent and server). Settings → AI → *AI usage and budget* shows
  this month's estimated cost by task and model (with average model time) from a stored price table (`ai_pricing`),
  and sets a monthly budget with email thresholds. "Pause optional features" turns off copilot, screen understanding,
  background memory and unprompted remarks in that host's meetings once the budget is reached.
- **Voice feel:** the agent measures, per meeting, the time from the end of someone's speech to the AI's voice
  starting (split into deciding and speaking), interruptions, talking over people and replies never heard. Shown in
  a meeting's analytics and on the Analytics page.

## Databases

- **AuMeet's own data is split across MongoDB clusters by purpose** (`server/src/db/stores.ts`, mirrored in
  `agent/src/stores.ts`): **core** (accounts, meetings, settings, integrations, audit, follow-through, Jira drafts) in
  `MONGODB_URI`; **conversation** (transcripts, live notes, recordings) in `MONGODB_URL_2`; **memory** (search index,
  knowledge, documents, synced records) in `MONGODB_URL_3`; **files** (Jira attachments, AI usage) in `MONGODB_URL_4`.
  Every model and raw collection goes through its store, so each read goes to the database that holds it. A store
  without a URL stays in the core database. `/api/health` reports each store.
- **Moving an existing install:** stop server, worker and agent, then `node dist/scripts/migrate-stores.js` (copies by
  _id with indexes and verifies counts; safe to re-run). After checking, `--drop-source` removes the core copies.
- **Connected databases (Settings → Data sources):** people connect other MongoDB databases (Atlas on AWS / Azure /
  Google Cloud, self-hosted, compatible servers) for the AI to use. Connection strings are encrypted on the server and
  never returned, logged or put in prompts; private-network targets and AuMeet's own clusters are refused; credentials
  are checked for write access (read-only recommended). The owner chooses collections (description, text / title /
  time fields), an organisation field + value for shared multi-tenant databases (only that organisation's records are
  ever read), and who may use it (emails, domains).
- **Federated answers:** Ask (and Maaya in a meeting, when everyone present may use the source and no guest is
  present) picks relevant collections from their descriptions, queries them in parallel (read-only, time-limited, one
  retry), and cites each record [D1] with source, database, collection, id and time. Duplicates across sources are
  folded; records that disagree are marked and the answer names both. Failing sources are reported, rested after
  repeated failures (exponential cool-down) and never fail the answer; the worker checks health every 5 minutes.
- **Selective sync:** per collection, records can be copied (incrementally by the time field) into the memory store
  for meaning-based search; turning it off deletes the copies. Nothing is copied unless chosen.

## Organisational memory

After each meeting the worker links what it decided, committed to, reported, depends on and left open to what the
team already knows, as versioned **threads** (`knowledge` collection): confirmed, changed, reversed, progressed,
completed, or **in conflict** with what was valid. Every version keeps the transcript lines it rests on.

- **Per-viewer and leak-safe:** a version is visible exactly to the people who may see its source session; "current",
  "what changed" and conflicts are computed only from versions the viewer may see. A conflict does not replace what
  is valid; it waits to be settled.
- **Memory page** (`/memory`): needs attention (conflicts, overdue, blocked, possibly outdated), decisions with their
  history, commitments, projects and people; mark items still valid / outdated / done. Ticking a task off in the
  notes updates it too. Older meetings are added by the worker sweep, oldest first.
- **Ask your meetings** cites every fact ([K1] knowledge, [L1] task status, [X1] excerpt) with a link to the meeting
  and the transcript line; an answer without a valid citation is withheld.
- **In a meeting**, Maaya gets related knowledge as background (to connect old decisions, spot contradictions and
  dependency clashes) and can answer "who owns …" / "what did we decide …". Everything it says is heard by the whole
  room, so it only uses sessions **every person present** may see (`server/src/memory/roomScope.ts`) – see
  *Room privacy* below.
- Review periods and live limits are AI settings (Organisational memory).

## AI providers, screens and Jira

- **API keys and models:** every Gemini key in `GOOGLE_API_KEY`, `GEMINI_API_KEY_2`, `GEMINI_API_KEY_3` … (or
  `GEMINI_API_KEYS=a,b,c`) is used in rotation; a rate-limited key cools down for as long as Google says and the next
  one is used; an invalid key is set aside. Models per task with `GEMINI_MODELS_<TASK>` (`NOTES`, `COPILOT`, `BRAIN`,
  `ROUTER`, `VOICE`, `VISION`, `JIRA`), cheap fast models by default. Usage (calls, failures, tokens, time per task,
  model and key slot) is recorded in `ai_usage`.
- **Shared screens:** when someone shares their screen and allows it, the AI samples a frame a second, compares tiny
  thumbnails, and sends a frame to a vision model only when the picture settled after a meaningful change or someone
  asks ("look at this"). Limits are AI settings. Everyone sees an indicator; the sharer can hide the screen any time.
- **Jira from the conversation:** "Maaya, create a Jira bug for this" starts a draft filled from the talk and the
  screen; Maaya asks only for what is missing, offers a screenshot / screen recording / file, shows a preview, and
  creates the issue after approval – once, with duplicate checks. Who may approve is decided by the server, not the
  model (see *Jira approvals* below). The draft and preview are in
  the meeting panel. Needs Jira connected in Account → Follow-through → Integrations (project chosen). Screen
  recordings need the recording bucket (`RECORDING_S3_*`).

## Several AI providers, diagnostics and evaluation

- **Providers:** Gemini plus any OpenAI-compatible API (`OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODELS`, see the
  `.env.example` files). Each task is routed (`AI_PROVIDERS`, `AI_ROUTE_<TASK>`); a provider that fails hands the call
  to the next one, and three failures in a row take it out for a minute (circuit breaker). Spoken replies and (with
  `OPENAI_STT_MODEL`) transcription can fall back as well. Embeddings stay on Gemini. Usage per provider/model/task
  is recorded in `ai_usage`. The routing, the providers and the AI settings schema are one code base for the server
  and the agent (`shared/`).
- **Same configuration in server and agent:** both read their own `.env`. At start each logs mistakes in its AI
  settings that would otherwise be skipped (a route for a task that does not exist, a provider without a key). The
  agent's heartbeat carries a fingerprint of its AI configuration (hashes only, never keys); the server compares it
  with its own and the watchdog alerts with the names of the settings that differ.
- **Diagnostics:** `GET /api/health/details` (signed in) – provider health (calls, failures, latency, open circuit,
  last error, route per task, configuration problems, agents configured differently), memory-cache hit rate, database stores, and a live check of your Jira connection
  (account, project permissions, sprint support). Per meeting, the voice metrics record what happened to every line
  (`pipeline`: utterance, not_addressed, answered, moment_passed, reply_timeout, stt_restarted …).
- **Memory cache** (`memory/cache.ts`, `memory/answer.ts`): answers about earlier meetings, the meeting catalog and
  meeting evidence are cached. An answer's key is: the exact set of sessions it may use (a hash), the day ("last
  week" moves), the live meeting, **who asked** ("my tasks"), the **answering logic version** (a hash of the prompts
  and the model routing – a new prompt or model never reuses old answers) and the question. Every entry also carries
  the data version of those sessions and their knowledge; any change makes it stale. Answers that include connected
  databases are never cached.
- **Evaluation** (`eval/`, results in `eval-results/`, `node eval/summary.mjs` → `SUMMARY.md`; LIVE = real APIs):
  server `npx tsx eval/providers-live.ts`, `eval/history-check.ts`, `eval/jira-live.ts` (needs `JIRA_TEST_SITE`,
  `JIRA_TEST_EMAIL`, `JIRA_TEST_TOKEN`, `JIRA_TEST_PROJECT`, optional `JIRA_TEST_ASSIGNEE`, `JIRA_TEST_VERSION`,
  `JIRA_TEST_SPRINT`, `JIRA_TEST_CLEANUP=1` – use a test project, it creates real issues); agent
  `npx tsx eval/video-livekit.ts`, `eval/meeting-live.ts`, `eval/clarify-live.ts`, `eval/camera-check.ts`,
  `eval/room-live.ts` (real people join and leave a LiveKit room; the server's room-privacy and approval rules follow
  LiveKit's presence, not the agent's report).
- **Cross-user access** (`server/tests/cross-user-access.test.ts`): every API route, read from the source, is called
  by a signed-in stranger with someone else's ids (meeting, session, notes items, draft, attachment, document,
  recording, knowledge, action, data source, integration) after joining that meeting late; no response may contain
  the owner's private marker and none of her data may change. New routes are covered automatically.

- **Shared devices:** voices on one microphone are told apart by a speaker-embedding model (WeSpeaker ResNet34,
  VoxCeleb, CC-BY-4.0 – `agent/scripts/download-speaker-model.mjs`, downloaded in the Docker build;
  `SPEAKER_MODEL_PATH` to override) with Deepgram's diarization as a fallback. `agent/scripts/patch-deepgram-speakers.mjs`
  restores Deepgram's speaker ids, which the plugin (1.10.1) drops.
- **Costs:** `AI_FREE_KEY_SLOTS="gemini:2,3;openai:1"` (or `freeKeySlots` in the `ai_pricing` document) marks key
  slots on a free tier – their calls count $0 in budgets; the list-price value is shown next to it.
- **Shared memory cache:** a second, shared level in its own Redis (`MEMORY_CACHE_REDIS_URL`; Compose runs
  `redis-cache` with `allkeys-lru` and a memory cap) – hashed keys, encrypted values, same version check. Without
  it, the queue's Redis is used with a TTL on every entry and large values left out. `MEMORY_CACHE_SHARED=off`
  disables it.

## Architecture

```
Browser (Angular) ──/api──▶ Caddy ─▶ nginx ──▶ server (Express) ──▶ MongoDB Atlas (4 stores)
      │                     (/api/internal → 404)    │  ▲
      │ WebRTC (audio/video/chat)                    │  └── worker (BullMQ) ◀── redis (queue, noeviction)
      ▼                                              │        recaps · memory · knowledge · sweeps
 LiveKit Cloud ◀── dispatch in join token ───────────┘        redis-cache (memory cache, allkeys-lru)
      ▲
      └── agent (LiveKit Agents): Deepgram STT per speaker → Gemini → Cartesia TTS
             live notes → MongoDB + room · server's internal API (signed, Docker network only)
```

### Room privacy (what the AI may say out loud)

- The AI speaks to everyone in the room, so its limit is what **every person present** may see – not what the host
  or the person asking may see. The server decides (`memory/roomScope.ts`); the agent only asks, for answers
  (`/memory/ask`), background knowledge (`/memory/context`) and even its own summaries of earlier sessions and
  carry-over (`/memory/scope`).
- **Who is present** comes from LiveKit's own participant list, merged with the agent's view (someone the agent has
  not noticed yet still narrows it). When someone joins, the agent drops everything from earlier meetings at once
  and reloads only what the server allows for the new room.
- **Guests, phone participants and shared devices** count as people without access: nothing from earlier sessions
  is said while one is present. Telling voices apart on a shared laptop is only used to label who spoke, never to
  grant access.
- **Explicit sharing:** the host can let the AI talk about this meeting's own earlier sessions (and the meeting it
  follows up on) in front of everyone, guests included – Prepare → *Let the AI talk about earlier sessions…*
  (`settings.shareHistoryInRoom`, off by default). Other meetings are never widened this way. When something is held
  back, the AI says some sessions are private rather than pretending they do not exist.
- **If LiveKit cannot be asked** who is present, nothing private is shared (and approvals in the meeting are refused).
- **Provenance:** everything from other sessions is tagged with their ids – the summaries and carry-over in the AI's
  instructions, background knowledge, answers of the past-meetings tool, links in the live notes (a decision that
  contradicts an earlier one, a repeated blocker), and every AI reply said while such content was in its context.
  When someone joins, the agent at once stops what it is saying or about to say, removes those answers and replies
  from its conversation context, drops the links and copilot hints from the notes everyone sees, discards answers
  and remarks prepared for the room before, and only then reloads what the server allows for the new room.
- **Read later:** AI replies are stored in the transcript with their source sessions. A reader sees such a line, and
  a notes link to an earlier meeting, only if they may see every source session ("The AI referred to an earlier
  meeting you do not have access to" otherwise); untagged links from older notes only the host. Recaps, follow-up
  emails, search chunks and knowledge are built only from the session's own content (`memory/provenance.ts`).
- Tests: `server/tests/room-privacy.test.ts`, `agent/tests/orgmemory.test.ts`, `agent/tests/continuity.test.ts`.

### Jira approvals

- Enforced in `server/src/services/issues.ts` (`authorizeApproval`), whatever the model concluded: the approver
  must be the meeting's **host** or the **signed-in** person who asked (never a guest), their account must match the
  LiveKit identity the approval came from, and they must be **in the room now** (LiveKit's list; if LiveKit cannot be
  asked, approval in the meeting is refused – the panel still works). A spoken "yes" from a **shared device** is not
  accepted (typing in chat or clicking in the panel is).
- **Approval is tied to the exact preview:** a fingerprint of everything that would reach Jira (`draftHash`: type,
  fields, links, attachments, the target issue and requested changes) is stored when the preview is read out and
  sent with the panel's draft. The server only creates / applies when the approval carries the fingerprint of the
  draft as it is now; anything changed after the preview → 409, the new version is read back and approved again.
  The approval (account, how, fingerprint) is stored on the draft.
- Tests: `server/tests/jira-workflow.test.ts` (*who may approve …*), `agent/tests/jira-flow.test.ts`.

### From meeting to memory, without depending on one signal

- At the end of a meeting the agent: lets each speech-to-text stream finish the words it already heard
  (`ParticipantListener.finish`), waits for those lines to reach the transcript, flushes the transcript, and then
  writes **"transcript complete"** (`transcriptCompleteAt`, with line counts). The worker processes a session only
  after that marker – or, if the agent died first, `TRANSCRIPT_GRACE_MS` (10 min) after the session ended or its
  room closed.
- **Missed webhook / crashed agent:** the worker's sweep (every `MEMORY_SWEEP_SECONDS`) finds open sessions nobody
  updated for 10 minutes and asks LiveKit whether the room still runs (or sees that a newer session replaced it); if
  not, the session is closed and processed after the grace period. `room_finished` from the webhook does the same
  sooner. Last resort: 2 h without any update.
- **Exactly-once enough:** one job per session id (a finished or failed job is removed before re-queueing), and every
  step is safe to re-run: recap and search chunks are replaced, the session's knowledge versions are replaced,
  follow-up emails and follow-through plans are claimed once, the Jira link in the notes is written once.
- **What can still be lost:** transcript lines the database did not take are retried and also written to the spool
  (`agent/src/spool.ts`): a named volume (`agent-spool`, kept when a container is removed), one folder per agent
  process with a heartbeat, owner-only files. Nobody touches a live process's folder; when its heartbeat is stale the
  worker (every sweep, so nothing waits for the next meeting) or another agent claims it with an atomic rename,
  uploads it (idempotently) and the session is processed again. Account deletion purges spooled lines of the
  deleted meetings.
  Lost are: audio the speech-to-text service had not turned into words when the agent process died, and lines that
  could be neither stored nor written to disk; those counts are kept with the session (`transcriptLost`), and a
  session processed without the marker is flagged `transcriptIncomplete`.
- Tests: `server/tests/processing-recovery.test.ts`, `agent/tests/meeting-end.test.ts`.

### Internal API (agent → server)

- `/api/internal/*` is never served publicly. nginx returns 404 for any spelling of it (case-insensitive, extra
  slashes, `%xx`-encoded, dot segments – checked against the real nginx image), and the server itself refuses any
  request that came through the proxy (`X-Forwarded-For` / `X-Real-IP`) or whose path is not exactly
  `/api/internal/…` (Express matches routes case-insensitively). Caddy only proxies to nginx; the server's port is not
  published. The agent calls `http://server:4000` on the Docker network.
- Each request is signed: `x-aumeet-signature: t=<unix>,v1=HMAC-SHA256(secret, "<t>.<body>")`, valid for 5 minutes,
  failures audited. `INTERNAL_API_SECRET` is **required in production** (same value in both `.env` files; server and
  agent refuse to start without it). `INTERNAL_API_SECRET_PREVIOUS` is accepted too while rotating;
  `INTERNAL_API_ACCEPT_LIVEKIT_SECRET=true` accepts agents that still sign with the LiveKit secret (migration only).
  A valid signature does not let the agent decide access: approvals and room scope are checked by the server.
- **Compatibility while old agents drain:** new request fields are optional on the server; an agent states its
  protocol version (`x-aumeet-agent-api`). What an older agent cannot provide fails safely – an approval without the
  preview fingerprint is refused (409), never accepted. Protocol changes are deployed with `deploy/deploy.sh
  --idle-only` (refuses while meetings run).

### Four MongoDB stores

- **Why:** by purpose and growth – `core` (accounts, meetings, settings, integrations, audit, Jira drafts; small,
  critical), `conversation` (transcripts, live notes, recordings; written continuously during meetings), `memory`
  (search chunks, knowledge, documents; large vectors, rebuildable from the conversation store), `files` (binary
  attachments, AI usage logs; bulky). One cluster's size limit, load or outage does not take down the rest, and each
  can be sized and backed up on its own. A single-cluster setup still works (stores without a URL live in core).
- **No cross-store transactions,** so every multi-store write is ordered and repeatable instead: a derived record is
  written before its marker (chunks, then `memoryIndexedAt`; a crash in between just means re-processing); Jira:
  the draft is claimed before Jira is called, and the notes link is written idempotently.
- **Deletion:** an account deletion first records what has to go (`account_deletions` in core, with the meeting
  codes), then deletes content in every store, then the meetings, then the account. If one store fails, the request
  fails, the record stays, and the worker's sweep repeats the deletion until it completes
  (`services/account.ts`, test in `server/tests/account.test.ts`). Retention (`DATA_RETENTION_DAYS`) is repeatable
  the same way.
- **Recovery:** the nightly backup dumps every store with a manifest; a restore goes into separate databases per day
  first. Stores are dumped one after another, so a restore can be minutes apart between stores; references between
  them are by id and reads tolerate a missing counterpart (access is checked from the session itself).

### Operations

- **Restore drill:** `node dist/scripts/restore-drill.js [--day …]` restores a backup into separate
  `<db>_restore_<day>` databases, checks every collection against the manifest (counts, id types) and drops them
  again; exit code 0 = restorable. Run it after changing the backup code and periodically (it writes temporary
  databases next to the live ones, so it is not scheduled automatically).
- **Uptime from outside:** `.github/workflows/uptime.yml` checks every 10 minutes from GitHub's runners – API and every
  database healthy, web app served, internal API blocked, certificate valid 14+ days – so a dead host is reported
  (GitHub emails failed runs). `UPTIME_URL` repository variable to point it elsewhere.
- **Backups and alerts:** see *Operations* above (nightly S3 backup of every store, restore script; alerts for API,
  stores, Redis, agent heartbeat, failed jobs, sessions that could not be turned into memory (`memory:stuck`), and
  the queue Redis evicting keys or above `REDIS_MEMORY_ALERT_RATIO` of its memory).
- **Voice latency:** per meeting and across meetings, p50 / p90 / p95 from end of speech to the AI's voice, split
  into deciding, model and voice (Insights → analytics, Analytics page); an email to the host when a reply is slower
  than the AI setting.
- **One host:** limits and CPU weights in `docker-compose.yml` keep the worker (lowest weight, capped) from slowing
  the live agent (highest weight); `AGENT_CPUS`, `WORKER_CPUS`, `SERVER_CPUS` and `*_MEMORY` tune them. When load
  grows, move the agent to its own host first (it only needs outbound access to LiveKit, the APIs and MongoDB, plus
  `AUMEET_API_URL` reachable privately).
- **Deploy and rollback:** `deploy/deploy.sh [--idle-only] [commit]` first checks `INTERNAL_API_SECRET` in both
  `.env` files and that the host has memory for a second agent (the running agent's measured memory + 256 MB;
  `AGENT_MEMORY_MB` overrides), builds
  everything (a failed build changes nothing), replaces server / worker / web, then starts the new agent **next to**
  the old one and only after it registered sends the old one SIGTERM – LiveKit gives it no new meetings and it lets
  the running ones finish. `AGENT_DRAIN_MINUTES` (agent, default 180) and `AGENT_STOP_GRACE` (Docker, default 185m)
  must both cover the longest meeting. `--idle-only` (for protocol changes, and the first deploy of this version)
  refuses while any meeting has people in it (`node dist/scripts/live-rooms.js`) and replaces the agent directly.
  The previous commit is kept in `deploy/.previous`; rollback is `deploy/deploy.sh $(cat deploy/.previous)`.
  After a healthy deploy, build cache beyond `BUILD_CACHE_KEEP` (2gb, most recently used kept) and dangling images
  are removed.
- **Memory on a small host:** the agent keeps `AGENT_IDLE_PROCESSES` (1) meeting processes waiting and does not
  start the framework's local end-of-turn model (`AGENT_LOCAL_TURN_DETECTOR=false`; turns are decided by AuMeet).
  Each Node process has a heap limit below its container limit (`SERVER_HEAP_MB` 700, `WORKER_HEAP_MB` 550,
  `AGENT_HEAP_MB` 1024 per agent process), so it collects garbage before Docker would kill it.
- **Free storage options (settings only):** backups and recordings can go to Cloudflare R2 (10 GB free, no egress
  fees): `RECORDING_S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com`, `RECORDING_S3_REGION=auto`, an R2
  access key in `RECORDING_S3_ACCESS_KEY` / `RECORDING_S3_SECRET`. The four stores can each be a free MongoDB Atlas
  M0 cluster (512 MB, one per Atlas project) while small – set the store URLs (see *Four MongoDB stores*).

| Folder | What | Docs |
|---|---|---|
| `web/` | Angular 22 app: auth, dashboard, lobby, meeting room, notes, My tasks, Ask | — |
| `server/` | Express 5 API + background worker (recaps, memory, follow-through, learning) | [server/README.md](server/README.md) |
| `agent/` | The AI participant | [agent/README.md](agent/README.md) |

## Services you need

| Service | Used for | Env |
|---|---|---|
| MongoDB Atlas | accounts, meetings, transcripts, insights, memory | `MONGODB_URI` (server, agent) |
| LiveKit Cloud | real-time audio/video, agent dispatch | `LIVEKIT_*` (server, agent) |
| Deepgram | speech-to-text | `DEEPGRAM_API_KEY` (agent) |
| Google AI Studio | Gemini reasoning + embeddings | `GOOGLE_API_KEY` (agent, server) |
| Cartesia | the AI's voice | `CARTESIA_API_KEY` (agent) |
| Redis | background jobs (`redis`, noeviction) and the shared memory cache (`redis-cache`) | `REDIS_URL`, `MEMORY_CACHE_REDIS_URL` (server; provided by Docker Compose) |
| Google / GitHub OAuth | optional social sign-in | `GOOGLE_CLIENT_*`, `GITHUB_CLIENT_*` (server) |

## Run with Docker

```bash
cp server/.env.example server/.env   # fill in
cp agent/.env.example  agent/.env    # fill in
docker compose up --build
```

Open http://localhost:8080. Compose starts `web`, `server`, `worker`, `agent`, `redis` and `redis-cache`, and wires
`REDIS_URL`, `WEB_URL`, `PUBLIC_API_URL` and `CORS_ORIGINS` itself.

- **OAuth redirect URIs** for Docker: `http://localhost:8080/api/auth/oauth/{google|github}/callback`.
- **LiveKit webhook** (optional, keeps the "Live" badge accurate): `https://<your-domain>/api/livekit/webhook`.

## Deploy to production (HTTPS)

On a server with Docker, with your domain's DNS pointing at it and ports 80 and 443 open:

```bash
DOMAIN=meet.example.com PUBLIC_URL=https://meet.example.com docker compose --profile https up -d --build
```

Caddy gets and renews a Let's Encrypt certificate automatically and serves the app on
`https://meet.example.com`. Then update the redirect URIs and webhook to that domain. Later updates:
`deploy/deploy.sh` (see *Operations* under Architecture) – it keeps running meetings alive.

### Production checklist

| | Item |
|---|---|
| 🔑 | **Rotate every key** that was ever shared in chat or committed anywhere (MongoDB password, LiveKit, Gemini, Deepgram, Cartesia, Upstash). |
| 🔑 | A long random `JWT_SECRET` (changing it signs everyone out). |
| 🌐 | HTTPS (Caddy profile above or your own proxy). Camera, mic and secure cookies need it. |
| ✉️ | `SMTP_URL` + `MAIL_FROM` so password reset, email confirmation and invitations send email. Then consider `REQUIRE_EMAIL_VERIFICATION=true`. |
| 🎥 | Recording (optional): an S3/R2/MinIO bucket in `RECORDING_S3_*`. Recordings use LiveKit Egress, which is included in LiveKit Cloud. |
| 🔒 | MongoDB Atlas: restrict network access to your server's IP; use a database user scoped to the `aumeet` database. |
| 🔒 | Google/GitHub OAuth apps (optional) with redirect URIs on your domain. |
| 🗑️ | `DATA_RETENTION_DAYS` if you want old transcripts and notes deleted automatically. |
| 📈 | Optional: Atlas Vector Search index for memory search at scale (`server/README.md`). |
| 🔔 | LiveKit webhook to `https://<domain>/api/livekit/webhook`. |
| 📋 | Logs are JSON (pino) on stdout, with request ids. Ship them to your log platform. |

### Security built in

- Sessions are **httpOnly, SameSite cookies**. Page scripts never see a token. Cookie writes need a
  CSRF header. Changing your password or "sign out everywhere" revokes all sessions.
- Rate limits on login, sign-up, password reset, invitations and AI questions.
- Strict Content-Security-Policy, Permissions-Policy (camera/mic for this site only), no framing.
- Password-reset tokens are single-use, stored hashed, and expire after 30 minutes. Account deletion
  removes hosted meeting data and anonymises the person elsewhere.
- Privacy: anyone can opt out of AI transcription (in the lobby or the meeting). The AI then doesn't
  process their audio or chat at all. While a meeting is recorded, everyone sees a REC badge.
- Hosts can use a waiting room (admit or deny each person), lock the meeting, and mute or remove people.
- **Per-session access**: on a recurring link, people see the notes, transcript, recordings, memory and analytics of
  the sessions they attended (the AI saw them, or they joined during it), not every session of the link. The host sees all.
- **Identity**: participants can't impersonate others. The server signs each participant's name, role and account
  into the join token; the AI ignores names, roles or account ids changed in the room, and marks changed names as
  unverified. The UI derives "host" from the token identity, never from editable metadata.
- **Audit log** (`audit_events`, kept `AUDIT_RETENTION_DAYS`, default 365): every successful change, failed sign-in,
  and every view or download of a transcript or recording. Hosts see a meeting's trail on its notes page (Activity);
  everyone can read their own sign-in history (`GET /api/auth/audit`).
- **Webhooks**: LiveKit webhooks are signature-checked and replay-protected (each event id is processed once).
  Outgoing project-tool webhooks are signed (`X-AuMeet-Signature: v1=HMAC-SHA256(secret, "<timestamp>.<body>")`,
  `X-AuMeet-Timestamp`, `X-AuMeet-Event-Id`), go only to public HTTPS addresses (checked at connect time, so DNS
  can't be re-pointed), and never follow redirects.
- **Prompt injection**: everything participants say or write, and anything derived from it (notes, documents, earlier
  meetings, corrections), reaches the model fenced as data the model must not obey; fake fence markers are
  neutralised. Messages sent without review (reminders, overdue nudges) have links, addresses and phone numbers
  stripped; emails and invites always need the host's approval.

## Run for development

```bash
cd server && npm install && npm run dev      # API on :4000
cd server && npm run worker                  # background jobs (needs Redis)
cd agent  && npm install && npm run dev      # AI participant
cd web    && npm install && npm start        # http://localhost:4200 (proxies /api to :4000)
```

Tests: `npm test` in `server/` and `agent/` (in-memory MongoDB and fake AI models, so no API
keys needed), and `npx ng test --watch=false` in `web/`. CI (`.github/workflows/ci.yml`) runs all
of them, plus the production build and the Docker images, on every push and pull request.
