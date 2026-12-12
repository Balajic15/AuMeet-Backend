import pino from 'pino';
import { telemetry, type LogLevel } from '../../shared/telemetry/telemetry.js';

/**
 * Structured JSON logs in production (one line per event, ready for any log platform),
 * readable output in development. Secrets and cookies are redacted.
 */
export const logger = pino({
  level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
  redact: {
    paths: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]', '*.password', '*.token', '*.uri', '*.fallbackUris', '*.secret'],
    censor: '[redacted]',
  },
  ...(process.env.NODE_ENV === 'production'
    ? {}
    : { transport: { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss' } } }),
}, process.env.NODE_ENV === 'production' ? pino.multistream([{ stream: process.stdout }, { level: 'warn', stream: { write: toTelemetry } }]) : undefined);

/** Warnings and errors also go to telemetry (only its allowlisted fields leave the host; a no-op when it is off). */
function toTelemetry(line: string): void {
  if (!telemetry().enabled) return;
  try {
    const r = JSON.parse(line) as Record<string, unknown> & { level?: number; req?: { id?: unknown } };
    const level: LogLevel = (r.level ?? 0) >= 60 ? 'fatal' : (r.level ?? 0) >= 50 ? 'error' : 'warn';
    telemetry().log(level, { ...r, requestId: typeof r.req?.id === 'string' ? r.req.id : r.requestId });
  } catch {
    // not JSON: ignore
  }
}
