/*
 * Security events: written to the audit log (audit_events: append-only for the app, kept AUDIT_RETENTION_DAYS) as
 * `security.<what>`, and to the server log. Never a password, invitation key, key digest, token or email address:
 * accounts appear as a pseudonym (defense.accountRef) or a user id, sources as an IP address or IPv6 /64.
 */
import type { Request } from 'express';
import { audit, auditByActions } from '../services/audit.js';
import { logger } from '../logger.js';

export async function securityEvent(req: Request | null, what: string, meta: Record<string, unknown> = {}): Promise<void> {
  logger.warn({ security: what, ...meta, ip: req?.ip ?? null }, `security: ${what}`);
  await audit(req, `security.${what}`, { meta, actorId: req?.auth?.sub ?? null });
}

/** The latest security-relevant events for the admin page (newest first). */
/** What the security trail shows: security events and sign-in events. */
export const TRAIL = {
  all: /^(security\.|auth\.login_failed$|auth\.login$|auth\.oauth_|auth\.password_reset)/,
  security: /^security\./,
  signin: /^(auth\.login_failed$|auth\.login$|auth\.oauth_|auth\.password_reset)/,
} as const;

export async function recentSecurityEvents(limit = 200) {
  return auditByActions(TRAIL.all, limit);
}
