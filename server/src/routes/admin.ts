/*
 * Security administration (/api/admin/security), administrators only (User.role = 'admin', granted by the server
 * script `security-admin grant-admin`). Every change is written to the audit log with the admin as the actor.
 *
 *   GET  /overview                  policy, store health, active restrictions, failure counts, recent events
 *   GET  /invitations               all invitation keys (never the keys or their digests)
 *   POST /invitations               create one: { label, expiresInDays, maxUses | null } → the key, shown this once
 *   POST /invitations/:id/revoke
 *   POST /restrictions/lift         { kind, subject }
 *   POST /restrictions/ban          { subject, minutes } – ban an address or IPv6 /64 by hand
 *   POST /challenge/end             stop challenging every visitor
 *   GET  /events.csv?from&to&type   the security trail as CSV (from/to: YYYY-MM-DD, to inclusive; type: all |
 *                                   security | signin); the export itself is audited
 */
import { Router } from 'express';
import { z } from 'zod';
import { Types } from 'mongoose';
import { requireAdmin } from '../middleware/auth.js';
import { UserModel } from '../models/User.js';
import { badRequest, notFound } from '../utils/httpError.js';
import { InvitationKeyModel, createInvitationKey, publicKey, type InvitationKey } from '../security/invites.js';
import { banSubject, endChallengeEveryone, liftRestriction, listRestrictions, securityStatus } from '../security/defense.js';
import { TRAIL, recentSecurityEvents, securityEvent } from '../security/events.js';
import { auditBetween } from '../services/audit.js';
import { ipSubject, normalizeIp } from '../security/ip.js';

const router = Router();
router.use(requireAdmin);

router.get('/overview', async (_req, res) => {
  const [status, restrictions, events] = await Promise.all([securityStatus(), listRestrictions(), recentSecurityEvents(300)]);
  // Accounts in a cooling period: shown by email to the admin (the store only holds a pseudonym and the user id).
  const ids = restrictions.map((r) => r.userId).filter((x): x is string => !!x && Types.ObjectId.isValid(x));
  const users = ids.length ? await UserModel.find({ _id: { $in: ids } }).select({ email: 1 }).lean() : [];
  const emailOf = new Map(users.map((u) => [String(u._id), u.email]));
  const since = Date.now() - 24 * 60 * 60_000;
  const last24h: Record<string, number> = {};
  for (const e of events) if (new Date(e.at).getTime() >= since) last24h[e.action] = (last24h[e.action] ?? 0) + 1;
  res.json({
    status,
    restrictions: restrictions.map((r) => ({ ...r, until: new Date(r.untilMs).toISOString(), account: r.userId ? emailOf.get(r.userId) ?? null : null })),
    last24h,
    events: events.slice(0, 150),
  });
});

router.get('/invitations', async (_req, res) => {
  const keys = await InvitationKeyModel.find().sort({ createdAt: -1 }).limit(500).lean();
  res.json({ invitations: keys.map((k) => publicKey(k as InvitationKey)) });
});

const CreateBody = z.object({
  label: z.string().trim().min(1).max(120),
  expiresInDays: z.number().int().min(1).max(365),
  /** null = unlimited uses (until expiry); 1 = single use. */
  maxUses: z.number().int().min(1).max(100_000).nullable(),
});

router.post('/invitations', async (req, res) => {
  const body = CreateBody.parse(req.body);
  const { key, record } = await createInvitationKey({
    label: body.label,
    createdBy: req.auth!.sub,
    expiresAt: new Date(Date.now() + body.expiresInDays * 86_400_000),
    maxUses: body.maxUses,
  });
  await securityEvent(req, 'invitation_created', { invitation: String(record._id), maxUses: body.maxUses, days: body.expiresInDays });
  res.set('Cache-Control', 'no-store');
  // The only time the key leaves the server.
  res.status(201).json({ key, invitation: publicKey(record) });
});

router.post('/invitations/:id/revoke', async (req, res) => {
  const id = String(req.params.id);
  if (!Types.ObjectId.isValid(id)) throw notFound('No such invitation');
  const k = await InvitationKeyModel.findOneAndUpdate({ _id: id, revokedAt: null }, { $set: { revokedAt: new Date(), revokedBy: req.auth!.sub } }, { returnDocument: 'after' }).lean();
  if (!k) throw notFound('No such active invitation');
  await securityEvent(req, 'invitation_revoked', { invitation: id });
  res.json({ invitation: publicKey(k as InvitationKey) });
});

const LiftBody = z.object({ kind: z.enum(['ip_ban', 'gate_cooling', 'account_cooling']), subject: z.string().min(1).max(100) });

router.post('/restrictions/lift', async (req, res) => {
  const { kind, subject } = LiftBody.parse(req.body);
  const lifted = await liftRestriction(kind, subject);
  await securityEvent(req, 'restriction_lifted', { kind, subject, wasActive: lifted });
  res.json({ ok: true, lifted });
});

const BanBody = z.object({ subject: z.string().min(2).max(60), minutes: z.number().int().min(1).max(30 * 24 * 60) });

router.post('/restrictions/ban', async (req, res) => {
  const { subject, minutes } = BanBody.parse(req.body);
  const raw = subject.replace(/::\/64$/, '::');
  if (!normalizeIp(raw)) throw badRequest('Enter an IPv4 or IPv6 address');
  const s = ipSubject(raw);
  await banSubject(s, 'banned by an administrator', req, minutes * 60_000);
  res.json({ ok: true, subject: s });
});

const DAY = 86_400_000;
const ExportQuery = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  type: z.enum(['all', 'security', 'signin']).default('all'),
});
const EXPORT_MAX_ROWS = 50_000;

/** One CSV cell: quoted, and never read as a formula by a spreadsheet (=, +, -, @, tab, CR at the start). */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

const details = (meta: Record<string, unknown> | undefined) =>
  Object.entries(meta ?? {})
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join('; ');

router.get('/events.csv', async (req, res) => {
  const q = ExportQuery.parse(req.query);
  const from = new Date(`${q.from}T00:00:00.000Z`);
  const to = new Date(new Date(`${q.to}T00:00:00.000Z`).getTime() + DAY);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) throw badRequest('Choose a start date on or before the end date');
  if (to.getTime() - from.getTime() > 400 * DAY) throw badRequest('Export at most 400 days at a time');
  await securityEvent(req, 'trail_exported', { from: q.from, to: q.to, type: q.type });
  res.set({
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="aumeet-security-${q.type}-${q.from}-to-${q.to}.csv"`,
    'Cache-Control': 'no-store',
  });
  // BOM: Excel then reads the file as UTF-8.
  res.write('\uFEFF' + ['time_utc', 'event', 'ip', 'user_id', 'request_id', 'details'].map(csvCell).join(',') + '\r\n');
  for await (const e of auditBetween(TRAIL[q.type], from, to, EXPORT_MAX_ROWS)) {
    res.write([e.at, e.action, e.ip, e.actorId, e.requestId, details(e.meta)].map(csvCell).join(',') + '\r\n');
  }
  res.end();
});

router.post('/challenge/end', async (req, res) => {
  await endChallengeEveryone();
  await securityEvent(req, 'challenge_everyone_ended', {});
  res.json({ ok: true });
});

export default router;
