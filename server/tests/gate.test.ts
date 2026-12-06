/*
 * The invitation gate and the attack protections, through the real API (supertest), the way a browser or an attacker
 * would use it. Each test starts with an empty security store and no invitation keys.
 *
 * Addresses: tests run with TRUST_PROXY=1 (one trusted proxy: supertest's loopback connection), so the rightmost
 * X-Forwarded-For entry is the client – that is how a test plays many different clients.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createHash, createHmac } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { createApp } from '../src/app.js';
import { createInvitationKey, InvitationKeyModel, normalizeKey, generateKey } from '../src/security/invites.js';
import { MemorySecurityStore, setSecurityStore } from '../src/security/store.js';
import { UserModel } from '../src/models/User.js';
import { normalizeIp, ipSubject, networkOf } from '../src/security/ip.js';
import { zeroBits } from '../src/security/challenge.js';

vi.mock('../src/services/livekit.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/livekit.js')>()),
  setRoomSettings: vi.fn(async () => {}),
  ensureAgent: vi.fn(async () => {}),
}));

let app = createApp();
let mongo: MongoMemoryServer;
const db = () => mongoose.connection.db!;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AuMeetTest/1.0';
const ENV_KEYS = ['INVITE_GATE', 'LIMIT_GATE_PER_IP', 'LIMIT_LOGIN_PER_IP', 'LIMIT_REGISTER_PER_IP', 'LIMIT_RESET_PER_IP', 'LIMIT_API_PER_IP', 'LIMIT_LOGIN_PER_DEVICE', 'RISK_BAN_SCORE', 'RISK_CHALLENGE_SCORE', 'CHALLENGE_BITS', 'GATE_GLOBAL_FAILURES_FOR_CHALLENGE', 'TRUSTED_PROXIES', 'TRUST_PROXY'];
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  setSecurityStore(null);
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  // The real defaults (setupEnv lifts the limits for the other test files), with the gate on.
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.INVITE_GATE = 'on';
  process.env.TRUST_PROXY = '1';
  setSecurityStore(new MemorySecurityStore());
  await db().collection('invitation_keys').deleteMany({});
  await db().collection('users').deleteMany({});
  await db().collection('audit_events').deleteMany({});
});
afterEach(() => vi.useRealTimers());

/** A browser at an address: keeps its cookies like a real one (unless told to forget them). */
function browser(ip: string, ua = UA) {
  const jar = new Map<string, string>();
  const keep = (res: request.Response) => {
    for (const c of (res.headers['set-cookie'] as unknown as string[] | undefined) ?? []) {
      const [pair] = c.split(';');
      const [name, ...v] = pair!.split('=');
      const value = v.join('=');
      if (!value || /Expires=Thu, 01 Jan 1970/i.test(c) || /Max-Age=0/i.test(c)) jar.delete(name!);
      else jar.set(name!, value);
    }
    return res;
  };
  const prep = (r: request.Test) => {
    r.set('X-Forwarded-For', ip).set('User-Agent', ua).set('X-AuMeet-CSRF', '1');
    if (jar.size) r.set('Cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '));
    return r;
  };
  return {
    jar,
    get: async (path: string, headers: Record<string, string> = {}) => keep(await prep(request(app).get(path)).set(headers)),
    post: async (path: string, body: object = {}, headers: Record<string, string> = {}) => keep(await prep(request(app).post(path)).set(headers).send(body)),
    forget: () => jar.clear(),
  };
}
type Browser = ReturnType<typeof browser>;

const newKey = async (opts: { maxUses?: number | null; days?: number } = {}) =>
  (await createInvitationKey({ label: 'test', createdBy: null, expiresAt: new Date(Date.now() + (opts.days ?? 30) * 86_400_000), maxUses: opts.maxUses === undefined ? null : opts.maxUses })).key;

const enter = (b: Browser, key: string, headers: Record<string, string> = {}) => b.post('/api/gate/validate', { key }, headers);

async function signUp(b: Browser, key: string, email: string, password = 'correct horse battery') {
  expect((await enter(b, key)).status).toBe(200);
  const r = await b.post('/api/auth/register', { email, name: 'Test', password });
  expect(r.status).toBe(201);
  b.forget(); // signed out
}

/** Solve a proof-of-work challenge like the browser does. */
async function solve(b: Browser): Promise<string> {
  const c = (await b.post('/api/gate/challenge')).body as { id: string; salt: string; bits: number };
  for (let n = 0; ; n++) if (zeroBits(createHash('sha256').update(`${c.salt}:${n}`).digest()) >= c.bits) return `${c.id}:${n}`;
}

describe('without an invitation, nothing but the gate answers', () => {
  it('refuses every sign-in route, the app and its data – only health and the gate answer', async () => {
    const b = browser('203.0.113.10');
    const blocked = await Promise.all([
      b.post('/api/auth/login', { email: 'a@b.co', password: 'x' }),
      b.post('/api/auth/register', { email: 'a@b.co', name: 'A', password: 'xxxxxxxx' }),
      b.post('/api/auth/password/forgot', { email: 'a@b.co' }),
      b.post('/api/auth/password/reset', { token: 'x'.repeat(40), password: 'xxxxxxxx' }),
      b.get('/api/auth/oauth/google'),
      b.get('/api/auth/providers'),
      b.get('/api/auth/me'),
      b.get('/api/meetings'),
      b.get('/api/memory/tasks'),
      b.get('/api/admin/security/overview'),
      b.get('/api/integrations/zoom/start'),
    ]);
    for (const r of blocked) {
      expect(r.status).toBe(401);
      expect(r.body.details?.code).toBe('invitation_required');
    }
    expect((await b.get('/api/health')).status).toBe(200);
    expect((await b.get('/api/gate/status')).body).toMatchObject({ required: true, granted: false });
  });

  it('nginx is told to serve the sign-in pages only with a grant or a genuine session', async () => {
    const b = browser('203.0.113.15');
    expect((await b.get('/api/gate/check')).status).toBe(401);
    const forged = jwt.sign({ sub: 'x', email: 'x@y.z', name: 'x', v: 0 }, 'not-the-secret');
    expect((await b.get('/api/gate/check', { Cookie: `aumeet_session=${forged}` })).status).toBe(401);
    await enter(b, await newKey());
    expect((await b.get('/api/gate/check')).status).toBe(204);
  });

  it('cannot be slipped past with odd spellings of a path', async () => {
    const b = browser('203.0.113.11');
    for (const path of ['//api//auth//login', '/api/AUTH/LOGIN', '/api/auth/login/', '/api/auth/./login', '/api/auth/login?x=1', '/api/%61uth/login']) {
      const r = await b.post(path, { email: 'a@b.co', password: 'x' });
      expect([401, 404]).toContain(r.status);
      expect(r.headers['set-cookie']?.toString() ?? '').not.toContain('aumeet_session');
    }
  });

  it('a forged session token or a forged grant opens nothing', async () => {
    const b = browser('203.0.113.12');
    const forged = jwt.sign({ sub: new mongoose.Types.ObjectId().toString(), email: 'x@y.z', name: 'x', v: 0 }, 'not-the-secret');
    expect((await b.post('/api/auth/login', { email: 'a@b.co', password: 'x' }, { Authorization: `Bearer ${forged}` })).status).toBe(401);
    expect((await b.get('/api/meetings', { Cookie: `aumeet_session=${forged}` })).status).toBe(401);
    b.jar.set('aumeet_gate', 'abc.def');
    expect((await b.post('/api/auth/login', { email: 'a@b.co', password: 'x' })).body.details?.code).toBe('invitation_required');
    const sig = createHmac('sha256', 'wrong').update('abc').digest('base64url');
    b.jar.set('aumeet_gate', `abc.${sig}`);
    expect((await b.post('/api/auth/login', { email: 'a@b.co', password: 'x' })).status).toBe(401);
  });

  it('a revoked (signed-out-everywhere) session does not open the sign-in routes', async () => {
    const key = await newKey();
    const b = browser('203.0.113.13');
    await enter(b, key);
    const reg = await b.post('/api/auth/register', { email: 'rev@test.dev', name: 'R', password: 'correct horse battery' });
    const token = decodeURIComponent(String(reg.headers['set-cookie']).match(/aumeet_session=([^;]+)/)![1]!);
    await UserModel.updateOne({ email: 'rev@test.dev' }, { $inc: { tokenVersion: 1 } });
    const other = browser('203.0.113.14');
    const r = await other.post('/api/auth/login', { email: 'rev@test.dev', password: 'correct horse battery' }, { Authorization: `Bearer ${token}` });
    expect(r.body.details?.code).toBe('invitation_required');
  });
});

describe('invitation keys', () => {
  it('are random, long, never stored or returned in clear', async () => {
    const keys = new Set(Array.from({ length: 200 }, () => generateKey()));
    expect(keys.size).toBe(200);
    const one = [...keys][0]!;
    expect(one).toMatch(/^AUM-([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(normalizeKey(one.toLowerCase().replace(/-/g, ' '))).toBe(normalizeKey(one));
    const key = await newKey();
    const stored = await db().collection('invitation_keys').findOne({});
    expect(JSON.stringify(stored)).not.toContain(normalizeKey(key));
    expect(stored!.keyHash).toMatch(/^[0-9a-f]{64}$/);

    const b = browser('198.51.100.1');
    const r = await enter(b, key);
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body) + JSON.stringify(r.headers)).not.toContain(normalizeKey(key));
    const cookie = String(r.headers['set-cookie']);
    expect(cookie).toMatch(/aumeet_gate=[^;]+;.*HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    // Nothing about the key in the audit trail either.
    const events = JSON.stringify(await db().collection('audit_events').find({}).toArray());
    expect(events).not.toContain(normalizeKey(key));
    expect(events).not.toContain(stored!.keyHash);
  });

  it('give the same answer for unknown, malformed, expired, revoked and used-up keys', async () => {
    const expired = await newKey();
    await InvitationKeyModel.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const revoked = await newKey();
    await InvitationKeyModel.updateOne({ expiresAt: { $gt: new Date() } }, { $set: { revokedAt: new Date() } });
    const usedUp = await newKey({ maxUses: 1 });
    expect((await enter(browser('198.51.100.2'), usedUp)).status).toBe(200);
    const answers = [];
    let n = 3;
    for (const k of [generateKey(), 'hello', expired, revoked, usedUp]) {
      const r = await enter(browser(`198.51.100.${n++}`), k);
      answers.push(`${r.status} ${JSON.stringify(r.body)}`);
    }
    expect(new Set(answers).size).toBe(1);
    expect(answers[0]).toMatch(/^401 .*not valid/);
  });

  it('a single-use key admits exactly one browser, even when many try at the same moment', async () => {
    const key = await newKey({ maxUses: 1 });
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => enter(browser(`192.0.2.${i + 1}`), key)));
    expect(results.filter((r) => r.status === 200).length).toBe(1);
    expect((await InvitationKeyModel.findOne({}).lean())!.uses).toBe(1);
  });

  it('a key with N uses admits N', async () => {
    const key = await newKey({ maxUses: 3 });
    const ok = [];
    for (let i = 0; i < 5; i++) ok.push((await enter(browser(`192.0.2.${50 + i}`), key)).status);
    expect(ok).toEqual([200, 200, 200, 401, 401]);
  });
});

describe('the grant (after a valid key)', () => {
  it('opens sign-up and sign-in only – never the app – and is spent by signing in (no replay)', async () => {
    const key = await newKey();
    const b = browser('198.51.100.20');
    await enter(b, key);
    expect((await b.get('/api/meetings')).status).toBe(401);
    expect((await b.get('/api/auth/me')).status).toBe(401);
    const grant = b.jar.get('aumeet_gate')!;
    const reg = await b.post('/api/auth/register', { email: 'new@test.dev', name: 'New', password: 'correct horse battery' });
    expect(reg.status).toBe(201);
    expect(b.jar.has('aumeet_gate')).toBe(false);
    expect((await b.get('/api/meetings')).status).toBe(200); // now with an account session
    // The old grant cookie replayed: worthless.
    const thief = browser('198.51.100.20');
    thief.jar.set('aumeet_gate', grant);
    expect((await thief.post('/api/auth/login', { email: 'new@test.dev', password: 'correct horse battery' })).body.details?.code).toBe('invitation_required');
  });

  it('only works from the browser and network it was given to', async () => {
    const key = await newKey();
    const b = browser('198.51.100.30');
    await enter(b, key);
    const cookie = b.jar.get('aumeet_gate')!;
    const otherBrowser = browser('198.51.100.30', 'curl/8.0');
    otherBrowser.jar.set('aumeet_gate', cookie);
    expect((await otherBrowser.get('/api/auth/providers')).status).toBe(401);
    const otherNetwork = browser('203.0.113.99');
    otherNetwork.jar.set('aumeet_gate', cookie);
    expect((await otherNetwork.get('/api/auth/providers')).status).toBe(401);
    expect((await b.get('/api/auth/providers')).status).toBe(200);
  });

  it('expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const key = await newKey();
    const b = browser('198.51.100.31');
    await enter(b, key);
    expect((await b.get('/api/auth/providers')).status).toBe(200);
    vi.setSystemTime(Date.now() + 31 * 60_000);
    expect((await b.get('/api/auth/providers')).status).toBe(401);
    expect((await b.get('/api/gate/status')).body.granted).toBe(false);
  });

  it('allows a limited number of sign-in attempts, then the key must be entered again', async () => {
    process.env.RISK_CHALLENGE_SCORE = '1000';
    const key = await newKey();
    const b = browser('198.51.100.32');
    await enter(b, key);
    const codes = [];
    for (let i = 0; i < 16; i++) codes.push((await b.post('/api/auth/login', { email: `nobody${i}@test.dev`, password: 'wrong' })).status);
    expect(codes.slice(0, 15).every((c) => c === 401)).toBe(true);
    const last = await b.post('/api/auth/login', { email: 'nobody@test.dev', password: 'wrong' });
    expect(last.body.details?.code).toBe('invitation_required');
  });
});

describe('wrong invitation keys', () => {
  it('cool an address off after 5, with Retry-After, longer each time; a private window or cleared cookies change nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    process.env.RISK_CHALLENGE_SCORE = '1000';
    process.env.RISK_BAN_SCORE = '1000'; // this test is about the gate's own cooling periods
    const key = await newKey();
    const b = browser('203.0.113.50');
    for (let i = 0; i < 5; i++) expect((await enter(b, generateKey())).status).toBe(401);
    const locked = await enter(b, key);
    expect(locked.status).toBe(429);
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(14 * 60);
    // "Incognito": no cookies, another browser – the same address is still cooling off.
    const incognito = browser('203.0.113.50', 'Mozilla/5.0 Incognito');
    expect((await enter(incognito, key)).status).toBe(429);
    // Someone else is not affected.
    expect((await enter(browser('203.0.113.51'), key)).status).toBe(200);
    // After the cooling period the right key works.
    vi.setSystemTime(Date.now() + 16 * 60_000);
    expect((await enter(b, key)).status).toBe(200);
    // A second round of failures: a longer cooling period.
    b.forget();
    for (let i = 0; i < 5; i++) await enter(b, generateKey());
    const again = await enter(b, key);
    expect(again.status).toBe(429);
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(59 * 60);
  });

  it('IPv6: one /64 is one source (rotating addresses within it does not help); IPv4-mapped is IPv4', async () => {
    process.env.RISK_CHALLENGE_SCORE = '1000';
    const key = await newKey();
    for (let i = 0; i < 5; i++) await enter(browser(`2001:db8:aa:bb::${(i + 1).toString(16)}`), generateKey());
    expect((await enter(browser('2001:db8:aa:bb:ffff:1:2:3'), key)).status).toBe(429);
    expect((await enter(browser('2001:db8:aa:cc::1'), key)).status).toBe(200);
    expect(normalizeIp('::ffff:192.0.2.7')).toBe('192.0.2.7');
    expect(ipSubject('2001:DB8::1')).toBe('2001:0db8:0000:0000::/64');
    expect(networkOf('192.0.2.7')).toBe('192.0.0.0/16');
    for (let i = 0; i < 5; i++) await enter(browser('::ffff:192.0.2.77'), generateKey());
    expect((await enter(browser('192.0.2.77'), key)).status).toBe(429);
  });

  it('suspicious sources must solve a challenge first; a solution works once, only for its address', async () => {
    process.env.RISK_CHALLENGE_SCORE = '6';
    process.env.CHALLENGE_BITS = '8';
    const key = await newKey();
    const b = browser('203.0.113.60');
    await enter(b, generateKey());
    await enter(b, generateKey());
    const asked = await enter(b, key);
    expect(asked.status).toBe(428);
    expect(asked.body.details?.code).toBe('challenge_required');
    expect((await b.get('/api/gate/status')).body.challenge).toBe(true);
    const solution = await solve(b);
    // Solved for this address: useless from another one.
    const other = browser('203.0.113.61');
    await enter(other, generateKey());
    await enter(other, generateKey()); // suspicious too
    expect((await enter(other, key, { 'X-AuMeet-Challenge': solution })).status).toBe(428);
    const fresh = await solve(b);
    expect((await enter(b, key, { 'X-AuMeet-Challenge': fresh })).status).toBe(200);
    expect((await enter(b, key, { 'X-AuMeet-Challenge': fresh })).status).toBe(428); // used up
    expect((await enter(b, key, { 'X-AuMeet-Challenge': `${'0'.repeat(32)}:1` })).status).toBe(428);
  });

  it('guessing from many addresses at once switches every visitor to challenges', async () => {
    process.env.RISK_CHALLENGE_SCORE = '1000';
    process.env.GATE_GLOBAL_FAILURES_FOR_CHALLENGE = '6';
    for (let i = 0; i < 6; i++) await enter(browser(`100.64.${i}.1`), generateKey());
    const newcomer = browser('100.64.99.1');
    expect((await newcomer.get('/api/gate/status')).body.challenge).toBe(true);
    expect((await enter(newcomer, await newKey())).status).toBe(428);
  });

  it('enough suspicion bans the address from the whole API for a while; the ban ends on its own', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    process.env.RISK_CHALLENGE_SCORE = '1000';
    process.env.RISK_BAN_SCORE = '12';
    const b = browser('203.0.113.70');
    for (let i = 0; i < 4; i++) await enter(b, generateKey());
    const r = await b.get('/api/gate/status');
    expect(r.status).toBe(429);
    expect(r.body.details?.code).toBe('temporarily_blocked');
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
    expect((await browser('203.0.113.71').get('/api/gate/status')).status).toBe(200);
    vi.setSystemTime(Date.now() + 16 * 60_000);
    expect((await b.get('/api/gate/status')).status).toBe(200);
  });
});

describe('passwords: the cooling period after 10 wrong attempts', () => {
  beforeEach(() => {
    process.env.RISK_CHALLENGE_SCORE = '1000';
    process.env.LIMIT_LOGIN_PER_DEVICE = '1000';
  });

  const login = async (ip: string, email: string, password: string) => {
    const b = browser(ip);
    await enter(b, await newKey());
    return b.post('/api/auth/login', { email, password });
  };

  it('holds the account from every address, answers 429 with Retry-After, and lets the owner in afterwards', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await signUp(browser('198.51.100.80'), await newKey(), 'owner@test.dev');
    const codes = [];
    for (let i = 0; i < 10; i++) codes.push((await login(`203.0.113.${100 + i}`, 'owner@test.dev', `wrong-${i}`)).status);
    expect(codes.slice(0, 9).every((c) => c === 401)).toBe(true);
    expect(codes[9]).toBe(429);
    const right = await login('198.51.100.80', 'owner@test.dev', 'correct horse battery');
    expect(right.status).toBe(429);
    expect(Number(right.headers['retry-after'])).toBeGreaterThan(14 * 60);
    expect(right.headers['set-cookie']?.toString() ?? '').not.toContain('aumeet_session=e');
    vi.setSystemTime(Date.now() + 16 * 60_000);
    expect((await login('198.51.100.80', 'owner@test.dev', 'correct horse battery')).status).toBe(200);
  });

  it('counts consecutive failures only: a successful sign-in starts over', async () => {
    await signUp(browser('198.51.100.81'), await newKey(), 'steady@test.dev');
    for (let i = 0; i < 9; i++) await login('203.0.113.120', 'steady@test.dev', 'wrong');
    expect((await login('198.51.100.81', 'steady@test.dev', 'correct horse battery')).status).toBe(200);
    for (let i = 0; i < 9; i++) expect((await login('203.0.113.120', 'steady@test.dev', 'wrong')).status).toBe(401);
  }, 60_000); // 19 password checks in a row

  it('behaves the same for an address without an account (nothing to enumerate)', async () => {
    const codes = [];
    for (let i = 0; i < 11; i++) codes.push((await login('203.0.113.130', 'ghost@test.dev', 'wrong')).status);
    expect(codes).toEqual([...Array(9).fill(401), 429, 429]);
  });

  it('cannot keep the owner out: resetting the password by email ends the cooling period', async () => {
    await signUp(browser('198.51.100.82'), await newKey(), 'victim@test.dev');
    for (let i = 0; i < 10; i++) await login(`203.0.113.${140 + i}`, 'victim@test.dev', 'wrong');
    expect((await login('198.51.100.82', 'victim@test.dev', 'correct horse battery')).status).toBe(429);
    // The emailed reset link (its token's hash is what the database holds).
    const token = 'r'.repeat(43);
    await UserModel.updateOne({ email: 'victim@test.dev' }, { $set: { resetTokenHash: createHash('sha256').update(token).digest('hex'), resetTokenExpires: new Date(Date.now() + 60_000) } });
    const b = browser('198.51.100.82');
    await enter(b, await newKey());
    expect((await b.post('/api/auth/password/reset', { token, password: 'a brand new password' })).status).toBe(200);
    expect((await login('198.51.100.82', 'victim@test.dev', 'a brand new password')).status).toBe(200);
  });

  it('many simultaneous wrong attempts still lock at the threshold (no race past it)', async () => {
    await signUp(browser('198.51.100.83'), await newKey(), 'race@test.dev');
    const b = browser('203.0.113.160');
    await enter(b, await newKey());
    process.env.GATE_GRANT_MAX_ATTEMPTS = '1000';
    const results = await Promise.all(Array.from({ length: 20 }, () => b.post('/api/auth/login', { email: 'race@test.dev', password: 'wrong' })));
    delete process.env.GATE_GRANT_MAX_ATTEMPTS;
    expect(results.every((r) => r.status === 401 || r.status === 429)).toBe(true);
    expect((await login('198.51.100.83', 'race@test.dev', 'correct horse battery')).status).toBe(429);
  }, 90_000);

  it('never writes the password or the email address into the security trail', async () => {
    for (let i = 0; i < 10; i++) await login('203.0.113.170', 'private.person@test.dev', 'hunter2-secret');
    const trail = JSON.stringify(await db().collection('audit_events').find({}).toArray());
    expect(trail).toContain('security.account_locked');
    expect(trail).not.toContain('private.person@test.dev');
    expect(trail).not.toContain('hunter2-secret');
  });
});

describe('client addresses and proxies', () => {
  it('a client cannot choose its address with X-Forwarded-For: only trusted proxies are believed', async () => {
    process.env.TRUSTED_PROXIES = 'loopback';
    process.env.RISK_CHALLENGE_SCORE = '1000';
    app = createApp();
    try {
      const key = await newKey();
      // Through a trusted proxy (loopback) that appended the real client 203.0.113.200; the client put a fake first.
      const spoof = (fake: string) => request(app).post('/api/gate/validate').set('X-Forwarded-For', `${fake}, 203.0.113.200`).set('User-Agent', UA).set('X-AuMeet-CSRF', '1').send({ key: generateKey() });
      for (let i = 0; i < 5; i++) await spoof(`10.0.0.${i}`);
      const real = await request(app).post('/api/gate/validate').set('X-Forwarded-For', '203.0.113.200').set('User-Agent', UA).set('X-AuMeet-CSRF', '1').send({ key });
      expect(real.status).toBe(429); // the five "different" clients were all 203.0.113.200
    } finally {
      delete process.env.TRUSTED_PROXIES;
      app = createApp();
    }
  });

  it('with no trusted proxy, X-Forwarded-For is ignored entirely', async () => {
    process.env.TRUST_PROXY = '0';
    process.env.RISK_CHALLENGE_SCORE = '1000';
    app = createApp();
    try {
      for (let i = 0; i < 5; i++) await request(app).post('/api/gate/validate').set('X-Forwarded-For', `198.18.0.${i}`).set('User-Agent', UA).set('X-AuMeet-CSRF', '1').send({ key: generateKey() });
      const r = await request(app).post('/api/gate/validate').set('X-Forwarded-For', '198.18.0.250').set('User-Agent', UA).set('X-AuMeet-CSRF', '1').send({ key: await newKey() });
      expect(r.status).toBe(429);
    } finally {
      process.env.TRUST_PROXY = '1';
      app = createApp();
    }
  });

  it('gate writes need the CSRF header', async () => {
    const r = await request(app).post('/api/gate/validate').set('X-Forwarded-For', '203.0.113.210').send({ key: await newKey() });
    expect(r.status).toBe(403);
  });
});

describe('administration', () => {
  async function admin(): Promise<Browser> {
    const b = browser('198.51.100.200');
    await signUp(b, await newKey(), 'admin@test.dev');
    await UserModel.updateOne({ email: 'admin@test.dev' }, { $set: { role: 'admin' } });
    await enter(b, await newKey());
    expect((await b.post('/api/auth/login', { email: 'admin@test.dev', password: 'correct horse battery' })).status).toBe(200);
    return b;
  }

  it('is for administrators only', async () => {
    const b = browser('198.51.100.201');
    await signUp(b, await newKey(), 'user@test.dev');
    await enter(b, await newKey());
    await b.post('/api/auth/login', { email: 'user@test.dev', password: 'correct horse battery' });
    expect((await b.get('/api/admin/security/overview')).status).toBe(403);
    expect((await b.post('/api/admin/security/invitations', { label: 'x', expiresInDays: 1, maxUses: 1 })).status).toBe(403);
  });

  it('creates a key (shown once), lists keys without secrets, revokes, lifts restrictions – all audited', async () => {
    process.env.RISK_CHALLENGE_SCORE = '1000';
    const a = await admin();
    const created = await a.post('/api/admin/security/invitations', { label: 'Design team', expiresInDays: 7, maxUses: 5 });
    expect(created.status).toBe(201);
    const key = created.body.key as string;
    expect(normalizeKey(key)).not.toBeNull();
    const list = await a.get('/api/admin/security/invitations');
    expect(JSON.stringify(list.body)).not.toContain(normalizeKey(key));
    expect(JSON.stringify(list.body)).not.toMatch(/keyHash/);
    expect(list.body.invitations.find((i: { label: string }) => i.label === 'Design team')).toMatchObject({ status: 'active', uses: 0, maxUses: 5 });

    expect((await enter(browser('192.0.2.200'), key)).status).toBe(200);
    expect((await a.post(`/api/admin/security/invitations/${created.body.invitation.id}/revoke`)).status).toBe(200);
    expect((await enter(browser('192.0.2.201'), key)).status).toBe(401);

    // An address cooling off at the gate, lifted by the admin.
    const blocked = browser('192.0.2.202');
    for (let i = 0; i < 5; i++) await enter(blocked, generateKey());
    const overview = await a.get('/api/admin/security/overview');
    const r = overview.body.restrictions.find((x: { subject: string }) => x.subject === '192.0.2.202');
    expect(r).toMatchObject({ kind: 'gate_cooling' });
    expect(overview.body.last24h['security.gate_locked']).toBe(1);
    expect((await a.post('/api/admin/security/restrictions/lift', { kind: 'gate_cooling', subject: '192.0.2.202' })).body.lifted).toBe(true);
    expect((await enter(blocked, await newKey())).status).toBe(200);

    // A manual ban, and its lifting.
    await a.post('/api/admin/security/restrictions/ban', { subject: '192.0.2.203', minutes: 60 });
    expect((await browser('192.0.2.203').get('/api/gate/status')).status).toBe(429);
    await a.post('/api/admin/security/restrictions/lift', { kind: 'ip_ban', subject: '192.0.2.203' });
    expect((await browser('192.0.2.203').get('/api/gate/status')).status).toBe(200);

    const trail = await db().collection('audit_events').find({ action: /^security\.(invitation_created|invitation_revoked|restriction_lifted|ip_banned)$/ }).toArray();
    expect(trail.map((e) => e.action).sort()).toEqual(['security.invitation_created', 'security.invitation_revoked', 'security.ip_banned', 'security.restriction_lifted', 'security.restriction_lifted']);
    expect(JSON.stringify(trail)).not.toContain(normalizeKey(key));
  });

  it('exports the trail as CSV for a date range and type, safe for spreadsheets, and audits the export', async () => {
    const a = await admin();
    await a.post('/api/admin/security/invitations', { label: '=HYPERLINK("http://evil")', expiresInDays: 1, maxUses: 1 });
    const today = new Date().toISOString().slice(0, 10);
    const res = await a.get(`/api/admin/security/events.csv?from=${today}&to=${today}&type=security`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toContain(`aumeet-security-security-${today}-to-${today}.csv`);
    expect(res.headers['cache-control']).toBe('no-store');
    const lines = res.text.replace(/^\uFEFF/, '').trim().split('\r\n');
    expect(lines[0]).toBe('"time_utc","event","ip","user_id","request_id","details"');
    expect(lines.some((l) => l.includes('"security.invitation_created"'))).toBe(true);
    expect(lines.slice(1).every((l) => l.split('","')[1]!.startsWith('security.'))).toBe(true);
    // The sign-in filter has the admin's login and no security events.
    const signin = await a.get(`/api/admin/security/events.csv?from=${today}&to=${today}&type=signin`);
    const rows = signin.text.trim().split('\r\n').slice(1);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((l) => !l.includes('"security.'))).toBe(true);
    // A date range with nothing in it: just the header.
    expect((await a.get('/api/admin/security/events.csv?from=2020-01-01&to=2020-01-02')).text.trim().split('\r\n')).toHaveLength(1);
    // Bad input, and non-admins.
    expect((await a.get(`/api/admin/security/events.csv?from=${today}&to=2020-01-01`)).status).toBe(400);
    expect((await a.get('/api/admin/security/events.csv?from=2020-01-01&to=2022-01-01')).status).toBe(400);
    expect((await a.get('/api/admin/security/events.csv?from=x&to=y')).status).toBe(400);
    expect((await browser('198.51.100.209').get(`/api/admin/security/events.csv?from=${today}&to=${today}`)).status).toBe(401);
    expect(await db().collection('audit_events').countDocuments({ action: 'security.trail_exported' })).toBe(3);
  }, 60_000);

  it('never lets a CSV cell start a formula', async () => {
    const { csvCell } = await import('../src/routes/admin.js');
    expect(csvCell('=1+1')).toBe(`"'=1+1"`);
    expect(csvCell('+1')).toBe(`"'+1"`);
    expect(csvCell('-1')).toBe(`"'-1"`);
    expect(csvCell('@SUM(A1)')).toBe(`"'@SUM(A1)"`);
    expect(csvCell('say "hi"')).toBe(`"say ""hi"""`);
    expect(csvCell(null)).toBe('""');
  });
});

describe('the gate switched off (development only)', () => {
  it('cannot be switched off in production', async () => {
    process.env.INVITE_GATE = 'off';
    const { securityConfig } = await import('../src/security/config.js');
    expect(securityConfig().gateEnabled).toBe(false);
    const was = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(securityConfig().gateEnabled).toBe(true);
    } finally {
      process.env.NODE_ENV = was;
    }
  });
});
