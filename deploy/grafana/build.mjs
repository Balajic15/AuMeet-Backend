#!/usr/bin/env node
/*
 * Writes AuMeet's Grafana dashboards (dashboards/*.json) and alert rules (alerts.yaml) from the metric catalog
 * (shared/telemetry/catalog.ts; design: docs/superpowers/specs/2026-12-12-observability-design.md):
 *   node deploy/grafana/build.mjs
 * Import: Grafana → Dashboards → New → Import → upload a file, pick the Prometheus data source (grafanacloud-…-prom).
 * Series carry job="aumeet/<service>" (server, worker, agent, maaya, host) – how Grafana Cloud maps the OTLP
 * resource (service.namespace/service.name); instance = service.instance.id (one per process).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const DS = { type: 'prometheus', uid: '${datasource}' };

let nextId = 1;
/** A time series panel: targets = [[expr, legend], …]. */
function ts(title, targets, unit = 'short', description = '') {
  return {
    type: 'timeseries',
    title,
    description,
    datasource: DS,
    fieldConfig: { defaults: { unit, min: 0 }, overrides: [] },
    options: { legend: { displayMode: 'list', placement: 'bottom' }, tooltip: { mode: 'multi' } },
    targets: targets.map(([expr, legendFormat], i) => ({ datasource: DS, expr, legendFormat, refId: String.fromCharCode(65 + i) })),
  };
}
/** A single-number panel. */
function stat(title, expr, unit = 'short', thresholds = null, description = '') {
  return {
    type: 'stat',
    title,
    description,
    datasource: DS,
    fieldConfig: {
      defaults: {
        unit,
        thresholds: thresholds ?? { mode: 'absolute', steps: [{ color: 'green', value: null }] },
        color: { mode: 'thresholds' },
      },
      overrides: [],
    },
    options: { reduceOptions: { calcs: ['lastNotNull'] }, colorMode: 'value', graphMode: 'area' },
    targets: [{ datasource: DS, expr, refId: 'A', instant: false }],
  };
}
const red = (from) => ({ mode: 'absolute', steps: [{ color: 'green', value: null }, { color: 'red', value: from }] });
const redBelow = (below) => ({ mode: 'absolute', steps: [{ color: 'red', value: null }, { color: 'green', value: below }] });

/** Lays panels out in rows: stats 6 wide × 4 high, charts 12 wide × 8 high. */
function layout(panels) {
  let x = 0;
  let y = 0;
  let rowH = 0;
  for (const p of panels) {
    const w = p.type === 'stat' ? 6 : 12;
    const h = p.type === 'stat' ? 4 : 8;
    if (x + w > 24) {
      x = 0;
      y += rowH;
      rowH = 0;
    }
    p.id = nextId++;
    p.gridPos = { x, y, w, h };
    x += w;
    rowH = Math.max(rowH, h);
  }
  return panels;
}

function dashboard(uid, title, description, panels) {
  return {
    uid,
    title,
    description,
    tags: ['aumeet'],
    timezone: 'browser',
    schemaVersion: 39,
    version: 1,
    refresh: '1m',
    time: { from: 'now-24h', to: 'now' },
    templating: {
      list: [{ name: 'datasource', label: 'Prometheus', type: 'datasource', query: 'prometheus', current: {}, hide: 0 }],
    },
    panels: layout(panels),
  };
}

const q = {
  p: (quantile, metric, by = '', range = '15m', filter = '') =>
    `histogram_quantile(${quantile}, sum by (le${by ? `, ${by}` : ''}) (rate(${metric}_bucket${filter}[${range}])))`,
};

const dashboards = [
  dashboard('aumeet-platform', 'AuMeet · Platform health', 'Is every service up, is the API healthy, is the host short of memory.', [
    stat('Services reporting', 'count(count by (job) (aumeet_process_resident_memory_bytes{job=~"aumeet/.*"}))', 'short', redBelow(4), 'server, worker, agent, maaya (+ host from monitor.sh). Off-hours: 0 is expected.'),
    stat('API error rate (5xx)', 'sum(rate(aumeet_http_requests_total{status_class="5xx"}[5m])) / clamp_min(sum(rate(aumeet_http_requests_total[5m])), 1e-9)', 'percentunit', red(0.05)),
    stat('Host memory available', 'min(aumeet_host_memory_available_bytes)', 'bytes', redBelow(150 * 1048576)),
    stat('Swap in use', 'max(aumeet_host_swap_used_bytes)', 'bytes'),
    ts('API requests by area', [['sum by (route_group) (rate(aumeet_http_requests_total[5m]))', '{{route_group}}']], 'reqps'),
    ts('API p90 latency by area', [[q.p(0.9, 'aumeet_http_request_seconds', 'route_group', '5m'), '{{route_group}}']], 's'),
    ts('API responses by status class', [['sum by (status_class) (rate(aumeet_http_requests_total[5m]))', '{{status_class}}']], 'reqps'),
    ts('Host memory', [['min(aumeet_host_memory_available_bytes)', 'available'], ['max(aumeet_host_swap_used_bytes)', 'swap used']], 'bytes'),
  ]),
  dashboard('aumeet-maaya', 'AuMeet · Maaya in meetings', 'Joins, speed of her answers, interruptions – timings and counts only.', [
    stat('Meetings now', 'sum(aumeet_meetings_active)'),
    stat('Time to first audio p90 (15 min)', q.p(0.9, 'aumeet_first_audio_seconds'), 's', red(4)),
    stat('Zoom joins failed (24 h)', 'sum(increase(aumeet_zoom_joins_total{outcome!="joined"}[24h]))', 'short', red(1)),
    stat('Replies interrupted (24 h)', 'sum(increase(aumeet_replies_total{outcome="interrupted"}[24h]))'),
    ts('Time to first audio', [[q.p(0.5, 'aumeet_first_audio_seconds'), 'p50'], [q.p(0.9, 'aumeet_first_audio_seconds'), 'p90']], 's', "From the end of someone's speech to Maaya's voice."),
    ts('Time to first audio p90 by voice path', [[q.p(0.9, 'aumeet_first_audio_seconds', 'path'), '{{path}}']], 's', 'live = Gemini Live speaks; pipeline = text model + separate voice.'),
    ts('Speech-to-text delay', [[q.p(0.5, 'aumeet_stt_final_seconds'), 'p50'], [q.p(0.9, 'aumeet_stt_final_seconds'), 'p90']], 's'),
    ts('Replies by outcome (per hour)', [['sum by (outcome) (increase(aumeet_replies_total[1h]))', '{{outcome}}']]),
    ts('Zoom joins by outcome (per hour)', [['sum by (outcome) (increase(aumeet_zoom_joins_total[1h]))', '{{outcome}}']]),
    ts('Meetings finished by outcome (per hour)', [['sum by (platform, outcome) (increase(aumeet_meetings_total[1h]))', '{{platform}} {{outcome}}']]),
  ]),
  dashboard('aumeet-ai', 'AuMeet · AI providers', 'Calls, failures, fallbacks, latency and tokens per provider and task.', [
    stat('AI calls (1 h)', 'sum(increase(aumeet_ai_calls_total[1h]))'),
    stat('Failure ratio (10 min)', 'sum(rate(aumeet_ai_calls_total{outcome!~"ok|ok_fallback"}[10m])) / clamp_min(sum(rate(aumeet_ai_calls_total[10m])), 1e-9)', 'percentunit', red(0.3)),
    stat('Served by a fallback (1 h)', 'sum(increase(aumeet_ai_calls_total{outcome="ok_fallback"}[1h]))'),
    stat('Tokens today', 'sum(increase(aumeet_ai_tokens_total[1d]))'),
    ts('Calls by provider', [['sum by (provider) (rate(aumeet_ai_calls_total[5m]))', '{{provider}}']], 'reqps'),
    ts('Failures by provider and kind', [['sum by (provider, outcome) (rate(aumeet_ai_calls_total{outcome!~"ok|ok_fallback"}[10m]))', '{{provider}} {{outcome}}']], 'reqps'),
    ts('p90 latency by provider', [[q.p(0.9, 'aumeet_ai_call_seconds', 'provider', '10m'), '{{provider}}']], 's'),
    ts('p90 latency by task', [[q.p(0.9, 'aumeet_ai_call_seconds', 'task', '10m'), '{{task}}']], 's'),
    ts('Tokens per hour by provider', [['sum by (provider, direction) (increase(aumeet_ai_tokens_total[1h]))', '{{provider}} {{direction}}']]),
    ts('Calls per hour by task', [['sum by (task) (increase(aumeet_ai_calls_total[1h]))', '{{task}}']]),
  ]),
  dashboard('aumeet-memory-jobs', 'AuMeet · Memory and background jobs', 'Questions about earlier meetings, the job queue, backups.', [
    stat('Questions answered (24 h)', 'sum(increase(aumeet_memory_answers_total{outcome="answered"}[24h]))'),
    stat('Nothing found (24 h)', 'sum(increase(aumeet_memory_answers_total{outcome="nothing_found"}[24h]))'),
    stat('Jobs waiting', 'max(aumeet_queue_jobs{state="waiting"})', 'short', red(10)),
    stat('Since last backup', 'time() - max(aumeet_backup_last_success_timestamp_seconds)', 's', red(26 * 3600)),
    ts('Answer time p90 by path', [[q.p(0.9, 'aumeet_memory_answer_seconds', 'path', '30m'), '{{path}}']], 's', 'cache = served from the answer cache; computed = retrieved and answered.'),
    ts('Answers by outcome (per hour)', [['sum by (outcome) (increase(aumeet_memory_answers_total[1h]))', '{{outcome}}']]),
    ts('Queue', [['max by (state) (aumeet_queue_jobs)', '{{state}}']]),
    ts('Jobs by outcome (per hour)', [['sum by (job, outcome) (increase(aumeet_jobs_total[1h]))', '{{job}} {{outcome}}']]),
    ts('Job duration p90', [[q.p(0.9, 'aumeet_job_seconds', 'job', '1h'), '{{job}}']], 's'),
  ]),
  dashboard('aumeet-resources', 'AuMeet · Resources', 'Memory and CPU per container (monitor.sh) and per process; event-loop delay.', [
    stat('Host memory pressure', 'max(aumeet_host_memory_pressure_ratio)', 'percentunit', red(0.1)),
    stat('Telemetry export failures (1 h)', 'sum(increase(aumeet_telemetry_export_failures_total[1h]))', 'short', red(1)),
    ts('Memory per container', [['max by (container) (aumeet_container_memory_bytes)', '{{container}}']], 'bytes'),
    ts('CPU per container (1 = one core)', [['max by (container) (aumeet_container_cpu_ratio)', '{{container}}']], 'short'),
    ts('Process memory by service', [['sum by (job) (aumeet_process_resident_memory_bytes)', '{{job}}']], 'bytes'),
    ts('Event-loop delay p99 by service', [['max by (job) (aumeet_nodejs_eventloop_lag_seconds)', '{{job}}']], 's', 'A blocked event loop delays audio and replies.'),
  ]),
];

mkdirSync(join(here, 'dashboards'), { recursive: true });
for (const d of dashboards) writeFileSync(join(here, 'dashboards', `${d.uid}.json`), `${JSON.stringify(d, null, 2)}\n`);

// ---- alert rules (Prometheus rule format; load into Grafana Cloud as data-source-managed rules, see README) ----
const rules = [
  ['AuMeetServiceSilent', 'group by (job) (aumeet_process_resident_memory_bytes{job=~"aumeet/.*"} offset 30m) unless group by (job) (aumeet_process_resident_memory_bytes{job=~"aumeet/.*"})', '5m', 'critical',
    '{{ $labels.job }} stopped sending telemetry', 'It reported 30 minutes ago and not now: down, restarting, or its telemetry fails. Expected at the nightly switch-off (mute timing).'],
  ['AuMeetHostLowMemory', 'min(aumeet_host_memory_available_bytes) < 150 * 1024 * 1024', '5m', 'critical',
    'The server has less than 150 MB of memory available', 'Live meetings may stutter or be ended by the kernel. Resources dashboard: which container grew.'],
  ['AuMeetZoomJoinFailures', 'sum(increase(aumeet_zoom_joins_total{outcome!="joined"}[30m])) >= 2', '0m', 'warning',
    'Maaya failed to join Zoom twice in 30 minutes', 'Outcomes on the Maaya dashboard; bot logs: docker compose logs maaya.'],
  ['AuMeetSlowAnswers', `${q.p(0.9, 'aumeet_first_audio_seconds')} > 4 and sum(increase(aumeet_first_audio_seconds_count[15m])) >= 5`, '0m', 'warning',
    "Maaya's answers are slow (p90 time to first audio above 4 s)", 'Check the AI providers dashboard (overload, fallbacks) and host memory.'],
  ['AuMeetProviderFailing', 'sum by (provider) (rate(aumeet_ai_calls_total{outcome!~"ok|ok_fallback"}[10m])) / sum by (provider) (rate(aumeet_ai_calls_total[10m])) > 0.3 and sum by (provider) (increase(aumeet_ai_calls_total[10m])) >= 10', '5m', 'warning',
    'AI provider {{ $labels.provider }} fails more than 30 % of calls', 'Fallback providers take over; a lasting failure means a key, quota or outage problem.'],
  ['AuMeetQueueBacklog', 'max(aumeet_queue_jobs{state="waiting"}) > 10', '15m', 'warning',
    'More than 10 background jobs waiting for 15 minutes', 'Meeting notes and memory are behind; worker logs.'],
  ['AuMeetJobFailed', 'sum by (job) (increase(aumeet_jobs_total{outcome="failed"}[15m])) > 0', '0m', 'warning',
    'Background job {{ $labels.job }} failed', 'Worker logs; failed jobs are retried up to their limit.'],
  ['AuMeetBackupMissing', 'time() - max(aumeet_backup_last_success_timestamp_seconds) > 26 * 3600', '30m', 'critical',
    'No successful backup for more than 26 hours', 'Worker logs (backup job); the restore drill script checks a backup can be read.'],
  ['AuMeetTelemetryFailing', 'sum by (job) (increase(aumeet_telemetry_export_failures_total[30m])) > 0', '0m', 'info',
    'Telemetry from {{ $labels.job }} is partly failing', 'Dashboards may be incomplete. Meetings are not affected.'],
];
const yaml = [
  '# Generated by deploy/grafana/build.mjs – edit there. Prometheus rule format (Grafana Cloud: data-source-managed rules).',
  '# Mute timing to add in Grafana: Mon–Fri 01:00–19:00 Asia/Kolkata (the app is switched off then; see deploy/schedule.sh).',
  'groups:',
  '  - name: aumeet',
  '    interval: 1m',
  '    rules:',
  ...rules.flatMap(([alert, expr, forDur, severity, summary, description]) => [
    `      - alert: ${alert}`,
    `        expr: ${JSON.stringify(expr)}`,
    `        for: ${forDur}`,
    '        labels:',
    `          severity: ${severity}`,
    '        annotations:',
    `          summary: ${JSON.stringify(summary)}`,
    `          description: ${JSON.stringify(description)}`,
  ]),
  '',
].join('\n');
writeFileSync(join(here, 'alerts.yaml'), yaml);
console.log(`wrote ${dashboards.length} dashboards and ${rules.length} alert rules`);
