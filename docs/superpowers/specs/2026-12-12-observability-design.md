# Observability with Grafana Cloud – design

Status: in progress on branch `observability` (2026-12-12); see "Build notes" at the end for what changed from this plan. Owner decision: Grafana Cloud free tier; no monitoring stack on the 1.8 GB host;
telemetry carries counts and timings only and can never disturb a meeting.

## Goal

See in Grafana, for production: is everything up, is Maaya joining and answering quickly, what the AI providers
cost and how often they fail, whether memory and background jobs keep up, and whether the host is short of memory –
with alerts that say what to look at. Without sending meeting content anywhere, and without adding a container.

## What exists (reused, not measured twice)

| Source | Measures | Where it stays |
|---|---|---|
| `agent/src/voicemetrics.ts` (`VoiceMeter`) | time to first audio (decide/speak split), STT latency, interruptions, talking over, abandoned replies, playback gaps | per session in `meeting_insights.voiceMetrics` |
| `ai_usage` (agent `UsageMeter`, server `recordUsage`) | every AI call: provider, model, task, ok, ms, tokens | MongoDB |
| `ProviderRouter` health | calls, failures, latency, open circuit per provider | `/api/health/details` |
| `server/src/services/resourceChecks.ts` | host available memory, memory pressure (the worker reads `/proc`) | watchdog alerts |
| `deploy/monitor.sh` | memory/CPU per container, host memory, swap, pressure, once a minute | `~/aumeet-metrics/*.tsv` on the host |
| `services/alerts.ts` | watchdog: email/webhook alerts, one open alert per key, recovery notices | stays as the independent second channel |
| heartbeats (`service_heartbeats`) | agent/bot alive, AI config fingerprint | MongoDB |

Each becomes a metric at the place where it is already computed.

## Decisions

1. **Push straight from each process to Grafana Cloud's OTLP endpoint.** No collector or Grafana Alloy container
   (100 MB+ on a host with ~650 MB free). Server, worker, agent and Zoom bot each export over HTTP every 60 s.
2. **Official OpenTelemetry packages, metrics only, no auto-instrumentation:** `@opentelemetry/api`,
   `@opentelemetry/sdk-metrics`, `@opentelemetry/exporter-metrics-otlp-http`, `@opentelemetry/resources` in server and
   agent. Auto-instrumentation (patching http, mongodb, redis) is what costs memory and CPU and produces
   high-cardinality data; we instrument the few places that matter by hand. **Acceptance: at most 15 MB more RSS per
   process, measured on the host;** above that, replace the SDK with a small OTLP/JSON exporter in `shared/` (the
   wire format is plain JSON over HTTP).
3. **One helper in `shared/telemetry/`** (types + a no-op fallback, no dependencies of its own, like the rest of
   `shared/`): `counter(name)`, `histogram(name, buckets)`, `gauge(name, read)`, with a **label allowlist** per
   metric. Each app passes its SDK meter in at start. Without `OTEL_EXPORTER_OTLP_ENDPOINT` everything is a no-op –
   local development and tests send nothing.
4. **Telemetry can never hurt a meeting:** export runs on an unref'd timer, 5 s timeout, failures are dropped and
   counted (one warning per hour, not per attempt), memory bounded (cumulative aggregation, no queue of points).
   Nothing in a request, a reply or the voice path waits on telemetry.
5. **No content, no people:** labels come from fixed lists only (service, route group, provider, task, outcome,
   kind). Never user ids, emails, names, meeting codes, session ids, model output, transcript text, error messages
   or URLs with parameters. A test fails if a metric is registered with a label outside its allowlist.
6. **Logs: warnings and errors only, shipped as OTLP logs, fields allowlisted** (`level`, `msg`, `component`,
   `service`, `errorKind`, `requestId`); everything else in the pino record is dropped before sending. Info logs
   stay on the host (rotated, 3 × 10 MB). Messages are already written without content (CLAUDE.md rule 7); the
   allowlist is the second line of defence, plus the existing `redact()` for connection strings.
7. **Traces: not in this step.** Tracing every request would add overhead and data for little gain at this size.
   A `requestId` (server) and the session id (agent) in warn/error logs give correlation. Revisit when a slow path
   needs a trace.
8. **Host metrics from `monitor.sh`:** it already samples once a minute outside every container; it additionally
   posts its numbers as OTLP JSON with `curl` (token from a root-only file on the host). Docker stats are not
   reachable from inside containers, so this is the only cheap source for per-container memory.
9. **Dashboards and alert rules as JSON in the repository** (`deploy/grafana/`), imported once through the Grafana
   UI (or later through its API with a separate token). The existing watchdog keeps sending its own alerts, so an
   outage of Grafana Cloud or of the telemetry path still alerts.

## Metrics (names `aumeet_*`, labels in brackets)

**Server (`service="server"`)**
- `http_requests_total` [route_group, method, status_class] and `http_request_seconds` histogram [route_group] –
  route group = the first path segment after `/api` (≈20 values), never the full path.
- `ai_calls_total` [provider, task, outcome] · `ai_call_seconds` [provider, task] · `ai_tokens_total` [provider,
  task, direction] · `ai_cost_usd_total` [provider, task] (from `ai_pricing`, as `ai_usage` already estimates) ·
  `ai_circuit_open` gauge [provider].
- `memory_answer_seconds` [path: cache | text | vector | fallback] · `memory_answers_total` [outcome: answered |
  nothing_found | failed | refused_scope] · `memory_cache_total` [result: hit | miss].
- `zoom_bot_reports_total` [status: joining | waiting | in_meeting | ended | failed].

**Worker (`service="worker"`)**
- `jobs_total` [job, outcome] · `job_seconds` [job] (process-session, sweep, learn, budgets, backup, retention,
  follow-through, catch-up).
- `queue_jobs` gauge [state: waiting | active | delayed | failed] for the memory queue.
- `backup_last_success_timestamp` gauge · `backup_seconds`.
- `host_memory_available_bytes`, `host_memory_pressure_ratio` (already read by `resourceChecks`).

**Agent and Zoom bot (`service="agent"` / `"maaya"`)**
- `meetings_active` gauge · `meetings_total` [platform, outcome: completed | failed | not_admitted].
- `zoom_joins_total` [outcome: joined | waiting_room_timeout | failed] · `zoom_reconnects_total`.
- `first_audio_seconds` [path: live | fallback] · `decide_seconds` · `stt_final_seconds` – the same numbers
  `VoiceMeter` records.
- `replies_total` [trigger: asked | intervention, outcome: spoken | abandoned | interrupted] ·
  `talked_over_total`.
- `ai_calls_total` / `ai_call_seconds` / `ai_tokens_total` as on the server (from `UsageMeter`).
- `transcript_spool_lines` gauge (lines waiting on disk because the database did not take them).
- `vision_frames_total` [kind: screen | camera, result: skipped_unchanged | analysed | over_limit].

**Every process:** `process_resident_memory_bytes`, `nodejs_eventloop_lag_seconds` (p99 over the minute),
`telemetry_export_failures_total`.

**Host (from `monitor.sh`):** `container_memory_bytes` [container], `container_cpu_ratio` [container],
`host_swap_used_bytes`.

Cardinality budget: roughly 1 500 active series (histograms with 8 buckets; ≈20 route groups × 5 status classes;
≈4 providers × 9 tasks), well inside the free tier's limit (check the current one when the account exists).

## Dashboards (`deploy/grafana/*.json`)

1. **Platform health** – up/down per service, request rate and errors by route group, host memory and swap.
2. **Maaya in meetings** – active meetings, joins and failures, reconnects, time to first audio (p50/p90),
   interruptions and abandoned replies, spool backlog.
3. **AI providers** – calls, failure rate, latency and open circuits per provider and task; tokens and estimated
   cost per day.
4. **Memory and jobs** – answer latency by path, nothing-found rate, cache hits; queue depth, job durations and
   failures; last backup.
5. **Resources** – memory and CPU per container (from `monitor.sh`), event-loop lag, process memory.

## Alerts (Grafana alert rules; the watchdog keeps its own)

| Alert | Condition (initial, tunable) |
|---|---|
| Service silent | no `process_resident_memory_bytes` from a service for 5 min during on-hours |
| Host short of memory | `host_memory_available_bytes` < 150 MB for 5 min |
| Zoom join failures | ≥ 2 failed joins in 30 min |
| Slow answers | p90 `first_audio_seconds` > 4 s over 15 min with ≥ 5 replies |
| Provider failing | failure ratio > 30 % over 10 min with ≥ 10 calls, per provider |
| Queue backlog | waiting memory jobs > 10 for 15 min, or any failed job |
| Backup missing | `backup_last_success_timestamp` older than 26 h |
| Telemetry failing | export failures for 30 min (tells us the dashboards are stale) |

On-hours matter: the schedule switches the app off Mon–Fri 01:00–19:00 IST, so "silent" alerts are muted then.

## Configuration

Standard OpenTelemetry variables, read by the SDK, set in `server/.env` and `agent/.env` (production: through the
deploy skill's stdin method, never printed):
`OTEL_EXPORTER_OTLP_ENDPOINT` (the stack's `https://otlp-gateway-…/otlp`), `OTEL_EXPORTER_OTLP_HEADERS`
(`Authorization=Basic <base64 instanceId:token>`), `OTEL_METRIC_EXPORT_INTERVAL` (60000). `OTEL_SERVICE_NAME` is
set per service in `docker-compose.yml` (server, worker, agent, maaya). `TELEMETRY_LOG_LEVEL` (default `warn`).
Unset endpoint = telemetry off. The AI configuration fingerprint ignores these (not AI settings).

## Tests

- No-op without an endpoint; nothing is sent from tests or local runs.
- Export to an unreachable or slow endpoint: no exception, bounded memory, a meeting-path call is not delayed
  (timing assertion), failures counted.
- Label allowlist: registering or recording a label outside the list throws in tests (and is dropped in production).
- Log filter: a pino record with transcript-like fields, emails, URLs with credentials → only allowlisted fields go
  out; info level is not sent.
- Each instrumented place: the metric moves (in-memory exporter) – HTTP route group mapping, AI call outcome,
  memory answer path, job outcome, Zoom join outcome, first audio from `VoiceMeter`.
- `monitor.sh`: the OTLP JSON it posts (fake curl, like its existing tests); with no token file it posts nothing.
- Measured on the host after deploy: RSS per process before/after (decision 2), export success.

## Rollout

1. Owner creates the Grafana Cloud stack and token (metrics:write, logs:write, traces:write).
2. Build on branch `observability`; tests; local run against the real endpoint with a test service name to check the
   data arrives (no production data involved).
3. Production `.env` change + deploy only after the owner checked it and said "deploy"; then import dashboards and
   alerts, watch one meeting, compare RSS.
4. Rollback: unset `OTEL_EXPORTER_OTLP_ENDPOINT` and recreate the containers (telemetry off, nothing else changes),
   or redeploy the previous version.

## Out of scope

Traces (decision 7), GraphQL (owner: not now), log shipping below warn level, a collector on the host, changing what
the watchdog alerts on.

## Build notes

- **Variable names:** `AUMEET_OTLP_ENDPOINT`, `AUMEET_OTLP_AUTH` (full `Authorization` value), `AUMEET_OTLP_INTERVAL_MS`
  – not `OTEL_EXPORTER_OTLP_*`. The SDK merges those standard variables into every OTLP exporter in the process,
  including the one `@livekit/agents` starts for LiveKit Cloud when session recording is on, which would send the
  Grafana credentials there.
- **Private providers:** `@livekit/agents` records into the global OpenTelemetry providers (its traces can hold
  conversation content). AuMeet's meter and logger providers are never registered globally, so nothing of LiveKit's
  reaches Grafana. Package versions are pinned to the ones `@livekit/agents` 1.10.1 ships (API 1.9.1, SDK 2.12.1,
  exporters 0.220.0): a newer API broke its peer ranges.
- **Memory, measured** (compiled build, after GC): loading the SDK adds ~17 MB RSS to the server and to the worker,
  ~0.7 MB to the agent and the Zoom bot (LiveKit already loads the same modules); recording 300 000 points and five
  exports added ~3 MB more, no growth. Over the 15 MB target by ~2 MB in two processes (~34 MB of ~650 MB free on the
  host). Kept for now; the instrumentation only talks to `shared/telemetry`, so a small own exporter can replace the
  SDK without touching it.
- **Where the agent starts it:** LiveKit runs each meeting in a job process, so telemetry starts in `prewarm` (each
  job process) and flushes on job shutdown; every process has its own `service.instance.id` (host:pid) so processes
  of one service never overwrite each other's counters.
- **Memory answer path** labels are `cache` / `computed` (text/vector/fallback are not visible at that level).
- **Logs:** server and worker send warn/error (production) through the allowlist. The agent logs through
  LiveKit's logger and does not ship logs yet.
- **Verified:** a local run sent metrics and a log to the owner's Grafana Cloud stack (service `aumeet-local-test`)
  and both were accepted.
