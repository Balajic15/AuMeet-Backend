import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { z } from 'zod';
import { tokenFrom } from './session.js';
// The agent's own loader: the same stored settings must give the same result there as in the server (and so in the
// web app, which shows what the server resolves).
import { loadBehaviour } from '../../agent/src/behaviour.js';
import { Behaviour, BEHAVIOUR_SCHEMA_VERSION, SEED } from '../../shared/behaviour/schema.js';
import { agentAiSetup } from '../../agent/src/ai/setup.js';
import { aiConfigFingerprint, fingerprintDifferences } from '../../shared/ai/config.js';

vi.mock('../src/services/livekit.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/livekit.js')>()),
  setRoomSettings: vi.fn(async () => {}),
}));

const { createApp } = await import('../src/app.js');
const { setRoomSettings } = await import('../src/services/livekit.js');
const { ensureDefaultProfile, defaultBehaviour, meetingProvider } = await import('../src/services/aiBehaviour.js');

const app = createApp();
let mongo: MongoMemoryServer;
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
});

const db = () => mongoose.connection.db!;
const profiles = () => db().collection<{ _id: string }>('ai_profiles');

async function hostWithMeeting() {
  const res = await request(app).post('/api/auth/register').send({ email: 'host@test.dev', name: 'Host', password: 'password123' });
  const auth = { Authorization: `Bearer ${tokenFrom(res)}` };
  const userId = new mongoose.Types.ObjectId(res.body.user.id as string);
  const code = (await request(app).post('/api/meetings').set(auth).send({ title: 'Sync' })).body.meeting.code as string;
  return { auth, userId, code };
}

type Case = { name: string; profile: Record<string, unknown> | null; account?: unknown; meeting?: unknown; expect: (b: Behaviour) => void };

const cases: Case[] = [
  { name: 'the seed, no overrides', profile: SEED, expect: (b) => expect(b).toEqual(SEED) },
  {
    name: 'account and meeting layers (objects merge, arrays replace)',
    profile: SEED,
    account: { tone: 'casual', limits: { minGapSeconds: 120 }, wakeWords: ['Nova'] },
    meeting: { talkativeness: 0.9, limits: { maxPerTenMinutes: 2 } },
    expect: (b) => {
      expect(b).toMatchObject({ tone: 'casual', talkativeness: 0.9, wakeWords: ['Nova'] });
      expect(b.limits).toMatchObject({ minGapSeconds: 120, maxPerTenMinutes: 2, pauseMs: SEED.limits.pauseMs });
    },
  },
  {
    name: 'an invalid account layer is left out, the meeting layer still applies',
    profile: SEED,
    account: { talkativeness: 7, tone: 'formal' },
    meeting: { replyLength: 'detailed' },
    expect: (b) => expect(b).toMatchObject({ talkativeness: SEED.talkativeness, tone: SEED.tone, replyLength: 'detailed' }),
  },
  {
    name: 'an invalid meeting layer is left out, the account layer still applies',
    profile: SEED,
    account: { tone: 'formal' },
    meeting: { limits: { minGapSeconds: 1 } },
    expect: (b) => expect(b).toMatchObject({ tone: 'formal', limits: { minGapSeconds: SEED.limits.minGapSeconds } }),
  },
  {
    name: 'a damaged stored default falls back to the seed',
    profile: { ...SEED, talkativeness: 'loud' },
    account: { tone: 'casual' },
    expect: (b) => expect(b).toEqual({ ...SEED, tone: 'casual' }),
  },
  {
    name: 'settings a stored default lacks (added in a newer version) come from the seed',
    profile: (() => {
      const { copilot: _c, ...rest } = SEED;
      return { ...rest, name: 'Nova', voice: { slowReplyMs: 3000, alertSlow: false } };
    })(),
    expect: (b) => {
      expect(b.name).toBe('Nova');
      expect(b.copilot).toEqual(SEED.copilot);
      expect(b.voice).toEqual({ ...SEED.voice, slowReplyMs: 3000, alertSlow: false });
    },
  },
  {
    name: 'a default written by a newer schema: the settings this version knows still apply',
    profile: { ...SEED, name: 'Nova', schemaVersion: BEHAVIOUR_SCHEMA_VERSION + 1, futureSetting: { on: true } },
    expect: (b) => expect(b).toEqual({ ...SEED, name: 'Nova' }),
  },
  { name: 'no stored default at all', profile: null, meeting: { tone: 'formal' }, expect: (b) => expect(b).toEqual({ ...SEED, tone: 'formal' }) },
];

describe('the server, the agent and the web app resolve the same stored settings the same way', () => {
  for (const c of cases) {
    it(c.name, async () => {
      const h = await hostWithMeeting();
      await profiles().deleteMany({});
      if (c.profile) await profiles().insertOne({ _id: 'default', ...c.profile });
      if (c.account !== undefined) await db().collection('users').updateOne({ _id: h.userId }, { $set: { aiBehaviour: c.account } });
      if (c.meeting !== undefined) await db().collection('meetings').updateOne({ code: h.code }, { $set: { aiBehaviour: c.meeting } });

      // The agent first: the server restores a missing profile when it reads it.
      const agent = await loadBehaviour(db() as never, h.code);
      const web = (await request(app).get(`/api/meetings/${h.code}/ai-behaviour`).set(h.auth)).body;

      expect(agent.behaviour).toEqual(web.effective);
      c.expect(agent.behaviour!);
      expect(await meetingProvider(h.code)).toBe(agent.behaviour!.provider === 'auto' ? null : (agent.behaviour!.provider ?? null));
    });
  }
});

describe('schema version of the stored default profile', () => {
  it('a new or filled-in profile is marked with the version it fits', async () => {
    await ensureDefaultProfile();
    expect((await profiles().findOne({ _id: 'default' }))!['schemaVersion']).toBe(BEHAVIOUR_SCHEMA_VERSION);
    // A profile stored before versions existed (no schemaVersion) is marked once, its settings kept.
    await profiles().updateOne({ _id: 'default' }, { $unset: { schemaVersion: 1 }, $set: { name: 'Nova' } });
    await ensureDefaultProfile();
    const doc = (await profiles().findOne({ _id: 'default' }))!;
    expect(doc['schemaVersion']).toBe(BEHAVIOUR_SCHEMA_VERSION);
    expect(doc['name']).toBe('Nova');
  });

  it('a profile written by a newer version is never rewritten (a rollback must not lose its settings)', async () => {
    const newer = { _id: 'default', ...SEED, name: 'Nova', schemaVersion: BEHAVIOUR_SCHEMA_VERSION + 1, futureSetting: { on: true } };
    await profiles().insertOne(newer);
    await ensureDefaultProfile();
    expect(await profiles().findOne({ _id: 'default' })).toEqual(newer);
    expect((await defaultBehaviour()).name).toBe('Nova');
  });

  it('a damaged stored profile is left for a person to fix (meetings use the seed meanwhile)', async () => {
    await profiles().insertOne({ _id: 'default', ...SEED, talkativeness: 'loud' });
    await ensureDefaultProfile();
    expect((await profiles().findOne({ _id: 'default' }))!['talkativeness']).toBe('loud');
    expect(await defaultBehaviour()).toEqual(SEED);
  });
});

describe('editing settings', () => {
  it('a meeting edit is accepted when the account layer below it is stale (that layer is left out when the meeting runs)', async () => {
    await ensureDefaultProfile();
    const h = await hostWithMeeting();
    await db().collection('users').updateOne({ _id: h.userId }, { $set: { aiBehaviour: { talkativeness: 7 } } });
    const res = await request(app).patch(`/api/meetings/${h.code}`).set(h.auth).send({ aiBehaviour: { tone: 'casual' }, aiBehaviourMode: 'merge' });
    expect(res.status).toBe(200);
    expect((await loadBehaviour(db() as never, h.code)).behaviour).toMatchObject({ tone: 'casual', talkativeness: SEED.talkativeness });
  });

  it('a meeting edit that does not fit is refused', async () => {
    await ensureDefaultProfile();
    const h = await hostWithMeeting();
    const res = await request(app).patch(`/api/meetings/${h.code}`).set(h.auth).send({ aiBehaviour: { limits: { minGapSeconds: 1 } }, aiBehaviourMode: 'merge' });
    expect(res.status).toBe(400);
  });
});

describe('live updates (no restart)', () => {
  const pushedVersions = (code: string) =>
    vi.mocked(setRoomSettings).mock.calls.filter(([c]) => c === code).map(([, s]) => (s as { prepVersion: number }).prepVersion);

  it("a meeting edit pushes a new prepVersion and the running agent's next load has the new settings", async () => {
    await ensureDefaultProfile();
    const h = await hostWithMeeting();
    vi.mocked(setRoomSettings).mockClear();
    expect((await loadBehaviour(db() as never, h.code)).behaviour!.tone).toBe(SEED.tone);
    await request(app).patch(`/api/meetings/${h.code}`).set(h.auth).send({ aiBehaviour: { tone: 'formal' }, aiBehaviourMode: 'merge' }).expect(200);
    expect(pushedVersions(h.code)).toHaveLength(1);
    expect((await loadBehaviour(db() as never, h.code)).behaviour!.tone).toBe('formal');
  });

  it("an account edit pushes a new prepVersion to the host's live meetings and the agent reloads it", async () => {
    await ensureDefaultProfile();
    const h = await hostWithMeeting();
    await db().collection('meetings').updateOne({ code: h.code }, { $set: { status: 'live' } });
    vi.mocked(setRoomSettings).mockClear();
    await request(app).put('/api/ai/behaviour').set(h.auth).send({ account: { replyLength: 'detailed' } }).expect(200);
    expect(pushedVersions(h.code)).toHaveLength(1);
    expect((await loadBehaviour(db() as never, h.code)).behaviour!.replyLength).toBe('detailed');
  });
});

describe('the server and the agent read the same AI environment the same way', () => {
  it('the same .env gives the same configuration fingerprint; a setting changed in one names that setting', async () => {
    const { aiSetup } = await import('../src/ai/gemini.js');
    const { env } = await import('../src/config/env.js');
    const cfg = { GEMINI_MODEL: env.GEMINI_MODEL, GEMINI_FALLBACK_MODELS: env.GEMINI_FALLBACK_MODELS, GEMINI_THINKING: env.GEMINI_THINKING };
    const e = { GOOGLE_API_KEY: 'k1', GROQ_API_KEY: 'g1', AI_PROVIDERS: 'groq,gemini', AI_ROUTE_VISION: 'gemini', GEMINI_MODELS_VISION: 'v1' };
    const server = aiConfigFingerprint(aiSetup(e));
    expect(aiConfigFingerprint(agentAiSetup(cfg, e))).toEqual(server);
    expect(fingerprintDifferences(server, aiConfigFingerprint(agentAiSetup(cfg, { ...e, AI_ROUTE_VISION: 'groq' })))).toEqual(['AI_ROUTE_VISION']);
    expect(fingerprintDifferences(server, aiConfigFingerprint(agentAiSetup({ ...cfg, GEMINI_THINKING: 'low' }, e)))).toEqual(['(thinking)']);
  });
});

describe('one zod', () => {
  it("the shared schema throws this app's ZodError (the shared code uses the app's own zod)", () => {
    let err: unknown;
    try {
      Behaviour.parse({});
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(z.ZodError);
  });
});
