import { InferenceRunner } from '@livekit/agents';

/** The framework's method name for its local end-of-turn model (`@livekit/agents` inference/eot/runner). */
const LOCAL_EOT_METHOD = 'lk_eot_audio';

/**
 * Keeps the framework from starting its local end-of-turn model.
 *
 * `@livekit/agents` registers that model whenever its native inference binding loads, and then runs it in a separate
 * inference process (~450 MB resident on the production host). AuMeet decides turns itself (`turnDetection:
 * 'manual'`), so nothing ever asks that process for a prediction. Registration of that one method is ignored, so no
 * runners are registered and the inference process is not started. Silero VAD is unaffected: it runs inside each
 * job process. `AGENT_LOCAL_TURN_DETECTOR=true` restores the framework's behaviour.
 *
 * Must run before the worker is created (`cli.runApp`).
 */
export function skipLocalTurnDetector(enabled: boolean): void {
  if (enabled) return;
  const runners: Record<string, string> = { ...InferenceRunner.registeredRunners };
  delete runners[LOCAL_EOT_METHOD];
  InferenceRunner.registeredRunners = new Proxy(runners, {
    set(target, key, value) {
      if (key !== LOCAL_EOT_METHOD) target[key as string] = value as string;
      return true;
    },
  });
}
