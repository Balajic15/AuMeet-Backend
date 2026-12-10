/**
 * Retrieval at scale: what one question costs (latency, server heap, database work) and whether the right things are
 * found, as memory grows. Synthetic data on an in-memory MongoDB with production-sized embeddings (768) – no AI
 * calls, no real data. The same file measures the old and the new code (the functions keep their signatures).
 *
 *   node --expose-gc --import tsx eval/retrieval-bench.ts [--sizes 5000,25000,100000] [--runs 7] [--out file.json]
 *
 * Per size n: n memory chunks, n knowledge versions (2 per thread), n/20 sessions in meetings of 10 sessions; the
 * user hosts every 5th meeting and is a recorded participant of every 4th session elsewhere (~40% visible), the rest
 * belongs to other people. Planted items, all in OLD sessions (where a "newest N rows" scan stops seeing them):
 *   exact    – an identifier only the words find (ZX-9931), random embedding
 *   meaning  – a match only the embedding finds (no shared words with the question)
 *   leak     – ZX-9931 also in a session the user may NOT see: must never be returned
 *   ledger   – an open task (QK-77) in the user's oldest visible session
 * Database work comes from the profiler (docs/keys examined, documents and bytes returned).
 * The Atlas vector path can't run here (no $vectorSearch on a plain mongod): it is measured without it.
 */
process.env.DOTENV_CONFIG_PATH = 'eval/.env.does-not-exist';
for (const k of Object.keys(process.env)) if (/^(MONGODB_|REDIS_|MEMORY_VECTOR_INDEX|KNOWLEDGE_VECTOR_INDEX|MEMORY_CACHE_REDIS)/.test(k)) delete process.env[k];
Object.assign(process.env, {
  NODE_ENV: 'test', MONGODB_URI: 'mongodb://placeholder', JWT_SECRET: 'bench-secret-at-least-16-chars',
  LIVEKIT_URL: 'wss://bench.livekit.cloud', LIVEKIT_API_KEY: 'devkey', LIVEKIT_API_SECRET: 'devsecret-devsecret-devsecret-devsecret',
  AGENT_NAME: 'aumeet-bench', WEB_URL: 'http://localhost:4200', PUBLIC_API_URL: 'http://localhost:4200',
});
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const arg = (n: string) => (args.indexOf(`--${n}`) >= 0 ? args[args.indexOf(`--${n}`) + 1] : undefined);
const SIZES = (arg('sizes') ?? '5000,25000,100000').split(',').map(Number);
const RUNS = Number(arg('runs') ?? 7);
const OUT = arg('out');
const DIM = 768;

const { default: mongoose } = await import('mongoose');
const { MongoMemoryServer } = await import('mongodb-memory-server');
const { searchMemory } = await import('../src/memory/search.js');
const { relatedThreads } = await import('../src/memory/knowledge.js');
const ledgerMod = (await import('../src/memory/ledger.js')) as typeof import('../src/memory/ledger.js') & { ledgerForQuestion?: (l: unknown, q: string, max: number) => unknown[] };
const { buildLedger, ledgerEntries } = ledgerMod;
const { accessScope } = await import('../src/memory/access.js');
const { dataVersion } = await import('../src/memory/cache.js');
const { KnowledgeModel } = await import('../src/models/Knowledge.js');
const { MemoryChunkModel } = await import('../src/models/MemoryChunk.js');
type AiClient = import('../src/ai/gemini.js').AiClient;
type AccessScope = import('../src/memory/access.js').AccessScope;
// The new code creates its indexes at start (memory/indexes.ts); the old code had none of its own for these.
const indexes = (await import('../src/memory/indexes.js' as string).catch(() => null)) as { ensureMemoryIndexes?: () => Promise<void> } | null;

let seed = 1;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
const unit = () => {
  const v = Array.from({ length: DIM }, rand);
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n);
  return v.map((x) => x / n);
};
const MEANING = unit();
const Q_EXACT = 'what happened with ZX-9931 last year?';
const Q_MEANING = 'did we finish the agreement with the supplier?';
const Q_LEDGER = 'who owns the QK-77 certificate task?';
const ai = { embed: async (t: string[]) => t.map((x) => (x.includes('agreement with the supplier') ? MEANING : unit())) } as unknown as AiClient;

const mongo = await MongoMemoryServer.create({ instance: { args: ['--wiredTigerCacheSizeGB', '0.25'] } });
await mongoose.connect(mongo.getUri());
const db = mongoose.connection.db!;
const words = 'catalogue migration postgres mongodb release cadence partner api limit billing export warehouse login timeout hiring budget'.split(' ');
const filler = (i: number) => Array.from({ length: 40 }, (_, j) => words[(i * 7 + j * 3) % words.length]).join(' ');
const ME = new mongoose.Types.ObjectId();
const OTHER = new mongoose.Types.ObjectId();

async function load(n: number): Promise<{ visibleOld: string; hiddenOld: string }> {
  await db.dropDatabase();
  const S = Math.max(50, Math.ceil(n / 20));
  const M = Math.ceil(S / 10);
  const code = (s: number) => `m${Math.floor(s / 10)}`;
  const hosted = (s: number) => Math.floor(s / 10) % 5 === 0;
  const visible = (s: number) => hosted(s) || s % 4 === 1;
  const date = (s: number) => new Date(Date.UTC(2020, 0, 1) + s * 6 * 3600_000);
  const visibleOld = Array.from({ length: S }, (_, s) => s).find(visible)!;
  const hiddenOld = Array.from({ length: S }, (_, s) => s).find((s) => !visible(s))!;
  const meaningSession = Array.from({ length: S }, (_, s) => s).find((s) => s > visibleOld + 5 && visible(s))!;
  await db.collection('meetings').insertMany(Array.from({ length: M }, (_, m) => ({ code: `m${m}`, title: `Weekly ${m}`, host: m % 5 === 0 ? ME : OTHER, participants: [] })));
  for (let s0 = 0; s0 < S; s0 += 1000) {
    await db.collection('meeting_insights').insertMany(Array.from({ length: Math.min(1000, S - s0) }, (_, k) => {
      const s = s0 + k;
      return {
        sessionId: `s${s}`, meetingCode: code(s), title: `Weekly ${code(s)}`, startedAt: date(s), endedAt: new Date(date(s).getTime() + 3600_000), updatedAt: date(s),
        participantUserIds: s % 4 === 1 ? [String(ME)] : [String(OTHER)],
        insights: {
          summary: filler(s).slice(0, 120),
          actionItems: [
            { id: 'T1', task: s === visibleOld ? 'Rotate the QK-77 signing certificate' : `Follow up ${filler(s).slice(0, 40)}`, owner: 'Asha', status: s === visibleOld || s % 3 === 0 ? 'open' : 'done', dueDate: '2020-03-01' },
            { id: 'T2', task: `Check ${filler(s + 1).slice(0, 40)}`, owner: 'Ben', status: 'done' },
          ],
          decisions: [{ id: 'D1', statement: `Agreed ${filler(s + 2).slice(0, 60)}`, status: 'agreed' }],
          risks: [{ id: 'R1', kind: 'risk', description: `Risk ${filler(s + 3).slice(0, 50)}`, severity: 'medium', status: s % 2 ? 'open' : 'closed' }],
        },
      };
    }));
  }
  // Production indexes the agent creates on meeting_insights (agent/src/intel/store.ts).
  await db.collection('meeting_insights').createIndexes([{ key: { meetingCode: 1, startedAt: -1 } }, { key: { sessionId: 1 }, unique: true }, { key: { 'insights.actionItems.ownerUserId': 1 } }]);
  // The first S rows go one per session (so every session has content), then round-robin over sessions.
  const textOf = (j: number, s: number) =>
    j < S && s === visibleOld ? 'Asha: the ZX-9931 rollback plan is ready, we run it on Friday'
      : j < S && s === hiddenOld ? 'Kim: ZX-9931 is the confidential acquisition code'
        : j < S && s === meaningSession ? 'Legal signed off the vendor contract renewal on Monday'
          : `Line ${j}: ${filler(j)} PAY-${j}`;
  for (let i = 0; i < n; i += 1000) {
    const batch = Array.from({ length: Math.min(1000, n - i) }, (_, k) => i + k);
    const rows = batch.map((j) => {
      const s = j % S;
      const text = textOf(j, s);
      return { s, j, text, embedding: text.startsWith('Legal') ? MEANING : unit() };
    });
    await db.collection('memory_chunks').insertMany(rows.map(({ s, text, embedding }) => ({ meetingCode: code(s), sessionId: `s${s}`, title: `Weekly ${code(s)}`, startedAt: date(s), kind: 'transcript', text, embedding, createdAt: date(s), updatedAt: date(s) })));
    await db.collection('knowledge').insertMany(rows.map(({ s, j, text, embedding }) => ({
      threadId: `t${Math.floor(j / 2)}`, kind: 'decision', project: '', projectKey: '', title: text.startsWith('Line') ? `Subject ${Math.floor(j / 2)}` : 'Planted', statement: text, state: 'agreed', change: 'new', changeNote: '', people: [], dependsOn: [],
      source: { sessionId: `s${s}`, meetingCode: code(s), meetingTitle: `Weekly ${code(s)}`, date: date(s), evidence: [] }, origin: 'meeting', validFrom: date(s), embedding, hidden: null, createdAt: date(s), updatedAt: date(s),
    })));
  }
  await KnowledgeModel.syncIndexes();
  await MemoryChunkModel.syncIndexes();
  await indexes?.ensureMemoryIndexes?.();
  return { visibleOld: `s${visibleOld}`, hiddenOld: `s${hiddenOld}` };
}

/** Database work of one call, from the profiler. */
async function dbWork<T>(fn: () => Promise<T>): Promise<{ out: T; docsExamined: number; keysExamined: number; returned: number; kbReturned: number; ops: number }> {
  await db.command({ profile: 0 });
  await db.collection('system.profile').drop().catch(() => {});
  await db.command({ profile: 2 });
  const out = await fn();
  await db.command({ profile: 0 });
  const rows = await db.collection('system.profile').find({ op: { $in: ['query', 'getmore', 'command'] }, ns: { $not: /system\.profile$/ } }).toArray();
  const sum = (k: string) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
  return { out, docsExamined: sum('docsExamined'), keysExamined: sum('keysExamined'), returned: sum('nreturned'), kbReturned: Math.round(sum('responseLength') / 1024), ops: rows.length };
}

/** Latency p50/p95 and the server heap peak while the call runs. */
async function timed(fn: () => Promise<unknown>): Promise<{ p50: number; p95: number; heapMB: number }> {
  const ms: number[] = [];
  let peak = 0;
  await fn(); // warm-up
  for (let r = 0; r < RUNS; r++) {
    (globalThis as { gc?: () => void }).gc?.();
    const h0 = process.memoryUsage().heapUsed;
    let max = h0;
    const sampler = setInterval(() => (max = Math.max(max, process.memoryUsage().heapUsed)), 2);
    const t = performance.now();
    await fn();
    ms.push(performance.now() - t);
    clearInterval(sampler);
    max = Math.max(max, process.memoryUsage().heapUsed);
    peak = Math.max(peak, max - h0);
  }
  ms.sort((a, b) => a - b);
  return { p50: Math.round(ms[Math.floor(ms.length / 2)]!), p95: Math.round(ms[Math.min(ms.length - 1, Math.ceil(ms.length * 0.95) - 1)]!), heapMB: Math.round(peak / 1e6) };
}

const results: Array<Record<string, unknown>> = [];
for (const n of SIZES) {
  const t0 = performance.now();
  const planted = await load(n);
  const loadS = Math.round((performance.now() - t0) / 1000);
  const scopeOf = () => accessScope(String(ME));
  const scope: AccessScope = await scopeOf();
  if (scope.sessionIds.includes(planted.hiddenOld) || !scope.sessionIds.includes(planted.visibleOld)) throw new Error('scope set-up is wrong');
  const paths: Record<string, () => Promise<unknown>> = {
    accessScope: scopeOf,
    // every question reads the data version first (memory/cache.ts) to know whether a cached answer is still valid
    cacheVersion: () => dataVersion(scope.sessionIds),
    searchExact: () => searchMemory(ai, scope, Q_EXACT, 6),
    searchMeaning: () => searchMemory(ai, scope, Q_MEANING, 6),
    // worst case for word search: every row contains these words
    searchCommon: () => searchMemory(ai, scope, 'what did we say about the hiring budget and the release cadence?', 6),
    knowledgeExact: () => relatedThreads(ai, scope, Q_EXACT, 12),
    knowledgeMeaning: () => relatedThreads(ai, scope, Q_MEANING, 12),
    // as the answer pipeline uses it (memory/answer.ts): the old code took the first 120 lines
    ledger: async () => {
      const l = await (buildLedger as (ids: string[], now?: Date, o?: unknown) => ReturnType<typeof buildLedger>)(scope.sessionIds, new Date(), { question: Q_LEDGER });
      return ledgerMod.ledgerForQuestion ? ledgerMod.ledgerForQuestion(l, Q_LEDGER, 120) : ledgerEntries(l, 120);
    },
  };
  for (const [path, fn] of Object.entries(paths)) {
    const work = await dbWork(fn);
    const json = JSON.stringify(work.out);
    const found = path === 'searchCommon' ? null : path.endsWith('Exact') ? json.includes('ZX-9931 rollback') : path.endsWith('Meaning') ? json.includes('vendor contract renewal') : path === 'ledger' ? json.includes('QK-77') : null;
    const leak = json.includes('acquisition code');
    const t = await timed(fn);
    const row = { size: n, path, ...t, found, leak, docsExamined: work.docsExamined, keysExamined: work.keysExamined, returned: work.returned, kbReturned: work.kbReturned, dbOps: work.ops };
    results.push(row);
    console.log(JSON.stringify(row));
  }
  console.log(JSON.stringify({ size: n, sessions: Math.max(50, Math.ceil(n / 20)), visibleSessions: scope.sessionIds.length, loadSeconds: loadS }));
}
if (OUT) writeFileSync(OUT, JSON.stringify(results, null, 2));
await mongoose.disconnect();
await mongo.stop();
process.exit(0);
