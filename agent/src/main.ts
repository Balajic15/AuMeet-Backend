import { fileURLToPath } from 'node:url';
import { ServerOptions, cli, defineAgent, type JobContext, type JobProcess, type JobRequest, type VAD } from '@livekit/agents';
import * as silero from '@livekit/agents-plugin-silero';
import { hostname } from 'node:os';
import { AGENT_DISPLAY_NAME, config, tileName } from './config.js';
import { connectMongo } from './db.js';
import { runMeeting } from './meeting.js';
import { skipLocalTurnDetector } from './process-budget.js';
import { LiveKitRoom } from './room/livekit.js';

/*
 * The LiveKit worker for AuMeet's own meeting rooms (being removed: Maaya's product is Zoom – zoom/main.ts).
 * The meeting itself (listening, notes, memory, answers, Jira) is meeting.ts; this only connects it to a room.
 */

interface ProcData extends Record<string, unknown> {
  vad: VAD;
}

export default defineAgent<ProcData>({
  // Load the voice-activity model once per worker process, not per meeting.
  prewarm: async (proc: JobProcess<ProcData>) => {
    proc.userData.vad = await silero.VAD.load({
      // Ignore coughs and short "mm-hm"s so they don't cut the AI off.
      minSpeechDuration: 250,
      minSilenceDuration: 500,
    });
  },

  entry: async (ctx: JobContext<ProcData>) => {
    await runMeeting(new LiveKitRoom(ctx), ctx.proc.userData.vad);
  },
});

// Accept every dispatch with a friendly display name for the tile in the meeting UI.
const requestFunc = async (req: JobRequest) => {
  await req.accept(tileName(AGENT_DISPLAY_NAME));
};

/**
 * "The agent worker is alive" for the server's watchdog (alerts when it stops), written by the main worker process
 * whether or not a meeting is running.
 */
async function startHeartbeat(uri: string | undefined, agentName: string): Promise<void> {
  if (!uri) return;
  try {
    const mongo = await connectMongo(uri);
    const beat = () =>
      mongo.db
        .collection<{ _id: string }>('service_heartbeats')
        .updateOne({ _id: `agent:${agentName}` }, { $set: { at: new Date(), host: hostname(), pid: process.pid } }, { upsert: true })
        .catch(() => {});
    await beat();
    setInterval(() => void beat(), 60_000).unref();
  } catch {
    /* the watchdog will notice the missing heartbeat */
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cfg = config();
  void startHeartbeat(cfg.MONGODB_URI, cfg.AGENT_NAME);
  skipLocalTurnDetector(cfg.AGENT_LOCAL_TURN_DETECTOR);
  cli.runApp(
    new ServerOptions({
      agent: fileURLToPath(import.meta.url),
      agentName: cfg.AGENT_NAME,
      requestFunc,
      wsURL: cfg.LIVEKIT_URL,
      apiKey: cfg.LIVEKIT_API_KEY,
      apiSecret: cfg.LIVEKIT_API_SECRET,
      drainTimeout: cfg.AGENT_DRAIN_MINUTES * 60_000,
      numIdleProcesses: cfg.AGENT_IDLE_PROCESSES,
    }),
  );
}
