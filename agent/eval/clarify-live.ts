/**
 * LIVE clarification-quality check of the meeting brain (agent/src/brain.ts) with the real model: representative
 * moments where a good colleague WOULD ask one short question, and moments where they would stay quiet.
 *   npx tsx eval/clarify-live.ts      → eval-results/clarify-live.json
 * Scored: asked when it should (recall), silent when it should (specificity), and whether the question is about the
 * actual gap (relevance: the message names it). Latency and tokens per decision.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import type { Behaviour } from '../src/behaviour.js';
import { geminiBrain, type BrainInput } from '../src/brain.js';
import { config } from '../src/config.js';
import { geminiKeysFromEnv, type UsageEvent } from '../src/ai/pool.js';
import { geminiStructured, parseModels } from '../src/gemini.js';
import { emptyInsights } from '../src/intel/schema.js';
import type { Utterance } from '../src/transcript.js';

const cfg = config();
const usage: UsageEvent[] = [];
const brain = geminiBrain(geminiStructured({ apiKeys: geminiKeysFromEnv(process.env), models: parseModels(cfg.GEMINI_MODEL, cfg.GEMINI_FALLBACK_MODELS), thinking: cfg.GEMINI_THINKING, env: process.env, onUsage: (u) => usage.push(u) }));

// Same shape as the seeded default profile (server/src/config/ai-behaviour.seed.json), moderate talkativeness.
const behaviour: Behaviour = {
  name: 'Maaya', wakeWords: [], talkativeness: 0.5, tone: 'neutral', replyLength: 'brief',
  watchFor: { decisions: true, owners: true, disputes: true, goal: true, time: true, followUps: true, contradictions: true },
  customInstructions: '', learnFromReactions: true,
  limits: { minGapSeconds: 60, maxPerTenMinutes: 3, pauseMs: 1500, warmupSeconds: 20, repeatTopicMinutes: 15, minCheckSeconds: 5 },
  engine: { analysisBatchLines: 4, analysisIdleSeconds: 12, analysisMinIntervalSeconds: 15, contextLines: 30 },
};
const T0 = Date.now() - 20 * 60_000;
const lines = (rows: Array<[string, string]>): Utterance[] => rows.map(([who, text], i) => ({ id: i + 1, speakerId: who, speakerName: who, userId: null, isAgent: false, channel: 'voice', text, language: 'en', at: T0 + i * 15_000 }) as Utterance);

interface Case { name: string; ask: boolean; about?: RegExp; rows: Array<[string, string]>; prep?: string }
const cases: Case[] = [
  { name: 'done but nobody is testing', ask: true, about: /test/i, rows: [['Ravi', 'The payment API implementation is complete.'], ['Hana', 'Great, so we can release it next week.'], ['Ravi', 'Well, testing has not started yet, but the code is done.'], ['Hana', 'Okay. Let us move on to the design topic.']] },
  { name: 'deadline differs from the previous meeting', ask: true, about: /(12|twelfth|deadline|date|update|earlier|previous|last)/i, prep: 'ORGANISATIONAL MEMORY: commitment · Checkout · Payment API: [open] Ravi delivers the payment API – due 2026-12-12 (2026-11-21, "Team weekly")', rows: [['Hana', 'Where are we with the payment API?'], ['Ravi', 'I will deliver it on the 20th of December.'], ['Hana', 'Fine. Next topic: onboarding emails.']] },
  { name: 'dependency without a failure plan, deciding now', ask: true, about: /(unavailable|down|fail|fallback|outage|retry)/i, rows: [['Chen', 'The checkout will call the vendor fraud API on every order before we charge the card.'], ['Hana', 'Sounds good, that is decided then, it goes live on Monday.'], ['Chen', 'Yes, Monday.']] },
  { name: 'work agreed without an owner', ask: true, about: /(who|owner|take|responsib)/i, rows: [['Hana', 'We need to migrate the user table before the launch.'], ['Asha', 'Agreed, it has to happen this week.'], ['Hana', 'Okay, decided. Anything else?']] },
  { name: 'small talk', ask: false, rows: [['Asha', 'How was your weekend?'], ['Ravi', 'Good, I went hiking with my family.'], ['Asha', 'Nice, the weather was great.']] },
  { name: 'brainstorming in progress', ask: false, rows: [['Hana', 'Let us just brainstorm names for the new feature, no decisions today.'], ['Asha', 'Maybe QuickPay?'], ['Ravi', 'Or FlashCheckout, just throwing it out there.']] },
  { name: 'question already answered', ask: false, rows: [['Asha', 'Who is testing the payment API?'], ['Ravi', 'Mia is, starting Thursday, and she reports on Friday.'], ['Asha', 'Perfect, thanks.']] },
  { name: 'someone is still explaining', ask: false, rows: [['Chen', 'Let me explain the architecture. First, the app writes each payment to an outbox table.'], ['Chen', 'Then a worker picks it up and sends it to the vendor, and if that fails, wait, let me get to the retry part in a second,'], ['Chen', 'so the retry logic works like this:']] },
];

const out: Array<{ name: string; expected: boolean; spoke: boolean; message: string; relevant: boolean | null; ms: number }> = [];
const RUNS = Number(process.env['RUNS'] ?? 2);
for (let run = 0; run < RUNS; run++) for (const c of cases) {
  const transcript = lines(c.rows);
  const input: BrainInput = {
    event: 'pause', now: transcript.at(-1)!.at + 3000, joinedAt: T0 - 60_000, behaviour, title: 'Team weekly', facilitator: false,
    present: [...new Set(c.rows.map(([w]) => w))], insights: emptyInsights(), transcript, silenceMs: 3000, remarks: [], learning: [], prep: c.prep ?? '', blocked: [],
  };
  const t = Date.now();
  const d = await brain(input);
  const ms = Date.now() - t;
  const relevant = c.ask && d.speak ? !!c.about?.test(d.message) : null;
  out.push({ name: c.name, expected: c.ask, spoke: d.speak, message: d.speak ? d.message : '', relevant, ms });
  console.log(`${d.speak === c.ask && relevant !== false ? '  ✓' : '  ✗'} ${c.name}: ${d.speak ? `asked "${d.message}"` : 'stayed quiet'} (${ms} ms)`);
}
const should = out.filter((o) => o.expected);
const quiet = out.filter((o) => !o.expected);
const tokensIn = usage.reduce((x, u) => x + u.inputTokens, 0);
const tokensOut = usage.reduce((x, u) => x + u.outputTokens, 0);
const report = {
  at: new Date().toISOString(), kind: 'LIVE model (Gemini), scripted meeting moments', model: cfg.GEMINI_MODEL,
  recall: should.filter((o) => o.spoke).length / should.length,
  specificity: quiet.filter((o) => !o.spoke).length / quiet.length,
  relevance: should.filter((o) => o.relevant).length / Math.max(1, should.filter((o) => o.spoke).length),
  avgMs: Math.round(out.reduce((x, o) => x + o.ms, 0) / out.length),
  calls: usage.length, failures: usage.filter((u) => !u.ok).length, tokensIn, tokensOut, estimatedUsd: Number(((tokensIn * 0.1 + tokensOut * 0.4) / 1e6).toFixed(6)),
  cases: out,
};
console.log(JSON.stringify({ ...report, cases: undefined }, null, 2));
mkdirSync('../eval-results', { recursive: true });
writeFileSync('../eval-results/clarify-live.json', JSON.stringify(report, null, 2));
