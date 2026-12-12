import { hostname } from 'node:os';
import { registerMeetingGauge } from '../meetingMetrics.js';
import { startAppTelemetry } from '../telemetry.js';
import { initializeLogger, log } from '@livekit/agents';
import * as silero from '@livekit/agents-plugin-silero';
import { config } from '../config.js';
import { startAliveFile, startHeartbeat } from '../heartbeat.js';
import { agentAiConfig } from '../ai/setup.js';
import { runMeeting } from '../meeting.js';
import { skipLocalTurnDetector } from '../process-budget.js';
import { botApi } from './api.js';
import { spawnNative } from './native.js';
import { runZoomSession, type RunningZoomSession } from './session.js';

/*
 * Maaya's Zoom bot: asks AuMeet for a meeting where the host pressed "Send Maaya", joins it with the Zoom Meeting
 * SDK program (zoom-bot/native) and runs the meeting (meeting.ts) on it. One meeting at a time per process; run
 * more processes (containers) for more meetings at once. On SIGTERM (a deploy) it stops asking for meetings and lets
 * the current one run to its end – at most AGENT_DRAIN_MINUTES, then Maaya leaves cleanly (final notes, transcript
 * complete) – and exits. Docker's stop_grace_period must be a little longer.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  initializeLogger({ pretty: process.env['NODE_ENV'] !== 'production', level: process.env['LOG_LEVEL'] ?? 'info' });
  const logger = log().child({ component: 'zoom-bot' });
  const cfg = config();
  const secret = cfg.INTERNAL_API_SECRET || '';
  if (!secret) throw new Error('INTERNAL_API_SECRET is required (same value as the server)');
  const botId = cfg.ZOOM_BOT_ID ?? hostname().replace(/[^\w.-]/g, '').slice(0, 64);
  const api = botApi(cfg.AUMEET_API_URL, secret, botId);

  skipLocalTurnDetector(cfg.AGENT_LOCAL_TURN_DETECTOR);
  const ai = agentAiConfig(cfg);
  for (const problem of ai.problems) logger.error(`AI configuration: ${problem}`);
  void startHeartbeat(cfg.MONGODB_URI, cfg.AGENT_NAME, { aiConfig: ai.fingerprint });
  await startAppTelemetry('maaya', (m) => logger.warn(m));
  registerMeetingGauge();
  startAliveFile();
  // Loaded once, shared by every meeting this process runs.
  const vad = await silero.VAD.load({ minSpeechDuration: 250, minSilenceDuration: 500 });

  let stopping = false;
  let current: RunningZoomSession | null = null;
  const stop = (signal: string) => {
    if (stopping) {
      // A second signal: leave now.
      current?.stop('the bot is shutting down');
      return;
    }
    stopping = true;
    logger.info({ signal, drainMinutes: cfg.AGENT_DRAIN_MINUTES }, 'stopping: no new meetings; the current one may finish');
    if (current) setTimeout(() => current?.stop('drain time is over'), cfg.AGENT_DRAIN_MINUTES * 60_000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));

  logger.info({ botId, api: cfg.AUMEET_API_URL }, 'Maaya Zoom bot ready');
  while (!stopping) {
    let job;
    try {
      job = await api.claim();
    } catch (err) {
      logger.warn({ err: String(err) }, 'could not ask AuMeet for a meeting');
    }
    if (!job) {
      await sleep(cfg.ZOOM_POLL_SECONDS * 1000);
      continue;
    }
    logger.info({ code: job.code, title: job.title }, 'joining a Zoom meeting');
    current = runZoomSession(job, {
      api,
      vad,
      startNative: (c) => spawnNative(cfg.ZOOM_NATIVE_BIN, c),
      runMeeting,
      log: (msg, extra) => logger.info(extra ?? {}, msg),
      joinTimeoutMs: cfg.ZOOM_JOIN_TIMEOUT_MINUTES * 60_000,
    });
    await current.done;
    current = null;
  }
  logger.info('stopped');
  process.exit(0);
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
