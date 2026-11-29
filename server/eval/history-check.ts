/**
 * Ten weekly meetings of one team, processed exactly as in production (recap + search index + knowledge, real
 * model), then questions about earlier meetings – asked the way Ask (web) and the live AI (internal API) ask them.
 *   npx tsx eval/history-check.ts            (MODE=baseline replays the pre-fix retrieval for comparison)
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { getAi } from '../src/ai/gemini.js';
import { accessScope } from '../src/memory/access.js';
import { processSession } from '../src/memory/process.js';
import { citedAnswer, consolidateSession, relatedThreads } from '../src/memory/knowledge.js';
import { buildLedger, ledgerEntries } from '../src/memory/ledger.js';
import { searchMemory } from '../src/memory/search.js';
import { ensureDefaultProfile } from '../src/services/aiBehaviour.js';

const mongo = await MongoMemoryServer.create();
await mongoose.connect(mongo.getUri());
await ensureDefaultProfile();
const db = mongoose.connection.db!;
const ai = getAi();
const hostId = new mongoose.Types.ObjectId();
await db.collection('users').insertOne({ _id: hostId, email: 'host@example.dev', name: 'Hana' });
const code = 'tem-wkly-syn';
await db.collection('meetings').insertOne({ code, title: 'Team weekly', host: hostId, participants: [] });

const DAY = 86_400_000;
const now = new Date();
// Weekly on the same weekday, the 10th one 7 days ago.
const dateOf = (n: number) => new Date(now.getTime() - (10 - n + 1) * 7 * DAY + 10 * 3600_000);

type Line = [string, string];
interface M { title: string; lines: Line[]; decisions: Array<{ statement: string; status: string; ev: number[] }>; tasks: Array<{ task: string; owner: string; due?: string; status?: string; ev: number[] }> }
const day = (n: number, plus: number) => new Date(dateOf(n).getTime() + plus * DAY).toISOString().slice(0, 10);
const meetings: M[] = [
  { title: 'Project kickoff', lines: [['Hana', 'Welcome everyone. This is the kickoff for the new mobile banking app.'], ['Ravi', 'Scope is login, balances, transfers and a payments API integration.'], ['Hana', 'We agreed the first release goes to beta users only.'], ['Asha', 'I will draft the product requirements by next Friday.']],
    decisions: [{ statement: 'First release goes to beta users only', status: 'agreed', ev: [3] }], tasks: [{ task: 'Draft the product requirements', owner: 'Asha', due: day(1, 4), ev: [4] }] },
  { title: 'Team weekly', lines: [['Asha', 'Requirements draft is done and shared.'], ['Ravi', 'For the backend we choose Node.js with PostgreSQL.'], ['Hana', 'Agreed, Node and Postgres.'],
    ['Ravi', 'Let me explain how payments will work. The app never calls the vendor directly: each payment is written to an outbox table, and a worker sends it to the vendor API.'],
    ['Ravi', 'If the vendor API is down, the worker retries five times with exponential backoff, then marks the payment failed and pages the on-call engineer.']],
    decisions: [{ statement: 'Backend uses Node.js with PostgreSQL', status: 'agreed', ev: [2, 3] }], tasks: [{ task: 'Draft the product requirements', owner: 'Asha', status: 'done', ev: [1] }] },
  { title: 'Team weekly', lines: [['Hana', 'Who takes the payments API integration?'], ['Chen', 'I will take the payment API, target end of the month.'], ['Hana', 'Great, Chen owns the payment API.']],
    decisions: [], tasks: [{ task: 'Integrate the payments API', owner: 'Chen', due: day(3, 20), ev: [2, 3] }] },
  { title: 'Design review', lines: [['Asha', 'The design uses a bottom tab bar with four tabs.'], ['Ravi', 'Dark mode is out of scope for release one.'], ['Hana', 'Agreed, no dark mode in release one.']],
    decisions: [{ statement: 'No dark mode in release one', status: 'agreed', ev: [2, 3] }], tasks: [] },
  { title: 'Team weekly', lines: [['Chen', 'The payment API sandbox keys arrived, integration started.'], ['Ravi', 'Login with biometrics is working.'],
    ['Chen', 'I built the outbox worker exactly as Ravi explained, retries and the on-call alert included.']],
    decisions: [], tasks: [{ task: 'Integrate the payments API', owner: 'Chen', status: 'open', ev: [1] }] },
  { title: 'Team weekly', lines: [['Hana', `Launch date for the beta is set to ${day(6, 30)}.`], ['Ravi', 'Fine with that date.']],
    decisions: [{ statement: `Beta launch date is ${day(6, 30)}`, status: 'agreed', ev: [1, 2] }], tasks: [] },
  { title: 'Team weekly', lines: [['Chen', 'The vendor delayed the payment API production access by two weeks.'], ['Hana', 'Then the beta launch moves two weeks later.'], ['Ravi', 'Agreed, beta launch moves by two weeks.']],
    decisions: [{ statement: `Beta launch moved two weeks later to ${day(6, 44)}`, status: 'agreed', ev: [2, 3] }], tasks: [] },
  { title: 'Security review', lines: [['Asha', 'Pen test found an issue with session expiry.'], ['Ravi', 'I will fix session expiry this week.']],
    decisions: [], tasks: [{ task: 'Fix the session expiry issue from the pen test', owner: 'Ravi', due: day(8, 5), ev: [2] }] },
  { title: 'Team weekly', lines: [['Ravi', 'Session expiry fix is done and verified.'], ['Chen', 'Payment API integration is complete.'], ['Hana', 'We decided to switch analytics from Mixpanel to PostHog.']],
    decisions: [{ statement: 'Switch analytics from Mixpanel to PostHog', status: 'agreed', ev: [3] }],
    tasks: [{ task: 'Fix the session expiry issue from the pen test', owner: 'Ravi', status: 'done', ev: [1] }, { task: 'Integrate the payments API', owner: 'Chen', status: 'done', ev: [2] }] },
  { title: 'Team weekly', lines: [['Hana', 'Last decision this week: support tickets go to Zendesk.'], ['Asha', 'I will set up Zendesk by Friday.']],
    decisions: [{ statement: 'Support tickets are handled in Zendesk', status: 'agreed', ev: [1] }], tasks: [{ task: 'Set up Zendesk', owner: 'Asha', due: day(10, 4), ev: [2] }] },
];

console.log('Processing 10 meetings (recap, search index, knowledge) …');
for (let i = 0; i < meetings.length; i++) {
  const m = meetings[i]!;
  const sid = `s${i + 1}`;
  const at = dateOf(i + 1);
  await db.collection('meeting_insights').insertOne({
    sessionId: sid, meetingCode: code, title: m.title, startedAt: at, endedAt: new Date(at.getTime() + 30 * 60_000), participantUserIds: [String(hostId)],
    insights: {
      summary: '',
      decisions: m.decisions.map((d, k) => ({ id: `d${k}`, statement: d.statement, status: d.status, evidence: d.ev })),
      actionItems: m.tasks.map((t, k) => ({ id: `t${k}`, task: t.task, owner: t.owner, ownerUserId: null, deadline: null, dueDate: t.due ?? null, status: t.status ?? 'open', evidence: t.ev })),
    },
  });
  await db.collection('transcripts').insertMany(m.lines.map(([speakerName, text], k) => ({ meetingCode: code, sessionId: sid, seq: k + 1, speakerName, isAgent: false, text, at: new Date(at.getTime() + k * 60_000) })));
  await processSession(sid, ai);
  await consolidateSession(sid, ai);
}

const scope = await accessScope(String(hostId));
const ask = async (q: string) => {
  if (process.env['MODE'] === 'live-baseline') {
    // The live AI's path before the fix (/api/internal/memory/ask): no ledger.
    const { liveScope } = await import('../src/memory/knowledge.js');
    const ls = await liveScope(code, 's11', [String(hostId)], false);
    const [threads, hits] = await Promise.all([relatedThreads(ai, ls, q, 10), searchMemory(ai, ls, q, 5)]);
    return citedAnswer(ai, q, threads, hits);
  }
  if (process.env['MODE'] === 'baseline') {
    // The retrieval as it was before the fix (/api/memory/ask).
    const [threads, hits, ledger] = await Promise.all([relatedThreads(ai, scope, q, 12), searchMemory(ai, scope, q, 6), buildLedger(scope.sessionIds)]);
    return citedAnswer(ai, q, threads, hits, ledgerEntries(ledger, 120));
  }
  const { answerFromMeetings } = await import('../src/memory/answer.js');
  return answerFromMeetings(ai, scope, q, { now });
};

let failures = 0;
const check = (name: string, ok: boolean, detail: unknown) => {
  if (!ok) failures++;
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${ok ? '' : `  → ${JSON.stringify(detail).slice(0, 400)}`}`);
};
const cases: Array<[string, (a: { answer: string; found: boolean; sources: Array<{ sessionId: string; meetingTitle: string }> }) => boolean, string]> = [
  ['What did we discuss in our first meeting?', (a) => a.found && /kickoff|mobile banking|beta users/i.test(a.answer) && a.sources.some((s) => s.sessionId === 's1'), 'first meeting = kickoff (s1), cited'],
  ['Who was assigned the payment API?', (a) => a.found && /chen/i.test(a.answer), 'Chen'],
  ['What decision did we make last week?', (a) => a.found && /zendesk/i.test(a.answer) && !/posthog/i.test(a.answer), 'last week = meeting 10 (Zendesk)'],
  ['When is the beta launch now?', (a) => a.found && /two weeks|moved|later/i.test(a.answer), 'revised date (moved two weeks)'],
  ['Is the payment API integration still pending?', (a) => a.found && /(done|complete)/i.test(a.answer), 'completed in meeting 9'],
  ['What did we decide in the design review?', (a) => a.found && /dark mode/i.test(a.answer), 'no dark mode'],
  ['What analytics tool did we pick in the third meeting?', (a) => !a.found || /no|not|didn/i.test(a.answer), 'nothing about analytics in meeting 3: must not invent'],
  ['How does the payment service cope when the vendor API is unavailable, and has that been built?', (a) => a.found && /outbox|retr/i.test(a.answer) && /five|5/i.test(a.answer) && /built|implement|chen|done/i.test(a.answer) && a.sources.some((s) => s.sessionId === 's2'), 'explanation from meeting 2 + implementation in meeting 5, connected'],
  ['What was the beta launch date before it was moved?', (a) => { const d = new Date(`${day(6, 30)}T00:00:00Z`); const long = d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' }); return a.found && (a.answer.includes(day(6, 30)) || a.answer.includes(long)); }, 'earlier decision kept in the history'],
  ['Did we decide anything about the office party?', (a) => !a.found && a.sources.length === 0, 'not found'],
];
console.log(`\nQuestions (${process.env['MODE'] === 'baseline' ? 'BEFORE the fix' : 'after the fix'}):`);
const results: Array<{ q: string; check: string; pass: boolean; ms: number; found: boolean; sources: number; grounded: boolean }> = [];
for (const [q, ok, why] of cases) {
  const t = Date.now();
  const a = await ask(q);
  const ms = Date.now() - t;
  console.log(`  Q: ${q}\n  A (${ms} ms): ${a.answer}\n     sources: ${a.sources.map((s) => `${s.meetingTitle} (${s.sessionId})`).join('; ') || '-'}`);
  const passed = ok(a as never);
  check(why, passed, a);
  // Grounded = a found answer carries at least one source that resolved to real evidence.
  results.push({ q, check: why, pass: passed, ms, found: a.found, sources: a.sources.length, grounded: !a.found || a.sources.length > 0 });
}

// ---------- cache: the same questions again, then a correction that must invalidate ----------
const { memoryCache } = await import('../src/memory/cache.js');
const repeat: number[] = [];
let repeatHits = 0;
if (!process.env['MODE']) {
  for (const [q] of cases) {
    const t = performance.now();
    const a = (await ask(q)) as { cached?: boolean };
    repeat.push(performance.now() - t);
    if (a.cached) repeatHits++;
  }
  console.log(`\nCache: ${repeatHits}/${cases.length} repeated questions served from cache; avg ${Math.round(repeat.reduce((x, y) => x + y, 0) / repeat.length)} ms (first pass avg ${Math.round(results.reduce((x, r) => x + r.ms, 0) / results.length)} ms)`);
}
let correctionOk: boolean | null = null;
if (!process.env['MODE']) {
  // Meeting 10's notes are corrected: support moves to Freshdesk (edited + reprocessed, as the worker does).
  const { MeetingInsightModel } = await import('../src/models/Insights.js');
  await MeetingInsightModel.updateOne({ sessionId: 's10' }, { $set: { 'insights.decisions.0.statement': 'Support tickets are handled in Freshdesk (corrected: not Zendesk)', notesEditedAt: new Date() } });
  await db.collection('transcripts').updateOne({ sessionId: 's10', seq: 1 }, { $set: { text: 'Last decision this week: support tickets go to Freshdesk, not Zendesk.' } });
  await processSession('s10', ai);
  await consolidateSession('s10', ai);
  const corrected = (await ask('What decision did we make last week?')) as { answer: string; cached?: boolean };
  correctionOk = !corrected.cached && /freshdesk/i.test(corrected.answer);
  console.log(`  ${correctionOk ? '✓' : '✗'} after a correction the answer is rebuilt, not served stale: ${corrected.answer.slice(0, 160)}`);
  if (!correctionOk) failures++;
}
const cacheStats = memoryCache.stats();
console.log('  cache stats:', JSON.stringify(cacheStats));

// ---------- tokens and estimated cost of this run (ai_usage, written by the server's AI client) ----------
await new Promise((r) => setTimeout(r, 500)); // usage writes are fire-and-forget
const pricing = (await import('../src/config/ai-pricing.seed.json', { with: { type: 'json' } })).default as { models: Record<string, { input: number; output: number }>; fallback: { input: number; output: number } };
const usage = await db
  .collection('ai_usage')
  .aggregate<{ _id: { provider: string; task: string; model: string }; calls: number; failures: number; inputTokens: number; outputTokens: number; ms: number }>([
    { $group: { _id: { provider: '$provider', task: '$task', model: '$model' }, calls: { $sum: '$calls' }, failures: { $sum: '$failures' }, inputTokens: { $sum: '$inputTokens' }, outputTokens: { $sum: '$outputTokens' }, ms: { $sum: '$ms' } } },
  ])
  .toArray();
const usd = (u: (typeof usage)[number]) => {
  const p = pricing.models[u._id.model] ?? pricing.fallback;
  return (u.inputTokens * p.input + u.outputTokens * p.output) / 1e6;
};
const usageRows = usage.map((u) => ({ ...u._id, calls: u.calls, failures: u.failures, inputTokens: u.inputTokens, outputTokens: u.outputTokens, avgMs: Math.round(u.ms / Math.max(1, u.calls)), usd: Number(usd(u).toFixed(5)) }));
console.log('\nAI usage of this run:');
console.table(usageRows);
const totalUsd = usageRows.reduce((x, r) => x + r.usd, 0);
console.log(`Estimated cost: $${totalUsd.toFixed(4)} (paid-tier list prices; free-tier keys cost nothing)`);

const { mkdirSync, writeFileSync } = await import('node:fs');
mkdirSync('../eval-results', { recursive: true });
writeFileSync(
  `../eval-results/history${process.env['MODE'] ? `-${process.env['MODE']}` : ''}.json`,
  JSON.stringify(
    {
      at: new Date().toISOString(), kind: 'LIVE model (Gemini), synthetic meetings in an in-memory MongoDB', mode: process.env['MODE'] ?? 'current',
      accuracy: results.filter((r) => r.pass).length / results.length, grounding: results.filter((r) => r.grounded).length / results.length,
      latency: { avgMs: Math.round(results.reduce((x, r) => x + r.ms, 0) / results.length), maxMs: Math.max(...results.map((r) => r.ms)) },
      cache: { repeatedHits: repeatHits, repeated: repeat.length, avgRepeatMs: repeat.length ? Math.round(repeat.reduce((x, y) => x + y, 0) / repeat.length) : null, correctionInvalidated: correctionOk, stats: cacheStats },
      usage: usageRows, estimatedUsd: Number(totalUsd.toFixed(5)), results,
    },
    null,
    2,
  ),
);
await mongoose.disconnect();
await mongo.stop();
console.log(failures ? `\n${failures} failed` : '\nALL PASS');
process.exit(failures ? 1 : 0);
