// Builds eval-results/SUMMARY.md from the JSON files the evaluation scripts write. Run: node eval/summary.mjs
// Every section says what KIND of evidence it is: LIVE (real APIs / real infrastructure), MOCKED (automated tests
// with fakes), or BLOCKED (needs credentials or people that were not available). Nothing is filled in by hand.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const dir = new URL('../eval-results/', import.meta.url);
const read = (f) => (existsSync(new URL(f, dir)) ? JSON.parse(readFileSync(new URL(f, dir), 'utf8')) : null);
const pct = (x) => (x === null || x === undefined ? '–' : `${Math.round(x * 100)}%`);
const out = ['# AuMeet evaluation results', '', `Generated ${new Date().toISOString()} from \`eval-results/*.json\`.`, ''];

const p = read('providers-live.json');
out.push('## AI providers (LIVE)');
if (p) {
  out.push('', `Run ${p.at}, model ${p.model}.`, '', '| Check | Status | ms |', '|---|---|---|');
  for (const r of p.rows) out.push(`| ${r.name} | ${r.status} | ${r.ms ?? ''} |`);
  out.push('', '| Provider | Model | Calls | Failures | Tokens in/out | Avg ms | Est. USD |', '|---|---|---|---|---|---|---|');
  for (const u of p.usage) out.push(`| ${u.provider} | ${u.model} | ${u.calls} | ${u.failures} | ${u.inputTokens}/${u.outputTokens} | ${u.avgMs} | ${u.usd} |`);
} else out.push('', 'Not run (server: `npx tsx eval/providers-live.ts`).');

const h = read('history.json');
out.push('', '## Historical meeting retrieval + cache (LIVE model, synthetic meetings)');
if (h) {
  out.push('', `Accuracy ${pct(h.accuracy)} · grounding ${pct(h.grounding)} · avg ${h.latency.avgMs} ms (max ${h.latency.maxMs}) · est. $${h.estimatedUsd} for the whole run.`);
  out.push(`Cache: ${h.cache.repeatedHits}/${h.cache.repeated} repeated questions from cache, avg ${h.cache.avgRepeatMs} ms; correction invalidated the cached answer: ${h.cache.correctionInvalidated}. Hit rate over the run ${pct(h.cache.stats.hitRate)}, stale entries discarded ${h.cache.stats.stale}.`);
  out.push('', '| Question | Pass | ms |', '|---|---|---|');
  for (const r of h.results) out.push(`| ${r.q} | ${r.pass ? 'yes' : 'NO'} | ${r.ms} |`);
} else out.push('', 'Not run (server: `npx tsx eval/history-check.ts`).');

const c = read('clarify-live.json');
out.push('', '## Clarification questions (LIVE model, scripted moments)');
if (c) {
  out.push('', `Asked when it should: ${pct(c.recall)} · silent when it should: ${pct(c.specificity)} · question about the actual gap: ${pct(c.relevance)} · avg ${c.avgMs} ms · ${c.calls} calls (${c.failures} failed, retried) · est. $${c.estimatedUsd}.`, '', '| Moment | Expected | Result |', '|---|---|---|');
  for (const r of c.cases) out.push(`| ${r.name} | ${r.expected ? 'ask' : 'quiet'} | ${r.spoke ? `asked: ${r.message.replace(/\|/g, '/')}` : 'quiet'}${r.relevant === false ? ' (off-target)' : ''} |`);
} else out.push('', 'Not run (agent: `npx tsx eval/clarify-live.ts`).');

const v = read('video-livekit.json');
out.push('', '## Camera / visual understanding over real video (LIVE: LiveKit Cloud + vision model)');
if (v) {
  out.push('', `${v.framesSent} frames sent, ${v.framesReceived} received through LiveKit; ${v.changeLooks} change-looks (${v.lookScenes.join(' → ')}), ${v.lookMs.join(' / ')} ms each; on-request look ${v.requestMs} ms. ${v.visionCalls} vision calls, ${v.tokensIn}/${v.tokensOut} tokens, est. $${v.estimatedUsd} ($${v.usdPerLook} per look).`, '');
  for (const [k, ok] of Object.entries(v.checks)) out.push(`- ${ok ? 'PASS' : 'FAIL'} ${k}`);
} else out.push('', 'Not run (agent: `npx tsx eval/video-livekit.ts`).');

const m = read('meeting-live.json');
out.push('', '## Meeting audio pipeline (LIVE: LiveKit Cloud + Cartesia + Deepgram + Silero; synthetic voices)');
if (m) {
  out.push('', `Avg WER ${pct(m.avgWer)} · lines lost ${m.linesLost} · speaker attribution errors ${m.speakerAttributionErrors} · STT cut mid-sentence → ${m.recovery.restarted ? 'reconnected' : 'NOT reconnected'}, interrupted line WER ${pct(m.recovery.cutLineWer)}.`, '', '| Speaker | WER | Final after speech (ms) | Cut |', '|---|---|---|---|');
  for (const l of m.lines) out.push(`| ${l.who} | ${pct(l.wer)} | ${l.finalAfterSpeechMs ?? '–'} | ${l.cut ? 'yes' : ''} |`);
} else out.push('', 'Not run (agent: `npx tsx eval/meeting-live.ts`).');

const sd = read('shared-device-live.json');
const sdBefore = read('shared-device-live-diarization.json');
out.push('', '## Shared device: telling voices apart (LIVE: one LiveKit track, three voices, Deepgram + speaker embeddings)');
if (sd) {
  out.push('', `With speaker embeddings: ${pct(sd.accuracy)} of turns attributed correctly, voices distinct: ${sd.voicesDistinct}.${sdBefore ? ` Deepgram diarization alone: ${pct(sdBefore.accuracy)} (voices distinct: ${sdBefore.voicesDistinct}).` : ''}`, '', '| Voice | Label(s) | Correct |', '|---|---|---|');
  for (const t of sd.turns) out.push(`| ${t.voice} | ${t.labels.join(' / ')} | ${t.correct ? 'yes' : 'NO'} |`);
} else out.push('', 'Not run (agent: `npx tsx eval/shared-device-live.ts`).');

const cr = read('cache-redis-live.json');
out.push('', '## Shared memory cache over Redis (LIVE)');
if (cr) {
  out.push('');
  for (const r of cr.rows) out.push(`- ${r.status} ${r.check}${r.detail ? ` – ${JSON.stringify(r.detail)}` : ''}`);
} else out.push('', 'Not run (server: `npx tsx eval/cache-redis-live.ts`).');

const rl = read('room-live.json');
out.push('', '## Room privacy and Jira approval against real LiveKit presence (LIVE: LiveKit Cloud; in-memory MongoDB; Jira not called)');
if (rl) {
  out.push('', `${rl.passed}/${rl.total} checks passed (${rl.at}). The agent reported only the host each time; everything else came from LiveKit.`, '', '| Step | Result | Pass |', '|---|---|---|');
  for (const r of rl.rows) out.push(`| ${r.step} | ${JSON.stringify(r.got).replace(/\|/g, '/')} | ${r.pass ? 'yes' : 'NO'} |`);
} else out.push('', 'Not run (agent: `npx tsx eval/room-live.ts`).');

const j = read('jira-live.json');
out.push('', '## Live Jira');
if (j) {
  out.push('', '| Step | Status | Detail |', '|---|---|---|');
  for (const r of j.rows) out.push(`| ${r.step} | ${r.status} | ${typeof r.detail === 'string' ? r.detail : ''} |`);
} else out.push('', 'Not run (server: `npx tsx eval/jira-live.ts`).');

out.push('', '## BLOCKED (not runnable here)', '',
  '- OpenAI as a second provider: needs `OPENAI_API_KEY` + `OPENAI_MODELS` (the same client was verified live against Google\'s OpenAI-compatible endpoint).',
  '- Live Jira: needs `JIRA_TEST_SITE`, `JIRA_TEST_EMAIL`, `JIRA_TEST_TOKEN`, `JIRA_TEST_PROJECT` (+ optional assignee / version / sprint).',
  '- A meeting with real people and microphones (accents, overlapping speech, a real conference room): needs participants; the live audio runs above use synthetic voices through the real pipeline.',
  '', 'MOCKED automated tests: `npm test` in server/ and agent/ (vitest) – they verify logic and protocols, not live services.');
writeFileSync(new URL('SUMMARY.md', dir), out.join('\n') + '\n');
console.log(out.join('\n'));
