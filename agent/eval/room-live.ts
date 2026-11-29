/**
 * LIVE: who is in the room comes from LiveKit itself, and the server's rules follow it.
 *   npx tsx eval/room-live.ts        (LiveKit Cloud credentials from agent/.env; data in a throwaway in-memory MongoDB)
 *
 * Real participants (host, a second member, a guest, the host on a shared device) join and leave a real LiveKit room.
 * At each step the SERVER code (server/src/memory/roomScope.ts and the Jira approval rule in services/issues.ts) is
 * asked, with the agent deliberately reporting only the host – so the checks prove the server reads presence from
 * LiveKit, not from the agent. Jira itself is not called (the approval rule is checked before any Jira call).
 * Writes eval-results/room-live.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { Room } from '@livekit/rtc-node';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { config } from '../src/config.js';

const cfg = config();
// The server code runs in this process: real LiveKit, a throwaway database, nothing else real.
for (const k of Object.keys(process.env)) if (/^MONGODB_(URL_\d+|STORES|STORE_DB_NAME)$/.test(k) || /^(SMTP_URL|REDIS_URL|GOOGLE_API_KEY|GEMINI_API_KEY.*)$/.test(k)) delete process.env[k];
const mongo = await MongoMemoryServer.create();
Object.assign(process.env, {
  DOTENV_CONFIG_PATH: 'eval/.env.does-not-exist',
  NODE_ENV: 'test',
  MONGODB_URI: mongo.getUri(),
  JWT_SECRET: 'eval-secret-at-least-16-chars',
  LIVEKIT_URL: cfg.LIVEKIT_URL,
  LIVEKIT_API_KEY: cfg.LIVEKIT_API_KEY,
  LIVEKIT_API_SECRET: cfg.LIVEKIT_API_SECRET,
  WEB_URL: 'http://localhost:4200',
  PUBLIC_API_URL: 'http://localhost:4200',
});
const { connectDb, disconnectDb } = await import('../../server/src/db.js');
const { MeetingModel } = await import('../../server/src/models/Meeting.js');
const { MeetingInsightModel } = await import('../../server/src/models/Insights.js');
const { roomScope } = await import('../../server/src/memory/roomScope.js');
const { authorizeApproval, IssueFlowError } = await import('../../server/src/services/issues.js');
const { draftHash } = await import('../../server/src/services/draftHash.js');
await connectDb(mongo.getUri());

const hex = () => [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join('');
const HOST = hex(), UMA = hex();
const letters = (n: number) => Array.from({ length: n }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('');
const code = `${letters(3)}-${letters(4)}-${letters(3)}`; // a fresh LiveKit room per run
const priv = `${letters(3)}-${letters(4)}-${letters(3)}`;
await MeetingModel.collection.insertMany([
  { code, title: 'Eval weekly', host: new (await import('mongodb')).ObjectId(HOST), participants: [], settings: {}, prep: {}, status: 'live', createdAt: new Date(), updatedAt: new Date() },
  { code: priv, title: 'Eval private', host: new (await import('mongodb')).ObjectId(HOST), participants: [], settings: {}, prep: {}, status: 'idle', createdAt: new Date(), updatedAt: new Date() },
]);
const day = (d: string) => new Date(`2026-10-${d}T10:00:00Z`);
await MeetingInsightModel.collection.insertMany([
  { sessionId: 'w1', meetingCode: code, startedAt: day('01'), endedAt: day('01'), participantUserIds: [HOST, UMA], insights: {} },
  { sessionId: 'w2', meetingCode: code, startedAt: day('08'), endedAt: day('08'), participantUserIds: [HOST], insights: {} },
  { sessionId: 'p1', meetingCode: priv, startedAt: day('09'), endedAt: day('09'), participantUserIds: [HOST], insights: {} },
]);

const token = (identity: string, attributes?: Record<string, string>) => {
  const at = new AccessToken(cfg.LIVEKIT_API_KEY, cfg.LIVEKIT_API_SECRET, { identity, name: identity, ttl: '10m', ...(attributes ? { attributes } : {}) });
  at.addGrant({ roomJoin: true, room: code, canPublish: true, canSubscribe: false });
  return at.toJwt();
};
const joined = new Map<string, Room>();
const join = async (identity: string, attributes?: Record<string, string>) => {
  const r = new Room();
  await r.connect(cfg.LIVEKIT_URL, await token(identity, attributes), { autoSubscribe: false, dynacast: false });
  joined.set(identity, r);
  await new Promise((x) => setTimeout(x, 1500)); // LiveKit's room service sees the participant
};
const leave = async (identity: string) => {
  await joined.get(identity)?.disconnect();
  joined.delete(identity);
  await new Promise((x) => setTimeout(x, 2500));
};

// The agent reports only the host every time: anything else the server knows, it learned from LiveKit.
const agentView = { userIds: [HOST], guests: false };
const scope = async () => {
  const s = await roomScope(code, 'now', agentView);
  return { sessions: [...s.sessionIds].sort(), withheld: s.withheld, verified: s.audience.verified };
};
const draft = {
  _id: hex(), meetingCode: code, sessionId: 'now', hostId: HOST, requestedBy: { identity: `user:${UMA}`, name: 'Uma', userId: UMA }, type: 'task', mode: 'create',
  fields: { summary: 'Eval ticket' }, evidence: { decision: 'none', attachments: [] }, status: 'ready',
} as never;
const approve = async (identity: string, via: 'voice' | 'chat') => {
  try {
    await authorizeApproval(draft, { approver: { identity }, previewHash: draftHash(draft as Record<string, unknown>), via });
    return 'allowed';
  } catch (err) {
    return err instanceof IssueFlowError ? `refused (${(err.details as { reason?: string } | undefined)?.reason ?? err.status})` : `error: ${(err as Error).message}`;
  }
};

const rows: Array<{ step: string; expected: unknown; got: unknown; pass: boolean }> = [];
const check = (step: string, expected: unknown, got: unknown) => {
  const pass = JSON.stringify(expected) === JSON.stringify(got);
  rows.push({ step, expected, got, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${step}: ${JSON.stringify(got)}`);
};

const t0 = Date.now();
try {
  await join(`user:${HOST}`);
  check('host alone: everything the host may see', { sessions: ['p1', 'w1', 'w2'], withheld: 0, verified: true }, await scope());
  await join(`user:${UMA}`);
  check('Uma joins (agent did not report her): only what both may see', { sessions: ['w1'], withheld: 1, verified: true }, await scope());
  check('Uma (requester, present) approves by voice', 'allowed', await approve(`user:${UMA}`, 'voice'));
  await join('guest:visitor');
  check('a guest joins: nothing from earlier meetings', { sessions: [], withheld: 2, verified: true }, await scope());
  check('the guest tries to approve', 'refused (guest)', await approve('guest:visitor', 'voice'));
  await leave('guest:visitor');
  check('the guest leaves: back to what host and Uma share', { sessions: ['w1'], withheld: 1, verified: true }, await scope());
  await leave(`user:${UMA}`);
  check('Uma left: her approval no longer counts', 'refused (not_present)', await approve(`user:${UMA}`, 'voice'));
  await leave(`user:${HOST}`);
  await join(`user:${HOST}`, { 'aumeet.shared': '1' });
  check('host on a shared device: nothing from earlier meetings', { sessions: [], withheld: 2, verified: true }, await scope());
  check('host on a shared device approves by voice', 'refused (shared_device)', await approve(`user:${HOST}`, 'voice'));
  check('host on a shared device approves in chat', 'allowed', await approve(`user:${HOST}`, 'chat'));
} finally {
  for (const r of joined.values()) await r.disconnect().catch(() => {});
  await new RoomServiceClient(cfg.LIVEKIT_URL.replace(/^wss?:/, 'https:'), cfg.LIVEKIT_API_KEY, cfg.LIVEKIT_API_SECRET).deleteRoom(code).catch(() => {});
  await disconnectDb();
  await mongo.stop();
}

const out = { at: new Date().toISOString(), kind: 'LIVE (LiveKit Cloud presence; in-memory MongoDB; Jira not called)', passed: rows.filter((r) => r.pass).length, total: rows.length, ms: Date.now() - t0, rows };
mkdirSync(new URL('../../eval-results/', import.meta.url), { recursive: true });
writeFileSync(new URL('../../eval-results/room-live.json', import.meta.url), JSON.stringify(out, null, 2));
console.log(`${out.passed}/${out.total} passed`);
process.exit(out.passed === out.total ? 0 : 1);
