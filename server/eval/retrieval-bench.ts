/**
 * Retrieval cost at a given memory size: how long one search over meeting excerpts (searchMemory) and one over
 * knowledge (relatedThreads) take, and how much memory the scan needs. Synthetic rows, in-memory MongoDB, fake
 * embeddings of the production size (768) – no AI calls, no real data.
 *
 *   npx tsx eval/retrieval-bench.ts [--sizes 100,1000,5000] [--runs 5]
 *
 * In production the database is a remote Atlas cluster: add the network transfer of the scanned rows
 * (roughly rows × 768 × 8 bytes as BSON doubles) to these numbers.
 */
process.env.DOTENV_CONFIG_PATH = 'eval/.env.does-not-exist';
for (const k of Object.keys(process.env)) if (/^(MONGODB_|REDIS_|MEMORY_VECTOR_INDEX|MEMORY_CACHE_REDIS)/.test(k)) delete process.env[k];
Object.assign(process.env, {
  NODE_ENV: 'test', MONGODB_URI: 'mongodb://placeholder', JWT_SECRET: 'bench-secret-at-least-16-chars',
  LIVEKIT_URL: 'wss://bench.livekit.cloud', LIVEKIT_API_KEY: 'devkey', LIVEKIT_API_SECRET: 'devsecret-devsecret-devsecret-devsecret',
  AGENT_NAME: 'aumeet-bench', WEB_URL: 'http://localhost:4200', PUBLIC_API_URL: 'http://localhost:4200',
});

const args = process.argv.slice(2);
const arg = (n: string) => (args.indexOf(`--${n}`) >= 0 ? args[args.indexOf(`--${n}`) + 1] : undefined);
const SIZES = (arg('sizes') ?? '100,1000,5000').split(',').map(Number);
const RUNS = Number(arg('runs') ?? 5);
const DIM = 768;

const { default: mongoose } = await import('mongoose');
const { MongoMemoryServer } = await import('mongodb-memory-server');
const { searchMemory } = await import('../src/memory/search.js');
const { relatedThreads } = await import('../src/memory/knowledge.js');
type AiClient = import('../src/ai/gemini.js').AiClient;

let seed = 1;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
const unit = () => {
  const v = Array.from({ length: DIM }, rand);
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
};
const ai = { embed: async (t: string[]) => t.map(() => unit()) } as unknown as AiClient;

const mongo = await MongoMemoryServer.create();
await mongoose.connect(mongo.getUri());
const db = mongoose.connection.db!;
const words = 'catalogue migration postgres mongodb release cadence partner api limit billing export warehouse login timeout hiring budget'.split(' ');
const text = (i: number) => `Line ${i}: ${Array.from({ length: 40 }, (_, j) => words[(i * 7 + j * 3) % words.length]).join(' ')} PAY-${i}`;

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
console.log('rows\tsearchMemory ms\trelatedThreads ms\theap MB during scan');
for (const n of SIZES) {
  await db.dropDatabase();
  const sessions = Array.from({ length: Math.ceil(n / 20) }, (_, i) => `s${i}`);
  for (let i = 0; i < n; i += 1000) {
    const batch = Array.from({ length: Math.min(1000, n - i) }, (_, k) => i + k);
    await db.collection('memory_chunks').insertMany(batch.map((j) => ({ meetingCode: 'm', sessionId: sessions[j % sessions.length], title: 'Weekly', startedAt: new Date(2026, 0, 1 + (j % 300)), kind: 'transcript', text: text(j), embedding: unit() })));
    await db.collection('knowledge').insertMany(batch.map((j) => ({
      threadId: `t${j}`, kind: 'decision', project: '', projectKey: '', title: `Subject ${j}`, statement: text(j), state: 'agreed', change: 'new', changeNote: '', people: [], dependsOn: [],
      source: { sessionId: sessions[j % sessions.length], meetingCode: 'm', meetingTitle: 'Weekly', date: new Date(2026, 0, 1), evidence: [] }, origin: 'meeting', validFrom: new Date(2026, 0, 1 + (j % 300)), embedding: unit(),
    })));
  }
  const scope = { meetingCodes: ['m'], sessionIds: sessions };
  const a: number[] = [];
  const b: number[] = [];
  let heap = 0;
  for (let r = 0; r < RUNS; r++) {
    global.gc?.();
    const h0 = process.memoryUsage().heapUsed;
    let t = performance.now();
    await searchMemory(ai, scope, 'why did the billing export migration move PAY-42', 6);
    a.push(performance.now() - t);
    heap = Math.max(heap, process.memoryUsage().heapUsed - h0);
    t = performance.now();
    await relatedThreads(ai, scope, 'why did the billing export migration move PAY-42', 12);
    b.push(performance.now() - t);
  }
  console.log(`${n}\t${median(a).toFixed(0)}\t${median(b).toFixed(0)}\t${(heap / 1e6).toFixed(0)}`);
}
await mongoose.disconnect();
await mongo.stop();
process.exit(0);
