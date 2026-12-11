import { col } from '../db/stores.js';
import { serverAiFingerprint } from '../ai/gemini.js';
import { fingerprintDifferences, type AiConfigFingerprint } from '../../../shared/ai/config.js';

/*
 * The server (server/.env) and the agent (agent/.env) each read their own AI settings. The agent puts a fingerprint of
 * its configuration in its heartbeat (agent/src/heartbeat.ts; hashes only, no keys); this compares it with the
 * server's, so the same task being routed to different providers or models in the two apps does not go unnoticed.
 */

export interface AgentConfigReport {
  /** The heartbeat's id without "agent:" (the agent's name). */
  agent: string;
  at: Date;
  /** What differs: setting names (never values), or the settings schema. Empty: the same configuration. */
  differs: string[];
}

/** Agents that sent a heartbeat in the last `maxAgeMinutes`, with how their AI configuration differs from the server's. */
export async function agentConfigReports(maxAgeMinutes = 60, now = new Date()): Promise<AgentConfigReport[]> {
  const beats = await col<{ _id: string; at: Date; aiConfig?: AiConfigFingerprint }>('service_heartbeats')
    .find({ _id: { $regex: '^agent:' }, at: { $gte: new Date(now.getTime() - maxAgeMinutes * 60_000) }, aiConfig: { $exists: true } })
    .toArray();
  if (!beats.length) return [];
  const mine = serverAiFingerprint();
  return beats.map((b) => ({ agent: b._id.slice('agent:'.length), at: b.at, differs: fingerprintDifferences(mine, b.aiConfig!) }));
}

/** For the watchdog: null when every running agent is configured like the server, else what differs. */
export async function aiConfigProblem(): Promise<string | null> {
  const differing = (await agentConfigReports()).filter((r) => r.differs.length);
  if (!differing.length) return null;
  return (
    differing.map((r) => `${r.agent}: ${r.differs.join(', ')}`).join('; ') +
    '. The server reads server/.env and the agent agent/.env – set these the same in both, or deploy both from the same version.'
  );
}
