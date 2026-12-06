/*
 * The challenge for suspicious traffic: proof of work, built in (no third-party CAPTCHA service, no tracking).
 *
 * The server hands out a random salt and a difficulty; the browser must find a number such that
 * SHA-256("<salt>:<number>") starts with that many zero bits – about a second of work for one person, but an
 * expensive tax on every guess for a bot. Each challenge is single use, expires after a few minutes and only counts
 * for the address it was issued to. Sent back as the header `X-AuMeet-Challenge: <id>:<number>`.
 *
 * It slows automated guessing down; it does not prove a human is there (see the security report).
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Request } from 'express';
import { securityConfig } from './config.js';
import { clientIp } from './ip.js';
import { securityStore } from './store.js';
import { addRisk, challengeNeeded } from './defense.js';
import { HttpError } from '../utils/httpError.js';

export const CHALLENGE_HEADER = 'x-aumeet-challenge';

export async function issueChallenge(req: Request): Promise<{ id: string; salt: string; bits: number; expiresInMs: number }> {
  const cfg = securityConfig();
  const id = randomBytes(16).toString('hex');
  const salt = randomBytes(16).toString('hex');
  await securityStore().set(`pow:${id}`, JSON.stringify({ salt, bits: cfg.challengeBits, subject: clientIp(req) }), cfg.challengeTtlMs);
  return { id, salt, bits: cfg.challengeBits, expiresInMs: cfg.challengeTtlMs };
}

/** Leading zero bits of a digest. */
export function zeroBits(digest: Buffer): number {
  let n = 0;
  for (const byte of digest) {
    if (byte === 0) {
      n += 8;
      continue;
    }
    return n + Math.clz32(byte) - 24;
  }
  return n;
}

/** Whether the request carries a solved, unused challenge issued to this address (it is used up either way). */
export async function solvedChallenge(req: Request): Promise<boolean> {
  const header = req.get(CHALLENGE_HEADER) ?? '';
  const m = /^([0-9a-f]{32}):(\d{1,16})$/.exec(header);
  if (!m) return false;
  const raw = await securityStore().take(`pow:${m[1]}`);
  if (!raw) return false;
  const c = JSON.parse(raw) as { salt: string; bits: number; subject: string };
  if (c.subject !== clientIp(req)) return false;
  return zeroBits(createHash('sha256').update(`${c.salt}:${m[2]}`).digest()) >= c.bits;
}

/** Suspicious source (or everyone, during a distributed attack): no attempt without a solved challenge. */
export async function requireChallengeIfNeeded(req: Request): Promise<void> {
  if (!(await challengeNeeded(req))) return;
  if (await solvedChallenge(req)) return;
  if (req.get(CHALLENGE_HEADER)) await addRisk(req, 'bad_challenge');
  // 428 Precondition Required: the browser solves a challenge (POST /api/gate/challenge) and tries again.
  throw new HttpError(428, 'Please confirm you are not an automated program.', { code: 'challenge_required' });
}
