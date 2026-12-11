import { writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { connectMongo } from './db.js';

/**
 * "This process is running": `path` holds the time and is rewritten every `everyMs` (the timer runs as long as the
 * event loop does, also during a meeting). Docker's health check of the Zoom bot reads its age (docker-compose.yml).
 * Returns a function that stops it.
 */
export function startAliveFile(path = '/tmp/aumeet-alive', everyMs = 30_000): () => void {
  const write = () => void writeFile(path, String(Date.now())).catch(() => {});
  write();
  const timer = setInterval(write, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * "The agent is alive" for the server's watchdog (alerts when it stops), written whether or not a meeting is
 * running. Used by both the Zoom bot (zoom/main.ts) and the LiveKit worker (main.ts). `extra` rides along: the AI
 * configuration fingerprint (ai/setup.ts), which the server compares with its own (server/src/services/aiConfigCheck.ts).
 */
export async function startHeartbeat(uri: string | undefined, agentName: string, extra: Record<string, unknown> = {}): Promise<void> {
  if (!uri) return;
  try {
    const mongo = await connectMongo(uri);
    const beat = () =>
      mongo.db
        .collection<{ _id: string }>('service_heartbeats')
        .updateOne({ _id: `agent:${agentName}` }, { $set: { ...extra, at: new Date(), host: hostname(), pid: process.pid } }, { upsert: true })
        .catch(() => {});
    await beat();
    setInterval(() => void beat(), 60_000).unref();
  } catch {
    /* the watchdog will notice the missing heartbeat */
  }
}
