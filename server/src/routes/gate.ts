/*
 * The invitation gate (/api/gate): the first thing a visitor without an account session meets.
 *
 *   GET  /status     whether a grant is needed / held, and whether a challenge must be solved first
 *   GET  /check      204 / 401 for nginx, before it serves the sign-in pages
 *   POST /challenge  a proof-of-work challenge (see security/challenge.ts)
 *   POST /validate   { key } → sets the grant cookie (never echoes the key, never says why a key was refused)
 *   POST /leave      ends this browser's grant
 *
 * Writes need the CSRF header (X-AuMeet-CSRF), like every cookie-authenticated write.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { CSRF_HEADER, SESSION_COOKIE, readCookie } from '../services/session.js';
import { verifyAuthToken } from '../services/tokens.js';
import { forbidden, HttpError, tooMany } from '../utils/httpError.js';
import { securityConfig } from '../security/config.js';
import { challengeNeeded, gateFailed, gateLockedMs, keyBlocked, limitIp } from '../security/defense.js';
import { issueChallenge, requireChallengeIfNeeded } from '../security/challenge.js';
import { issueGrant, readGrant, revokeGrant } from '../security/grant.js';
import { keyFingerprint, useInvitationKey } from '../security/invites.js';
import { securityEvent } from '../security/events.js';
import { logger } from '../logger.js';

const router = Router();

/** A genuine, unexpired account session cookie. */
function signedIn(req: Request): boolean {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) return false;
  try {
    verifyAuthToken(token);
    return true;
  } catch {
    return false;
  }
}

const csrf = (req: Request, _res: Response, next: NextFunction) => (req.get(CSRF_HEADER) === '1' ? next() : next(forbidden('Missing CSRF header')));

/** The store is needed for every decision here: unavailable = closed (never open by accident). */
const closed = (err: unknown): never => {
  if (err instanceof HttpError) throw err;
  logger.error({ err: (err as Error).message }, 'security store unavailable: the invitation gate is closed');
  throw new HttpError(503, 'Please try again in a minute.');
};

router.get('/status', async (req, res) => {
  const cfg = securityConfig();
  if (!cfg.gateEnabled) return res.json({ required: false, granted: true, challenge: false });
  try {
    const g = await readGrant(req);
    const locked = await gateLockedMs(req);
    res.json({
      required: true,
      granted: g.ok,
      grantedUntil: g.ok ? new Date(g.grant.until).toISOString() : null,
      challenge: await challengeNeeded(req),
      ...(locked ? { retryAfterSeconds: Math.ceil(locked / 1000) } : {}),
    });
  } catch (err) {
    closed(err);
  }
});

/**
 * For nginx (auth_request) before it serves the sign-in pages: 204 when the visitor holds a grant or an account
 * session (or the gate is off), 401 otherwise – nginx then redirects to the gate page.
 */
router.get('/check', async (req, res) => {
  if (!securityConfig().gateEnabled || signedIn(req)) return res.status(204).end();
  try {
    res.status((await readGrant(req)).ok ? 204 : 401).end();
  } catch {
    res.status(401).end(); // closed when the store is unavailable
  }
});

router.post('/challenge', csrf, async (req, res) => {
  try {
    await limitIp(req, 'gate');
    res.json(await issueChallenge(req));
  } catch (err) {
    closed(err);
  }
});

const ValidateBody = z.object({ key: z.string().trim().min(1).max(100) });

router.post('/validate', csrf, async (req, res) => {
  const { key } = ValidateBody.parse(req.body);
  try {
    await limitIp(req, 'gate');
    const locked = await gateLockedMs(req);
    if (locked) throw tooMany('Too many attempts. Please wait and try again.', locked, { code: 'cooling_period' });
    await requireChallengeIfNeeded(req);
    const fp = keyFingerprint(key);
    // A key sprayed from many addresses stays refused for a while, even if it would be valid.
    const check = (await keyBlocked(fp)) ? ({ ok: false } as const) : await useInvitationKey(key);
    if (!check.ok) {
      await gateFailed(req, fp);
      await securityEvent(req, 'invitation_failed', {});
      // The same answer for unknown, expired, revoked and used-up keys.
      throw new HttpError(401, 'That invitation key is not valid.', { code: 'invalid_invitation' });
    }
    const { until } = await issueGrant(req, res, check.id);
    await securityEvent(req, 'invitation_accepted', { invitation: check.id });
    res.json({ granted: true, grantedUntil: new Date(until).toISOString() });
  } catch (err) {
    closed(err);
  }
});

router.post('/leave', csrf, async (req, res) => {
  try {
    await revokeGrant(req, res);
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'grant not revoked in the store (cookie cleared)');
  }
  res.json({ ok: true });
});

export default router;
