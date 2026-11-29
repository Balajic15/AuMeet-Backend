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
  dependency clashes) and can answer "who owns …" / "what did we decide …" – only from the meeting's own history
  and meetings every signed-in person present may see; with a guest present, only the meeting's own history.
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
  creates the issue after approval (requester or host) – once, with duplicate checks. The draft and preview are in
  the meeting panel. Needs Jira connected in Account → Follow-through → Integrations (project chosen). Screen
  recordings need the recording bucket (`RECORDING_S3_*`).

## Several AI providers, diagnostics and evaluation

- **Providers:** Gemini plus any OpenAI-compatible API (`OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODELS`, see the
  `.env.example` files). Each task is routed (`AI_PROVIDERS`, `AI_ROUTE_<TASK>`); a provider that fails hands the call
  to the next one, and three failures in a row take it out for a minute (circuit breaker). Spoken replies and (with
  `OPENAI_STT_MODEL`) transcription can fall back as well. Embeddings stay on Gemini. Usage per provider/model/task
  is recorded in `ai_usage`.
- **Diagnostics:** `GET /api/health/details` (signed in) – provider health (calls, failures, latency, open circuit,
  last error, route per task), memory-cache hit rate, database stores, and a live check of your Jira connection
  (account, project permissions, sprint support). Per meeting, the voice metrics record what happened to every line
  (`pipeline`: utterance, not_addressed, answered, moment_passed, reply_timeout, stt_restarted …).
- **Memory cache:** answers about earlier meetings, the meeting catalog and meeting evidence are cached per exact
  access set and data version (any change to the meetings or knowledge behind them invalidates) – `memory/cache.ts`.
- **Evaluation** (`eval/`, results in `eval-results/`, `node eval/summary.mjs` → `SUMMARY.md`; LIVE = real APIs):
  server `npx tsx eval/providers-live.ts`, `eval/history-check.ts`, `eval/jira-live.ts` (needs `JIRA_TEST_SITE`,
  `JIRA_TEST_EMAIL`, `JIRA_TEST_TOKEN`, `JIRA_TEST_PROJECT`, optional `JIRA_TEST_ASSIGNEE`, `JIRA_TEST_VERSION`,
  `JIRA_TEST_SPRINT`, `JIRA_TEST_CLEANUP=1` – use a test project, it creates real issues); agent
  `npx tsx eval/video-livekit.ts`, `eval/meeting-live.ts`, `eval/clarify-live.ts`, `eval/camera-check.ts`.

- **Shared devices:** voices on one microphone are told apart by a speaker-embedding model (WeSpeaker ResNet34,
  VoxCeleb, CC-BY-4.0 – `agent/scripts/download-speaker-model.mjs`, downloaded in the Docker build;
  `SPEAKER_MODEL_PATH` to override) with Deepgram's diarization as a fallback. `agent/scripts/patch-deepgram-speakers.mjs`
  restores Deepgram's speaker ids, which the plugin (1.10.1) drops.
- **Costs:** `AI_FREE_KEY_SLOTS="gemini:2,3;openai:1"` (or `freeKeySlots` in the `ai_pricing` document) marks key
  slots on a free tier – their calls count $0 in budgets; the list-price value is shown next to it.
- **Shared memory cache:** with `REDIS_URL`, the memory cache has a second, shared level in Redis (hashed keys,
  encrypted values, same version check); `MEMORY_CACHE_SHARED=off` disables it.

## Architecture

```
Browser (Angular) ──/api──▶ nginx ──▶ server (Express) ──▶ MongoDB Atlas
      │                                   │  ▲
      │ WebRTC (audio/video/chat)         │  └── worker (BullMQ) ◀── Redis
      ▼                                   │        recaps + memory embeddings (Gemini)
 LiveKit Cloud ◀── dispatch in join token ┘
      ▲
      └── agent (LiveKit Agents): Deepgram STT per speaker → Gemini → Cartesia TTS
             live notes → MongoDB + room · proactive interventions · meeting memory
```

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
| Redis | background jobs | `REDIS_URL` (server; provided by Docker Compose) |
| Google / GitHub OAuth | optional social sign-in | `GOOGLE_CLIENT_*`, `GITHUB_CLIENT_*` (server) |

## Run with Docker

```bash
cp server/.env.example server/.env   # fill in
cp agent/.env.example  agent/.env    # fill in
docker compose up --build
```

Open http://localhost:8080. Compose starts `web`, `server`, `worker`, `agent` and `redis`, and wires
`REDIS_URL`, `WEB_URL`, `PUBLIC_API_URL` and `CORS_ORIGINS` itself.

- **OAuth redirect URIs** for Docker: `http://localhost:8080/api/auth/oauth/{google|github}/callback`.
- **LiveKit webhook** (optional, keeps the "Live" badge accurate): `https://<your-domain>/api/livekit/webhook`.

## Deploy to production (HTTPS)

On a server with Docker, with your domain's DNS pointing at it and ports 80 and 443 open:

```bash
DOMAIN=meet.example.com PUBLIC_URL=https://meet.example.com docker compose --profile https up -d --build
```

Caddy gets and renews a Let's Encrypt certificate automatically and serves the app on
`https://meet.example.com`. Then update the redirect URIs and webhook to that domain.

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
