import { Router, type Request, type Response } from 'express';
import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { UserModel, toPublicUser, type UserDoc } from '../models/User.js';
import { requireAuth } from '../middleware/auth.js';
import { deleteAccount } from '../services/account.js';
import { emailHtml, escapeHtml, sendMail } from '../services/mailer.js';
import { authorizeUrl, enabledProviders, fetchProfile, isEnabled, isProvider } from '../services/oauth.js';
import { RENEW_BELOW_MS, clearSession, issueSession, readCookie } from '../services/session.js';
import { env } from '../config/env.js';
import { logger } from '../logger.js';
import { badRequest, conflict, notFound, unauthorized } from '../utils/httpError.js';
import { audit, auditForActor } from '../services/audit.js';
import { accountFailed, accountLockedMs, accountRef, accountSucceeded, limitDevice, limitIp, lockedAttempt } from '../security/defense.js';
import { requireChallengeIfNeeded } from '../security/challenge.js';
import { revokeGrant } from '../security/grant.js';
import { useGrant } from '../security/middleware.js';
import { securityStore } from '../security/store.js';
import { tooMany } from '../utils/httpError.js';

const router = Router();

const Email = z.email().transform((e) => e.toLowerCase());
const Password = z.string().min(8, 'Password must be at least 8 characters').max(128);

const RegisterBody = z.object({ email: Email, name: z.string().trim().min(1).max(80), password: Password });
const LoginBody = z.object({ email: Email, password: z.string().min(1) });

/**
 * Sets the session cookie and returns the public user (the token itself never reaches page JS). The invitation grant
 * is spent: it cannot be replayed, and a fresh session token replaces anything the browser held before (no fixation).
 */
async function signIn(req: Request, res: Response, user: UserDoc, status = 200) {
  res.locals['auditActor'] = user.id; // the audit log records who signed in
  await revokeGrant(req, res).catch(() => {});
  issueSession(res, user);
  res.status(status).json({ user: toPublicUser(user) });
}

/** Compared against when the email has no account, so both cases take the same time (no enumeration by timing). */
let dummyHash: Promise<string> | null = null;
const timingDummy = () => (dummyHash ??= bcrypt.hash(randomBytes(16).toString('hex'), 12));

/** Every sign-in style attempt: per-IP and per-device limits, a challenge when suspicious, one grant attempt. */
async function guardAttempt(req: Request, family: 'login' | 'register' | 'reset') {
  await limitIp(req, family);
  if (family === 'login') await limitDevice(req);
  await requireChallengeIfNeeded(req);
  await useGrant(req);
}

/** Password-reset emails per account (any IP): nobody can flood someone's inbox. */
const RESET_MAILS_PER_HOUR = 3;

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

const VERIFY_TTL_MS = 24 * 60 * 60 * 1000;

/** Emails a one-time verification link (only the hash is stored). */
async function sendVerification(user: UserDoc): Promise<void> {
  const token = randomBytes(32).toString('base64url');
  await UserModel.updateOne(
    { _id: user._id },
    { $set: { verifyTokenHash: hashToken(token), verifyTokenExpires: new Date(Date.now() + VERIFY_TTL_MS) } },
  );
  const url = `${env.WEB_URL}/verify-email?token=${token}`;
  try {
    await sendMail({
      to: user.email,
      subject: 'Confirm your email for AuMeet',
      text: `Hi ${user.name},\n\nConfirm your email address for AuMeet (link valid for 24 hours):\n${url}`,
      html: emailHtml(
        'Confirm your email',
        `<p>Hi ${escapeHtml(user.name)},</p><p>Please confirm this is your email address. The link is valid for 24 hours.</p>`,
        { label: 'Confirm email', url },
      ),
    });
  } catch (err) {
    logger.error({ err }, 'could not send verification email');
  }
}

// ---------- email + password ----------

router.post('/register', async (req, res) => {
  const body = RegisterBody.parse(req.body);
  await guardAttempt(req, 'register');
  if (await UserModel.exists({ email: body.email })) throw conflict('An account with this email already exists');

  const passwordHash = await bcrypt.hash(body.password, 12);
  try {
    const user = await UserModel.create({ email: body.email, name: body.name, passwordHash });
    await sendVerification(user);
    await signIn(req, res, user, 201);
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw conflict('An account with this email already exists');
    throw err;
  }
});

router.post('/login', async (req, res) => {
  const body = LoginBody.parse(req.body);
  await guardAttempt(req, 'login');
  // Cooling period after too many wrong passwords – for any address, with or without an account (no enumeration).
  const ref = accountRef(body.email);
  const left = await accountLockedMs(ref);
  if (left) await lockedAttempt(req, ref, left);
  const user = await UserModel.findOne({ email: body.email }).select('+passwordHash');
  // Same message and the same work for an unknown email and a wrong password (no account enumeration).
  const ok = await bcrypt.compare(body.password, user?.passwordHash ?? (await timingDummy()));
  if (!user || !user.passwordHash || !ok) {
    const r = await accountFailed(req, ref, user?.id ?? null);
    if (r.locked) throw tooMany('Too many attempts. Try again later.', (await accountLockedMs(ref)) || 60_000, { code: 'cooling_period' });
    throw unauthorized('Invalid email or password');
  }
  await accountSucceeded(ref);
  await signIn(req, res, user);
});

// My own security activity (sign-ins, password changes, sessions revoked …).
router.get('/audit', requireAuth, async (req, res) => {
  const events = await auditForActor(req.auth!.sub, 100);
  res.json({ events: events.filter((e) => e.action.startsWith('auth.') || e.action.startsWith('account.')) });
});

router.post('/logout', (_req, res) => {
  clearSession(res);
  res.json({ ok: true });
});

/** Revokes every session of this account (all devices), including the current one. */
router.post('/logout-all', requireAuth, async (req, res) => {
  await UserModel.updateOne({ _id: req.auth!.sub }, { $inc: { tokenVersion: 1 } });
  clearSession(res);
  res.json({ ok: true });
});

// ---------- email verification ----------

const VerifyBody = z.object({ token: z.string().min(20).max(200) });

router.post('/email/verify', async (req, res) => {
  const { token } = VerifyBody.parse(req.body);
  const user = await UserModel.findOneAndUpdate(
    { verifyTokenHash: hashToken(token), verifyTokenExpires: { $gt: new Date() } },
    { $set: { emailVerified: true }, $unset: { verifyTokenHash: 1, verifyTokenExpires: 1 } },
    { new: true },
  );
  if (!user) throw badRequest('This verification link is invalid or has expired. Send a new one from your dashboard.');
  res.json({ ok: true, email: user.email });
});

router.post('/email/resend', requireAuth, async (req, res) => {
  const user = await UserModel.findById(req.auth!.sub);
  if (!user) throw notFound('User no longer exists');
  if (!user.emailVerified) await sendVerification(user);
  res.json({ ok: true, alreadyVerified: !!user.emailVerified });
});

// ---------- profile ----------

router.get('/me', requireAuth, async (req, res) => {
  const user = await UserModel.findById(req.auth!.sub).select('+passwordHash');
  if (!user) throw notFound('User no longer exists');
  // Sliding expiry: active cookie sessions are renewed before they run out.
  if (req.auth!.via === 'cookie' && req.auth!.exp * 1000 - Date.now() < RENEW_BELOW_MS) issueSession(res, user);
  res.json({ user: toPublicUser(user) });
});

const ProfileBody = z.object({ name: z.string().trim().min(1).max(80) });

router.patch('/me', requireAuth, async (req, res) => {
  const { name } = ProfileBody.parse(req.body);
  const user = await UserModel.findByIdAndUpdate(req.auth!.sub, { $set: { name } }, { new: true }).select('+passwordHash');
  if (!user) throw notFound('User no longer exists');
  res.json({ user: toPublicUser(user) });
});

const ChangePasswordBody = z.object({ currentPassword: z.string().optional(), newPassword: Password });

/** Change (or, for Google/GitHub accounts, set) a password. Signs out other devices. */
router.post('/password/change', requireAuth, async (req, res) => {
  const body = ChangePasswordBody.parse(req.body);
  const user = await UserModel.findById(req.auth!.sub).select('+passwordHash');
  if (!user) throw notFound('User no longer exists');
  if (user.passwordHash) {
    // A stolen session must not become a way to guess the password: the same cooling period as signing in.
    const ref = accountRef(user.email);
    const left = await accountLockedMs(ref);
    if (left) await lockedAttempt(req, ref, left);
    if (!body.currentPassword || !(await bcrypt.compare(body.currentPassword, user.passwordHash))) {
      await accountFailed(req, ref, user.id);
      throw badRequest('Your current password is incorrect');
    }
    await accountSucceeded(ref);
  }
  user.passwordHash = await bcrypt.hash(body.newPassword, 12);
  user.tokenVersion = (user.tokenVersion ?? 0) + 1;
  await user.save();
  await signIn(req, res, user); // fresh session for this device only
});

const ForgotBody = z.object({ email: Email });
const RESET_TTL_MS = 30 * 60 * 1000;

/** Always answers the same way, whether or not the email has an account (no enumeration). */
router.post('/password/forgot', async (req, res) => {
  const { email } = ForgotBody.parse(req.body);
  await guardAttempt(req, 'reset');
  const mails = await securityStore().hit(`reset-mail:${accountRef(email)}`, 60 * 60_000, RESET_MAILS_PER_HOUR);
  const user = mails.allowed ? await UserModel.findOne({ email }) : null;
  if (user) {
    const token = randomBytes(32).toString('base64url');
    await UserModel.updateOne(
      { _id: user._id },
      { $set: { resetTokenHash: hashToken(token), resetTokenExpires: new Date(Date.now() + RESET_TTL_MS) } },
    );
    const url = `${env.WEB_URL}/reset-password?token=${token}`;
    try {
      await sendMail({
        to: user.email,
        subject: 'Reset your AuMeet password',
        text: `Hi ${user.name},\n\nUse this link to choose a new password (valid for 30 minutes):\n${url}\n\nIf you didn't ask for this, you can ignore this email.`,
        html: emailHtml(
          'Reset your password',
          `<p>Hi ${escapeHtml(user.name)},</p><p>Use the button below to choose a new password. The link is valid for 30 minutes.</p><p style="color:#8a8a8a">If you didn't ask for this, you can ignore this email.</p>`,
          { label: 'Choose a new password', url },
        ),
      });
    } catch (err) {
      logger.error({ err }, 'could not send password reset email');
    }
  }
  res.json({ ok: true });
});

const ResetBody = z.object({ token: z.string().min(20).max(200), password: Password });

router.post('/password/reset', async (req, res) => {
  const { token, password } = ResetBody.parse(req.body);
  await guardAttempt(req, 'reset');
  const user = await UserModel.findOne({ resetTokenHash: hashToken(token), resetTokenExpires: { $gt: new Date() } });
  if (!user) throw badRequest('This reset link is invalid or has expired. Request a new one.');
  user.passwordHash = await bcrypt.hash(password, 12);
  user.tokenVersion = (user.tokenVersion ?? 0) + 1; // sign out everywhere
  user.emailVerified = true; // they received our email
  user.set('resetTokenHash', undefined);
  user.set('resetTokenExpires', undefined);
  await user.save();
  // The owner proved their mailbox: a cooling period from someone else's guessing ends here.
  const ref = accountRef(user.email);
  await accountSucceeded(ref);
  await securityStore().del(`account-lock:${ref}`);
  await signIn(req, res, user);
});

const DeleteBody = z.object({ confirmEmail: Email, password: z.string().optional() });

/** Permanently delete the account and hosted meeting data (see services/account.ts). */
router.delete('/me', requireAuth, async (req, res) => {
  const body = DeleteBody.parse(req.body);
  const user = await UserModel.findById(req.auth!.sub).select('+passwordHash');
  if (!user) throw notFound('User no longer exists');
  if (body.confirmEmail !== user.email) throw badRequest('Type your account email to confirm');
  if (user.passwordHash && !(body.password && (await bcrypt.compare(body.password, user.passwordHash)))) {
    throw badRequest('Your password is incorrect');
  }
  const result = await deleteAccount(user.id);
  clearSession(res);
  logger.info({ userId: user.id, ...result }, 'account deleted');
  res.json({ ok: true, ...result });
});

// ---------- OAuth (Google / GitHub) ----------

const STATE_COOKIE = 'aumeet_oauth';
const STATE_TTL_S = 600;

router.get('/providers', (_req, res) => {
  res.json({ providers: enabledProviders() });
});

function safeReturnUrl(v: unknown): string {
  // Only same-site paths – blocks open redirects like `//evil.com` or `https://…`.
  return typeof v === 'string' && v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/\\') ? v : '/';
}

function loginErrorRedirect(res: Response, message: string) {
  res.redirect(`${env.WEB_URL}/login?error=${encodeURIComponent(message)}`);
}

const providerLabel = (p: string) => (p === 'google' ? 'Google' : 'GitHub');

router.get('/oauth/:provider', async (req, res) => {
  const provider = req.params.provider as string;
  await limitIp(req, 'login');
  if (!isProvider(provider)) throw notFound('Unknown sign-in provider');
  if (!isEnabled(provider)) return loginErrorRedirect(res, `${providerLabel(provider)} sign-in is not configured yet`);

  // The nonce lives in an httpOnly cookie and inside the signed state, binding the
  // callback to this browser (prevents login CSRF).
  const nonce = randomBytes(16).toString('hex');
  const state = jwt.sign({ n: nonce, p: provider, r: safeReturnUrl(req.query.returnUrl) }, env.JWT_SECRET, {
    expiresIn: STATE_TTL_S,
  });
  res.cookie(STATE_COOKIE, nonce, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.NODE_ENV === 'production',
    maxAge: STATE_TTL_S * 1000,
    path: '/api/auth/oauth',
  });
  res.redirect(authorizeUrl(provider, state));
});

router.get('/oauth/:provider/callback', async (req, res) => {
  const provider = req.params.provider as string;
  if (!isProvider(provider) || !isEnabled(provider)) throw notFound('Unknown sign-in provider');
  res.clearCookie(STATE_COOKIE, { path: '/api/auth/oauth' });

  if (req.query.error) return loginErrorRedirect(res, 'Sign-in was cancelled');

  let returnUrl = '/';
  try {
    const st = jwt.verify(String(req.query.state ?? ''), env.JWT_SECRET) as { n: string; p: string; r: string };
    if (st.p !== provider || st.n !== readCookie(req, STATE_COOKIE)) throw new Error('state mismatch');
    returnUrl = safeReturnUrl(st.r);
  } catch {
    return loginErrorRedirect(res, 'Sign-in session expired, please try again');
  }

  let profile;
  try {
    profile = await fetchProfile(provider, String(req.query.code ?? ''));
  } catch (err) {
    logger.warn({ err, provider }, 'OAuth sign-in failed');
    await audit(req, 'auth.oauth_failed', { actorId: null, meta: { provider } });
    return loginErrorRedirect(res, `Could not sign in with ${providerLabel(provider)}`);
  }

  const idField = provider === 'google' ? 'googleId' : 'githubId';
  // 1) known provider account → 2) same verified email → link → 3) new user
  let user = await UserModel.findOne({ [idField]: profile.providerId });
  if (!user) {
    user = await UserModel.findOne({ email: profile.email });
    if (user) {
      user.set(idField, profile.providerId);
      user.emailVerified = true;
      if (!user.avatarUrl && profile.avatarUrl) user.avatarUrl = profile.avatarUrl;
      await user.save();
    } else {
      user = await UserModel.create({
        email: profile.email,
        name: profile.name.slice(0, 80),
        avatarUrl: profile.avatarUrl,
        emailVerified: true,
        [idField]: profile.providerId,
      });
    }
  }

  // The session is a cookie now – no token in the URL at all. The invitation grant is spent.
  await revokeGrant(req, res).catch(() => {});
  issueSession(res, user);
  await audit(req, 'auth.oauth_login', { actorId: user.id, meta: { provider } });
  res.redirect(`${env.WEB_URL}${returnUrl}`);
});

export default router;
