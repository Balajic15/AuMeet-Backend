import { createHash } from 'node:crypto';
import { telemetry } from '../../../shared/telemetry/telemetry.js';
import { z } from 'zod';
import type { AiClient } from '../ai/gemini.js';
import { fence, UNTRUSTED_RULES } from '../ai/untrusted.js';
import { MeetingInsightModel, TranscriptLineModel } from '../models/Insights.js';
import type { AccessScope } from './access.js';
import { CITED_SYSTEM, citedAnswer, relatedThreads, type CitedSource, type MeetingEvidence } from './knowledge.js';
import { buildLedger, ledgerForQuestion } from './ledger.js';
import { searchMemory } from './search.js';
import { dataVersion, memoryCache, scopeKey } from './cache.js';
import type { SessionDoc, TranscriptRow } from './types.js';

/*
 * Answers about past meetings – one service for "Ask your meetings" (web) and the live AI (internal API).
 *
 * Hybrid retrieval, all limited to the sessions the asker (or everyone in the room) may see:
 *  - structured: a numbered, dated catalog of the meetings, so "our first meeting", "last week", "the design review",
 *    "last time" resolve to the right meeting(s); the task status ledger (open / done / overdue);
 *  - targeted evidence: for the meeting(s) the question is about – their recap, decisions, tasks, open questions and
 *    the transcript lines themselves;
 *  - semantic: the search index (memory_chunks);
 *  - relationships over time: knowledge threads (what was decided, what changed, what is valid now).
 * The answer must cite meeting and line for every fact, and say it couldn't find it otherwise.
 */

export interface CatalogEntry {
  ref: string;
  sessionId: string;
  meetingCode: string;
  title: string;
  startedAt: Date | null;
  /** 1 = the first meeting the scope can see (chronological). */
  n: number;
  /** Position within its meeting link's series ("the 3rd Team weekly"). */
  seriesN: number;
  headline: string;
}

const day = (d: Date | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : '?');
const weekday = (d: Date | null | undefined) => (d ? new Date(d).toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' }) : '');

/** Every visible session, oldest first, numbered overall and within its series. */
export async function meetingCatalog(scope: AccessScope, limit = 400): Promise<CatalogEntry[]> {
  if (!scope.sessionIds.length) return [];
  const rows = (await MeetingInsightModel.find({ sessionId: { $in: scope.sessionIds } })
    .sort({ startedAt: -1 })
    .limit(limit)
    .select({ sessionId: 1, meetingCode: 1, title: 1, startedAt: 1, 'recap.headline': 1, 'insights.summary': 1 })
    .lean()) as SessionDoc[];
  rows.reverse();
  const perSeries = new Map<string, number>();
  return rows.map((s, i) => {
    const seriesN = (perSeries.get(s.meetingCode) ?? 0) + 1;
    perSeries.set(s.meetingCode, seriesN);
    return {
      ref: `M${i + 1}`, sessionId: s.sessionId, meetingCode: s.meetingCode, title: s.title ?? 'Untitled meeting', startedAt: s.startedAt ?? null,
      n: i + 1, seriesN, headline: (s.recap?.headline || s.insights?.summary || '').slice(0, 160),
    };
  });
}

export function renderCatalog(c: CatalogEntry[], currentCode?: string): string {
  return c
    .map((m) => `[${m.ref}] #${m.n} · ${weekday(m.startedAt)} ${day(m.startedAt)} · "${m.title}" (#${m.seriesN} of ${m.meetingCode}${currentCode && m.meetingCode === currentCode ? ', THIS meeting\'s series' : ''})${m.headline ? ` – ${m.headline}` : ''}`)
    .join('\n');
}

const Resolve = z.object({
  meetings: z.array(z.string()).describe('Refs (M3 …) of the meetings the question is about; [] when it is not about particular meetings'),
});

const RESOLVE_SYSTEM = `You map a question about past meetings to the meetings it refers to, using the numbered, dated CATALOG.
- "first / second / third meeting", "the kickoff", "the design review", "on Monday", "last week", "two weeks ago",
  "last time", "the previous meeting", "yesterday": pick exactly those meetings, computed from TODAY and the dates.
  "Last week" = meetings in the 7 days before the start of this week (Monday), or the most recent ones before
  this week if there are none. "Last time"/"previous meeting" = the latest one before now (in THIS meeting's
  series when the question says "our"/"this meeting" and a series is marked).
- "Our first meeting" in a series context = the first of THIS series; otherwise the first overall.
- A question about a topic, a person or a task across meetings ("who owns X", "when is the launch") → [].
- Never guess: no matching meeting → [].
${UNTRUSTED_RULES}`;

/** Which catalog entries the question targets (model step, cheap). */
export async function resolveMeetings(ai: AiClient, question: string, catalog: CatalogEntry[], now: Date, currentCode?: string): Promise<CatalogEntry[]> {
  if (!catalog.length) return [];
  const out = await ai.structured(Resolve, {
    system: RESOLVE_SYSTEM,
    prompt: `TODAY: ${weekday(now)} ${day(now)}\nQUESTION: ${question}\n\n${fence('CATALOG (oldest first)', renderCatalog(catalog, currentCode))}`,
    temperature: 0,
    task: 'router',
  });
  const byRef = new Map(catalog.map((c) => [c.ref, c]));
  return [...new Set(out.meetings.map((r) => r.trim().toUpperCase()))].map((r) => byRef.get(r)).filter((x): x is CatalogEntry => !!x).slice(0, 4);
}

/** Recap, decisions, tasks, open questions and transcript lines of the targeted meetings. */
export async function meetingEvidence(ai: AiClient, targets: CatalogEntry[], question: string): Promise<MeetingEvidence[]> {
  if (!targets.length) return [];
  const sessions = (await MeetingInsightModel.find({ sessionId: { $in: targets.map((t) => t.sessionId) } }).lean()) as SessionDoc[];
  const bySession = new Map(sessions.map((s) => [s.sessionId, s]));
  const out: MeetingEvidence[] = [];
  for (const t of targets) {
    const s = bySession.get(t.sessionId);
    if (!s) continue;
    const lines = (await TranscriptLineModel.find({ sessionId: t.sessionId, isAgent: { $ne: true } }).sort({ seq: 1 }).limit(2000).select({ _id: 0, seq: 1, speakerName: 1, text: 1, at: 1 }).lean()) as TranscriptRow[];
    // Short meetings: every line. Long ones: the lines closest to the question, in order.
    let picked = lines;
    if (lines.length > 80) {
      const [q] = await ai.embed([question], 'query');
      const windows = lines.map((l) => l.text);
      const vecs = q ? await ai.embed(windows.slice(0, 600), 'document') : [];
      const scored = vecs.map((v, i) => ({ i, s: q ? v.reduce((a, x, k) => a + x * q[k]!, 0) : 0 })).sort((a, b) => b.s - a.s).slice(0, 40);
      const keep = new Set<number>();
      for (const { i } of scored) for (let k = Math.max(0, i - 1); k <= Math.min(lines.length - 1, i + 1); k++) keep.add(k);
      picked = [...keep].sort((a, b) => a - b).map((i) => lines[i]!);
    }
    const ins = s.insights ?? {};
    out.push({
      ref: t.ref, sessionId: t.sessionId, meetingCode: t.meetingCode, title: t.title, startedAt: t.startedAt, n: t.n, seriesN: t.seriesN,
      recap: s.recap ? [s.recap.headline, s.recap.overview, ...(s.recap.highlights ?? []), ...(s.recap.nextSteps ?? []).map((x) => `Next: ${x}`)].filter(Boolean).join('\n') : (ins.summary ?? ''),
      decisions: (ins.decisions ?? []).filter((d) => d.status !== 'superseded').map((d) => `[${d.status}] ${d.statement}`),
      tasks: (ins.actionItems ?? []).map((a) => `[${a.status}] ${a.task} – ${a.owner ?? 'no owner'}${a.dueDate ? `, due ${a.dueDate}` : ''}`),
      questions: (ins.openQuestions ?? []).map((q) => `[${q.status}] ${q.question}`),
      lines: picked.map((l) => ({ seq: l.seq, speaker: l.speakerName, text: l.text.slice(0, 400) })),
    });
  }
  return out;
}

export interface MeetingAnswer {
  answer: string;
  found: boolean;
  sources: CitedSource[];
  /** The meetings the question was resolved to (for display). */
  meetings: Array<{ sessionId: string; meetingCode: string; title: string; date: string; n: number }>;
  /** Served from the cache (built from the same data version). */
  cached?: boolean;
}

/** Evidence of finished meetings is cached per meeting (and per question for long transcripts); live ones never. */
async function cachedEvidence(ai: AiClient, targets: CatalogEntry[], question: string, version: string): Promise<MeetingEvidence[]> {
  if (!targets.length) return [];
  const ended = new Set(
    ((await MeetingInsightModel.find({ sessionId: { $in: targets.map((t) => t.sessionId) }, endedAt: { $ne: null } }).select({ sessionId: 1 }).lean()) as Array<{ sessionId: string }>).map((s) => s.sessionId),
  );
  const out: MeetingEvidence[] = [];
  for (const t of targets) {
    const one = () => meetingEvidence(ai, [t], question).then((e) => e[0] ?? null);
    const ev = ended.has(t.sessionId) ? await memoryCache.get('evidence', `${t.sessionId}|${t.ref}|${question.trim().toLowerCase()}`, version, one) : await one();
    if (ev) out.push({ ...ev, ref: t.ref, n: t.n, seriesN: t.seriesN });
  }
  return out;
}

/**
 * The answering logic a cached answer was built with: the prompts and the model routing. A new prompt or model never
 * reuses answers the old logic produced.
 */
let logicVersion: string | null = null;
export function answerLogicVersion(): string {
  logicVersion ??= createHash('sha256')
    .update([CITED_SYSTEM, RESOLVE_SYSTEM, ...['GEMINI_MODEL', 'GEMINI_FALLBACK_MODELS', 'AI_PROVIDERS', 'AI_ROUTE_MEMORY', 'OPENAI_MODELS'].map((k) => process.env[k] ?? '')].join('\u0000'))
    .digest('hex')
    .slice(0, 16);
  return logicVersion;
}

/**
 * The full pipeline. `currentCode` = the live meeting's link (its series is "our"). `asker` = who asked (for "my
 * tasks", "what did I promise"); it only changes the wording of the answer, never what may be used.
 */
export async function answerFromMeetings(
  ai: AiClient,
  scope: AccessScope,
  question: string,
  opts: { now?: Date; currentCode?: string; ledger?: boolean; asker?: string } = {},
): Promise<MeetingAnswer> {
  const started = performance.now();
  try {
    const out = await answerFromMeetingsTimed(ai, scope, question, opts);
    const path = out.cached ? 'cache' : 'computed';
    telemetry().count('memory_answers_total', { outcome: out.found ? 'answered' : 'nothing_found' });
    telemetry().observe('memory_answer_seconds', (performance.now() - started) / 1000, { path });
    return out;
  } catch (err) {
    telemetry().count('memory_answers_total', { outcome: 'failed' });
    throw err;
  }
}

async function answerFromMeetingsTimed(
  ai: AiClient,
  scope: AccessScope,
  question: string,
  opts: { now?: Date; currentCode?: string; ledger?: boolean; asker?: string },
): Promise<MeetingAnswer> {
  const now = opts.now ?? new Date();
  // One cheap version read; every cached piece below is only used if it was built from exactly this data.
  const version = await dataVersion(scope.sessionIds);
  const skey = scopeKey(scope);
  const compute = () => answerUncached(ai, scope, question, now, opts, version, skey);
  let built = false;
  // Cache key: exactly these sessions + the day ("last week" moves) + the live meeting + who asked + the answering
  // logic + the question. The data version is checked separately (memoryCache.get), so edits are never served stale.
  const asker = (opts.asker ?? '').trim().toLowerCase();
  const key = `${skey}|${day(now)}|${opts.currentCode ?? ''}|${opts.ledger === false ? 'nl' : 'l'}|${asker}|${answerLogicVersion()}|${question.trim().toLowerCase().replace(/\s+/g, ' ')}`;
  const out = await memoryCache.get('answer', key, version, async () => {
    built = true;
    return compute();
  });
  return built ? out : { ...out, cached: true };
}

async function answerUncached(
  ai: AiClient,
  scope: AccessScope,
  question: string,
  now: Date,
  opts: { currentCode?: string; ledger?: boolean; asker?: string },
  version: string,
  skey: string,
): Promise<MeetingAnswer> {
  const catalog = await memoryCache.get('catalog', skey, version, () => meetingCatalog(scope));
  const [targets, threads, hits, ledger] = await Promise.all([
    resolveMeetings(ai, question, catalog, now, opts.currentCode).catch(() => [] as CatalogEntry[]),
    relatedThreads(ai, scope, question, 12, now),
    searchMemory(ai, scope, question, 6),
    opts.ledger === false ? Promise.resolve(null) : buildLedger(scope.sessionIds, now, { question }),
  ]);
  const evidence = await cachedEvidence(ai, targets, question, version);
  const entries = ledger ? ledgerForQuestion(ledger, question, 120) : [];
  if (!catalog.length && !threads.length && !hits.length && !entries.length) {
    return { answer: '', found: false, sources: [], meetings: [] };
  }
  const label = new Map(catalog.map((c) => [c.sessionId, `meeting #${c.n} ${day(c.startedAt)}`]));
  const out = await citedAnswer(ai, question, threads, hits, entries, {
    meetings: evidence,
    catalog: renderCatalog(catalog.slice(-60), opts.currentCode),
    today: now,
    labelOf: (sid) => label.get(sid) ?? '',
    asker: opts.asker,
  });
  return { ...out, meetings: targets.map((t) => ({ sessionId: t.sessionId, meetingCode: t.meetingCode, title: t.title, date: day(t.startedAt), n: t.n })) };
}
