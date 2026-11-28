/**
 * Background worker: `npm run worker` (separate process from the API).
 *
 * Every few minutes (MEMORY_SWEEP_SECONDS) a sweep finds finished meeting sessions without a recap and queues them.
 * Each job writes a recap and indexes the session into searchable memory.
 */
import { Worker } from 'bullmq';
import { env } from './config/env.js';
import { connectDb, disconnectDb } from './db.js';
import { getAi } from './ai/gemini.js';
import { findSessionsToProcess, processSession } from './memory/process.js';
import { consolidateWithRetryCount, findSessionsForKnowledge } from './memory/knowledge.js';
import { checkAllSources, syncAllSources } from './services/dataSources.js';
import { sendFollowUps } from './memory/followup.js';
import { purgeOldContent } from './memory/retention.js';
import { planFollowThrough, planOverdueNudges, runDueActions } from './services/followThrough.js';
import { hostsToLearn, learnLessons } from './services/feedback.js';
import { IssueDraftModel } from './models/IssueDraft.js';
import { uploadReadyAttachments } from './services/issues.js';
import { MEMORY_QUEUE, createMemoryQueue, enqueueSession, redisConnection, type ProcessSessionJob } from './queue.js';
import { logger } from './logger.js';

async function main() {
  if (!env.REDIS_URL) throw new Error('REDIS_URL is required for the worker');
  if (!env.GOOGLE_API_KEY) throw new Error('GOOGLE_API_KEY is required for the worker');

  await connectDb(env.MONGODB_URI);
  const ai = getAi();
  const queue = createMemoryQueue(env.REDIS_URL);

  await queue.upsertJobScheduler('sweep', { every: env.MEMORY_SWEEP_SECONDS * 1000 }, { name: 'sweep', opts: { removeOnComplete: true, removeOnFail: 50 } });
  await queue.upsertJobScheduler('follow-through', { every: env.FOLLOW_THROUGH_SWEEP_SECONDS * 1000 }, { name: 'follow-through', opts: { removeOnComplete: true, removeOnFail: 50 } });
  // Connected databases: health check + selective sync.
  await queue.upsertJobScheduler('data-sources', { every: 5 * 60_000 }, { name: 'data-sources', opts: { removeOnComplete: true, removeOnFail: 20 } });
  await queue.upsertJobScheduler('learn', { every: env.LEARN_SWEEP_SECONDS * 1000 }, { name: 'learn', opts: { removeOnComplete: true, removeOnFail: 50 } });
  if (env.DATA_RETENTION_DAYS > 0) {
    // Daily at 03:00 UTC.
    await queue.upsertJobScheduler('retention', { pattern: '0 3 * * *', tz: 'UTC' }, { name: 'retention', opts: { removeOnComplete: true, removeOnFail: 20 } });
  } else {
    await queue.removeJobScheduler('retention');
  }

  const worker = new Worker(
    MEMORY_QUEUE,
    async (job) => {
      if (job.name === 'retention') {
        const res = await purgeOldContent(env.DATA_RETENTION_DAYS);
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
        if (sent || nudged) logger.info({ sent, nudged }, 'follow-through sweep');
        return { sent, nudged };
      }
      if (job.name === 'data-sources') {
        const health = await checkAllSources();
        const sync = await syncAllSources(ai);
        if (health.checked || sync.synced) logger.info({ ...health, ...sync }, 'data sources');
        return { ...health, ...sync };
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
        const ids = await findSessionsToProcess();
        for (const id of ids) await enqueueSession(queue, id);
        // Organisational memory for sessions processed before it existed (or whose consolidation failed):
        // oldest first, one at a time, so each thread's history builds in order.
        let knowledge = 0;
        for (const id of await findSessionsForKnowledge(5)) {
          try {
            await consolidateWithRetryCount(id, ai);
            knowledge++;
          } catch (err) {
            logger.warn({ err, sessionId: id }, 'knowledge consolidation failed');
          }
        }
        return { queued: ids.length, knowledge };
      }
      if (job.name === 'process-session') {
        const { sessionId } = job.data as ProcessSessionJob;
        const res = await processSession(sessionId, ai);
        logger.info({ sessionId, chunks: res.chunks, skipped: res.skipped }, 'session processed');
        // Organisational memory: link this session's decisions, commitments and updates to what the team knows.
        try {
          await consolidateWithRetryCount(sessionId, ai);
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
      concurrency: 2,
      // Hosted Redis (e.g. Upstash) bills per command: poll an idle queue rarely.
      drainDelay: 30, // seconds a blocking wait lasts before polling again
      stalledInterval: 120_000,
    },
  );

  worker.on('failed', (job, err) => logger.error({ err, job: job?.name, jobId: job?.id }, 'job failed'));
  logger.info('AuMeet worker running (memory queue)');

  const shutdown = async () => {
    await worker.close();
    await queue.close();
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
