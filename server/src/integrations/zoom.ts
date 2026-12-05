import { createHmac } from 'node:crypto';
import { env } from '../config/env.js';
import { IntegrationModel } from '../models/Integration.js';
import { decryptSecret, encryptSecret } from '../services/secrets.js';
import { callJson, IntegrationError } from './errors.js';

/*
 * Zoom: Maaya joins a user's Zoom calls.
 *
 * One Zoom "General app" with the Meeting SDK enabled serves both halves:
 *  - OAuth (user-level): the user connects their Zoom account once. Since 2026-03-02 Zoom only lets a Meeting SDK
 *    app join meetings outside its own account with an "on behalf of" (OBF) token: requested per meeting with the
 *    user's access token (scope user:read:token), and the join only succeeds while that user is in the meeting.
 *  - Meeting SDK signature: a short-lived JWT signed with the app's client secret, made here so the secret never
 *    leaves the server; the bot receives it through the internal API.
 * Redirect URI to register in the Zoom app: <PUBLIC_API_URL>/api/integrations/zoom/callback
 */

interface ZoomSecret {
  refreshToken: string;
  accessToken: string;
  expiresAt: number;
}

export const zoomConfigured = () => !!(env.ZOOM_CLIENT_ID && env.ZOOM_CLIENT_SECRET);

export const zoomCallbackUrl = () =>
  env.ZOOM_REDIRECT_URL ?? `${env.PUBLIC_API_URL.replace(/\/$/, '')}/api/integrations/zoom/callback`;

export function zoomAuthorizeUrl(state: string): string {
  // Scopes are configured on the Zoom app itself; the authorize URL does not list them.
  const q = new URLSearchParams({ response_type: 'code', client_id: env.ZOOM_CLIENT_ID!, redirect_uri: zoomCallbackUrl(), state });
  return `https://zoom.us/oauth/authorize?${q}`;
}

const basicAuth = () => `Basic ${Buffer.from(`${env.ZOOM_CLIENT_ID}:${env.ZOOM_CLIENT_SECRET}`).toString('base64')}`;

const tokenCall = (body: Record<string, string>) =>
  callJson<{ access_token: string; refresh_token: string; expires_in: number; scope?: string }>(
    'https://zoom.us/oauth/token',
    { method: 'POST', headers: { Authorization: basicAuth(), 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(body) },
    'Zoom',
  );

/** Code → tokens → which Zoom account (best effort: needs the optional user:read:user scope). Saves the connection. */
export async function connectZoom(userId: string, code: string): Promise<{ account: string }> {
  const tok = await tokenCall({ grant_type: 'authorization_code', code, redirect_uri: zoomCallbackUrl() });
  if (tok.scope && !tok.scope.split(/[ ,]/).includes('user:read:token')) {
    throw new IntegrationError('The Zoom app is missing the user:read:token permission', false);
  }
  let account = 'Zoom account';
  try {
    const me = await callJson<{ email?: string; display_name?: string }>('https://api.zoom.us/v2/users/me', { headers: { Authorization: `Bearer ${tok.access_token}` } }, 'Zoom');
    account = me.email || me.display_name || account;
  } catch {
    /* without user:read:user the account name is unknown; joining still works */
  }
  const secret: ZoomSecret = { refreshToken: tok.refresh_token, accessToken: tok.access_token, expiresAt: Date.now() + (tok.expires_in - 60) * 1000 };
  await IntegrationModel.updateOne(
    { userId, provider: 'zoom' },
    { $set: { status: 'connected', account, config: {}, secret: encryptSecret(secret), enabled: true }, $unset: { lastError: 1 } },
    { upsert: true },
  );
  return { account };
}

/** A valid access token; refreshed (Zoom rotates the refresh token on every refresh, so the new one is stored). */
async function accessToken(userId: string): Promise<string> {
  const doc = await IntegrationModel.findOne({ userId, provider: 'zoom', enabled: true }).select('+secret');
  if (!doc) throw new IntegrationError('Zoom is not connected', false, true);
  const s = decryptSecret<ZoomSecret>(doc.secret);
  if (s.accessToken && s.expiresAt > Date.now()) return s.accessToken;
  try {
    const tok = await tokenCall({ grant_type: 'refresh_token', refresh_token: s.refreshToken });
    const next: ZoomSecret = { refreshToken: tok.refresh_token || s.refreshToken, accessToken: tok.access_token, expiresAt: Date.now() + (tok.expires_in - 60) * 1000 };
    await IntegrationModel.updateOne({ _id: doc._id }, { $set: { secret: encryptSecret(next), status: 'connected' }, $unset: { lastError: 1 } });
    return tok.access_token;
  } catch (err) {
    const e = err instanceof IntegrationError ? err : new IntegrationError(String(err), true);
    if (!e.retryable) await IntegrationModel.updateOne({ _id: doc._id }, { $set: { status: 'error', lastError: 'Zoom access was revoked; please reconnect' } });
    throw new IntegrationError(e.message, e.retryable, !e.retryable);
  }
}

export async function zoomReady(userId: string): Promise<boolean> {
  return !!(await IntegrationModel.exists({ userId, provider: 'zoom', enabled: true, status: 'connected' }));
}

/** Zoom's "on behalf of" token for one meeting: the bot joins as this user's assistant (they must be in the call). */
export async function zoomObfToken(userId: string, meetingNumber: string): Promise<string> {
  const token = await accessToken(userId);
  const q = new URLSearchParams({ type: 'onbehalf', meeting_id: meetingNumber });
  const out = await callJson<{ token?: string }>(`https://api.zoom.us/v2/users/me/token?${q}`, { headers: { Authorization: `Bearer ${token}` } }, 'Zoom');
  if (!out.token) throw new IntegrationError('Zoom did not return a join token', true);
  await IntegrationModel.updateOne({ userId, provider: 'zoom' }, { $set: { lastUsedAt: new Date() } });
  return out.token;
}

/** Revoke the grant at Zoom, so stored tokens are useless even if they leaked. Best effort. */
export async function revokeZoom(secret: string): Promise<void> {
  const { refreshToken } = decryptSecret<ZoomSecret>(secret);
  await fetch(`https://zoom.us/oauth/revoke?${new URLSearchParams({ token: refreshToken })}`, {
    method: 'POST',
    headers: { Authorization: basicAuth() },
    signal: AbortSignal.timeout(10_000),
  });
}

const b64url = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

/** Meeting SDK signature (JWT, HS256 with the client secret) for joining one meeting as an attendee. */
export function meetingSdkSignature(meetingNumber: string, now = Math.floor(Date.now() / 1000), ttlS = 2 * 3600): string {
  const iat = now - 30; // tolerate a little clock skew
  const exp = iat + ttlS;
  const head = b64url({ alg: 'HS256', typ: 'JWT' });
  // `mn` must be a number: with `sdkKey` and a string `mn`, the Linux SDK's SDKAuth never calls back (measured on
  // 7.1.5 and 7.2.1 arm64: the same token with a numeric `mn` is accepted in ~1 s). Meeting numbers fit a double.
  const body = b64url({ appKey: env.ZOOM_CLIENT_ID, sdkKey: env.ZOOM_CLIENT_ID, mn: Number(meetingNumber), role: 0, iat, exp, tokenExp: exp });
  const sig = createHmac('sha256', env.ZOOM_CLIENT_SECRET!).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

export interface ZoomLink {
  meetingNumber: string;
  /** The `pwd` query value of an invite link (an encoded passcode Zoom clients accept). Secret: stored encrypted. */
  linkPwd: string;
  /** Without the pwd: safe to show. */
  joinUrl: string;
}

/**
 * A Zoom invite link (https://<sub>.zoom.us/j/<id>?pwd=…, /w/<id>, zoomgov.com) or a bare meeting ID
 * ("123 4567 8901"). Personal links (/my/<name>) carry no meeting ID and are refused with a hint.
 */
export function parseZoomLink(input: string): ZoomLink {
  const raw = input.trim();
  const bare = raw.replace(/[\s-]/g, '');
  if (/^\d{9,11}$/.test(bare)) return { meetingNumber: bare, linkPwd: '', joinUrl: `https://zoom.us/j/${bare}` };
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new IntegrationError('That is not a Zoom meeting link', false);
  }
  if (!/(^|\.)zoom(gov)?\.(us|com)$/i.test(url.hostname)) throw new IntegrationError('That is not a Zoom meeting link', false);
  if (/^\/my\//i.test(url.pathname)) throw new IntegrationError('Personal links do not include the meeting ID: paste the invite link with /j/ and the number', false);
  const m = /^\/(?:j|w|wc\/join|s)\/(\d{9,11})(?:\/|$)/i.exec(url.pathname);
  if (!m) throw new IntegrationError('Could not find the meeting ID in that Zoom link', false);
  const meetingNumber = m[1]!;
  const linkPwd = url.searchParams.get('pwd') ?? '';
  // The join URL is shown in AuMeet, so it never carries the pwd (that is stored encrypted, like the passcode).
  return { meetingNumber, linkPwd, joinUrl: `https://${url.hostname}/j/${meetingNumber}` };
}
