/*
 * Every metric AuMeet sends to Grafana (docs/superpowers/specs/2026-12-12-observability-design.md), in one place: its
 * kind, unit, and the only labels it may carry. Labels are fixed vocabularies – service, route group, provider, task,
 * outcome – never ids, names, meeting codes, text or error messages (telemetry.ts enforces it).
 */
export type MetricKind = 'counter' | 'histogram' | 'gauge';

export interface MetricDef {
  kind: MetricKind;
  help: string;
  unit?: string;
  labels: readonly string[];
  /** Histogram bucket boundaries (few: every bucket is a series). */
  buckets?: readonly number[];
}

const SECONDS_FAST = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;
const SECONDS_VOICE = [0.25, 0.5, 0.75, 1, 1.5, 2.5, 4, 8] as const;
const SECONDS_JOB = [1, 5, 15, 30, 60, 180, 600, 1800] as const;

export const METRICS = {
  // ---- every process ----
  process_resident_memory_bytes: { kind: 'gauge', help: 'Resident memory of the process', unit: 'By', labels: [] },
  nodejs_eventloop_lag_seconds: { kind: 'gauge', help: 'Event-loop delay, p99 since the last export', unit: 's', labels: [] },
  telemetry_export_failures_total: { kind: 'counter', help: 'Telemetry exports that failed (data dropped)', labels: ['signal'] },

  // ---- server ----
  http_requests_total: { kind: 'counter', help: 'API requests', labels: ['route_group', 'method', 'status_class'] },
  http_request_seconds: { kind: 'histogram', help: 'API request duration', unit: 's', labels: ['route_group'], buckets: SECONDS_FAST },
  memory_answer_seconds: { kind: 'histogram', help: 'Time to answer a question about earlier meetings', unit: 's', labels: ['path'], buckets: SECONDS_FAST },
  memory_answers_total: { kind: 'counter', help: 'Questions about earlier meetings', labels: ['outcome'] },
  zoom_bot_reports_total: { kind: 'counter', help: 'Status reports from the Zoom bot', labels: ['status'] },

  // ---- AI (server and agent) ----
  ai_calls_total: { kind: 'counter', help: 'AI provider calls', labels: ['provider', 'task', 'outcome'] },
  ai_call_seconds: { kind: 'histogram', help: 'AI provider call duration', unit: 's', labels: ['provider', 'task'], buckets: SECONDS_FAST },
  ai_tokens_total: { kind: 'counter', help: 'AI tokens', labels: ['provider', 'task', 'direction'] },

  // ---- worker ----
  jobs_total: { kind: 'counter', help: 'Background jobs run', labels: ['job', 'outcome'] },
  job_seconds: { kind: 'histogram', help: 'Background job duration', unit: 's', labels: ['job'], buckets: SECONDS_JOB },
  queue_jobs: { kind: 'gauge', help: 'Jobs in the memory queue', labels: ['state'] },
  backup_last_success_timestamp_seconds: { kind: 'gauge', help: 'When the last backup succeeded (unix time)', unit: 's', labels: [] },
  host_memory_available_bytes: { kind: 'gauge', help: 'Memory available on the host', unit: 'By', labels: [] },
  host_memory_pressure_ratio: { kind: 'gauge', help: 'Share of the last minute processes waited for memory', labels: [] },

  // ---- agent and Zoom bot ----
  meetings_active: { kind: 'gauge', help: 'Meetings this process is in', labels: [] },
  meetings_total: { kind: 'counter', help: 'Meetings finished', labels: ['platform', 'outcome'] },
  zoom_joins_total: { kind: 'counter', help: 'Zoom join attempts', labels: ['outcome'] },
  first_audio_seconds: { kind: 'histogram', help: "From the end of someone's speech to Maaya's voice", unit: 's', labels: ['path'], buckets: SECONDS_VOICE },
  stt_final_seconds: { kind: 'histogram', help: 'From the end of speech to its final transcript', unit: 's', labels: [], buckets: SECONDS_VOICE },
  replies_total: { kind: 'counter', help: 'Replies Maaya started', labels: ['outcome'] },
  transcript_spool_lines: { kind: 'gauge', help: 'Transcript lines waiting on disk for the database', labels: [] },
  vision_frames_total: { kind: 'counter', help: 'Camera / screen pictures considered', labels: ['kind', 'result'] },

  // ---- host: sent by deploy/monitor.sh (service "host"), listed here so every name lives in one place ----
  container_memory_bytes: { kind: 'gauge', help: 'Memory per container (docker stats)', unit: 'By', labels: ['container'] },
  container_cpu_ratio: { kind: 'gauge', help: 'CPU per container, 1 = one core (docker stats)', labels: ['container'] },
  host_swap_used_bytes: { kind: 'gauge', help: 'Swap in use on the host', unit: 'By', labels: [] },
} as const satisfies Record<string, MetricDef>;

export type MetricName = keyof typeof METRICS;
export type CounterName = { [K in MetricName]: (typeof METRICS)[K]['kind'] extends 'counter' ? K : never }[MetricName];
export type HistogramName = { [K in MetricName]: (typeof METRICS)[K]['kind'] extends 'histogram' ? K : never }[MetricName];
export type GaugeName = { [K in MetricName]: (typeof METRICS)[K]['kind'] extends 'gauge' ? K : never }[MetricName];
export type LabelsOf<K extends MetricName> = Partial<Record<(typeof METRICS)[K]['labels'][number], string>>;
