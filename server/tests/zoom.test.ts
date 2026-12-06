import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { tokenFrom } from './session.js';
import { createApp } from '../src/app.js';
import { captureMailForTests } from '../src/services/mailer.js';
import { signInternal } from '../src/routes/internal.js';
import { connectZoom, meetingSdkSignature, parseZoomLink, zoomObfToken } from '../src/integrations/zoom.js';
import { decryptSecret } from '../src/services/secrets.js';
import { authorizeApproval, IssueFlowError, type DraftDoc } from '../src/services/issues.js';
import { zoomCallIsLive } from '../src/services/zoomBot.js';

vi.mock('../src/services/livekit.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/livekit.js')>()),
  setRoomSettings: vi.fn(async () => {}),
  ensureAgent: vi.fn(async () => {}),
  roomPresence: vi.fn(async () => []),
}));

const app = createApp();
const mail = captureMailForTests();
let mongo: MongoMemoryServer;

type Handler = (url: string, init: RequestInit) => { status?: number; body?: unknown };
let routes: Array<[RegExp, Handler]> = [];
const calls: Array<{ url: string; method: string; body: string; headers: Record<string, string> }> = [];
const realFetch = globalThis.fetch;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  await mongoose.connection.syncIndexes();
  mail.length = 0;
  calls.length = 0;
  routes = [];
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url.startsWith('http://127.0.0.1')) return realFetch(input, init);
    calls.push({ url, method: init.method ?? 'GET', body: String(init.body ?? ''), headers: (init.headers ?? {}) as Record<string, string> });
    const r = routes.find(([re]) => re.test(url));
    if (!r) return new Response(JSON.stringify({ error: 'unexpected ' + url }), { status: 500 });
    const out = r[1](url, init);
    return new Response(out.body === undefined ? '' : JSON.stringify(out.body), { status: out.status ?? 200 });
  });
});
afterEach(() => vi.unstubAllGlobals());

const db = () => mongoose.connection.db!;
async function user(email: string, name: string) {
  const res = await request(app).post('/api/auth/register').send({ email, name, password: 'password123' });
  await db().collection('users').updateOne({ email }, { $set: { emailVerified: true } });
  mail.length = 0;
  return { id: res.body.user.id as string, auth: { Authorization: `Bearer ${tokenFrom(res)}` } };
}

const internal = (path: string, body: unknown) => {
  const raw = JSON.stringify(body);
  return request(app).post(`/api/internal${path}`).set('content-type', 'application/json').set('x-aumeet-signature', signInternal(raw)).send(raw);
};

/** Zoom's OAuth + API as the fake fetch sees it. `access` is what users/me/token accepts. */
function zoomApi(opts: { access?: string; refreshTo?: { access: string; refresh: string } } = {}) {
  routes = [
    [/zoom\.us\/oauth\/token/, (_u, init) => {
      const form = new URLSearchParams(String(init.body));
      if (form.get('grant_type') === 'refresh_token' && opts.refreshTo) {
        return { body: { access_token: opts.refreshTo.access, refresh_token: opts.refreshTo.refresh, expires_in: 3600 } };
      }
      return { body: { access_token: opts.access ?? 'acc-1', refresh_token: 'ref-1', expires_in: 3600, scope: 'user:read:token user:read:user' } };
    }],
    [/api\.zoom\.us\/v2\/users\/me\/token/, (_u, init) => {
      const auth = String((init.headers as Record<string, string>)['Authorization'] ?? '');
      const ok = [opts.access ?? 'acc-1', opts.refreshTo?.access].filter(Boolean).some((a) => auth === `Bearer ${a}`);
      return ok ? { body: { token: 'obf-token-123' } } : { status: 401, body: { message: 'Invalid access token' } };
    }],
    [/api\.zoom\.us\/v2\/users\/me$/, () => ({ body: { email: 'host@acme.dev' } })],
  ];
}

describe('Zoom links', () => {
  it('reads the meeting ID and pwd, and never keeps the pwd in the shown link', () => {
    expect(parseZoomLink('https://us05web.zoom.us/j/81234567890?pwd=AbCdEf.1')).toEqual({
      meetingNumber: '81234567890',
      linkPwd: 'AbCdEf.1',
      joinUrl: 'https://us05web.zoom.us/j/81234567890',
    });
    expect(parseZoomLink('812 3456 7890').meetingNumber).toBe('81234567890');
    expect(parseZoomLink('acme.zoom.us/w/81234567890').meetingNumber).toBe('81234567890');
    expect(parseZoomLink('https://acme.zoomgov.com/j/1612345678').meetingNumber).toBe('1612345678');
  });

  it('refuses personal links and other sites', () => {
    expect(() => parseZoomLink('https://zoom.us/my/ana.smith')).toThrow(/Personal links/);
    expect(() => parseZoomLink('https://evil.example/j/81234567890')).toThrow(/not a Zoom/);
    expect(() => parseZoomLink('https://zoom.us.evil.example/j/81234567890')).toThrow(/not a Zoom/);
    expect(() => parseZoomLink('https://zoom.us/profile')).toThrow(/meeting ID/);
  });
});

describe('Meeting SDK signature', () => {
  it('is a short-lived HS256 JWT for one meeting, signed with the client secret', () => {
    const now = 1_800_000_000;
    const sig = meetingSdkSignature('81234567890', now);
    const p = jwt.verify(sig, 'zoom-test-secret', { algorithms: ['HS256'], clockTimestamp: now }) as Record<string, unknown>;
    expect(p).toMatchObject({ appKey: 'zoom-test-id', sdkKey: 'zoom-test-id', mn: 81234567890, role: 0 });
    expect((p['exp'] as number) - now).toBeLessThanOrEqual(2 * 3600);
    expect(() => jwt.verify(sig, 'other-secret')).toThrow();
  });
});

describe('Zoom connection', () => {
  it('stores tokens encrypted and refreshes them, keeping the rotated refresh token', async () => {
    const u = await user('host@acme.dev', 'Hana');
    zoomApi({ refreshTo: { access: 'acc-2', refresh: 'ref-2' } });
    expect(await connectZoom(u.id, 'code-1')).toEqual({ account: 'host@acme.dev' });
    const stored = await db().collection('integrations').findOne({ provider: 'zoom' });
    expect(String(stored!['secret'])).not.toContain('ref-1');

    // Expire the access token: the next OBF request refreshes it first.
    const s = decryptSecret<Record<string, unknown>>(String(stored!['secret']));
    const { encryptSecret } = await import('../src/services/secrets.js');
    await db().collection('integrations').updateOne({ provider: 'zoom' }, { $set: { secret: encryptSecret({ ...s, expiresAt: 0 }) } });
    expect(await zoomObfToken(u.id, '81234567890')).toBe('obf-token-123');
    const obfCall = calls.find((c) => c.url.includes('/users/me/token'))!;
    expect(obfCall.url).toContain('type=onbehalf');
    expect(obfCall.url).toContain('meeting_id=81234567890');
    const after = decryptSecret<{ refreshToken: string }>(String((await db().collection('integrations').findOne({ provider: 'zoom' }))!['secret']));
    expect(after.refreshToken).toBe('ref-2');
  });

  it('with ZOOM_REDIRECT_URL (Zoom refuses "localhost"), the callback on that host continues on the app host', async () => {
    const { env } = await import('../src/config/env.js');
    const { zoomAuthorizeUrl } = await import('../src/integrations/zoom.js');
    const appOrigin = new URL(env.PUBLIC_API_URL).origin;
    env.ZOOM_REDIRECT_URL = 'http://127.0.0.1:4200/api/integrations/zoom/callback';
    try {
      expect(new URL(zoomAuthorizeUrl('st')).searchParams.get('redirect_uri')).toBe(env.ZOOM_REDIRECT_URL);
      const hop = await request(app).get('/api/integrations/zoom/callback?code=c1&state=s1').set('host', '127.0.0.1:4200');
      expect(hop.status).toBe(302);
      expect(hop.headers['location']).toBe(`${appOrigin}/api/integrations/zoom/callback?code=c1&state=s1`);
      // On the app host itself it is the normal callback (here: no session, so 401).
      const own = await request(app).get('/api/integrations/zoom/callback?code=c1&state=s1').set('host', new URL(env.PUBLIC_API_URL).host);
      expect(own.status).toBe(401);
    } finally {
      delete env.ZOOM_REDIRECT_URL;
    }
  });

  it('shows Zoom in the integrations list without secrets', async () => {
    const u = await user('host@acme.dev', 'Hana');
    zoomApi();
    await connectZoom(u.id, 'code-1');
    const r = await request(app).get('/api/integrations').set(u.auth);
    expect(r.body.zoom.available).toBe(true);
    expect(r.body.integrations.find((i: { provider: string }) => i.provider === 'zoom')).toMatchObject({ connected: true, account: 'host@acme.dev' });
    expect(JSON.stringify(r.body)).not.toMatch(/acc-1|ref-1/);
  });
});

describe('Maaya in a Zoom meeting', () => {
  async function addMeeting() {
    const host = await user('host@acme.dev', 'Hana');
    const r = await request(app).post('/api/zoom/meetings').set(host.auth).send({ link: 'https://us05web.zoom.us/j/81234567890?pwd=SECRETPWD', passcode: '424242', title: 'Weekly sync' });
    expect(r.status).toBe(201);
    return { host, code: r.body.meeting.code as string, meeting: r.body.meeting };
  }

  it('adds a Zoom meeting without exposing its passcode, and reuses it when added again', async () => {
    const { host, code, meeting } = await addMeeting();
    expect(meeting).toMatchObject({ title: 'Weekly sync', platform: 'zoom', zoom: { meetingNumber: '81234567890', joinUrl: 'https://us05web.zoom.us/j/81234567890', bot: { status: 'idle' } } });
    const pub = await request(app).get(`/api/meetings/${code}`);
    expect(JSON.stringify(pub.body)).not.toMatch(/SECRETPWD|424242/);
    const again = await request(app).post('/api/zoom/meetings').set(host.auth).send({ link: '812 3456 7890' });
    expect(again.body).toMatchObject({ existing: true, meeting: { code } });
    expect(String((await db().collection('meetings').findOne({ code }))!['zoom']['secret'])).not.toMatch(/SECRETPWD|424242/);
  });

  it('refuses bad links, browser joins, and other people sending Maaya', async () => {
    const { code } = await addMeeting();
    const other = await user('other@acme.dev', 'Omar');
    expect((await request(app).post('/api/zoom/meetings').set(other.auth).send({ link: 'https://zoom.us/my/someone' })).status).toBe(400);
    expect((await request(app).post(`/api/meetings/${code}/join`).set(other.auth).send({})).status).toBe(409);
    expect((await request(app).post(`/api/zoom/meetings/${code}/send`).set(other.auth)).status).toBe(403);
  });

  it('needs the host to have Zoom connected before sending Maaya', async () => {
    const { host, code } = await addMeeting();
    const r = await request(app).post(`/api/zoom/meetings/${code}/send`).set(host.auth);
    expect(r.status).toBe(409);
    expect(r.body.error ?? r.body.message).toMatch(/Connect your Zoom account/);
  });

  it('a bot claims the meeting, gets what it needs to join, bridges it, and leaves when asked', async () => {
    const { host, code } = await addMeeting();
    zoomApi();
    await connectZoom(host.id, 'code-1');
    const sent = await request(app).post(`/api/zoom/meetings/${code}/send`).set(host.auth);
    expect(sent.status).toBe(202);
    expect(sent.body.meeting.zoom.bot.status).toBe('requested');

    const claim = await internal('/zoom/claim', { botId: 'bot-1' });
    expect(claim.status).toBe(200);
    const job = claim.body.job;
    expect(job).toMatchObject({ code, meetingNumber: '81234567890', passcode: '424242', linkPwd: 'SECRETPWD', obfToken: 'obf-token-123', botName: expect.any(String), proactive: true });
    expect((jwt.decode(job.signature) as { mn: number }).mn).toBe(81234567890); // a number: see meetingSdkSignature
    expect((await internal('/zoom/claim', { botId: 'bot-2' })).body.job).toBeNull();

    // Bridge tokens: only for the bot that claimed it.
    const listener = await internal('/zoom/token', { botId: 'bot-1', code });
    expect(listener.status).toBe(200);
    const lp = jwt.decode(listener.body.token) as { sub: string; video: Record<string, unknown> };
    expect(lp.sub).toBe('zoom-bridge');
    expect(lp.video).toMatchObject({ hidden: true, canPublish: false, canSubscribe: true });
    const person = await internal('/zoom/token', { botId: 'bot-1', code, participantId: '16778240', name: 'Ravi (Acme)' });
    const pp = jwt.decode(person.body.token) as { sub: string; name: string; metadata: string };
    expect(pp.sub).toBe('zoom:16778240');
    expect(pp.name).toBe('Ravi (Acme)');
    expect(JSON.parse(pp.metadata)).toMatchObject({ role: 'guest', userId: null });
    expect((await internal('/zoom/token', { botId: 'bot-2', code })).status).toBe(409);

    // Before she is in the call: the host sees where she waits; the meeting is not live yet.
    for (const status of ['joining', 'waiting_host', 'waiting_room'] as const) {
      expect((await internal('/zoom/status', { botId: 'bot-1', code, status })).body.leave).toBe(false);
      expect((await request(app).get(`/api/meetings/${code}`)).body.meeting).toMatchObject({ status: 'idle', zoom: { bot: { status } } });
    }

    const live =(await internal('/zoom/status', { botId: 'bot-1', code, status: 'in_meeting' })).body;
    expect(live).toMatchObject({ leave: false, settings: { aiProactive: true, aiReplyMode: 'named', aiFacilitator: false, aiVision: false, prepVersion: expect.any(Number) }, issuesAt: 0 });
    // The host lets Maaya see cameras and shared screens: her next heartbeat carries it.
    await request(app).patch(`/api/meetings/${code}`).set(host.auth).send({ settings: { aiVision: true } }).expect(200);
    expect((await internal('/zoom/status', { botId: 'bot-1', code, status: 'in_meeting' })).body.settings).toMatchObject({ aiVision: true });
    const during = (await request(app).get(`/api/meetings/${code}`)).body.meeting;
    expect(during).toMatchObject({ status: 'live', zoom: { bot: { status: 'in_meeting' } } });
    expect(await zoomCallIsLive(code)).toBe(true);
    expect(await zoomCallIsLive(code, Date.now() + 5 * 60_000)).toBe(false); // the bot stopped reporting

    await request(app).post(`/api/zoom/meetings/${code}/leave`).set(host.auth).expect(200);
    expect((await internal('/zoom/status', { botId: 'bot-1', code, status: 'in_meeting' })).body.leave).toBe(true);
    await internal('/zoom/status', { botId: 'bot-1', code, status: 'ended' }).expect(200);
    const after = (await request(app).get(`/api/meetings/${code}`)).body.meeting;
    expect(after).toMatchObject({ status: 'idle', zoom: { bot: { status: 'ended' } } });
    expect(await zoomCallIsLive(code)).toBe(false);
    expect((await internal('/zoom/token', { botId: 'bot-1', code })).status).toBe(409);
  });

  it('marks the meeting failed with a readable reason when Zoom refuses the join token', async () => {
    const { host, code } = await addMeeting();
    zoomApi();
    await connectZoom(host.id, 'code-1');
    await request(app).post(`/api/zoom/meetings/${code}/send`).set(host.auth).expect(202);
    routes = [[/api\.zoom\.us\/v2\/users\/me\/token/, () => ({ status: 400, body: { message: 'The meeting has not started' } })]];
    expect((await internal('/zoom/claim', { botId: 'bot-1' })).body.job).toBeNull();
    const m = (await request(app).get(`/api/meetings/${code}`)).body.meeting;
    expect(m.zoom.bot).toMatchObject({ status: 'failed', error: expect.stringMatching(/has not started/) });
  });

  it('refuses unsigned bot calls', async () => {
    const raw = JSON.stringify({ botId: 'bot-1' });
    expect((await request(app).post('/api/internal/zoom/claim').set('content-type', 'application/json').send(raw)).status).toBe(401);
  });
});

describe('Jira approvals in Zoom meetings', () => {
  it('are only accepted in the AuMeet panel, never by voice or chat from a Zoom participant', async () => {
    const draft = { hostId: 'aaaaaaaaaaaaaaaaaaaaaaaa', meetingCode: 'abc-defg-hij', requestedBy: null } as unknown as DraftDoc;
    for (const via of ['voice', 'chat'] as const) {
      const e = await authorizeApproval(draft, { approver: { identity: 'zoom:16778240', userId: null }, via } as never).catch((x) => x);
      expect(e).toBeInstanceOf(IssueFlowError);
      expect((e as IssueFlowError).message).toMatch(/AuMeet panel/);
    }
  });
});
