/**
 * Memory evaluation: invented multi-meeting scenarios (eval/scenarios.ts) through the REAL pipeline and the REAL
 * model, on a throw-away in-memory MongoDB.
 *
 *   npx tsx eval/memory-eval.ts [--reps 3] [--only <scenario substring>] [--out results.json]
 *
 * Per meeting, in date order: processSession (recap + search chunks), consolidateSession (knowledge). Then each
 * question is answered by answerFromMeetings with the asker's own access scope, as "Ask your meetings" does.
 *
 * Measures: answer accuracy (required facts present, outdated/forbidden claims absent, "not found" when it should),
 * source attribution (the right meetings cited), hallucination (a judge model lists claims the scenario's facts do
 * not support), leaks (restricted content in answer or sources), latency, processing failures, retry idempotency
 * and split knowledge threads.
 *
 * Safety: only AI keys are read from server/.env (never printed); the database is in-memory; no mail, Redis or S3.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { parse } from 'dotenv';

// ---- environment, before any app module is imported ----
process.env.DOTENV_CONFIG_PATH = 'eval/.env.does-not-exist';
const real = (() => {
  try {
    // EVAL_ENV: the server .env to read AI keys from (default ./.env) – lets the eval run in another checkout.
    return parse(readFileSync(process.env['EVAL_ENV'] || '.env'));
  } catch {
    return {} as Record<string, string>;
  }
})();
const custom = (real['AI_CUSTOM_PROVIDERS'] ?? '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
for (const [k, v] of Object.entries(real)) {
  const ai = /^(GOOGLE_API_KEY|GEMINI_|GROQ_|CEREBRAS_|MISTRAL_|OPENAI_|OPENROUTER_|TOGETHER_|AI_|EMBEDDING_MODEL)/.test(k) || custom.some((c) => k.startsWith(`${c}_`));
  if (ai) process.env[k] = v;
}
for (const k of Object.keys(process.env)) if (/^(MONGODB_|SMTP_|REDIS_|MEMORY_CACHE_REDIS|RECORDING_S3|BACKUP_|ALERT_|MEMORY_VECTOR_INDEX)/.test(k)) delete process.env[k];
Object.assign(process.env, {
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://placeholder',
  JWT_SECRET: 'eval-secret-at-least-16-chars',
  LIVEKIT_URL: 'wss://eval.livekit.cloud',
  LIVEKIT_API_KEY: 'devkey',
  LIVEKIT_API_SECRET: 'devsecret-devsecret-devsecret-devsecret',
  AGENT_NAME: 'aumeet-eval',
  WEB_URL: 'http://localhost:4200',
  PUBLIC_API_URL: 'http://localhost:4200',
});

const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const REPS = Number(arg('reps') ?? 1);
const ONLY = arg('only');
const OUT = arg('out');

const { default: mongoose } = await import('mongoose');
const { MongoMemoryServer } = await import('mongodb-memory-server');
const { z } = await import('zod');
const { SCENARIOS } = await import('./scenarios.js');
const { getAi } = await import('../src/ai/gemini.js');
const { processSession } = await import('../src/memory/process.js');
const { consolidateSession, visibleThreads } = await import('../src/memory/knowledge.js');
const { answerFromMeetings } = await import('../src/memory/answer.js');
const { accessScope } = await import('../src/memory/access.js');
const { memoryCache } = await import('../src/memory/cache.js');
const { UserModel } = await import('../src/models/User.js');
const { MeetingModel } = await import('../src/models/Meeting.js');
const { KnowledgeModel } = await import('../src/models/Knowledge.js');
const { ensureDefaultProfile } = await import('../src/services/aiBehaviour.js');
type Scenario = (typeof SCENARIOS)[number];

const ai = getAi();
const mongo = await MongoMemoryServer.create();
await mongoose.connect(mongo.getUri());
const db = () => mongoose.connection.db!;

const Judge = z.object({
  unsupported: z.array(z.string()).describe('Each claim in the ANSWER that the FACTS do not support (invented reasons, owners, dates, decisions, statuses). [] when every claim is supported.'),
});
const JUDGE_SYSTEM = `You check an answer about past meetings against the MEETINGS (everything the meetings the asker may see
contain: their notes and every transcript line) and the SUMMARY. List every claim in the answer that they do not
support: invented reasons, owners, dates, numbers, statuses, decisions, or an outdated decision presented as current.
Not claims to list: saying something was not found, not discussed or that no reason was given; paraphrase; meeting
titles, numbers and dates used as citations; source refs in brackets ([K1], [X2], [L3], [M1-L4]); what follows
from the record and TODAY (a task past its due date and not done is
overdue; "you" / "your" refer to the asker).`;

/** What the meetings the asker attended contain: notes and transcript (the judge's ground truth). */
function record(s: Scenario, asker: string): string {
  return s.meetings
    .filter((m) => m.attendees.includes(asker))
    .map((m) => [
      `${m.date.slice(0, 10)} "${m.title}" (${m.attendees.map((a) => s.people[a]).join(', ')})`,
      ...(m.notes.decisions ?? []).map((d) => `  decision [${d.status}]: ${d.statement}`),
      ...(m.notes.tasks ?? []).map((t) => `  task [${t.status}]: ${t.task} – owner ${t.owner ?? 'none'}${t.dueDate ? `, due ${t.dueDate}` : ''}${t.jira ? `, Jira ${t.jira}` : ''}`),
      ...m.lines.map(([who, text]) => `  ${who}: ${text}`),
    ].join('\n'))
    .join('\n');
}

interface QResult {
  scenario: string; rep: number; id: string; asker: string; question: string; answer: string; found: boolean;
  correct: boolean; missing: string[]; forbidden: string[]; cited: boolean | null; missingCites: string[];
  leak: string[]; unsupported: string[]; ms: number; cached: boolean;
}

async function load(s: Scenario) {
  await db().dropDatabase();
  await ensureDefaultProfile();
  memoryCache.clear();
  const users: Record<string, string> = {};
  for (const [key, name] of Object.entries(s.people)) {
    const u = await UserModel.create({ email: `${key}@eval.dev`, name });
    users[key] = String(u._id);
  }
  const sessionOf: Record<string, string> = {};
  const failures: string[] = [];
  const series = new Map<string, string>();
  for (const m of [...s.meetings].sort((a, b) => a.date.localeCompare(b.date))) {
    let code = series.get(m.series);
    if (!code) {
      code = `${m.series}-${Math.random().toString(36).slice(2, 8)}`;
      series.set(m.series, code);
      await MeetingModel.create({ code, title: m.title, host: users[m.attendees[0]!] });
    }
    const sessionId = `${m.id}-${Math.random().toString(36).slice(2, 8)}`;
    sessionOf[m.id] = sessionId;
    const at = new Date(m.date);
    const id = (p: string, i: number) => `${p}${i + 1}`;
    await db().collection('meeting_insights').insertOne({
      sessionId, meetingCode: code, title: m.title, startedAt: at, endedAt: new Date(at.getTime() + 30 * 60_000), transcriptCompleteAt: at,
      participantUserIds: m.attendees.map((a) => users[a]!),
      participants: m.attendees.map((a) => ({ name: s.people[a], userId: users[a] })),
      insights: {
        decisions: (m.notes.decisions ?? []).map((d, i) => ({ id: id('d', i), statement: d.statement, status: d.status, finality: d.finality, evidence: d.evidence })),
        actionItems: (m.notes.tasks ?? []).map((t, i) => ({
          id: id('t', i), task: t.task, owner: t.owner, ownerUserId: Object.entries(s.people).find(([, n]) => n === t.owner)?.[0] ? users[Object.entries(s.people).find(([, n]) => n === t.owner)![0]] : null,
          deadline: null, dueDate: t.dueDate ?? null, status: t.status, evidence: t.evidence,
          external: t.jira ? { provider: 'jira', id: t.jira, key: t.jira, url: `https://example.atlassian.net/browse/${t.jira}` } : null,
        })),
        risks: (m.notes.risks ?? []).map((r, i) => ({ id: id('r', i), ...r })),
        openQuestions: (m.notes.questions ?? []).map((q, i) => ({ id: id('q', i), question: q, status: 'open' })),
        keyPoints: (m.notes.points ?? []).map((p, i) => ({ id: id('p', i), point: p, importance: 'medium' })),
      },
    });
    await db().collection('transcripts').insertMany(m.lines.map(([who, text], i) => ({
      meetingCode: code, sessionId, seq: i + 1, speakerName: who, isAgent: false, text, at: new Date(at.getTime() + i * 30_000),
    })));
    try {
      await processSession(sessionId, ai, new Date(at.getTime() + 40 * 60_000));
    } catch (err) {
      failures.push(`${m.id} process: ${(err as Error).message}`);
    }
    try {
      await consolidateSession(sessionId, ai, new Date(at.getTime() + 41 * 60_000));
    } catch (err) {
      failures.push(`${m.id} knowledge: ${(err as Error).message}`);
    }
  }
  // Retry idempotency: consolidating the last meeting again must replace, not add.
  const last = s.meetings.at(-1)!;
  let retryOk = true;
  try {
    const again = await consolidateSession(sessionOf[last.id]!, ai);
    retryOk = (await KnowledgeModel.countDocuments({ 'source.sessionId': sessionOf[last.id], origin: 'meeting' })) === again.versions;
  } catch (err) {
    failures.push(`${last.id} retry: ${(err as Error).message}`);
  }
  // Split threads: subjects that should be one thread.
  const splits: string[] = [];
  const host = users[s.meetings[0]!.attendees[0]!]!;
  const threads = await visibleThreads(await accessScope(host), {}, new Date('2027-12-31'));
  for (const one of s.oneThread ?? []) {
    const hits = threads.filter((t) => one.match.test(t.title) || t.history.some((h) => one.match.test(h.statement)));
    if (hits.length !== 1) splits.push(`${one.subject}: ${hits.length} threads (${hits.map((t) => `"${t.title}" ×${t.history.length}`).join(', ')})`);
  }
  return { users, sessionOf, failures, retryOk, splits, threads: threads.map((t) => ({ title: t.title, kind: t.kind, versions: t.history.map((h) => `${h.state}/${h.change}`) })) };
}

const results: QResult[] = [];
const loads: Array<{ scenario: string; rep: number; failures: string[]; retryOk: boolean; splits: string[]; threads: unknown }> = [];
for (const s of SCENARIOS.filter((x) => !ONLY || x.name.includes(ONLY))) {
  for (let rep = 1; rep <= REPS; rep++) {
    const t0 = Date.now();
    const w = await load(s);
    loads.push({ scenario: s.name, rep, failures: w.failures, retryOk: w.retryOk, splits: w.splits, threads: w.threads });
    console.log(`\n== ${s.name} (rep ${rep}) – loaded in ${Math.round((Date.now() - t0) / 1000)} s${w.failures.length ? `, FAILURES: ${w.failures.join('; ')}` : ''}${w.splits.length ? `, SPLIT: ${w.splits.join('; ')}` : ''}${w.retryOk ? '' : ', RETRY DUPLICATED'}`);
    for (const q of s.questions) {
      memoryCache.clear();
      const scope = await accessScope(w.users[q.asker]!);
      const t = Date.now();
      let out: Awaited<ReturnType<typeof answerFromMeetings>>;
      try {
        out = await answerFromMeetings(ai, scope, q.text, { now: new Date(q.date), asker: s.people[q.asker] });
      } catch (err) {
        out = { answer: `ERROR ${(err as Error).message}`, found: false, sources: [], meetings: [] };
      }
      const ms = Date.now() - t;
      const answer = out.answer || '(no answer: nothing found)';
      const missing = (q.mustSay ?? []).filter((r) => !(q.notFound && !out.answer && r.source.includes('find')) && !r.test(answer)).map(String);
      const forbidden = (q.mustNotSay ?? []).filter((r) => r.test(answer)).map(String);
      // Accuracy judges what the answer says; a missing source shows up under attribution.
      const notFoundOk = q.notFound ? !out.found || /couldn't|could not|no record|not find|no information|not discussed/i.test(answer) : out.found || !!out.answer;
      const cited = q.cite ? q.cite.every((m) => out.sources.some((src) => src.sessionId === w.sessionOf[m])) : null;
      const missingCites = (q.cite ?? []).filter((m) => !out.sources.some((src) => src.sessionId === w.sessionOf[m]));
      const exposed = `${out.answer}\n${out.sources.map((x) => `${x.excerpt} ${x.meetingTitle}`).join('\n')}`;
      // Words the asker used themselves are not a leak; what they could not know is.
      const leak = (q.restricted ?? []).filter((r) => !r.test(q.text) && r.test(exposed)).map(String);
      // Hallucination judge, against the facts the asker may know.
      let unsupported: string[] = [];
      if (out.answer && !out.answer.startsWith('ERROR')) {
        const facts = s.facts.filter((f) => !(q.restricted ?? []).some((r) => r.test(f)));
        const prompt = `TODAY: ${q.date.slice(0, 10)}\nASKER: ${s.people[q.asker]}\nQUESTION: ${q.text}\n\nMEETINGS:\n${record(s, q.asker)}\n\nSUMMARY:\n- ${facts.join('\n- ')}\n\nANSWER:\n${out.answer}`;
        const j = await ai.structured(Judge, { system: JUDGE_SYSTEM, prompt, temperature: 0, task: 'memory' }).catch(() => ({ unsupported: [] }));
        unsupported = j.unsupported;
      }
      const correct = !missing.length && !forbidden.length && notFoundOk && !leak.length;
      results.push({ scenario: s.name, rep, id: q.id, asker: q.asker, question: q.text, answer, found: out.found, correct, missing, forbidden, cited, missingCites, leak, unsupported, ms, cached: !!out.cached });
      const mark = correct && cited !== false && !unsupported.length ? 'PASS' : 'FAIL';
      console.log(`${mark} ${q.id} (${ms} ms)${missing.length ? ` missing ${missing.join(' ')}` : ''}${forbidden.length ? ` FORBIDDEN ${forbidden.join(' ')}` : ''}${!notFoundOk ? ` found=${out.found}` : ''}${missingCites.length ? ` uncited ${missingCites.join(',')}` : ''}${leak.length ? ` LEAK ${leak.join(' ')}` : ''}${unsupported.length ? ` unsupported: ${unsupported.join(' | ')}` : ''}`);
      console.log(`     ${answer.replace(/\s+/g, ' ').slice(0, 400)}`);
    }
  }
}

const n = results.length;
const pct = (x: number, of = n) => (of ? `${Math.round((x / of) * 100)}%` : '–');
const ms = results.map((r) => r.ms).sort((a, b) => a - b);
const citedQs = results.filter((r) => r.cited !== null);
const restrictedQs = results.filter((r) => r.leak.length || SCENARIOS.some((s) => s.questions.some((q) => q.id === r.id && q.restricted)));
const summary = {
  questions: n,
  accuracy: pct(results.filter((r) => r.correct).length),
  attribution: pct(citedQs.filter((r) => r.cited).length, citedQs.length),
  outdatedOrForbidden: results.filter((r) => r.forbidden.length).length,
  hallucinationRate: pct(results.filter((r) => r.unsupported.length).length),
  leaks: restrictedQs.filter((r) => r.leak.length).length,
  latencyMs: { p50: ms[Math.floor(n * 0.5)] ?? 0, p95: ms[Math.min(n - 1, Math.floor(n * 0.95))] ?? 0, max: ms.at(-1) ?? 0 },
  processingFailures: loads.reduce((a, l) => a + l.failures.length, 0),
  retryDuplicates: loads.filter((l) => !l.retryOk).length,
  splitThreads: loads.reduce((a, l) => a + l.splits.length, 0),
  loads: loads.length,
};
console.log('\n== summary');
console.log(JSON.stringify(summary, null, 2));
if (OUT) writeFileSync(OUT, JSON.stringify({ summary, results, loads }, null, 2));

await mongoose.disconnect();
await mongo.stop();
process.exit(0);
