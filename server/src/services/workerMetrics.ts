import { readFile } from 'node:fs/promises';
import { telemetry } from '../../../shared/telemetry/telemetry.js';
import { parseMeminfo, parsePressure } from './resourceChecks.js';

/** Redis key holding when the last backup succeeded (ISO time); survives worker restarts. */
export const LAST_BACKUP_KEY = 'aumeet:last-backup-ok';

interface QueueCounts {
  getJobCounts(...states: string[]): Promise<Record<string, number>>;
}
interface KeyValue {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
}
interface JobLike {
  name: string;
  processedOn?: number;
  finishedOn?: number;
}

/**
 * The worker's numbers for telemetry: each job's outcome and duration, the memory queue's depth, when the last backup
 * succeeded, and the host's memory (the worker reads /proc, which in a container describes the whole host). Values
 * that need I/O are read once a minute into a cache the gauges read; nothing here runs when telemetry is off.
 */
export class WorkerMetrics {
  private cache: { queue: Record<string, number> | null; lastBackup: number | null; availableBytes: number | null; pressure: number | null } = {
    queue: null,
    lastBackup: null,
    availableBytes: null,
    pressure: null,
  };
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly queue: QueueCounts,
    private readonly kv: KeyValue,
    private readonly read: (path: string) => Promise<string> = (p) => readFile(p, 'utf8'),
  ) {}

  start(everyMs = 60_000): void {
    if (!telemetry().enabled || this.timer) return;
    const t = telemetry();
    t.gauge('queue_jobs', () => (this.cache.queue ? Object.entries(this.cache.queue).map(([state, value]) => ({ value, labels: { state } })) : null));
    t.gauge('backup_last_success_timestamp_seconds', () => this.cache.lastBackup);
    t.gauge('host_memory_available_bytes', () => this.cache.availableBytes);
    t.gauge('host_memory_pressure_ratio', () => this.cache.pressure);
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), everyMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async refresh(): Promise<void> {
    const [queue, last, meminfo, pressure] = await Promise.allSettled([
      this.queue.getJobCounts('waiting', 'active', 'delayed', 'failed'),
      this.kv.get(LAST_BACKUP_KEY),
      this.read('/proc/meminfo'),
      this.read('/proc/pressure/memory'),
    ]);
    if (queue.status === 'fulfilled') this.cache.queue = queue.value;
    if (last.status === 'fulfilled' && last.value) {
      const at = Date.parse(last.value);
      this.cache.lastBackup = Number.isFinite(at) ? at / 1000 : null;
    }
    if (meminfo.status === 'fulfilled') this.cache.availableBytes = parseMeminfo(meminfo.value).availableMb * 1048576;
    if (pressure.status === 'fulfilled') this.cache.pressure = parsePressure(pressure.value).someAvg60 / 100;
  }

  /** A job ended (BullMQ 'completed' / 'failed'). */
  job(job: JobLike | undefined, outcome: 'ok' | 'failed'): void {
    if (!job) return;
    telemetry().count('jobs_total', { job: job.name, outcome });
    if (job.processedOn && job.finishedOn) telemetry().observe('job_seconds', (job.finishedOn - job.processedOn) / 1000, { job: job.name });
  }

  /** The backup job succeeded: remembered in Redis so a restarted worker still reports it. */
  async backupSucceeded(now = new Date()): Promise<void> {
    this.cache.lastBackup = now.getTime() / 1000;
    await this.kv.set(LAST_BACKUP_KEY, now.toISOString()).catch(() => {});
  }
}
