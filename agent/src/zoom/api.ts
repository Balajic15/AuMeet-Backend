import { createHmac } from 'node:crypto';
import { z } from 'zod';
import type { JoinConfig } from './protocol.js';

/*
 * The AuMeet server's internal API (server/src/routes/internal.ts → /zoom/*), signed exactly like the agent's calls
 * (agent/src/jira/server.ts): x-aumeet-signature: t=<unix>,v1=HMAC-SHA256(secret, "<t>.<body>").
 */

const Job = z.object({
  code: z.string(),
  title: z.string(),
  meetingNumber: z.string(),
  passcode: z.string(),
  linkPwd: z.string(),
  signature: z.string(),
  obfToken: z.string(),
  botName: z.string(),
  proactive: z.boolean().default(true),
});
export type ZoomJob = z.infer<typeof Job>;

export type StatusReport = 'joining' | 'waiting_host' | 'waiting_room' | 'waiting_permission' | 'in_meeting' | 'ended' | 'failed';

const Live = z.object({
  leave: z.boolean(),
  settings: z.object({ aiProactive: z.boolean(), aiReplyMode: z.enum(['named', 'any']), aiFacilitator: z.boolean(), prepVersion: z.number(), aiVision: z.boolean().optional() }).optional(),
  issuesAt: z.number().default(0),
});
/** What the meeting needs live: leave (the host pressed it), the host's settings, when Jira drafts last changed. */
export type LiveState = z.infer<typeof Live>;

export interface BotApi {
  claim(): Promise<ZoomJob | null>;
  /** null: this bot no longer runs the meeting (409). */
  status(code: string, status: StatusReport, error?: string): Promise<LiveState | null>;
}

export function joinConfig(job: ZoomJob): JoinConfig {
  return { signature: job.signature, meetingNumber: job.meetingNumber, passcode: job.passcode || job.linkPwd, obfToken: job.obfToken, botName: job.botName };
}

export function botApi(baseUrl: string, secret: string, botId: string, fetchFn: typeof fetch = fetch): BotApi {
  async function post(path: string, payload: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
    const body = JSON.stringify({ botId, ...payload });
    const t = Math.floor(Date.now() / 1000);
    const sig = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
    const res = await fetchFn(`${baseUrl.replace(/\/$/, '')}/api/internal${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-aumeet-signature': `t=${t},v1=${sig}` },
      body,
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      /* not JSON */
    }
    if (res.status >= 500 || res.status === 401) throw new Error(`AuMeet ${path} answered ${res.status}`);
    return { status: res.status, body: parsed };
  }

  return {
    async claim() {
      const r = await post('/zoom/claim', {});
      return r.body['job'] ? Job.parse(r.body['job']) : null;
    },
    async status(code, status, error) {
      const r = await post('/zoom/status', { code, status, ...(error ? { error: error.slice(0, 500) } : {}) });
      return r.status === 200 ? Live.parse(r.body) : null;
    },
  };
}
