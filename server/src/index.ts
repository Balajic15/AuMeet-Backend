import { env } from './config/env.js';
import { connectDb, disconnectDb } from './db.js';
import { createApp } from './app.js';
import { logger } from './logger.js';
import { ensureDefaultProfile } from './services/aiBehaviour.js';
import { aiSetup } from './ai/gemini.js';
import { checkAiEnv } from '../../shared/ai/config.js';
import { telemetry } from '../../shared/telemetry/telemetry.js';
import { startAppTelemetry } from './telemetry.js';
import { ensureLearningPolicy } from './services/feedback.js';
import { ensureMemoryIndexesInBackground } from './memory/indexes.js';

async function main() {
  await startAppTelemetry('server', (m) => logger.warn(m));
  await connectDb(env.MONGODB_URI);
  // Mistakes in the AI settings that would otherwise be skipped silently (variable names only, never values).
  for (const problem of checkAiEnv(aiSetup())) logger.error(`AI configuration: ${problem}`);
  await ensureDefaultProfile();
  await ensureLearningPolicy();
  ensureMemoryIndexesInBackground();
  const app = createApp();
  const server = app.listen(env.PORT, () => {
    logger.info(`MeetMind API listening on http://localhost:${env.PORT}`);
  });

  const shutdown = (signal: string) => {
    logger.info(`${signal} received, shutting down…`);
    server.close(async () => {
      await telemetry().flush();
      await disconnectDb();
      process.exit(0);
    });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.error({ err }, 'failed to start server');
  process.exit(1);
});
