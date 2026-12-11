import type { Db } from 'mongodb';
import { resolveBehaviour, type Behaviour } from '../../shared/behaviour/schema.js';

/*
 * How the AI behaves – all data, no behaviour constants in code:
 *   the seed ← system default (MongoDB `ai_profiles`, _id "default", kept up to date by the server)
 *   ← the host's account default (users.aiBehaviour)
 *   ← this meeting's override (meetings.aiBehaviour)
 * The schema and how the layers combine are shared with the server (shared/behaviour/schema.ts), so a meeting runs on
 * exactly the settings the server validated and shows.
 */

export { BEHAVIOUR_SCHEMA_VERSION, Behaviour, mergeLayers } from '../../shared/behaviour/schema.js';

type Plain = Record<string, unknown>;

/** What went wrong while resolving, for the log (paths and messages, never values). */
export interface BehaviourNotes {
  /** The stored default profile did not fit: the seed is used. */
  defaultIssues: string[];
  /** Override layers left out: 'account' or 'meeting', with why. */
  skipped: Array<{ layer: 'account' | 'meeting'; issues: string[] }>;
  /** The stored default profile was written by a newer AuMeet than this agent (settings it does not know are ignored). */
  newerSchema: { stored: number | null } | null;
}

/**
 * The host's monthly AI budget (set in Settings, tracked by the server worker). Over budget with "essential only",
 * the optional extras pause – copilot, screen understanding, organisational-memory background and speaking up
 * unprompted – while notes and answers when asked continue.
 */
export function applyBudget(b: Behaviour | null, host: Record<string, unknown> | null, now = new Date()): { behaviour: Behaviour | null; limited: boolean } {
  const budget = host?.['aiBudget'] as { onExceed?: string } | undefined;
  const state = host?.['aiBudgetState'] as { month?: string; over?: boolean } | undefined;
  const limited = !!b && budget?.onExceed === 'essential_only' && !!state?.over && state.month === now.toISOString().slice(0, 7);
  if (!limited || !b) return { behaviour: b, limited: false };
  return {
    behaviour: {
      ...b,
      talkativeness: 0,
      ...(b.copilot ? { copilot: { ...b.copilot, enabled: false } } : {}),
      ...(b.screen ? { screen: { ...b.screen, enabled: false } } : {}),
      ...(b.camera ? { camera: { ...b.camera, continuous: false } } : {}),
      ...(b.memory ? { memory: { ...b.memory, enabled: false } } : {}),
    },
    limited: true,
  };
}

/** The settings a meeting runs on (resolved as the server does), its host, and whether the budget limits them. */
export async function loadBehaviour(db: Db, meetingCode: string): Promise<{ behaviour: Behaviour | null; hostId: string | null; budgetLimited?: boolean; notes: BehaviourNotes }> {
  const meeting = await db.collection('meetings').findOne({ code: meetingCode }, { projection: { host: 1, aiBehaviour: 1 } });
  const hostId = meeting?.['host'] ? String(meeting['host']) : null;
  const [profile, host] = await Promise.all([
    db.collection<{ _id: string }>('ai_profiles').findOne({ _id: 'default' }),
    meeting?.['host'] ? db.collection('users').findOne({ _id: meeting['host'] }, { projection: { aiBehaviour: 1, aiBudget: 1, aiBudgetState: 1 } }) : null,
  ]);
  const resolved = resolveBehaviour(profile, host?.['aiBehaviour'], meeting?.['aiBehaviour']);
  const { behaviour, limited } = applyBudget(resolved.behaviour, host as Plain | null);
  const notes: BehaviourNotes = {
    defaultIssues: resolved.system.fromSeed ? resolved.system.issues : [],
    skipped: resolved.skipped.map((s) => ({ layer: s.layer === 0 ? 'account' : 'meeting', issues: s.issues })),
    newerSchema: resolved.system.newerSchema ? { stored: resolved.system.storedVersion } : null,
  };
  return { behaviour, hostId, budgetLimited: limited, notes };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isLatin = (s: string) => /^[\p{Script=Latin}\d\s'-]+$/u.test(s);

/** Fast path so replies to "<name>, …" stay instant; the wake words are data, not code. */
export function wakeMatcher(b: Pick<Behaviour, 'name' | 'wakeWords'>): (text: string) => boolean {
  const words = [b.name, ...b.wakeWords].map((w) => w.trim()).filter(Boolean);
  const latin = words.filter(isLatin);
  const other = words.filter((w) => !isLatin(w)).map((w) => w.toLowerCase());
  // Latin names: whole words, spaces/hyphens optional ("Au Meet", "au-meet").
  const re = latin.length
    ? new RegExp(`\\b(?:${latin.map((w) => escapeRe(w).replace(/\s+|-/g, '[\\s-]?')).join('|')})\\b`, 'i')
    : null;
  return (text) => (re?.test(text) ?? false) || other.some((w) => text.toLowerCase().includes(w));
}

/** What a talkativeness level means in practice – the model follows words far better than a bare number. */
export function talkativenessMeaning(t: number): string {
  if (t <= 0) return 'never speak up on your own; only answer when asked.';
  if (t < 0.3) return 'speak up only when something serious would otherwise go wrong (e.g. a key decision is about to be left unconfirmed at the end); stay silent about minor points like small tasks or tangents.';
  if (t < 0.6) return 'speak up when it clearly helps the meeting reach its goal; let minor things go.';
  if (t < 0.85) return 'speak up readily whenever something useful is being missed.';
  return 'be an active participant: raise anything useful, including smaller points.';
}

/** Plain-language description of the settings, for the model's instructions. */
export function describeBehaviour(b: Behaviour): string {
  const watching = Object.entries(b.watchFor)
    .filter(([, on]) => on)
    .map(([k]) => k);
  return [
    `Your name is ${b.name}.`,
    `Talkativeness ${b.talkativeness.toFixed(2)} on a 0–1 scale: ${talkativenessMeaning(b.talkativeness)}`,
    `Tone: ${b.tone}. Reply length: ${b.replyLength}.`,
    watching.length ? `You may raise on your own: ${watching.join(', ')}.` : 'Do not raise anything on your own.',
    b.customInstructions.trim() ? `Host's instructions: ${b.customInstructions.trim()}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}
