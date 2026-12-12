import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanLabels, logAttributes, otlpTarget, setTelemetry, startTelemetry, telemetry, type OtelSdk } from '../telemetry/telemetry.js';
import { METRICS } from '../telemetry/catalog.js';

const ON = { AUMEET_OTLP_ENDPOINT: 'https://otlp.example/otlp/', AUMEET_OTLP_AUTH: 'Basic abc' };

/** A fake SDK recording what would be exported; `fail` makes every export fail. */
function fakeSdk(fail = false) {
  const points: Array<{ name: string; value: number; attrs?: Record<string, string> }> = [];
  const logs: unknown[] = [];
  const exporters: Array<{ url: string; headers: Record<string, string>; export: (items: unknown, done: (r: { code: number; error?: Error }) => void) => void }> = [];
  class Exp {
    constructor(public o: { url: string; headers: Record<string, string> }) {
      exporters.push(this as never);
    }
    url = '';
    headers = {};
    export(_items: unknown, done: (r: { code: number; error?: Error }) => void) {
      done(fail ? { code: 1, error: new Error('unreachable') } : { code: 0 });
    }
  }
  const sdk: OtelSdk = {
    resourceFromAttributes: (a) => a,
    MeterProvider: class {
      getMeter() {
        return {
          createCounter: (name: string) => ({ add: (value: number, attrs?: Record<string, string>) => points.push({ name, value, attrs }) }),
          createHistogram: (name: string) => ({ record: (value: number, attrs?: Record<string, string>) => points.push({ name, value, attrs }) }),
          createObservableGauge: () => ({ addCallback: () => {} }),
        };
      }
      async shutdown() {}
      async forceFlush() {}
    } as never,
    PeriodicExportingMetricReader: class {} as never,
    OTLPMetricExporter: Exp as never,
    LoggerProvider: class {
      getLogger() {
        return { emit: (r: unknown) => logs.push(r) };
      }
      async shutdown() {}
      async forceFlush() {}
    } as never,
    BatchLogRecordProcessor: class {} as never,
    OTLPLogExporter: Exp as never,
  };
  return { sdk, points, logs, exporters };
}

afterEach(() => setTelemetry(null));

describe('telemetry: off unless configured', () => {
  it('sends nothing without AUMEET_OTLP_ENDPOINT and AUMEET_OTLP_AUTH, and never loads the SDK', async () => {
    const loadSdk = vi.fn();
    for (const env of [{}, { AUMEET_OTLP_ENDPOINT: ON.AUMEET_OTLP_ENDPOINT }, { ...ON, AUMEET_OTLP_ENDPOINT: 'http://plain.example' }]) {
      const t = await startTelemetry({ service: 'server', env, loadSdk });
      expect(t.enabled).toBe(false);
    }
    expect(loadSdk).not.toHaveBeenCalled();
    expect(otlpTarget({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://x', OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Basic y' })).toBeNull();
  });

  it('an SDK that does not load leaves telemetry off with one warning', async () => {
    const warn = vi.fn();
    const t = await startTelemetry({ service: 'agent', env: ON, loadSdk: async () => Promise.reject(new Error('missing')), warn });
    expect(t.enabled).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    expect(() => telemetry().count('ai_calls_total', { provider: 'groq' })).not.toThrow();
  });
});

describe('telemetry: what may leave the host', () => {
  it('labels only from the catalog; anything that is not a short token becomes "other"', () => {
    expect(cleanLabels('ai_calls_total', { provider: 'groq', task: 'router', outcome: 'ok' })).toEqual({ provider: 'groq', task: 'router', outcome: 'ok' });
    expect(cleanLabels('ai_calls_total', { provider: 'what did we decide about the database?' })).toEqual({ provider: 'other' });
    expect(cleanLabels('ai_calls_total', { provider: 'hana@test.dev' })).toEqual({ provider: 'other' });
    expect(cleanLabels('ai_calls_total', { meetingCode: 'abc-def' } as never)).toBeNull();
    expect(() => cleanLabels('ai_calls_total', { userId: 'u1' } as never, true)).toThrow(/no label "userId"/);
  });

  it('no metric in the catalog has a label that could identify a person or a meeting', () => {
    const forbidden = /user|email|name|meeting|session|code|text|message|id$/i;
    for (const [metric, def] of Object.entries(METRICS)) for (const l of def.labels) expect({ metric, label: l, bad: forbidden.test(l) }).toEqual({ metric, label: l, bad: false });
  });

  it('log records keep only allowlisted fields, with emails and credentials removed', () => {
    const r = logAttributes({
      level: 50,
      msg: 'Jira call failed for hana@test.dev via https://bob:hunter2@host/x and mongodb+srv://u:p@c/db',
      component: 'jira',
      transcript: 'we will lay off ten people',
      userId: 'u1',
      email: 'hana@test.dev',
      err: { message: 'secret detail', stack: 'at …' },
    });
    expect(r.attributes).toEqual({ component: 'jira' });
    expect(r.body).not.toMatch(/hana@|hunter2|u:p@|lay off/);
    expect(r.body).toContain('[email]');
  });
});

describe('telemetry: never in the way', () => {
  it('records through the private providers to the configured endpoint with the Authorization header', async () => {
    const f = fakeSdk();
    const t = await startTelemetry({ service: 'server', env: ON, loadSdk: async () => f.sdk, strict: true });
    expect(t.enabled).toBe(true);
    t.count('ai_calls_total', { provider: 'groq', task: 'router', outcome: 'ok' });
    t.observe('ai_call_seconds', 0.4, { provider: 'groq', task: 'router' });
    t.observe('ai_call_seconds', Number.NaN, { provider: 'groq', task: 'router' });
    expect(f.points).toEqual([
      { name: 'aumeet_ai_calls_total', value: 1, attrs: { provider: 'groq', task: 'router', outcome: 'ok' } },
      { name: 'aumeet_ai_call_seconds', value: 0.4, attrs: { provider: 'groq', task: 'router' } },
    ]);
    expect(f.exporters.map((e) => (e as unknown as { o: { url: string } }).o.url)).toEqual(['https://otlp.example/otlp/v1/metrics', 'https://otlp.example/otlp/v1/logs']);
    expect((f.exporters[0] as unknown as { o: { headers: Record<string, string> } }).o.headers).toEqual({ Authorization: 'Basic abc' });
  });

  it('a failing endpoint: exports are dropped and counted, one warning, nothing thrown', async () => {
    const f = fakeSdk(true);
    const warn = vi.fn();
    await startTelemetry({ service: 'agent', env: ON, loadSdk: async () => f.sdk, warn });
    const done = vi.fn();
    for (let i = 0; i < 3; i++) f.exporters[0]!.export([], done);
    expect(done).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledOnce();
    expect(f.points.filter((p) => p.name === 'aumeet_telemetry_export_failures_total')).toHaveLength(3);
  });
});
