import { describe, expect, it } from 'vitest';

const { parseMeminfo, parsePressure, hostMemoryCheck, jobBacklogCheck } = await import('../src/services/resourceChecks.js');

// /proc/meminfo and /proc/pressure/memory as the production host showed them (2026-12-09, idle).
const MEMINFO_IDLE = `MemTotal:        1878016 kB
MemFree:          100352 kB
MemAvailable:     648192 kB
Buffers:           20480 kB
Cached:           700416 kB
SwapTotal:       4194300 kB
SwapFree:        4002816 kB
`;
const PSI_IDLE = `some avg10=0.00 avg60=0.00 avg300=0.00 total=4665674351
full avg10=0.00 avg60=0.00 avg300=0.00 total=3985315162
`;
const meminfo = (availableKb: number, swapFreeKb = 4002816) =>
  MEMINFO_IDLE.replace(/MemAvailable:\s+\d+/, `MemAvailable: ${availableKb}`).replace(/SwapFree:\s+\d+/, `SwapFree: ${swapFreeKb}`);
const psi = (some60: number) => PSI_IDLE.replace(/^some avg10=[\d.]+ avg60=[\d.]+/, `some avg10=${some60} avg60=${some60}`);
const reader = (files: Record<string, string | Error>) => async (path: string) => {
  const f = files[path];
  if (f === undefined || f instanceof Error) throw f ?? new Error(`ENOENT ${path}`);
  return f;
};

describe('host memory (read inside the worker container: /proc shows the whole host)', () => {
  it('parses /proc/meminfo into MB', () => {
    expect(parseMeminfo(MEMINFO_IDLE)).toEqual({ totalMb: 1834, availableMb: 633, swapTotalMb: 4096, swapUsedMb: 187 });
  });

  it('parses the memory pressure (share of time processes waited for memory)', () => {
    expect(parsePressure(psi(12.5))).toEqual({ someAvg60: 12.5, fullAvg60: 0 });
  });

  const limits = { minAvailableMb: 150, maxPressurePct: 10 };

  it('is fine on an idle host', async () => {
    expect(await hostMemoryCheck(reader({ '/proc/meminfo': MEMINFO_IDLE, '/proc/pressure/memory': PSI_IDLE }), limits).run()).toBeNull();
  });

  it('alerts when available memory runs low, with the numbers', async () => {
    const r = await hostMemoryCheck(reader({ '/proc/meminfo': meminfo(100 * 1024, 3000 * 1024), '/proc/pressure/memory': PSI_IDLE }), limits).run();
    expect(r).toMatch(/100 MB of 1834 MB available/);
    expect(r).toMatch(/swap: 1096 MB used/);
  });

  it('alerts when processes keep waiting for memory (swapping), even with memory still available', async () => {
    const r = await hostMemoryCheck(reader({ '/proc/meminfo': MEMINFO_IDLE, '/proc/pressure/memory': psi(23.4) }), limits).run();
    expect(r).toMatch(/waited for memory 23\.4% of the last minute/);
  });

  it('works without pressure information (older kernels)', async () => {
    expect(await hostMemoryCheck(reader({ '/proc/meminfo': MEMINFO_IDLE }), limits).run()).toBeNull();
    expect(await hostMemoryCheck(reader({ '/proc/meminfo': meminfo(50 * 1024) }), limits).run()).toMatch(/50 MB/);
  });
});

describe('job backlog', () => {
  const queue = (oldest: Date | null) => ({ getJobs: async () => (oldest ? [{ name: 'process-session', timestamp: oldest.getTime() }] : []) });
  const now = new Date('2026-12-09T15:00:00Z');

  it('alerts when the oldest waiting job has waited longer than the limit', async () => {
    const r = await jobBacklogCheck(queue(new Date('2026-12-09T14:15:00Z')), 30, () => now).run();
    expect(r).toMatch(/\("process-session"\) has waited 45 min/);
  });

  it('is fine with no waiting job, or a recent one', async () => {
    expect(await jobBacklogCheck(queue(null), 30, () => now).run()).toBeNull();
    expect(await jobBacklogCheck(queue(new Date('2026-12-09T14:50:00Z')), 30, () => now).run()).toBeNull();
  });
});
