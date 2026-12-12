import { cleanLabels, setTelemetry, type Telemetry } from './telemetry.js';
import type { MetricName } from './catalog.js';

export interface RecordedPoint {
  name: MetricName;
  value: number;
  labels: Record<string, string>;
}

/** Tests: installs a telemetry that records points in memory (labels checked strictly) and returns it. */
export function recordTelemetry(): Telemetry & { points: RecordedPoint[]; logs: Array<{ level: string; record: Record<string, unknown> }>; sum(name: MetricName, labels?: Record<string, string>): number } {
  const points: RecordedPoint[] = [];
  const logs: Array<{ level: string; record: Record<string, unknown> }> = [];
  const push = (name: MetricName, value: number, labels?: Record<string, string | undefined>) => points.push({ name, value, labels: cleanLabels(name, labels, true) ?? {} });
  const t = {
    enabled: true,
    points,
    logs,
    count: (name: MetricName, labels?: Record<string, string | undefined>, by = 1) => push(name, by, labels),
    observe: (name: MetricName, value: number, labels?: Record<string, string | undefined>) => push(name, value, labels),
    gauge: () => {},
    log: (level: string, record: Record<string, unknown>) => logs.push({ level, record }),
    flush: async () => {},
    shutdown: async () => {},
    sum: (name: MetricName, labels: Record<string, string> = {}) =>
      points.filter((p) => p.name === name && Object.entries(labels).every(([k, v]) => p.labels[k] === v)).reduce((s, p) => s + p.value, 0),
  };
  setTelemetry(t as unknown as Telemetry);
  return t as never;
}
