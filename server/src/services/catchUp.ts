/**
 * Scheduled jobs (cron) that were due while the worker was not running.
 *
 * BullMQ schedules the *next* occurrence when the worker starts; an occurrence that fell into a time the worker was
 * down (the production on/off hours stop it Mon–Fri 01:00–19:00 IST, deploys, a crash) is skipped, not run late.
 * The nightly backup at 02:30 UTC therefore never ran on weekdays. On start, the worker queues one late run of each
 * such job whose last due occurrence has no run after it.
 */
import { CronExpressionParser } from 'cron-parser';

/** How long after the worker starts a missed job runs: the worker and the app finish starting up first. */
export const CATCH_UP_DELAY_MS = 5 * 60_000;

/** The most recent time the cron `pattern` (UTC) was due, at or before `now`. */
export function lastDue(pattern: string, now: Date): Date {
  const next = CronExpressionParser.parse(pattern, { tz: 'UTC', currentDate: new Date(now.getTime() + 1) });
  return next.prev().toDate();
}

/** True when nothing ran since the job was last due (`lastRanAt` null = it never ran). */
export function missedRun(pattern: string, lastRanAt: Date | null, now: Date): boolean {
  return !lastRanAt || lastRanAt.getTime() < lastDue(pattern, now).getTime();
}

interface QueueLike {
  add(name: string, data: unknown, opts: Record<string, unknown>): Promise<unknown>;
}

/**
 * Queue one late run of `name` when its last due run was missed. `lastRanAt` undefined = unknown (e.g. the backup
 * storage could not be read): nothing is queued and the next scheduled run is the retry. The job id names the missed
 * occurrence (no ':' – BullMQ rejects it in custom ids), so a second restart before it ran does not queue it twice.
 */
export async function scheduleCatchUp(
  queue: QueueLike,
  job: { name: string; pattern: string; lastRanAt: Date | null | undefined; opts: Record<string, unknown> },
  now = new Date(),
): Promise<boolean> {
  if (job.lastRanAt === undefined || !missedRun(job.pattern, job.lastRanAt, now)) return false;
  const due = lastDue(job.pattern, now);
  await queue.add(job.name, {}, { ...job.opts, jobId: `${job.name}-catchup-${due.toISOString().replace(/[-:]|\.\d+/g, '').slice(0, 13)}Z`, delay: CATCH_UP_DELAY_MS });
  return true;
}
