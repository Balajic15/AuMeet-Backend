import { fileURLToPath } from 'node:url';
import { meetingFinished, registerMeetingGauge, trackMeeting } from './meetingMetrics.js';
import { startAppTelemetry } from './telemetry.js';
import { telemetry } from '../../shared/telemetry/telemetry.js';
import { ServerOptions, cli, defineAgent, type JobContext, type JobProcess, type JobRequest, type VAD } from '@livekit/agents';
import * as silero from '@livekit/agents-plugin-silero';
import { AGENT_DISPLAY_NAME, config, tileName } from './config.js';
import { startHeartbeat } from './heartbeat.js';
import { agentAiConfig } from './ai/setup.js';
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
    // Meetings run in these job processes (not the main one), so telemetry starts here.
    await startAppTelemetry('agent', (m) => console.error(m));
    registerMeetingGauge();
    proc.userData.vad = await silero.VAD.load({
      // Ignore coughs and short "mm-hm"s so they don't cut the AI off.
      minSpeechDuration: 250,
      minSilenceDuration: 500,
    });
  },

  entry: async (ctx: JobContext<ProcData>) => {
    ctx.addShutdownCallback(() => telemetry().flush());
    let outcome = 'ended';
    try {
      await trackMeeting(() => runMeeting(new LiveKitRoom(ctx), ctx.proc.userData.vad));
    } catch (err) {
      outcome = 'failed';
      throw err;
    } finally {
      meetingFinished('livekit', outcome);
    }
  },
});

// Accept every dispatch with a friendly display name for the tile in the meeting UI.
const requestFunc = async (req: JobRequest) => {
  await req.accept(tileName(AGENT_DISPLAY_NAME));
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cfg = config();
  const ai = agentAiConfig(cfg);
  // Before the LiveKit CLI sets up logging: straight to stderr. Variable names only, never values.
  for (const problem of ai.problems) console.error(`AI configuration: ${problem}`);
  void startHeartbeat(cfg.MONGODB_URI, cfg.AGENT_NAME, { aiConfig: ai.fingerprint });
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
