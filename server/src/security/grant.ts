/*
 * The invitation grant: proof that this browser entered a valid invitation key a short while ago. It only opens the
 * sign-in pages (sign in, sign up, password reset, Google/GitHub) and guest joining – never the application itself,
 * which still needs an account session.
 *
 *  - Cookie `aumeet_gate` = random id (192 bits) + HMAC signature: HttpOnly (page scripts cannot read it), Secure in
 *    production, SameSite=Lax (sent on the Google/GitHub sign-in return, a top-level navigation).
 *  - The server keeps the grant (under a hash of the id) with its expiry: it can be revoked, it ends after a fixed
 *    time, and a forged or expired cookie is worthless.
 *  - Bound to the browser and (by default) the network it was issued on: a copied cookie does not work elsewhere.
 *  - Limited number of sign-in attempts per grant; spent and removed on a successful sign-in (no replay).
 */
import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { readCookie } from '../services/session.js';
import { securityConfig } from './config.js';
import { browserOf, networkOf } from './ip.js';
import { securityStore } from './store.js';

export const GATE_COOKIE = 'aumeet_gate';

interface GrantRecord {
  invite: string;
  browser: string;
  network: string;
  until: number;
}

export interface Grant extends GrantRecord {
  /** Hash of the id: the server-side handle (never the cookie value). */
  ref: string;
}

const secret = () => Buffer.from(hkdfSync('sha256', process.env['JWT_SECRET'] ?? '', 'aumeet', 'invitation-grant', 32));
const sign = (id: string) => createHmac('sha256', secret()).update(id).digest('base64url');
const refOf = (id: string) => createHash('sha256').update(id).digest('hex');
const grantKey = (ref: string) => `grant:${ref}`;
const attemptsKey = (ref: string) => `grant-attempts:${ref}`;

function cookieOptions(maxAgeMs?: number) {
  return {
    httpOnly: true,
    secure: process.env['NODE_ENV'] === 'production',
    sameSite: 'lax' as const,
    path: '/',
    ...(maxAgeMs ? { maxAge: maxAgeMs } : {}),
  };
}

/** A new grant for this browser (any earlier one of it is revoked first). */
export async function issueGrant(req: Request, res: Response, inviteId: string): Promise<{ until: number }> {
  await revokeGrant(req, res);
  const cfg = securityConfig();
  const id = randomBytes(24).toString('base64url');
  const until = Date.now() + cfg.grantTtlMs;
  const rec: GrantRecord = { invite: inviteId, browser: browserOf(req), network: networkOf(req.ip), until };
  await securityStore().set(grantKey(refOf(id)), JSON.stringify(rec), cfg.grantTtlMs);
  res.cookie(GATE_COOKIE, `${id}.${sign(id)}`, cookieOptions(cfg.grantTtlMs));
  return { until };
}

export type GrantCheck = { ok: true; grant: Grant } | { ok: false; reason: 'none' | 'forged' | 'expired' | 'elsewhere' };

/** The request's grant, if it is genuine, current and used from where it was issued. */
export async function readGrant(req: Request): Promise<GrantCheck> {
  const raw = readCookie(req, GATE_COOKIE);
  if (!raw) return { ok: false, reason: 'none' };
  const dot = raw.lastIndexOf('.');
  const id = dot > 0 ? raw.slice(0, dot) : '';
  const sig = dot > 0 ? raw.slice(dot + 1) : '';
  const want = sign(id);
  if (!id || sig.length !== want.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return { ok: false, reason: 'forged' };
  const ref = refOf(id);
  const stored = await securityStore().get(grantKey(ref));
  if (!stored) return { ok: false, reason: 'expired' };
  let rec: GrantRecord;
  try {
    rec = JSON.parse(stored.value) as GrantRecord;
  } catch {
    return { ok: false, reason: 'forged' };
  }
  if (rec.until <= Date.now()) return { ok: false, reason: 'expired' };
  if (rec.browser !== browserOf(req)) return { ok: false, reason: 'elsewhere' };
  if (securityConfig().grantBindNetwork && rec.network !== networkOf(req.ip)) return { ok: false, reason: 'elsewhere' };
  return { ok: true, grant: { ...rec, ref } };
}

/** Count one sign-in attempt against the grant; false (and the grant revoked) once it has used them all. */
export async function spendGrantAttempt(grant: Grant): Promise<boolean> {
  const n = await securityStore().incr(attemptsKey(grant.ref), Math.max(1000, grant.until - Date.now()));
  if (n <= securityConfig().grantMaxAttempts) return true;
  await securityStore().del(grantKey(grant.ref), attemptsKey(grant.ref));
  return false;
}

/** End this browser's grant (signed in, or left the gate). */
export async function revokeGrant(req: Request, res: Response): Promise<void> {
  const raw = readCookie(req, GATE_COOKIE);
  if (raw) {
    const id = raw.slice(0, Math.max(0, raw.lastIndexOf('.')));
    if (id) {
      const ref = refOf(id);
      await securityStore().del(grantKey(ref), attemptsKey(ref));
    }
  }
  res.clearCookie(GATE_COOKIE, cookieOptions());
}
