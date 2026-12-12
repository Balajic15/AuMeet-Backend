import { afterEach, describe, expect, it } from 'vitest';
import { LAST_BACKUP_KEY, WorkerMetrics } from '../src/services/workerMetrics.js';
import { recordTelemetry } from '../../shared/telemetry/testing.js';
import { setTelemetry } from '../../shared/telemetry/telemetry.js';

afterEach(() => setTelemetry(null));

const MEMINFO = 'MemTotal:        1878016 kB\nMemFree:          100000 kB\nMemAvailable:     614400 kB\nSwapTotal:       4194300 kB\nSwapFree:        4000000 kB\n';
const PRESSURE = 'some avg10=0.00 avg60=2.50 avg300=0.10 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n';

function setup(kvInit: Record<string, string> = {}) {
  const kv = new Map(Object.entries(kvInit));
  const store = { get: async (k: string) => kv.get(k) ?? null, set: async (k: string, v: string) => kv.set(k, v) };
  const queue = { getJobCounts: async () => ({ waiting: 3, active: 1, delayed: 0, failed: 2 }) };
  const read = async (p: string) => (p.endsWith('meminfo') ? MEMINFO : PRESSURE);
  return { kv, m: new WorkerMetrics(queue, store, read) };
}

describe('worker telemetry', () => {
  it('job outcomes and durations by job name', () => {
    const t = recordTelemetry();
    const { m } = setup();
    m.job({ name: 'process-session', processedOn: 1000, finishedOn: 13_500 }, 'ok');
    m.job({ name: 'backup' }, 'failed');
    m.job(undefined, 'failed');
    expect(t.sum('jobs_total', { job: 'process-session', outcome: 'ok' })).toBe(1);
    expect(t.sum('jobs_total', { job: 'backup', outcome: 'failed' })).toBe(1);
    expect(t.points.filter((p) => p.name === 'job_seconds')).toEqual([{ name: 'job_seconds', value: 12.5, labels: { job: 'process-session' } }]);
  });

  it('queue depth, last backup (kept across restarts in Redis) and host memory from /proc', async () => {
    const t = recordTelemetry();
    const { m } = setup({ [LAST_BACKUP_KEY]: '2026-12-12T02:30:00.000Z' });
    m.start(3_600_000);
    await m.refresh();
    m.stop();
    expect(t.readGauge('queue_jobs')).toEqual([
      { value: 3, labels: { state: 'waiting' } },
      { value: 1, labels: { state: 'active' } },
      { value: 0, labels: { state: 'delayed' } },
      { value: 2, labels: { state: 'failed' } },
    ]);
    expect(t.readGauge('backup_last_success_timestamp_seconds')).toBe(Date.parse('2026-12-12T02:30:00.000Z') / 1000);
    expect(t.readGauge('host_memory_available_bytes')).toBe(600 * 1048576);
    expect(t.readGauge('host_memory_pressure_ratio')).toBe(0.025);
  });

  it('a successful backup is remembered for the next worker', async () => {
    recordTelemetry();
    const { m, kv } = setup();
    await m.backupSucceeded(new Date('2026-12-13T02:31:00.000Z'));
    expect(kv.get(LAST_BACKUP_KEY)).toBe('2026-12-13T02:31:00.000Z');
  });

  it('does nothing while telemetry is off', async () => {
    const { m } = setup();
    m.start(10);
    expect((m as unknown as { timer: unknown }).timer).toBeNull();
  });
});
