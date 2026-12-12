# Grafana Cloud: dashboards and alerts

Generated from the metric catalog (`shared/telemetry/catalog.ts`) by `node deploy/grafana/build.mjs`: change the
script, run it, commit the output. `shared/tests/grafana.test.ts` fails when a dashboard or alert queries a metric
the catalog doesn't define. Design: `docs/superpowers/specs/2026-12-12-observability-design.md`.

| File | What |
|---|---|
| `dashboards/aumeet-platform.json` | services reporting, API traffic / errors / latency, host memory and swap |
| `dashboards/aumeet-maaya.json` | meetings now, time to first audio (live voice vs pipeline), speech-to-text delay, replies, Zoom joins |
| `dashboards/aumeet-ai.json` | AI calls, failures, fallbacks, latency and tokens by provider and task |
| `dashboards/aumeet-memory-jobs.json` | questions about earlier meetings, job queue, job outcomes, last backup |
| `dashboards/aumeet-resources.json` | memory and CPU per container (`monitor.sh`), process memory, event-loop delay |
| `alerts.yaml` | 9 alert rules (Prometheus format) |

## What sends the data

| Sender | Service (`job` label) | Configured by |
|---|---|---|
| server, worker | `aumeet/server`, `aumeet/worker` | `AUMEET_OTLP_ENDPOINT` + `AUMEET_OTLP_AUTH` in `server/.env` |
| agent, Zoom bot | `aumeet/agent`, `aumeet/maaya` | the same two in `agent/.env` |
| `deploy/monitor.sh` (cron) | `aumeet/host` | `~/.aumeet-otlp/endpoint` and `~/.aumeet-otlp/headers` (`Authorization: Basic …`, chmod 600) |

The access policy token needs only `metrics:write` and `logs:write`. Nothing is sent while these are unset.

## Import

1. **Dashboards:** Grafana → Dashboards → New → Import → upload each JSON file → pick the Prometheus data source
   (`grafanacloud-<stack>-prom`). Re-importing a newer file with the same uid replaces the dashboard.
2. **Alerts:** Alerting → Alert rules → New alert rule → for each rule in `alerts.yaml`, paste `expr` as the query
   (data source `grafanacloud-<stack>-prom`), set the condition to "is above 0" on the query result, the pending
   period to `for`, and copy the summary/description. Or load the file as data-source-managed rules with
   `mimirtool rules load deploy/grafana/alerts.yaml` (needs a token with `rules:write`).
3. **Contact point:** Alerting → Contact points → email (free tier).
4. **Mute timing:** Mon–Fri 01:00–19:00 Asia/Kolkata (the app is switched off then, `deploy/schedule.sh`), on the
   notification policy, so the nightly stop doesn't fire `AuMeetServiceSilent`.

Logs (warnings and errors from server and worker): Explore → `grafanacloud-<stack>-logs` →
`{service_name="server"}`.
