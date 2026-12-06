/*
 * The rules that slow down and stop abuse. All state is on the server (security store), keyed by network address,
 * account, typed key or device – never by anything the browser keeps, so a private window or cleared cookies change
 * nothing.
 *
 *  - Per-IP request limits, one per endpoint family (gate, sign-in, sign-up, password reset, the API).
 *  - A suspicion score per IP (failed keys, wrong passwords, hitting limits …) within a window: past one threshold
 *    the source must solve a proof-of-work challenge, past another it is banned for a while. Bans are temporary and
 *    longer each time within a day; they always expire on their own, and an admin can lift them.
 *  - Accounts: after N consecutive wrong passwords (from anywhere), a cooling period. Applies to email addresses
 *    with no account too, so the answer reveals nothing. A password reset by email ends it, so an attacker cannot keep
 *    the owner out.
 *  - Invitation keys: their own failure policy per IP (cooling periods), per typed key across all IPs, and a
 *    site-wide switch to challenges when failures come from many places at once.
 */
import { createHmac, hkdfSync } from 'node:crypto';
import type { Request } from 'express';
import { securityConfig, RISK_POINTS, type Limit, type RiskKind } from './config.js';
import { clientIp, deviceOf } from './ip.js';
import { securityStore } from './store.js';
import { securityEvent } from './events.js';
import { tooMany } from '../utils/httpError.js';

const BAN_INDEX = 'index:bans';
const ACCOUNT_INDEX = 'index:account-locks';
const GATE_INDEX = 'index:gate-locks';
const GLOBAL_CHALLENGE = 'challenge:everyone';

const store = () => securityStore();
const pick = <T>(list: T[], n: number): T => list[Math.min(list.length - 1, Math.max(0, n - 1))]!;
const minutes = (ms: number) => Math.max(1, Math.ceil(ms / 60_000));

// ---------- per-IP limits ----------

export type Family = keyof ReturnType<typeof securityConfig>['ip'];

/** One request of this family from this IP: 429 (with Retry-After) when over its limit. */
export async function limitIp(req: Request, family: Family): Promise<void> {
  const lim = securityConfig().ip[family];
  const r = await store().hit(`ip:${family}:${clientIp(req)}`, lim.windowMs, lim.limit);
  if (r.allowed) return;
  if (family !== 'api') await addRisk(req, 'rate_limited');
  throw tooMany('Too many attempts. Please wait and try again.', r.retryAfterMs, { code: 'rate_limited' });
}

/** Sign-in attempts from one device (network + browser), whatever account they target. */
export async function limitDevice(req: Request): Promise<void> {
  const lim: Limit = securityConfig().device;
  const r = await store().hit(`device:${deviceOf(req)}`, lim.windowMs, lim.limit);
  if (r.allowed) return;
  await addRisk(req, 'rate_limited');
  throw tooMany('Too many attempts. Please wait and try again.', r.retryAfterMs, { code: 'rate_limited' });
}

// ---------- suspicion and temporary bans ----------

/** Milliseconds left on this IP's ban (0 = not banned). */
export async function banLeftMs(req: Request): Promise<number> {
  const b = await store().get(`ban:${clientIp(req)}`);
  return b ? b.ttlMs : 0;
}

/** Ban a source for a while (longer for repeat offenders within a day). */
export async function banSubject(subject: string, reason: string, req: Request | null, byAdminMs?: number): Promise<number> {
  const cfg = securityConfig();
  const n = await store().incr(`bans-count:${subject}`, cfg.banMemoryMs);
  const ms = byAdminMs ?? pick(cfg.banMinutes, n) * 60_000;
  await store().set(`ban:${subject}`, JSON.stringify({ reason, at: Date.now() }), ms);
  await store().indexAdd(BAN_INDEX, subject, Date.now() + ms);
  await securityEvent(req, 'ip_banned', { subject, reason, minutes: minutes(ms), times: n });
  return ms;
}

/** Add points to the source's suspicion score; bans it when the score passes the threshold. */
export async function addRisk(req: Request, kind: RiskKind): Promise<number> {
  const cfg = securityConfig();
  const subject = clientIp(req);
  const r = await store().hit(`risk:${subject}`, cfg.scoreWindowMs, Number.MAX_SAFE_INTEGER, RISK_POINTS[kind]);
  if (r.count >= cfg.banAt && !(await store().get(`ban:${subject}`))) {
    await banSubject(subject, `suspicion score ${r.count} (${kind})`, req);
    // A fresh start after the ban: the next offence bans again, for longer (bans-count).
    await store().del(`risk:${subject}`);
  }
  return r.count;
}

export async function riskOf(req: Request): Promise<number> {
  return store().count(`risk:${clientIp(req)}`, securityConfig().scoreWindowMs);
}

/** A challenge is needed from this source: it looks suspicious, or guessing is coming from everywhere at once. */
export async function challengeNeeded(req: Request): Promise<boolean> {
  if ((await riskOf(req)) >= securityConfig().challengeAt) return true;
  return !!(await store().get(GLOBAL_CHALLENGE));
}

// ---------- invitation key failures ----------

/** Milliseconds left on this IP's cooling period at the gate. */
export async function gateLockedMs(req: Request): Promise<number> {
  const g = await store().get(`gate-lock:${clientIp(req)}`);
  return g ? g.ttlMs : 0;
}

/** This typed key has been tried too often (from anywhere): treat it as blocked for a while. */
export async function keyBlocked(fingerprint: string): Promise<boolean> {
  const lim = securityConfig().keyFingerprintFailures;
  return (await store().count(`key-fail:${fingerprint}`, lim.windowMs)) >= lim.limit;
}

/** A wrong invitation key. */
export async function gateFailed(req: Request, fingerprint: string): Promise<void> {
  const cfg = securityConfig();
  const subject = clientIp(req);
  await addRisk(req, 'gate_failure');
  await store().hit(`key-fail:${fingerprint}`, cfg.keyFingerprintFailures.windowMs, Number.MAX_SAFE_INTEGER);
  const ip = await store().hit(`gate-fail:${subject}`, cfg.gateFailures.windowMs, Number.MAX_SAFE_INTEGER);
  if (ip.count >= cfg.gateFailures.limit) {
    const n = await store().incr(`gate-locks-count:${subject}`, 24 * 60 * 60_000);
    const ms = pick(cfg.gateCoolingMinutes, n) * 60_000;
    await store().set(`gate-lock:${subject}`, '1', ms);
    await store().indexAdd(GATE_INDEX, subject, Date.now() + ms);
    await store().del(`gate-fail:${subject}`);
    await securityEvent(req, 'gate_locked', { subject, minutes: minutes(ms), times: n });
  }
  // Many failures from many places: everyone gets a challenge for a while.
  const all = await store().hit('gate-fail:all', cfg.globalGateFailures.windowMs, Number.MAX_SAFE_INTEGER);
  if (all.count >= cfg.globalGateFailures.limit && !(await store().get(GLOBAL_CHALLENGE))) {
    await store().set(GLOBAL_CHALLENGE, '1', cfg.globalChallengeMs);
    await securityEvent(req, 'challenge_everyone', { failures: all.count, minutes: minutes(cfg.globalChallengeMs) });
  }
}

// ---------- accounts ----------

/** A pseudonym for an email address: the same address always gives the same value; it cannot be read back. */
export function accountRef(email: string): string {
  const k = Buffer.from(hkdfSync('sha256', process.env['JWT_SECRET'] ?? '', 'aumeet', 'account-ref', 32));
  return createHmac('sha256', k).update(email.trim().toLowerCase()).digest('hex').slice(0, 24);
}

/** Milliseconds left on this account's cooling period. */
export async function accountLockedMs(ref: string): Promise<number> {
  const l = await store().get(`account-lock:${ref}`);
  return l ? l.ttlMs : 0;
}

/** A wrong password for this account. Returns whether this one started its cooling period. */
export async function accountFailed(req: Request, ref: string, userId: string | null): Promise<{ locked: boolean; failures: number }> {
  const cfg = securityConfig();
  await addRisk(req, 'login_failure');
  const failures = await store().incr(`account-fail:${ref}`, cfg.accountFailureMemoryMs);
  if (failures < cfg.accountMaxFailures) return { locked: false, failures };
  await store().set(`account-lock:${ref}`, JSON.stringify({ userId, at: Date.now() }), cfg.accountCoolingMs);
  await store().indexAdd(ACCOUNT_INDEX, ref, Date.now() + cfg.accountCoolingMs);
  // The run is over: after the cooling period the owner gets a full set of attempts again.
  await store().del(`account-fail:${ref}`);
  await securityEvent(req, 'account_locked', { account: ref, userId, failures, minutes: minutes(cfg.accountCoolingMs) });
  return { locked: true, failures };
}

/** The right password (or a completed reset): the run of failures is over. */
export async function accountSucceeded(ref: string): Promise<void> {
  await store().del(`account-fail:${ref}`);
}

/** An attempt on an account that is cooling off. */
export async function lockedAttempt(req: Request, ref: string, leftMs: number): Promise<never> {
  await addRisk(req, 'locked_account_attempt');
  await securityEvent(req, 'locked_account_attempt', { account: ref });
  throw tooMany(`Too many attempts. Try again in ${minutes(leftMs)} minute${minutes(leftMs) === 1 ? '' : 's'}.`, leftMs, { code: 'cooling_period' });
}

// ---------- administration ----------

export interface Restriction {
  kind: 'ip_ban' | 'gate_cooling' | 'account_cooling';
  subject: string;
  untilMs: number;
  userId?: string | null;
  reason?: string;
}

export async function listRestrictions(): Promise<Restriction[]> {
  const s = store();
  const [bans, gates, accounts] = await Promise.all([s.indexList(BAN_INDEX), s.indexList(GATE_INDEX), s.indexList(ACCOUNT_INDEX)]);
  const out: Restriction[] = [];
  for (const b of bans) {
    const v = await s.get(`ban:${b.member}`);
    if (v) out.push({ kind: 'ip_ban', subject: b.member, untilMs: Date.now() + v.ttlMs, reason: (JSON.parse(v.value) as { reason?: string }).reason });
    else await s.indexRemove(BAN_INDEX, b.member);
  }
  for (const g of gates) {
    const v = await s.get(`gate-lock:${g.member}`);
    if (v) out.push({ kind: 'gate_cooling', subject: g.member, untilMs: Date.now() + v.ttlMs });
    else await s.indexRemove(GATE_INDEX, g.member);
  }
  for (const a of accounts) {
    const v = await s.get(`account-lock:${a.member}`);
    if (v) out.push({ kind: 'account_cooling', subject: a.member, untilMs: Date.now() + v.ttlMs, userId: (JSON.parse(v.value) as { userId?: string | null }).userId ?? null });
    else await s.indexRemove(ACCOUNT_INDEX, a.member);
  }
  return out.sort((a, b) => b.untilMs - a.untilMs);
}

/** Lift a restriction early (admin). The repeat counters stay, so a returning attacker is still cooled off longer. */
export async function liftRestriction(kind: Restriction['kind'], subject: string): Promise<boolean> {
  const s = store();
  const key = kind === 'ip_ban' ? `ban:${subject}` : kind === 'gate_cooling' ? `gate-lock:${subject}` : `account-lock:${subject}`;
  const index = kind === 'ip_ban' ? BAN_INDEX : kind === 'gate_cooling' ? GATE_INDEX : ACCOUNT_INDEX;
  const existed = !!(await s.get(key));
  await s.del(key);
  if (kind === 'ip_ban') await s.del(`risk:${subject}`);
  if (kind === 'account_cooling') await s.del(`account-fail:${subject}`);
  await s.indexRemove(index, subject);
  return existed;
}

export async function securityStatus() {
  const s = store();
  const cfg = securityConfig();
  const challenge = await s.get(GLOBAL_CHALLENGE);
  return {
    store: s.kind,
    storeHealthy: s.healthy(),
    gateEnabled: cfg.gateEnabled,
    challengeEveryoneForMs: challenge ? challenge.ttlMs : 0,
    gateFailuresLastWindow: await s.count('gate-fail:all', cfg.globalGateFailures.windowMs),
    policy: {
      accountMaxFailures: cfg.accountMaxFailures,
      accountCoolingMinutes: minutes(cfg.accountCoolingMs),
      gateMaxFailures: cfg.gateFailures.limit,
      gateCoolingMinutes: cfg.gateCoolingMinutes,
      banMinutes: cfg.banMinutes,
      challengeAtScore: cfg.challengeAt,
      banAtScore: cfg.banAt,
      grantMinutes: minutes(cfg.grantTtlMs),
    },
  };
}

/** Admin: stop challenging everyone now. */
export async function endChallengeEveryone(): Promise<void> {
  await store().del(GLOBAL_CHALLENGE, 'gate-fail:all');
}
