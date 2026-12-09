/**
 * Watchdog checks for the resources of the (small, shared) production host, run by the worker every minute.
 *
 * Inside a container /proc/meminfo and /proc/pressure/memory describe the whole host (Docker does not virtualise
 * them), so the worker sees what the live meeting agents compete for. Alerts go through services/alerts.ts.
 */
import { readFile } from 'node:fs/promises';
import type { Check } from './alerts.js';

type Read = (path: string) => Promise<string>;
const readProc: Read = (path) => readFile(path, 'utf8');

export interface HostMemory {
  totalMb: number;
  availableMb: number;
  swapTotalMb: number;
  swapUsedMb: number;
}

export function parseMeminfo(text: string): HostMemory {
  const kb = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(text)?.[1] ?? 0);
  const mb = (v: number) => Math.round(v / 1024);
  return {
    totalMb: mb(kb('MemTotal')),
    availableMb: mb(kb('MemAvailable')),
    swapTotalMb: mb(kb('SwapTotal')),
    swapUsedMb: mb(kb('SwapTotal') - kb('SwapFree')),
  };
}

/** Pressure stall information: the share (%) of the last minute in which processes waited for memory. */
export function parsePressure(text: string): { someAvg60: number; fullAvg60: number } {
  const avg60 = (kind: string) => Number(new RegExp(`^${kind} .*avg60=([\\d.]+)`, 'm').exec(text)?.[1] ?? 0);
  return { someAvg60: avg60('some'), fullAvg60: avg60('full') };
}

/**
 * Alerts when the host is short of memory: less than `minAvailableMb` available, or processes waited for memory
 * (swapping in) more than `maxPressurePct` % of the last minute – what makes a live meeting's speech stutter.
 */
export function hostMemoryCheck(read: Read = readProc, limits: { minAvailableMb: number; maxPressurePct: number }): Check {
  return {
    key: 'host-memory',
    subject: 'The server is short of memory',
    run: async () => {
      const m = parseMeminfo(await read('/proc/meminfo'));
      const pressure = await read('/proc/pressure/memory').then(parsePressure, () => null);
      const problems: string[] = [];
      if (m.availableMb < limits.minAvailableMb) problems.push(`${m.availableMb} MB of ${m.totalMb} MB available`);
      if (pressure && pressure.someAvg60 > limits.maxPressurePct) problems.push(`processes waited for memory ${pressure.someAvg60}% of the last minute`);
      return problems.length ? `${problems.join('; ')} (swap: ${m.swapUsedMb} MB used of ${m.swapTotalMb} MB).` : null;
    },
  };
}

interface QueueLike {
  getJobs(types: Array<'wait' | 'prioritized'>, start: number, end: number, asc: boolean): Promise<Array<{ name: string; timestamp: number } | undefined>>;
}

/** Alerts when the oldest job waiting to run has waited more than `maxMinutes` (the worker is stuck or overloaded). */
export function jobBacklogCheck(queue: QueueLike, maxMinutes: number, clock: () => Date = () => new Date()): Check {
  return {
    key: 'job-backlog',
    subject: 'Background jobs are waiting too long',
    run: async () => {
      const [oldest] = await queue.getJobs(['wait', 'prioritized'], 0, 0, true);
      if (!oldest) return null;
      const minutes = Math.floor((clock().getTime() - oldest.timestamp) / 60_000);
      return minutes > maxMinutes ? `The oldest waiting job ("${oldest.name}") has waited ${minutes} min (limit ${maxMinutes}).` : null;
    },
  };
}
