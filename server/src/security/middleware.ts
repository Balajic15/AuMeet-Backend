/*
 * Mounted in app.ts in front of the API:
 *
 *  securityGuard – every /api request: refused while its source is banned (429 + Retry-After), and counted against
 *                  the per-IP API limit. If the security store is unreachable these checks are skipped (logged):
 *                  the app stays usable; the sign-in routes below fail closed instead.
 *  inviteGate    – default deny. Without an account session, only the gate itself and a few harmless routes answer;
 *                  the sign-in routes (and guest joining) need a valid invitation grant. Everything else needs an
 *                  account session, as before (requireAuth on the routes).
 *  useGrant      – on each sign-in attempt: spends one of the grant's attempts.
 */
import type { NextFunction, Request, Response } from 'express';
import { readCookie, SESSION_COOKIE } from '../services/session.js';
import { verifyAuthToken } from '../services/tokens.js';
import { UserModel } from '../models/User.js';
import { logger } from '../logger.js';
import { HttpError, tooMany } from '../utils/httpError.js';
import { securityConfig } from './config.js';
import { addRisk, banLeftMs, limitIp } from './defense.js';
import { readGrant, spendGrantAttempt, type Grant } from './grant.js';
import { securityEvent } from './events.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** The invitation grant this request came with (set by inviteGate on the sign-in routes). */
      grant?: Grant;
    }
  }
}

/** Paths (under /api) that answer without a session or a grant. */
const PUBLIC: Array<[string, RegExp]> = [
  ['GET', /^\/health$/],
  ['GET', /^\/gate\/(status|check)$/],
  ['POST', /^\/gate\/(validate|challenge|leave)$/],
  ['POST', /^\/auth\/logout$/],
  // Emailed one-time link (proves the mailbox); the account already exists.
  ['POST', /^\/auth\/email\/verify$/],
];

/** Paths a valid invitation grant opens: signing in or up, resetting a password, and joining a meeting as a guest. */
const WITH_GRANT: Array<[string, RegExp]> = [
  ['POST', /^\/auth\/(login|register)$/],
  ['POST', /^\/auth\/password\/(forgot|reset)$/],
  ['GET', /^\/auth\/providers$/],
  ['GET', /^\/auth\/oauth\/(google|github)(\/callback)?$/],
  ['GET', /^\/meetings\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/],
  ['POST', /^\/meetings\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/(join|ai\/ensure)$/],
  ['GET', /^\/meetings\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/join-requests\/[A-Za-z0-9_-]{1,64}$/],
];

/** Routes not behind the gate at all: server-to-server, verified by their own signatures. */
const NOT_GATED = /^\/(internal|livekit\/webhook)(\/|$)/i;

const matches = (list: Array<[string, RegExp]>, req: Request) => {
  // Express matches routes case-insensitively and tolerates repeated slashes; so does this check.
  const path = req.path.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/';
  return list.some(([m, re]) => (m === req.method || (m === 'GET' && req.method === 'HEAD')) && re.test(path.toLowerCase()));
};

const isGrantPath = (req: Request) => matches(WITH_GRANT, req);

/** A signed, unexpired account session. `current`: also not revoked (sign-out everywhere, password change). */
async function hasSession(req: Request, current = false): Promise<boolean> {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : readCookie(req, SESSION_COOKIE);
  if (!token) return false;
  try {
    const claims = verifyAuthToken(token);
    if (!current) return true; // the route's requireAuth checks revocation
    const user = await UserModel.findById(claims.sub).select({ tokenVersion: 1 }).lean();
    return !!user && (user.tokenVersion ?? 0) === claims.v;
  } catch {
    return false;
  }
}

export async function securityGuard(req: Request, _res: Response, next: NextFunction): Promise<void> {
  if (NOT_GATED.test(req.path) || req.path === '/health') return next();
  try {
    const left = await banLeftMs(req);
    if (left > 0) return next(tooMany('Too many requests from your network. Please try again later.', left, { code: 'temporarily_blocked' }));
    await limitIp(req, 'api');
  } catch (err) {
    if (err instanceof HttpError) return next(err);
    logger.warn({ err: (err as Error).message }, 'security store unavailable: ban and API limits skipped for this request');
  }
  next();
}

export async function inviteGate(req: Request, res: Response, next: NextFunction): Promise<void> {
  res.set('Cache-Control', 'no-store');
  if (!securityConfig().gateEnabled || NOT_GATED.test(req.path) || matches(PUBLIC, req)) return next();
  // The sign-in routes are not protected by requireAuth: there a session only counts when it is still valid.
  const grantPath = isGrantPath(req);
  if (await hasSession(req, grantPath)) return next();
  if (!grantPath) return next(new HttpError(401, 'An invitation is required.', { code: 'invitation_required' }));
  try {
    const g = await readGrant(req);
    if (g.ok) {
      req.grant = g.grant;
      return next();
    }
    if (g.reason === 'forged' || g.reason === 'elsewhere') {
      await addRisk(req, 'bad_grant');
      await securityEvent(req, 'grant_rejected', { reason: g.reason, path: req.path.slice(0, 80) });
    }
  } catch (err) {
    // Fail closed: without the store, a grant cannot be checked.
    logger.error({ err: (err as Error).message }, 'security store unavailable: invitation grant not checked');
    return next(new HttpError(503, 'Sign-in is briefly unavailable. Please try again in a minute.'));
  }
  next(new HttpError(401, 'An invitation is required.', { code: 'invitation_required' }));
}

/** One sign-in attempt on this grant (no-op when the gate is off or the visitor is signed in). */
export async function useGrant(req: Request): Promise<void> {
  if (!req.grant) return;
  if (await spendGrantAttempt(req.grant)) return;
  await securityEvent(req, 'grant_exhausted', {});
  throw new HttpError(401, 'Please enter your invitation key again.', { code: 'invitation_required' });
}
