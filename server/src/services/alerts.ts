import { col } from '../db/stores.js';
import { env } from '../config/env.js';
import { logger } from '../logger.js';
import { escapeHtml, sendMail } from './mailer.js';

/** Connection strings and credentials in URLs never reach an alert. */
function redact(text: string): string {
  return text.replace(/mongodb(\+srv)?:\/\/[^\s'"]+/gi, 'mongodb://[redacted]').replace(/\/\/[^/\s:@]+:[^@\s]+@/g, '//[redacted]@');
}

/*
 * Operational alerts for whoever runs AuMeet: email (ALERT_EMAILS) and/or a chat webhook (ALERT_WEBHOOK_URL –
 * Slack / Discord / Teams-compatible JSON). One open alert per key: the first failure notifies, it reminds every
 * ALERT_REPEAT_MINUTES while it lasts, and a recovery notice goes out when it clears. Messages are redacted.
 */

interface AlertDoc {
  _id: string;
  open: boolean;
  subject: string;
  detail: string;
  firstAt: Date;
  lastSentAt: Date | null;
  count: number;
  resolvedAt?: Date | null;
}

const alerts = () => col<AlertDoc>('ops_alerts');

export const alertsConfigured = () => !!(env.ALERT_EMAILS || env.ALERT_WEBHOOK_URL);

async function notify(subject: string, detail: string): Promise<boolean> {
  const text = `${subject}\n\n${detail}`;
  const results: boolean[] = [];
  for (const to of (env.ALERT_EMAILS ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    results.push(await sendMail({ to, subject: `[AuMeet] ${subject}`, text, html: `<p><b>${escapeHtml(subject)}</b></p><pre>${escapeHtml(detail)}</pre>` }).catch(() => false));
  }
  if (env.ALERT_WEBHOOK_URL) {
    try {
      const res = await fetch(env.ALERT_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: `*[AuMeet]* ${text}`, content: `**[AuMeet]** ${text}`.slice(0, 1900) }),
        signal: AbortSignal.timeout(10_000),
      });
      results.push(res.ok);
    } catch {
      results.push(false);
    }
  }
  return results.some(Boolean);
}

/** Something is wrong. Notifies at once, then at most every ALERT_REPEAT_MINUTES while it stays open. */
export async function raiseAlert(key: string, subject: string, detail: string, now = new Date()): Promise<'sent' | 'suppressed' | 'unconfigured'> {
  const clean = redact(detail).slice(0, 2000);
  logger.error({ alert: key, detail: clean }, subject);
  const prev = await alerts().findOne({ _id: key });
  const repeatMs = env.ALERT_REPEAT_MINUTES * 60_000;
  const due = !prev?.open || !prev.lastSentAt || now.getTime() - new Date(prev.lastSentAt).getTime() >= repeatMs;
  const configured = alertsConfigured();
  const sent = configured && due ? await notify(prev?.open ? `Still failing: ${subject}` : subject, clean) : false;
  await alerts().updateOne(
    { _id: key },
    {
      $set: { open: true, subject, detail: clean, ...(sent ? { lastSentAt: now } : {}), resolvedAt: null },
      $setOnInsert: { firstAt: now },
      $inc: { count: 1 },
    },
    { upsert: true },
  );
  if (!prev?.open) await alerts().updateOne({ _id: key }, { $set: { firstAt: now } });
  return !configured ? 'unconfigured' : sent ? 'sent' : 'suppressed';
}

/** It works again: closes the alert and sends a recovery notice if one had been sent. */
export async function resolveAlert(key: string, now = new Date()): Promise<boolean> {
  const prev = await alerts().findOne({ _id: key, open: true });
  if (!prev) return false;
  await alerts().updateOne({ _id: key }, { $set: { open: false, resolvedAt: now } });
  if (prev.lastSentAt && alertsConfigured()) {
    const mins = Math.max(1, Math.round((now.getTime() - new Date(prev.firstAt).getTime()) / 60_000));
    await notify(`Recovered: ${prev.subject}`, `Working again after about ${mins} minute${mins === 1 ? '' : 's'}.`);
  }
  return true;
}

export async function openAlerts(): Promise<AlertDoc[]> {
  return alerts().find({ open: true }).sort({ firstAt: 1 }).toArray();
}

// ---------------------------------------------------------------------------------------------------------------
// Watchdog (worker, every minute)
// ---------------------------------------------------------------------------------------------------------------

export interface Check {
  key: string;
  subject: string;
  run: () => Promise<string | null>;
}

const failures = new Map<string, number>();

/** Runs every check; a check alerts after ALERT_AFTER_FAILURES failures in a row and resolves on success. */
export async function runChecks(checks: Check[], now = new Date()): Promise<Array<{ key: string; ok: boolean; detail: string | null }>> {
  return Promise.all(
    checks.map(async (c) => {
      let problem: string | null;
      try {
        problem = await c.run();
      } catch (err) {
        problem = String((err as Error)?.message ?? err);
      }
      if (problem === null) {
        failures.delete(c.key);
        await resolveAlert(c.key, now);
        return { key: c.key, ok: true, detail: null };
      }
      const n = (failures.get(c.key) ?? 0) + 1;
      failures.set(c.key, n);
      if (n >= env.ALERT_AFTER_FAILURES) await raiseAlert(c.key, c.subject, problem, now);
      return { key: c.key, ok: false, detail: problem };
    }),
  );
}

export const resetCheckCounters = () => failures.clear();

/**
 * The standard checks: the API answers healthy, every store is reachable, the agent worker is alive and configured
 * like the server (AI providers, routes, models, settings schema).
 */
export function standardChecks(deps: { storeHealth: () => Record<string, boolean>; agentName: string; healthUrl: string | null; heartbeatMinutes: number }): Check[] {
  const checks: Check[] = [
    {
      key: 'stores',
      subject: 'A database is unreachable',
      run: async () => {
        const down = Object.entries(deps.storeHealth()).filter(([, ok]) => !ok).map(([s]) => s);
        return down.length ? `Stores not connected: ${down.join(', ')}` : null;
      },
    },
    {
      key: 'agent',
      subject: 'The AI agent is not running',
      run: async () => {
        const hb = await col<{ _id: string; at: Date }>('service_heartbeats').findOne({ _id: `agent:${deps.agentName}` });
        if (!hb) return 'No heartbeat from the agent worker yet.';
        const ageMin = (Date.now() - new Date(hb.at).getTime()) / 60_000;
        return ageMin > deps.heartbeatMinutes ? `Last heartbeat ${Math.round(ageMin)} minutes ago.` : null;
      },
    },
    {
      key: 'ai-config',
      subject: 'The AI agent and the server are configured differently',
      run: async () => (await import('./aiConfigCheck.js')).aiConfigProblem(),
    },
  ];
  if (deps.healthUrl) {
    const url = deps.healthUrl;
    checks.push({
      key: 'api',
      subject: 'The AuMeet API is unhealthy',
      run: async () => {
        try {
          const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
          if (res.ok) return null;
          return `Health check answered ${res.status}: ${(await res.text()).slice(0, 300)}`;
        } catch (err) {
          return `Health check failed: ${(err as Error).message}`;
        }
      },
    });
  }
  return checks;
}
