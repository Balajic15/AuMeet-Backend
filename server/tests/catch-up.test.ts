import { describe, expect, it } from 'vitest';
import { Readable } from 'node:stream';

const { lastDue, missedRun, scheduleCatchUp, CATCH_UP_DELAY_MS } = await import('../src/services/catchUp.js');
const { lastBackupAt, backupFreshnessCheck } = await import('../src/services/backup.js');

/** In-memory stand-in for S3. */
function storage(files: Record<string, unknown> = {}) {
  const map = new Map(Object.entries(files).map(([k, v]) => [k, Buffer.from(JSON.stringify(v))]));
  return {
    async put() {},
    async get(key: string) {
      const b = map.get(key);
      return b ? Readable.from([b]) : null;
    },
    async list() {
      return [...map.keys()];
    },
    async remove() {},
  };
}

/** Records what would have been queued. */
function fakeQueue() {
  const added: Array<{ name: string; opts: Record<string, unknown> }> = [];
  return {
    added,
    add: async (name: string, _data: unknown, opts: Record<string, unknown>) => {
      // BullMQ's own rule for custom ids (Job.validateOptions)
      if (String(opts['jobId'] ?? '').includes(':')) throw new Error('Custom Id cannot contain :');
      added.push({ name, opts });
    },
  };
}

const NIGHTLY = '30 2 * * *'; // 02:30 UTC = 08:00 IST, when the on/off schedule has the app switched off on weekdays

describe('scheduled jobs missed while the worker was down', () => {
  it('lastDue is the most recent time the cron pattern was due', () => {
    expect(lastDue(NIGHTLY, new Date('2026-12-09T13:30:00Z')).toISOString()).toBe('2026-12-09T02:30:00.000Z');
    expect(lastDue(NIGHTLY, new Date('2026-12-09T01:00:00Z')).toISOString()).toBe('2026-12-08T02:30:00.000Z');
  });

  it('a run is missed when nothing ran since it was last due', () => {
    const now = new Date('2026-12-09T13:30:00Z');
    expect(missedRun(NIGHTLY, new Date('2026-12-06T02:30:05Z'), now)).toBe(true);
    expect(missedRun(NIGHTLY, null, now)).toBe(true);
    expect(missedRun(NIGHTLY, new Date('2026-12-09T02:30:40Z'), now)).toBe(false);
    // ran late (an earlier catch-up) after it was due: nothing more to do
    expect(missedRun(NIGHTLY, new Date('2026-12-09T13:40:00Z'), new Date('2026-12-09T20:00:00Z'))).toBe(false);
  });

  it('queues one catch-up run, a few minutes after start, under an id that a second restart reuses', async () => {
    const q = fakeQueue();
    const now = new Date('2026-12-09T13:30:00Z');
    const r = await scheduleCatchUp(q, { name: 'backup', pattern: NIGHTLY, lastRanAt: new Date('2026-12-06T02:31:00Z'), opts: { attempts: 2 } }, now);
    expect(r).toBe(true);
    expect(q.added).toEqual([{ name: 'backup', opts: expect.objectContaining({ jobId: 'backup-catchup-20261209T0230Z', delay: CATCH_UP_DELAY_MS, attempts: 2 }) }]);
    await scheduleCatchUp(q, { name: 'backup', pattern: NIGHTLY, lastRanAt: new Date('2026-12-06T02:31:00Z'), opts: {} }, new Date('2026-12-09T15:00:00Z'));
    expect(q.added[1]!.opts['jobId']).toBe(q.added[0]!.opts['jobId']);
  });

  it('queues nothing when the last run happened, or when it is unknown whether it did', async () => {
    const q = fakeQueue();
    const now = new Date('2026-12-09T13:30:00Z');
    expect(await scheduleCatchUp(q, { name: 'backup', pattern: NIGHTLY, lastRanAt: new Date('2026-12-09T02:30:30Z'), opts: {} }, now)).toBe(false);
    // could not find out (storage unreachable): the next scheduled run is the retry
    expect(await scheduleCatchUp(q, { name: 'backup', pattern: NIGHTLY, lastRanAt: undefined, opts: {} }, now)).toBe(false);
    expect(q.added).toEqual([]);
  });
});

describe('lastBackupAt', () => {
  it('is when the newest backup was made', async () => {
    const s = storage({
      'backups/index.json': { days: { '2026-12-05': [], '2026-12-06': [] } },
      'backups/2026-12-06/manifest.json': { createdAt: '2026-12-06T02:30:07.000Z', day: '2026-12-06', stores: {}, ms: 1 },
    });
    expect((await lastBackupAt(s))?.toISOString()).toBe('2026-12-06T02:30:07.000Z');
  });

  it('is null when there is no backup yet', async () => {
    expect(await lastBackupAt(storage())).toBeNull();
  });
});

describe('backup freshness check (watchdog)', () => {
  const withBackup = (createdAt: string) =>
    storage({ 'backups/index.json': { days: { [createdAt.slice(0, 10)]: [] } }, [`backups/${createdAt.slice(0, 10)}/manifest.json`]: { createdAt, day: createdAt.slice(0, 10), stores: {}, ms: 1 } });

  it('alerts when the newest backup is older than the limit, and says how old it is', async () => {
    let now = new Date('2026-12-09T13:30:00Z');
    const check = backupFreshnessCheck(withBackup('2026-12-06T02:30:07.000Z'), 48, () => now);
    expect(await check.run()).toMatch(/newest backup is from 2026-12-06 \(82 hours ago\)/);
    now = new Date('2026-12-07T12:00:00Z');
    expect(await backupFreshnessCheck(withBackup('2026-12-06T02:30:07.000Z'), 48, () => now).run()).toBeNull();
  });

  it('alerts when there is no backup at all', async () => {
    expect(await backupFreshnessCheck(storage(), 48).run()).toMatch(/no backup/i);
  });

  it('reads the backup storage at most once an hour', async () => {
    let reads = 0;
    const s = withBackup('2026-12-09T02:30:00.000Z');
    const counted = { ...s, get: async (k: string) => (reads++, s.get(k)) };
    let now = new Date('2026-12-09T13:30:00Z');
    const check = backupFreshnessCheck(counted, 48, () => now);
    await check.run();
    const first = reads;
    now = new Date('2026-12-09T13:59:00Z');
    await check.run();
    expect(reads).toBe(first);
    now = new Date('2026-12-09T14:31:00Z');
    await check.run();
    expect(reads).toBeGreaterThan(first);
  });
});
