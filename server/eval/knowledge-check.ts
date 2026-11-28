/**
 * Real-model check of organisational memory (src/memory/knowledge.ts): four meetings of a project over two months
 * are consolidated in order (in-memory database, real Gemini), then the knowledge and cited answers are checked.
 *   npx tsx eval/knowledge-check.ts
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { getAi } from '../src/ai/gemini.js';
import { accessScope } from '../src/memory/access.js';
import { citedAnswer, consolidateSession, relatedThreads, visibleThreads, type ThreadView } from '../src/memory/knowledge.js';
import { searchMemory } from '../src/memory/search.js';
import { ensureDefaultProfile } from '../src/services/aiBehaviour.js';

const mongo = await MongoMemoryServer.create();
await mongoose.connect(mongo.getUri());
await ensureDefaultProfile();
const db = mongoose.connection.db!;
const ai = getAi();
const hostId = new mongoose.Types.ObjectId();
await db.collection('users').insertOne({ _id: hostId, email: 'hana@example.dev', name: 'Hana' });
const code = 'shp-sync-wkl';
await db.collection('meetings').insertOne({ code, title: 'Shop weekly', host: hostId, participants: [] });

type Line = [string, string];
async function meeting(sessionId: string, date: string, title: string, insights: Record<string, unknown>, lines: Line[]) {
  await db.collection('meeting_insights').insertOne({ sessionId, meetingCode: code, title, startedAt: new Date(date), endedAt: new Date(date), participantUserIds: [String(hostId)], insights, memoryIndexedAt: new Date() });
  await db.collection('transcripts').insertMany(lines.map(([speakerName, text], i) => ({ meetingCode: code, sessionId, seq: i + 1, speakerName, isAgent: false, text, at: new Date(date) })));
  const t = Date.now();
  const r = await consolidateSession(sessionId, ai);
  console.log(`  ${date.slice(0, 10)} "${title}": ${r.versions} versions (${Date.now() - t} ms)`);
}

let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) failures++;
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${ok || detail === undefined ? '' : `  → ${JSON.stringify(detail).slice(0, 500)}`}`);
};
const find = (ts: ThreadView[], re: RegExp, kind?: string) => ts.find((t) => (!kind || t.kind === kind) && re.test(`${t.title} ${t.history.map((h) => h.statement).join(' ')}`));

console.log('Consolidating meetings');
await meeting('m1', '2026-03-02T10:00:00Z', 'Shop rewrite kickoff', {
  decisions: [{ id: 'd1', statement: 'Use PostgreSQL as the primary database for the new shop', status: 'agreed', evidence: [2, 3] }],
  actionItems: [
    { id: 't1', task: 'Migrate the product data from the old shop to PostgreSQL', owner: 'Ravi', ownerUserId: null, deadline: 'end of March', dueDate: '2026-03-27', status: 'open', evidence: [4] },
    { id: 't2', task: 'Launch the new checkout', owner: 'Asha', ownerUserId: null, deadline: null, dueDate: '2026-04-10', status: 'open', evidence: [6] },
  ],
  risks: [{ id: 'r1', kind: 'dependency', description: 'The new checkout needs the payments API from the vendor', involves: ['Asha'], severity: 'high', status: 'open' }],
}, [
  ['Hana', 'Okay, the database for the new shop. Postgres or Mongo?'],
  ['Ravi', 'Postgres. We need transactions for orders.'],
  ['Hana', 'Agreed, Postgres it is.'],
  ['Ravi', "I'll migrate the product data from the old shop by the 27th of March."],
  ['Asha', 'The checkout depends on the payments API from the vendor.'],
  ['Asha', "I'll launch the new checkout on April 10th."],
]);
await meeting('m2', '2026-04-06T10:00:00Z', 'Shop weekly', {
  decisions: [{ id: 'd1', statement: 'Product search moves to Elasticsearch', status: 'agreed', evidence: [3] }],
  actionItems: [
    { id: 't1', task: 'Product data migration to PostgreSQL', owner: 'Ravi', ownerUserId: null, deadline: null, dueDate: null, status: 'done', evidence: [1] },
    { id: 't2', task: 'Checkout launch', owner: 'Asha', ownerUserId: null, deadline: null, dueDate: '2026-04-10', status: 'open', evidence: [4] },
  ],
  risks: [{ id: 'r1', kind: 'dependency', description: 'Payments API only arrives April 15, after the planned April 10 checkout launch', involves: ['Asha'], severity: 'high', status: 'open' }],
}, [
  ['Ravi', 'The product migration to Postgres is done, all 40,000 products are in.'],
  ['Hana', 'Great. Search is slow though.'],
  ['Ravi', "Let's move product search to Elasticsearch. Everyone agree? Yes."],
  ['Asha', 'Checkout is still planned for April 10.'],
  ['Asha', 'The vendor just told me the payments API arrives on April 15.'],
]);
await meeting('m3', '2026-05-04T10:00:00Z', 'Shop weekly', {
  decisions: [{ id: 'd1', statement: 'Switch the primary database from PostgreSQL to MongoDB because of the flexible catalogue model', status: 'agreed', evidence: [1, 2] }],
  actionItems: [{ id: 't1', task: 'Plan the MongoDB migration', owner: 'Ravi', ownerUserId: null, deadline: null, dueDate: '2026-05-29', status: 'open', evidence: [3] }],
}, [
  ['Hana', "The catalogue keeps changing shape. I think we should switch the primary database from Postgres to MongoDB."],
  ['Ravi', 'Agreed, we revisit the March decision and move to MongoDB.'],
  ['Ravi', "I'll plan the MongoDB migration by May 29th."],
]);
await meeting('m4', '2026-05-18T10:00:00Z', 'Reporting kickoff', {
  decisions: [{ id: 'd1', statement: 'Build the sales reports directly on the PostgreSQL shop database', status: 'agreed', evidence: [2] }],
  actionItems: [{ id: 't1', task: 'Build the sales reports on the shop database', owner: 'Chen', ownerUserId: null, deadline: null, dueDate: '2026-06-12', status: 'open', evidence: [3] }],
}, [
  ['Chen', 'For the sales reports I need the shop data.'],
  ['Chen', "We'll query the shop's Postgres database directly for the reports, that's simplest."],
  ['Chen', "I'll have them ready by June 12."],
]);

const scope = await accessScope(String(hostId));
const threads = await visibleThreads(scope, {}, new Date('2026-05-20'));
console.log(`\n${threads.length} threads:`);
for (const t of threads) console.log(`  [${t.kind}${t.project ? ` · ${t.project}` : ''}] ${t.title}: ${t.history.map((h) => `${h.change}/${h.state}`).join(' → ')}`);

console.log('\nKnowledge');
const dbThread = find(threads, /postgres|mongo/i, 'decision');
check('database decision is one thread across meetings', !!dbThread && dbThread.history.length >= 2, dbThread?.history.map((h) => h.statement));
check('the switch to MongoDB is recorded as a change', !!dbThread?.history.some((h) => ['changed', 'reversed'].includes(h.change) && /mongo/i.test(h.statement)), dbThread?.history);
check('the reporting plan on Postgres is flagged as a conflict', threads.some((t) => t.flags.conflict && /report|postgres/i.test(`${t.conflict?.statement} ${t.conflict?.changeNote}`)), threads.map((t) => t.history.map((h) => h.change)));
check('a conflict does not replace what is valid (MongoDB stays current)', !!dbThread && /mongo/i.test(dbThread.current.statement), dbThread?.current);
const migration = find(threads, /migrat.*(product|postgres)|product data/i, 'commitment');
check("Ravi's migration is one commitment, completed in the second meeting", !!migration && migration.history.length >= 2 && migration.current.state === 'done', migration?.history);
check('evidence points at real transcript lines', threads.every((t) => t.history.every((h) => h.source.evidence.every((e) => e.seq >= 1 && e.quote.length > 0))) && threads.some((t) => t.current.source.evidence.length > 0));
const dep = find(threads, /payments api/i);
check('the payments API dependency is tracked across meetings', !!dep && dep.history.length >= 2, dep?.history);
check('work is grouped into a project', new Set(threads.filter((t) => t.projectKey).map((t) => t.projectKey)).size >= 1 && threads.filter((t) => t.projectKey).length >= 3);

console.log('\nCited answers');
async function ask(q: string) {
  const [ks, hits] = await Promise.all([relatedThreads(ai, scope, q, 12), searchMemory(ai, scope, q, 4)]);
  const t = Date.now();
  const r = await citedAnswer(ai, q, ks, hits);
  console.log(`  Q: ${q}\n  A (${Date.now() - t} ms): ${r.answer}\n     sources: ${r.sources.map((s) => `${s.ref} ${s.meetingTitle} ${s.meetingDate?.slice(0, 10)}${s.line ? ` line ${s.line}` : ''}`).join('; ')}`);
  return r;
}
const a1 = await ask('Which database does the shop use, and has that changed?');
check('answer gives the current database and the change', /mongo/i.test(a1.answer) && /postgres/i.test(a1.answer) && !/(back|revert)w* (back )?to postgres/i.test(a1.answer), a1.answer);
check('answer is cited with a transcript line', a1.found && a1.sources.some((s) => s.line), a1.sources);
const a2 = await ask('Did Ravi finish the product data migration?');
check('migration reported done', /(done|finished|complete)/i.test(a2.answer) && a2.found, a2.answer);
const a3 = await ask('Is there anything that could block the checkout launch?');
check('blocker: payments API arrives after the launch date', /payments api/i.test(a3.answer) && /(15|after|late)/i.test(a3.answer), a3.answer);
const a4 = await ask('What did we decide about the office coffee machine?');
check('unknown topic: says it is not found, without sources', !a4.found && a4.sources.length === 0, a4);

await mongoose.disconnect();
await mongo.stop();
console.log(failures ? `\n${failures} check(s) failed` : '\nALL PASS');
process.exit(failures ? 1 : 0);
