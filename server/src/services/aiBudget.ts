import { z } from 'zod';
import seed from '../config/ai-pricing.seed.json' with { type: 'json' };
import { col } from '../db/stores.js';
import { UserModel } from '../models/User.js';
import { logger } from '../logger.js';
import { emailHtml, escapeHtml, sendMail } from './mailer.js';
import { env } from '../config/env.js';

/*
 * Monthly AI budgets per account. Usage (tokens per day × task × model × host, from the agent and the server) is
 * priced with a stored table (ai_pricing, seeded from config/ai-pricing.seed.json), compared with the budget the
 * host set, and the host is emailed once per threshold per month. With "essential only", going over pauses the
 * optional extras in their meetings (agent/src/behaviour.ts applyBudget).
 */

export const Pricing = z.object({
  currency: z.string(),
  models: z.record(z.string(), z.object({ input: z.number().min(0), output: z.number().min(0) })),
  fallback: z.object({ input: z.number().min(0), output: z.number().min(0) }),
  /**
   * Key slots on a FREE tier, per provider ({ gemini: [2, 3] } = GEMINI_API_KEY_2 and _3): their calls cost
   * nothing. Also from the environment: AI_FREE_KEY_SLOTS="gemini:2,3;openai:1" (merged).
   */
  freeKeySlots: z.record(z.string(), z.array(z.number().int().min(1))).optional(),
});

/** Free key slots from the stored table and AI_FREE_KEY_SLOTS. */
export function freeSlots(p: Pricing, envValue = process.env['AI_FREE_KEY_SLOTS']): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  for (const [prov, ids] of Object.entries(p.freeKeySlots ?? {})) out.set(prov.toLowerCase(), new Set(ids));
  for (const part of (envValue ?? '').split(';').map((x) => x.trim()).filter(Boolean)) {
    const [prov, list] = part.split(':');
    if (!prov || !list) continue;
    const set = out.get(prov.trim().toLowerCase()) ?? new Set<number>();
    for (const n of list.split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0)) set.add(n);
    out.set(prov.trim().toLowerCase(), set);
  }
  return out;
}
export type Pricing = z.infer<typeof Pricing>;

export const Budget = z.object({
  /** null = no budget. */
  monthlyUsd: z.number().min(0).max(1_000_000).nullable(),
  /** Fractions of the budget that send an email, e.g. [0.8, 1]. */
  alertAt: z.array(z.number().min(0.05).max(5)).max(5),
  onExceed: z.enum(['alert', 'essential_only']),
});
export type Budget = z.infer<typeof Budget>;
export const DEFAULT_BUDGET: Budget = { monthlyUsd: null, alertAt: [0.8, 1], onExceed: 'alert' };

const pricingCol = () => col<{ _id: string } & Record<string, unknown>>('ai_pricing');

export async function pricing(): Promise<Pricing> {
  const doc = await pricingCol().findOne({ _id: 'default' });
  const parsed = Pricing.safeParse(doc);
  if (parsed.success) return parsed.data;
  const valid = Pricing.parse(seed);
  await pricingCol().updateOne({ _id: 'default' }, { $set: valid }, { upsert: true });
  return valid;
}

/** Price for a model; versioned names ("gemini-2.5-flash-lite-preview-…") match their family. */
export function priceOf(p: Pricing, model: string): { input: number; output: number } {
  if (p.models[model]) return p.models[model];
  const family = Object.keys(p.models).filter((m) => model.startsWith(m)).sort((a, b) => b.length - a.length)[0];
  return family ? p.models[family]! : p.fallback;
}

export interface Spend {
  month: string;
  /** Estimated bill: list prices, with calls on free-tier key slots at $0. */
  usd: number;
  /** The same usage at list prices (what it would cost on paid keys). */
  listUsd: number;
  /** Calls that ran on free-tier key slots. */
  freeCalls: number;
  inputTokens: number;
  outputTokens: number;
  calls: number;
  byTask: Array<{ task: string; usd: number; calls: number; avgMs: number | null }>;
  byModel: Array<{ model: string; usd: number; calls: number; avgMs: number | null; failures: number }>;
  byDay: Array<{ day: string; usd: number }>;
}

const r4 = (x: number) => Math.round(x * 10_000) / 10_000;

export async function spendFor(hostId: string, month: string, p?: Pricing): Promise<Spend> {
  const prices = p ?? (await pricing());
  const rows = (await col('ai_usage')
    .find({ hostId, day: { $gte: `${month}-01`, $lte: `${month}-31` } })
    .project({ day: 1, task: 1, model: 1, calls: 1, failures: 1, inputTokens: 1, outputTokens: 1, ms: 1, keyId: 1, provider: 1 })
    .toArray()) as Array<{ day: string; task: string; model: string; calls?: number; failures?: number; inputTokens?: number; outputTokens?: number; ms?: number; keyId?: number; provider?: string }>;
  const free = freeSlots(prices);
  let listUsd = 0;
  let freeCalls = 0;
  const task = new Map<string, { usd: number; calls: number; ms: number }>();
  const model = new Map<string, { usd: number; calls: number; ms: number; failures: number }>();
  const day = new Map<string, number>();
  let usd = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let calls = 0;
  for (const row of rows) {
    const pr = priceOf(prices, row.model);
    const list = ((row.inputTokens ?? 0) * pr.input + (row.outputTokens ?? 0) * pr.output) / 1_000_000;
    const isFree = row.keyId !== undefined && !!free.get((row.provider ?? 'gemini').toLowerCase())?.has(row.keyId);
    const cost = isFree ? 0 : list;
    listUsd += list;
    if (isFree) freeCalls += row.calls ?? 0;
    usd += cost;
    inputTokens += row.inputTokens ?? 0;
    outputTokens += row.outputTokens ?? 0;
    calls += row.calls ?? 0;
    const t = task.get(row.task) ?? { usd: 0, calls: 0, ms: 0 };
    t.usd += cost;
    t.calls += row.calls ?? 0;
    t.ms += row.ms ?? 0;
    task.set(row.task, t);
    const m = model.get(row.model) ?? { usd: 0, calls: 0, ms: 0, failures: 0 };
    m.usd += cost;
    m.calls += row.calls ?? 0;
    m.ms += row.ms ?? 0;
    m.failures += row.failures ?? 0;
    model.set(row.model, m);
    day.set(row.day, (day.get(row.day) ?? 0) + cost);
  }
  return {
    month, usd: r4(usd), listUsd: r4(listUsd), freeCalls, inputTokens, outputTokens, calls,
    byTask: [...task.entries()].map(([k, v]) => ({ task: k, usd: r4(v.usd), calls: v.calls, avgMs: v.calls ? Math.round(v.ms / v.calls) : null })).sort((a, b) => b.usd - a.usd),
    byModel: [...model.entries()].map(([k, v]) => ({ model: k, usd: r4(v.usd), calls: v.calls, avgMs: v.calls ? Math.round(v.ms / v.calls) : null, failures: v.failures })).sort((a, b) => b.usd - a.usd),
    byDay: [...day.entries()].map(([k, v]) => ({ day: k, usd: r4(v) })).sort((a, b) => a.day.localeCompare(b.day)),
  };
}

export const budgetOf = (u: { aiBudget?: unknown } | null): Budget => {
  const parsed = Budget.safeParse(u?.aiBudget);
  return parsed.success ? parsed.data : DEFAULT_BUDGET;
};

interface BudgetState {
  month: string;
  notified: number[];
  over: boolean;
  usd: number;
  checkedAt: Date;
}

/**
 * Check every budgeted account (worker, hourly): email once per threshold per month and record whether the
 * account is over (read by the agent at meeting start). Returns how many emails went out.
 */
export async function checkBudgets(now = new Date()): Promise<{ checked: number; emailed: number; over: number }> {
  const month = now.toISOString().slice(0, 7);
  const prices = await pricing();
  const users = await UserModel.find({ 'aiBudget.monthlyUsd': { $gt: 0 } }).select({ email: 1, name: 1, aiBudget: 1, aiBudgetState: 1 }).lean();
  let emailed = 0;
  let over = 0;
  for (const u of users) {
    const budget = budgetOf(u);
    if (!budget.monthlyUsd) continue;
    const spend = await spendFor(String(u._id), month, prices);
    const prev = (u as { aiBudgetState?: BudgetState }).aiBudgetState;
    const notified = prev?.month === month ? [...prev.notified] : [];
    const ratio = spend.usd / budget.monthlyUsd;
    const crossed = [...budget.alertAt].sort((a, b) => a - b).filter((t) => ratio >= t && !notified.includes(t));
    const isOver = spend.usd >= budget.monthlyUsd;
    if (isOver) over++;
    if (crossed.length && u.email) {
      const top = crossed.at(-1)!;
      const limited = isOver && budget.onExceed === 'essential_only';
      const ok = await sendMail({
        to: u.email,
        subject: `AuMeet: ${Math.round(top * 100)}% of your AI budget used this month`,
        text: `You have used about $${spend.usd.toFixed(2)} of your $${budget.monthlyUsd.toFixed(2)} monthly AI budget (${month}).${limited ? ' Optional AI features (copilot, screen understanding, background memory, speaking up unprompted) are paused until next month or until you raise the budget.' : ''}`,
        html: emailHtml(
          `${Math.round(top * 100)}% of your AI budget used`,
          `<p>You have used about <b>$${spend.usd.toFixed(2)}</b> of your <b>$${budget.monthlyUsd.toFixed(2)}</b> monthly AI budget (${escapeHtml(month)}).</p>${limited ? '<p>Optional AI features (copilot, screen understanding, background memory, speaking up unprompted) are paused until next month or until you raise the budget. Notes and answers when asked continue.</p>' : ''}`,
          { label: 'Review AI usage', url: `${env.WEB_URL}/account#ai` },
        ),
      }).catch((err) => {
        logger.warn({ err }, 'budget email failed');
        return false;
      });
      if (ok) {
        emailed++;
        notified.push(...crossed);
      }
    }
    await UserModel.updateOne({ _id: u._id }, { $set: { aiBudgetState: { month, notified, over: isOver, usd: spend.usd, checkedAt: now } satisfies BudgetState } });
  }
  return { checked: users.length, emailed, over };
}
