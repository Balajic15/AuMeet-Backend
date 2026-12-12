/**
 * Background worker: `npm run worker` (separate process from the API).
 *
 * Every few minutes (MEMORY_SWEEP_SECONDS) a sweep finds finished meeting sessions without a recap and queues them.
 * Each job writes a recap and indexes the session into searchable memory.
 */
import { writeFile } from 'node:fs/promises';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from './config/env.js';
import { connectDb, disconnectDb } from './db.js';
import { getAi } from './ai/gemini.js';
import { closeAbandonedSessions, findSessionsToProcess, MAX_ATTEMPTS, processSession } from './memory/process.js';
import { consolidateWithRetryCount, findSessionsForKnowledge } from './memory/knowledge.js';
import { sendFollowUps } from './memory/followup.js';
import { purgeOldContent } from './memory/retention.js';
import { planFollowThrough, planOverdueNudges, runDueActions } from './services/followThrough.js';
import { syncIssueStatus } from './memory/execution.js';
import { hostsToLearn, learnLessons } from './services/feedback.js';
import { IssueDraftModel } from './models/IssueDraft.js';
import { uploadReadyAttachments } from './services/issues.js';
import { MEMORY_QUEUE, createMemoryQueue, enqueueSession, redisConnection, type ProcessSessionJob } from './queue.js';
import { logger } from './logger.js';
import { withUsageHost } from './ai/usageContext.js';
import { MeetingInsightModel } from './models/Insights.js';
import { MeetingModel } from './models/Meeting.js';
import { checkBudgets } from './services/aiBudget.js';
import { raiseAlert, resolveAlert, runChecks, standardChecks } from './services/alerts.js';
import { backupFreshnessCheck, backupsConfigured, lastBackupAt, pruneBackups, runBackup, s3Storage } from './services/backup.js';
import { scheduleCatchUp } from './services/catchUp.js';
import { hostMemoryCheck, jobBacklogCheck } from './services/resourceChecks.js';
import { storeHealth } from './db/stores.js';
import { resumeAccountDeletions } from './services/account.js';
import { recoverSpool } from './memory/spool.js';
import { telemetry } from '../../shared/telemetry/telemetry.js';
import { startAppTelemetry } from './telemetry.js';
import { WorkerMetrics } from './services/workerMetrics.js';
import { advanceRun, enqueueRun, failRun, staleRuns } from './agents/runner.js';
import { TranscriptLineModel } from './models/Insights.js';

/** Redis key: when a scheduled job without its own record (retention) last finished. */
const lastRunKey = (name: string) => `aumeet:last-run:${name}`;
const RETENTION_CRON = '0 3 * * *';

/** Daily jobs due while the worker was off: one late run each (see services/catchUp.ts). */
async function catchUpMissedRuns(queue: { add(name: string, data: unknown, opts: Record<string, unknown>): Promise<unknown> }, redisClient: Redis, backupOpts: Record<string, unknown>): Promise<void> {
  if (backupsConfigured()) {
    const last = await lastBackupAt(s3Storage()).catch((err) => {
      logger.warn({ err }, 'could not read the backup index: no late backup now');
      return undefined;
    });
    if (await scheduleCatchUp(queue, { name: 'backup', pattern: env.BACKUP_CRON, lastRanAt: last, opts: backupOpts })) {
      logger.info({ lastBackup: last?.toISOString() ?? null }, 'the nightly backup was missed while the worker was off: running it late');
    }
  }
  if (env.DATA_RETENTION_DAYS > 0) {
    const raw = await redisClient.get(lastRunKey('retention')).catch(() => undefined);
    const last = raw === undefined ? undefined : raw ? new Date(raw) : null;
    if (await scheduleCatchUp(queue, { name: 'retention', pattern: RETENTION_CRON, lastRanAt: last, opts: { removeOnComplete: true, removeOnFail: 20 } })) {
      logger.info('the daily retention run was missed while the worker was off: running it late');
    }
  }
}

/** The meeting host a session's AI work is billed to. */
async function hostOfSession(sessionId: string): Promise<string | null> {
  const s = await MeetingInsightModel.findOne({ sessionId }).select({ meetingCode: 1 }).lean();
  const m = s ? await MeetingModel.findOne({ code: s.meetingCode }).select({ host: 1 }).lean() : null;
  return m?.host ? String(m.host) : null;
}

async function main() {
  if (!env.REDIS_URL) throw new Error('REDIS_URL is required for the worker');
  if (!env.GOOGLE_API_KEY) throw new Error('GOOGLE_API_KEY is required for the worker');

  await startAppTelemetry('worker', (m) => logger.warn(m));
  await connectDb(env.MONGODB_URI);
  const ai = getAi();
  const queue = createMemoryQueue(env.REDIS_URL);

  await queue.upsertJobScheduler('sweep', { every: env.MEMORY_SWEEP_SECONDS * 1000 }, { name: 'sweep', opts: { removeOnComplete: true, removeOnFail: 50 } });
  await queue.upsertJobScheduler('follow-through', { every: env.FOLLOW_THROUGH_SWEEP_SECONDS * 1000 }, { name: 'follow-through', opts: { removeOnComplete: true, removeOnFail: 50 } });
  // AI budgets: spend vs. budget, emails at thresholds, "over" flag for the agent.
  await queue.upsertJobScheduler('budgets', { every: 60 * 60_000 }, { name: 'budgets', opts: { removeOnComplete: true, removeOnFail: 20 } });
  // Nightly backup of every store.
  const backupOpts = { removeOnComplete: true, removeOnFail: 20, attempts: 2, backoff: { type: 'fixed', delay: 15 * 60_000 } };
  if (backupsConfigured()) {
    await queue.upsertJobScheduler('backup', { pattern: env.BACKUP_CRON, tz: 'UTC' }, { name: 'backup', opts: backupOpts });
  } else {
    await queue.removeJobScheduler('backup');
    logger.warn('backups are off: set BACKUP_S3_BUCKET (or RECORDING_S3_BUCKET)');
  }
  // Connected databases were removed: drop their schedule left in Redis by older versions.
  await queue.removeJobScheduler('data-sources');
  await queue.upsertJobScheduler('learn', { every: env.LEARN_SWEEP_SECONDS * 1000 }, { name: 'learn', opts: { removeOnComplete: true, removeOnFail: 50 } });
  if (env.DATA_RETENTION_DAYS > 0) {
    // Daily at 03:00 UTC.
    await queue.upsertJobScheduler('retention', { pattern: RETENTION_CRON, tz: 'UTC' }, { name: 'retention', opts: { removeOnComplete: true, removeOnFail: 20 } });
  } else {
    await queue.removeJobScheduler('retention');
  }
  // Daily jobs due while the worker was off (on/off hours, a deploy) run once, late, a few minutes after start –
  // BullMQ itself only schedules the next occurrence.
  const redisClient = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 1 });
  // In the background: a slow backup store must not hold up the worker.
  const metrics = new WorkerMetrics(queue, redisClient);
  void catchUpMissedRuns(queue, redisClient, backupOpts).catch((err) => logger.warn({ err }, 'catching up missed scheduled jobs failed'));

  const worker = new Worker(
    MEMORY_QUEUE,
    async (job) => {
      if (job.name === 'retention') {
        const res = await purgeOldContent(env.DATA_RETENTION_DAYS);
        await redisClient.set(lastRunKey('retention'), new Date().toISOString()).catch(() => {});
        logger.info({ ...res, days: env.DATA_RETENTION_DAYS }, 'retention: old meeting content deleted');
        return res;
      }
      if (job.name === 'follow-through') {
        // Jira issues whose screen recording finished processing after creation.
        for (const d of await IssueDraftModel.find({ status: 'created', 'evidence.attachments.status': { $in: ['pending', 'ready'] } }).select({ _id: 1 }).limit(50).lean()) {
          await uploadReadyAttachments(String(d._id)).catch(() => {});
        }
        const sent = await runDueActions();
        const nudged = await planOverdueNudges(ai);
        // Execution memory: Jira items linked to meeting work that were finished in Jira.
        await syncIssueStatus().catch((err) => logger.warn({ err }, 'project tool status sync failed'));
        if (sent || nudged) logger.info({ sent, nudged }, 'follow-through sweep');
        return { sent, nudged };
      }
      if (job.name === 'backup') {
        const storage = s3Storage();
        const manifest = await runBackup(storage);
        const pruned = await pruneBackups(storage, env.BACKUP_RETENTION_DAYS);
        const docs = Object.values(manifest.stores).reduce((a, st) => a + Object.values(st.collections).reduce((x, y) => x + y, 0), 0);
        logger.info({ day: manifest.day, stores: Object.keys(manifest.stores).length, docs, ms: manifest.ms, pruned }, 'backup done');
        await metrics.backupSucceeded();
        return { day: manifest.day, docs, pruned };
      }
      if (job.name === 'budgets') {
        const r = await checkBudgets();
        if (r.emailed || r.over) logger.info(r, 'AI budgets checked');
        return r;
      }
      if (job.name === 'learn') {
        const hosts = await hostsToLearn();
        for (const h of hosts) {
          try {
            await learnLessons(h, ai);
          } catch (err) {
            logger.warn({ err, host: h }, 'learning from corrections failed');
          }
        }
        if (hosts.length) logger.info({ hosts: hosts.length }, 'lessons updated from corrections');
        return { hosts: hosts.length };
      }
      if (job.name === 'sweep') {
        // Meetings whose agent died and whose "room finished" webhook never came.
        const abandoned = await closeAbandonedSessions();
        if (abandoned.length) logger.warn({ sessions: abandoned }, 'sessions closed by the sweep (agent gone, no end signal)');
        const ids = await findSessionsToProcess();
        for (const id of ids) await enqueueSession(queue, id);
        // Agent tasks whose job was lost (Redis down when queued, a worker that died): queued again.
        for (const runId of await staleRuns().catch(() => [])) await enqueueRun(queue, runId).catch(() => {});
        // Transcript lines agents that died could not store: uploaded now, not at the next meeting.
        if (env.TRANSCRIPT_SPOOL_DIR) {
          const r = await recoverSpool(
            {
              upsertLine: async (doc) => void (await TranscriptLineModel.collection.updateOne({ sessionId: doc['sessionId'], seq: doc['seq'] }, { $setOnInsert: doc }, { upsert: true })),
              requeue: async (sessionId) =>
                void (await MeetingInsightModel.updateOne({ sessionId }, { $set: { transcriptRecoveredAt: new Date() }, $unset: { memoryIndexedAt: 1, knowledgeAt: 1, memoryAttempts: 1, knowledgeAttempts: 1 } })),
            },
            env.TRANSCRIPT_SPOOL_DIR,
          ).catch(() => ({ files: 0, lines: 0, skipped: 0 }));
          if (r.files) logger.warn(r, 'uploaded transcript lines left by an agent that stopped');
        }
        // Account deletions a database failure interrupted are finished.
        const deletions = await resumeAccountDeletions().catch(() => ({ resumed: 0, failed: 1 }));
        if (deletions.resumed || deletions.failed) logger.warn(deletions, 'interrupted account deletions resumed');
        // Sessions the worker gave up on are an alert, not a silent gap in memory.
        const stuck = await MeetingInsightModel.countDocuments({ memoryIndexedAt: { $exists: false }, memoryAttempts: { $gte: MAX_ATTEMPTS }, updatedAt: { $gt: new Date(Date.now() - 7 * 86_400_000) } });
        if (stuck) await raiseAlert('memory:stuck', `${stuck} meeting(s) could not be turned into memory`, `After ${MAX_ATTEMPTS} attempts. See memoryError on those sessions in meeting_insights.`).catch(() => {});
        else await resolveAlert('memory:stuck').catch(() => {});
        // Organisational memory for sessions processed before it existed (or whose consolidation failed):
        // oldest first, one at a time, so each thread's history builds in order.
        let knowledge = 0;
        for (const id of await findSessionsForKnowledge(5)) {
          try {
            await withUsageHost(await hostOfSession(id), () => consolidateWithRetryCount(id, ai));
            knowledge++;
          } catch (err) {
            logger.warn({ err, sessionId: id }, 'knowledge consolidation failed');
          }
        }
        return { queued: ids.length, knowledge, abandoned: abandoned.length };
      }
      if (job.name === 'agent-run') {
        const { runId } = job.data as { runId: string };
        try {
          return await advanceRun(runId, ai);
        } catch (err) {
          // Retries used up: the run is failed (its history stays), not left hanging.
          if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) await failRun(runId, 'The task stopped after repeated errors.').catch(() => {});
          throw err;
        }
      }
      if (job.name === 'process-session') {
        const { sessionId } = job.data as ProcessSessionJob;
        const host = await hostOfSession(sessionId);
        const res = await withUsageHost(host, () => processSession(sessionId, ai));
        logger.info({ sessionId, chunks: res.chunks, skipped: res.skipped }, 'session processed');
        // Organisational memory: link this session's decisions, commitments and updates to what the team knows.
        try {
          await withUsageHost(host, () => consolidateWithRetryCount(sessionId, ai));
        } catch (err) {
          logger.warn({ err, sessionId }, 'knowledge consolidation failed (the sweep retries)');
        }
        if (res.recap) {
          // A failed email must not fail (and re-run) the memory job.
          try {
            const mail = await sendFollowUps(sessionId);
            if (mail.sent || mail.skipped !== 'already sent') logger.info({ sessionId, ...mail }, 'follow-up emails');
          } catch (err) {
            logger.warn({ err, sessionId }, 'follow-up emails failed');
          }
          // The follow-through agent proposes actions (host approves the external ones).
          try {
            const plan = await planFollowThrough(sessionId, ai);
            if (plan.planned) logger.info({ sessionId, ...plan }, 'follow-through planned');
          } catch (err) {
            logger.warn({ err, sessionId }, 'follow-through planning failed');
          }
        }
        return res;
      }
      throw new Error(`Unknown job ${job.name}`);
    },
    {
      connection: redisConnection(env.REDIS_URL),
      concurrency: env.WORKER_CONCURRENCY,
      // Hosted Redis (e.g. Upstash) bills per command: poll an idle queue rarely.
      drainDelay: 30, // seconds a blocking wait lasts before polling again
      stalledInterval: 120_000,
    },
  );

  worker.on('failed', (job, err) => {
    metrics.job(job, 'failed');
    logger.error({ err, job: job?.name, jobId: job?.id }, 'job failed');
    // Alert once retries are used up (a job that will be retried is not a failure yet).
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
      void raiseAlert(`job:${job.name}`, `Background job "${job.name}" failed`, `${err?.message ?? err}${job.id ? `\njob ${job.id}` : ''}`).catch(() => {});
    }
  });
  worker.on('completed', (job) => {
    metrics.job(job, 'ok');
    void resolveAlert(`job:${job.name}`).catch(() => {});
  });
  metrics.start();

  // Watchdog (independent of the queue, so it still runs when Redis has trouble): API, stores, agent, Redis.
  const checks = [
    ...(backupsConfigured() ? [backupFreshnessCheck(s3Storage(), env.BACKUP_ALERT_HOURS)] : []),
    hostMemoryCheck(undefined, { minAvailableMb: env.HOST_MEMORY_ALERT_MB, maxPressurePct: env.MEMORY_PRESSURE_ALERT_PCT }),
    jobBacklogCheck(queue, env.JOB_WAIT_ALERT_MINUTES),
    ...standardChecks({ storeHealth, agentName: env.AGENT_NAME, healthUrl: env.HEALTH_URL ?? null, heartbeatMinutes: env.AGENT_HEARTBEAT_MINUTES }),
    {
      key: 'redis',
      subject: 'The job queue (Redis) is unreachable',
      run: async () => {
        try {
          await queue.getJobCounts('waiting');
          return null;
        } catch (err) {
          return `Redis: ${(err as Error).message}`;
        }
      },
    },
    {
      // BullMQ loses jobs if Redis evicts keys, and stops taking new ones when Redis is full.
      key: 'redis-memory',
      subject: 'The job queue (Redis) is running out of memory or may evict jobs',
      run: async () => {
        const info = await redisClient.info('memory').catch(() => '');
        const field = (k: string) => new RegExp(`^${k}:(.*)$`, 'm').exec(info)?.[1]?.trim() ?? '';
        const used = Number(field('used_memory'));
        const max = Number(field('maxmemory'));
        const policy = field('maxmemory_policy');
        if (policy && policy !== 'noeviction') return `maxmemory-policy is ${policy}: Redis may delete queued jobs. Set it to noeviction (docker-compose.yml does).`;
        if (max > 0 && used / max > env.REDIS_MEMORY_ALERT_RATIO) return `Redis uses ${Math.round((used / max) * 100)}% of maxmemory (${Math.round(used / 1048576)} MB of ${Math.round(max / 1048576)} MB).`;
        return null;
      },
    },
  ];
  // "Still running" for Docker's health check (docker-compose.yml): rewritten while the event loop runs.
  const alive = () => void writeFile('/tmp/aumeet-alive', String(Date.now())).catch(() => {});
  alive();
  const aliveTimer = setInterval(alive, 30_000);
  aliveTimer.unref();
  const watchdog = setInterval(() => void runChecks(checks).catch((err) => logger.warn({ err }, 'watchdog failed')), 60_000);
  watchdog.unref();
  logger.info('AuMeet worker running (memory queue)');

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(watchdog);
    clearInterval(aliveTimer);
    metrics.stop();
    logger.info('stopping: no new jobs; the running one finishes first');
    // The running job first (it may still use Redis and the databases), then the connections.
    await worker.close();
    redisClient.disconnect();
    await queue.close();
    await telemetry().flush();
    await disconnectDb();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  logger.error({ err }, 'worker failed to start');
  process.exit(1);
});
