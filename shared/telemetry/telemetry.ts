/*
 * Metrics and warn/error logs to an OTLP endpoint (Grafana Cloud), for the server, the worker, the agent and the Zoom
 * bot. Each app passes the OpenTelemetry SDK classes in (shared/ has no dependencies of its own), like the Gemini
 * client does with its client factory.
 *
 * Rules (design: docs/superpowers/specs/2026-12-12-observability-design.md):
 *  - nothing is sent without AUMEET_OTLP_ENDPOINT: tests and local runs send nothing;
 *  - our providers are private, never registered as the global OpenTelemetry providers: @livekit/agents records into
 *    the global ones (with conversation content in its traces), and none of that may reach this exporter;
 *  - own variable names instead of OTEL_EXPORTER_OTLP_*: the SDK merges those into every OTLP exporter in the
 *    process, LiveKit's own included, which would send the Grafana credentials elsewhere;
 *  - labels only from the catalog, values short tokens (no spaces): never ids, names, text or messages;
 *  - nothing waits on telemetry and nothing it does throws into the caller; a failed export is dropped and counted.
 */
import { hostname } from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { METRICS, type CounterName, type GaugeName, type HistogramName, type LabelsOf, type MetricName } from './catalog.js';

type Attrs = Record<string, string>;

/** The parts of the OpenTelemetry metrics API used here (structural, so shared/ needs no import). */
interface Meter {
  createCounter(name: string, o: { description: string; unit?: string }): { add(v: number, a?: Attrs): void };
  createHistogram(name: string, o: { description: string; unit?: string; advice?: { explicitBucketBoundaries: number[] } }): { record(v: number, a?: Attrs): void };
  createObservableGauge(name: string, o: { description: string; unit?: string }): { addCallback(cb: (r: { observe(v: number, a?: Attrs): void }) => void): void };
}
interface ExportResult {
  code: number;
  error?: Error;
}
interface Exporter {
  export(items: unknown, done: (r: ExportResult) => void): void;
}
interface Shutdownable {
  shutdown(): Promise<void>;
  forceFlush(): Promise<void>;
}
interface LogEmitter {
  emit(r: { severityNumber: number; severityText: string; body: string; attributes: Attrs }): void;
}

/** The SDK classes an app passes in (@opentelemetry/sdk-metrics, resources, exporter-*-otlp-proto, sdk-logs). */
export interface OtelSdk {
  resourceFromAttributes(attrs: Attrs): unknown;
  MeterProvider: new (o: { resource: unknown; readers: unknown[] }) => Shutdownable & { getMeter(name: string): Meter };
  PeriodicExportingMetricReader: new (o: { exporter: never; exportIntervalMillis: number; exportTimeoutMillis: number }) => unknown;
  OTLPMetricExporter: new (o: { url: string; headers: Attrs; timeoutMillis: number }) => Exporter;
  LoggerProvider: new (o: { resource: unknown; processors: unknown[] }) => Shutdownable & { getLogger(name: string): LogEmitter };
  BatchLogRecordProcessor: new (o: { exporter: never; maxQueueSize: number; maxExportBatchSize: number; scheduledDelayMillis: number; exportTimeoutMillis: number }) => unknown;
  OTLPLogExporter: new (o: { url: string; headers: Attrs; timeoutMillis: number }) => Exporter;
}

export interface TelemetryOptions {
  /** e.g. "server", "worker", "agent", "maaya". */
  service: string;
  version?: string;
  env: Record<string, string | undefined>;
  /** Loads the SDK only when telemetry is on (nothing is imported otherwise). */
  loadSdk: () => Promise<OtelSdk>;
  /** Throw on a label outside the catalog instead of dropping the point (tests). */
  strict?: boolean;
  /** One warning line, at most hourly (failed exports). */
  warn?: (message: string) => void;
}

export type LogLevel = 'warn' | 'error' | 'fatal';

export interface Telemetry {
  readonly enabled: boolean;
  count<K extends CounterName>(name: K, labels?: LabelsOf<K>, by?: number): void;
  observe<K extends HistogramName>(name: K, value: number, labels?: LabelsOf<K>): void;
  /** Read at each export; return one value, or values per label set. */
  gauge<K extends GaugeName>(name: K, read: () => number | null | Array<{ value: number; labels: LabelsOf<K> }>): void;
  log(level: LogLevel, record: Record<string, unknown>): void;
  /** Export now (before exit, tests); never throws. */
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

const VALUE = /^[A-Za-z0-9_.:/-]{1,48}$/;

/** Labels checked against the catalog. Unknown names: an error in strict mode, else the point is dropped. Values that
 * are not short tokens become "other" (a sentence, an email or an error message can never become a label). */
export function cleanLabels(name: MetricName, labels: Record<string, string | undefined> | undefined, strict = false): Attrs | null {
  const allowed: readonly string[] = METRICS[name].labels;
  const out: Attrs = {};
  for (const [k, v] of Object.entries(labels ?? {})) {
    if (!allowed.includes(k)) {
      if (strict) throw new Error(`telemetry: metric ${name} has no label "${k}" (allowed: ${allowed.join(', ') || 'none'})`);
      return null;
    }
    if (v === undefined) continue;
    out[k] = VALUE.test(v) ? v : 'other';
  }
  return out;
}

/** The only fields of a log record that leave the host. */
export const LOG_FIELDS = ['msg', 'component', 'errorKind', 'requestId', 'job', 'task', 'provider'] as const;

/** A pino-style record reduced to the allowlisted fields (strings, cut to 300 characters, credentials in URLs removed). */
export function logAttributes(record: Record<string, unknown>): { body: string; attributes: Attrs } {
  const attributes: Attrs = {};
  for (const k of LOG_FIELDS) {
    const v = record[k];
    if (k === 'msg' || (typeof v !== 'string' && typeof v !== 'number')) continue;
    attributes[k] = String(v).slice(0, 120);
  }
  const msg = typeof record.msg === 'string' ? record.msg : '';
  const body = msg
    .replace(/mongodb(\+srv)?:\/\/\S+/gi, 'mongodb://[redacted]')
    .replace(/\/\/[^/\s:@]+:[^@\s]+@/g, '//[redacted]@')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]')
    .slice(0, 300);
  return { body, attributes };
}

const SEVERITY: Record<LogLevel, number> = { warn: 13, error: 17, fatal: 21 };

class NoTelemetry implements Telemetry {
  readonly enabled = false;
  constructor(private readonly strict = false) {}
  count<K extends CounterName>(name: K, labels?: LabelsOf<K>): void {
    cleanLabels(name, labels, this.strict);
  }
  observe<K extends HistogramName>(name: K, _value: number, labels?: LabelsOf<K>): void {
    cleanLabels(name, labels, this.strict);
  }
  gauge(): void {}
  log(): void {}
  async flush(): Promise<void> {}
  async shutdown(): Promise<void> {}
}

let current: Telemetry = new NoTelemetry();
/** This process's telemetry (a no-op until startTelemetry() turned it on). */
export const telemetry = (): Telemetry => current;
/** Tests: install a recorder or reset. */
export function setTelemetry(t: Telemetry | null): void {
  current = t ?? new NoTelemetry();
}

/** Endpoint and Authorization header from the environment, or null (telemetry off). */
export function otlpTarget(env: Record<string, string | undefined>): { endpoint: string; auth: string } | null {
  const endpoint = env.AUMEET_OTLP_ENDPOINT?.trim().replace(/\/+$/, '');
  const auth = env.AUMEET_OTLP_AUTH?.trim();
  // HTTPS only (the header is a credential); plain HTTP only to this machine (tests, a local receiver).
  if (!endpoint || !auth || !/^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$))/.test(endpoint)) return null;
  return { endpoint, auth };
}

/** Turns telemetry on for this process when AUMEET_OTLP_ENDPOINT/AUTH are set; otherwise leaves the no-op. Never throws. */
export async function startTelemetry(o: TelemetryOptions): Promise<Telemetry> {
  const target = otlpTarget(o.env);
  if (!target) {
    current = new NoTelemetry(o.strict);
    return current;
  }
  try {
    current = new OtlpTelemetry(await o.loadSdk(), target, o);
  } catch (err) {
    o.warn?.(`telemetry: could not start (${(err as Error).message}); continuing without it`);
    current = new NoTelemetry(o.strict);
  }
  return current;
}

class OtlpTelemetry implements Telemetry {
  readonly enabled = true;
  private readonly meter: Meter;
  private readonly logger: LogEmitter;
  private readonly providers: Shutdownable[];
  private readonly counters = new Map<string, { add(v: number, a?: Attrs): void }>();
  private readonly histograms = new Map<string, { record(v: number, a?: Attrs): void }>();
  private lastWarn = 0;

  constructor(sdk: OtelSdk, target: { endpoint: string; auth: string }, private readonly o: TelemetryOptions) {
    const headers = { Authorization: target.auth };
    // One instance per process: several processes of one service (LiveKit job processes) must not overwrite each
    // other's counters. A container id or pid is not personal data.
    const resource = sdk.resourceFromAttributes({
      'service.name': o.service,
      'service.namespace': 'aumeet',
      'service.instance.id': `${hostname()}:${process.pid}`,
      ...(o.version ? { 'service.version': o.version } : {}),
    });
    const metricExporter = this.counted(new sdk.OTLPMetricExporter({ url: `${target.endpoint}/v1/metrics`, headers, timeoutMillis: 5000 }), 'metrics');
    const interval = Math.max(10_000, Number(o.env.AUMEET_OTLP_INTERVAL_MS) || 60_000);
    const meterProvider = new sdk.MeterProvider({
      resource,
      readers: [new sdk.PeriodicExportingMetricReader({ exporter: metricExporter as never, exportIntervalMillis: interval, exportTimeoutMillis: 5000 })],
    });
    const logExporter = this.counted(new sdk.OTLPLogExporter({ url: `${target.endpoint}/v1/logs`, headers, timeoutMillis: 5000 }), 'logs');
    const loggerProvider = new sdk.LoggerProvider({
      resource,
      processors: [new sdk.BatchLogRecordProcessor({ exporter: logExporter as never, maxQueueSize: 200, maxExportBatchSize: 50, scheduledDelayMillis: 10_000, exportTimeoutMillis: 5000 })],
    });
    this.providers = [meterProvider, loggerProvider];
    this.meter = meterProvider.getMeter('aumeet');
    this.logger = loggerProvider.getLogger('aumeet');

    // Every process: its memory and how late its event loop runs (p99 since the last export).
    this.gauge('process_resident_memory_bytes', () => process.memoryUsage.rss());
    const delay = monitorEventLoopDelay({ resolution: 20 });
    delay.enable();
    this.gauge('nodejs_eventloop_lag_seconds', () => {
      const p99 = delay.percentile(99) / 1e9;
      delay.reset();
      return Number.isFinite(p99) ? p99 : null;
    });
  }

  /** A failed export is dropped, counted, and logged at most hourly. */
  private counted<T extends Exporter>(exporter: T, signal: 'metrics' | 'logs'): T {
    const inner = exporter.export.bind(exporter);
    exporter.export = (items, done) =>
      inner(items, (r) => {
        if (r.code !== 0) {
          this.count('telemetry_export_failures_total', { signal });
          if (Date.now() - this.lastWarn > 3_600_000) {
            this.lastWarn = Date.now();
            this.o.warn?.(`telemetry: ${signal} export failed (${r.error?.message ?? 'unknown'}); data dropped, meetings unaffected`);
          }
        }
        done(r);
      });
    return exporter;
  }

  count<K extends CounterName>(name: K, labels?: LabelsOf<K>, by = 1): void {
    try {
      const attrs = cleanLabels(name, labels, this.o.strict);
      if (!attrs) return;
      let c = this.counters.get(name);
      if (!c) this.counters.set(name, (c = this.meter.createCounter(`aumeet_${name}`, { description: METRICS[name].help })));
      c.add(by, attrs);
    } catch (err) {
      if (this.o.strict) throw err;
    }
  }

  observe<K extends HistogramName>(name: K, value: number, labels?: LabelsOf<K>): void {
    try {
      if (!Number.isFinite(value) || value < 0) return;
      const attrs = cleanLabels(name, labels, this.o.strict);
      if (!attrs) return;
      let h = this.histograms.get(name);
      if (!h) {
        const def = METRICS[name];
        h = this.meter.createHistogram(`aumeet_${name}`, { description: def.help, unit: def.unit, advice: { explicitBucketBoundaries: [...def.buckets] } });
        this.histograms.set(name, h);
      }
      h.record(value, attrs);
    } catch (err) {
      if (this.o.strict) throw err;
    }
  }

  gauge<K extends GaugeName>(name: K, read: () => number | null | Array<{ value: number; labels: LabelsOf<K> }>): void {
    const def: { help: string; unit?: string } = METRICS[name];
    this.meter.createObservableGauge(`aumeet_${name}`, { description: def.help, unit: def.unit }).addCallback((r) => {
      try {
        const v = read();
        if (typeof v === 'number') {
          if (Number.isFinite(v)) r.observe(v);
        } else if (Array.isArray(v)) {
          for (const p of v) {
            const attrs = cleanLabels(name, p.labels, this.o.strict);
            if (attrs && Number.isFinite(p.value)) r.observe(p.value, attrs);
          }
        }
      } catch {
        // A gauge that cannot be read this time is left out of this export.
      }
    });
  }

  log(level: LogLevel, record: Record<string, unknown>): void {
    try {
      const { body, attributes } = logAttributes(record);
      this.logger.emit({ severityNumber: SEVERITY[level], severityText: level.toUpperCase(), body, attributes });
    } catch {
      // never into the caller
    }
  }

  async flush(): Promise<void> {
    await Promise.allSettled(this.providers.map((p) => p.forceFlush()));
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled(this.providers.map((p) => p.shutdown()));
  }
}
