import { z } from 'zod';
import seedJson from './seed.json' with { type: 'json' };

/*
 * How Maaya behaves – all data, no behaviour constants in code. One definition for the server (validates edits,
 * fills the stored default), the agent (what a running meeting reads) and the web app (types generated from this file
 * into web/src/app/core/behaviour.generated.ts; `npm run gen:web-types` in server/).
 *
 * Layers, lowest first:
 *   the seed (./seed.json) ← the stored system default (MongoDB `ai_profiles`, _id "default")
 *   ← the host's account layer (users.aiBehaviour) ← the meeting's layer (meetings.aiBehaviour)
 *
 * Changing the shape: raise BEHAVIOUR_SCHEMA_VERSION, add a step to `migrateStored` when stored data must change, add
 * the new key to seed.json, regenerate the web types. Overrides carry no version: a migration step must recognise the
 * old shape itself.
 */

/** The shape of the settings this code understands; stored on the default profile as `schemaVersion`. */
export const BEHAVIOUR_SCHEMA_VERSION = 1;

const Limits = z.object({
  /** Shortest gap between two remarks it makes on its own. */
  minGapSeconds: z.number().int().min(5).max(900),
  maxPerTenMinutes: z.number().int().min(0).max(30),
  /** Silence that counts as a pause. */
  pauseMs: z.number().int().min(400).max(8000),
  /** Quiet period after joining (the greeting is exempt). */
  warmupSeconds: z.number().int().min(0).max(600),
  /** The same issue is not raised again within this time. */
  repeatTopicMinutes: z.number().int().min(1).max(240),
  /** How often the meeting may be re-assessed at most. */
  minCheckSeconds: z.number().int().min(3).max(300),
});

/** Engine tuning (note-taker cadence, context sizes); system-wide only. */
const Engine = z.object({
  analysisBatchLines: z.number().int().min(1).max(50),
  analysisIdleSeconds: z.number().int().min(2).max(120),
  analysisMinIntervalSeconds: z.number().int().min(2).max(300),
  contextLines: z.number().int().min(5).max(200),
});

/** What it may raise on its own. */
const WatchFor = z.object({
  decisions: z.boolean(),
  owners: z.boolean(),
  disputes: z.boolean(),
  goal: z.boolean(),
  time: z.boolean(),
  followUps: z.boolean(),
  contradictions: z.boolean(),
  /** Conflicting commitments, unrealistic deadlines, dependencies, repeated blockers. */
  risks: z.boolean(),
});

/** The on-screen copilot: whether it suggests, how relevant a suggestion must be, and how many at once. */
const Copilot = z.object({
  enabled: z.boolean(),
  /** 0–1: a suggestion needs at least this relevance to be shown. */
  minRelevance: z.number().min(0).max(1),
  maxSuggestions: z.number().int().min(1).max(8),
});

/** Understanding shared screens (only with the sharer's consent): cost and frequency limits. */
const Screen = z.object({
  enabled: z.boolean(),
  minIntervalSeconds: z.number().int().min(3).max(600),
  maxPerTenMinutes: z.number().int().min(1).max(120),
  changeThreshold: z.number().min(0.01).max(0.9),
  maxSide: z.number().int().min(480).max(2048),
});

/** Participants' cameras (only with each person's consent): looks on request; on change only when continuous. */
const Camera = z.object({
  enabled: z.boolean(),
  continuous: z.boolean(),
  minIntervalSeconds: z.number().int().min(5).max(600),
  maxPerTenMinutes: z.number().int().min(1).max(60),
  changeThreshold: z.number().min(0.01).max(0.9),
  maxSide: z.number().int().min(320).max(1920),
});

const Voice = z.object({
  /** A spoken reply slower than this (end of speech → AI voice) counts as slow. */
  slowReplyMs: z.number().int().min(300).max(60_000),
  /** Email the host (once per meeting) when a reply is slow, with where the time went. */
  alertSlow: z.boolean(),
  /** A requested reply that has not started speaking after this long counts as failed (shown in the meeting). */
  replyTimeoutMs: z.number().int().min(3000).max(120_000),
  /** The longest a reply waits for the person to finish their turn. */
  maxTurnWaitMs: z.number().int().min(1000).max(60_000),
  /** Voice activity without any recognised words for this long is noise, not someone still talking. */
  noWordsPauseMs: z.number().int().min(300).max(10_000).optional(),
  /** Words someone must say before the AI stops talking for them (sound alone never interrupts it). */
  interruptMinWords: z.number().int().min(1).max(10).optional(),
  /** Silence that ends an utterance for speech-to-text (a breath must not split a sentence). */
  endpointingMs: z.number().int().min(10).max(2000).optional(),
  /** "Should I answer this?" not decided after this long: a second attempt runs alongside, first answer wins (0 = off). */
  routeHedgeMs: z.number().int().min(0).max(10_000).optional(),
  /** The longest one "should I answer?" model call may take before the next model is tried (a busy model can hang 20 s). */
  routeTimeoutMs: z.number().int().min(1000).max(30_000).optional(),
  /** Alone with the AI and asking a question: answered without the "should I answer?" model call (nobody else it could be for). */
  aloneQuestionsSkipCheck: z.boolean().optional(),
  /** A past-meetings lookup still running after this long: the AI says it is checking, and answers once it is found. */
  slowLookupMs: z.number().int().min(0).max(30_000).optional(),
  /** 'live': Gemini Live speaks the replies (fastest); 'standard': a text model, read out by Cartesia. */
  engine: z.enum(['live', 'standard']).optional(),
  /** Greet when the AI joins, and people who arrive before the conversation has started (never later). */
  greet: z.boolean().optional(),
});

const Days = z.number().int().min(0).max(3650);
/** Organisational memory across meetings (server/src/memory/knowledge.ts). */
const Memory = z.object({
  enabled: z.boolean(),
  /** After this many days without being re-confirmed, knowledge is flagged as possibly outdated (0 = never). */
  reviewAfterDays: z.object({ decision: Days, commitment: Days, update: Days, dependency: Days, issue: Days, explanation: Days.optional() }),
  /** Existing knowledge threads compared with each new meeting (most related first). */
  candidateThreads: z.number().int().min(10).max(500),
  /** Knowledge items given to the live AI as relevant background. */
  liveItems: z.number().int().min(0).max(60),
  /** How often the live AI refreshes that background as the discussion moves (minutes). */
  liveRefreshMinutes: z.number().int().min(1).max(60),
});

/** Agent tasks (server/src/agents/): limits on what one run may do; system-wide only. */
const Tasks = z.object({
  enabled: z.boolean(),
  /** Steps in one run's plan. */
  maxSteps: z.number().int().min(1).max(12),
  /** Tool calls one agent may make for one step. */
  maxToolCallsPerStep: z.number().int().min(1).max(12),
  /** Runs one person may start per day (UTC). */
  maxRunsPerDay: z.number().int().min(0).max(500),
});
export const Behaviour = z.object({
  /**
   * The AI provider tried first for this meeting's decisions, notes and answers: "auto" (the server's usual order) or
   * a provider id configured on the server (GET /api/ai/providers). The others take over when it fails.
   */
  provider: z.string().regex(/^(auto|[a-z][a-z0-9_]{1,29})$/).optional(),
  /** What people call the AI. */
  name: z.string().trim().min(1).max(30),
  /** Other spellings speech-to-text produces for the name (any script). */
  wakeWords: z.array(z.string().trim().min(2).max(40)).max(30),
  /** 0 = only when asked … 1 = speaks up whenever it helps. */
  talkativeness: z.number().min(0).max(1),
  tone: z.enum(['formal', 'neutral', 'casual']),
  replyLength: z.enum(['brief', 'normal', 'detailed']),
  watchFor: WatchFor,
  /** Free text from the host, e.g. "Mostly speak Hindi", "Be very brief", "Never joke". */
  customInstructions: z.string().max(2000),
  /** Use how this team reacted to earlier remarks. */
  learnFromReactions: z.boolean(),
  copilot: Copilot,
  screen: Screen,
  camera: Camera.optional(),
  voice: Voice,
  memory: Memory,
  limits: Limits,
  engine: Engine,
  tasks: Tasks.optional(),
});
export type Behaviour = z.infer<typeof Behaviour>;

/** An override (account or meeting layer): any subset of the settings; engine tuning stays system-wide. */
export const BehaviourOverride = z
  .object({
    provider: Behaviour.shape.provider,
    name: Behaviour.shape.name,
    wakeWords: Behaviour.shape.wakeWords,
    talkativeness: Behaviour.shape.talkativeness,
    tone: Behaviour.shape.tone,
    replyLength: Behaviour.shape.replyLength,
    watchFor: WatchFor.partial(),
    customInstructions: Behaviour.shape.customInstructions,
    learnFromReactions: Behaviour.shape.learnFromReactions,
    copilot: Copilot.partial(),
    screen: Screen.partial(),
    camera: Camera.partial(),
    voice: Voice.partial(),
    memory: Memory.partial().extend({ reviewAfterDays: Memory.shape.reviewAfterDays.partial() }).partial(),
    limits: Limits.partial(),
  })
  .partial()
  .strict();
export type BehaviourOverride = z.infer<typeof BehaviourOverride>;

/** The top-level settings an override may hold (the rest, engine tuning and task limits, is system-wide). */
export const OVERRIDE_KEYS = Object.keys(BehaviourOverride.shape) as Array<keyof BehaviourOverride>;

/** The seed, checked: a seed that does not fit the schema stops the app at start, before it serves anything. */
export const SEED: Behaviour = Behaviour.parse(seedJson);

type Plain = Record<string, unknown>;
const isPlain = (v: unknown): v is Plain => !!v && typeof v === 'object' && !Array.isArray(v);

/** Objects merge key by key; arrays and values replace; undefined and null leave the value below. */
export function mergeLayers(...layers: unknown[]): Plain {
  const out: Plain = {};
  for (const layer of layers) {
    if (!isPlain(layer)) continue;
    for (const [k, v] of Object.entries(layer)) {
      if (v === undefined || v === null) continue;
      out[k] = isPlain(v) && isPlain(out[k]) ? mergeLayers(out[k], v) : v;
    }
  }
  return out;
}

/** Where a value failed to validate: paths and messages only, never the values (they can hold the host's text). */
const issuesOf = (err: z.ZodError): string[] => err.issues.slice(0, 5).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);

/** The stored default profile as settings: without its _id and schemaVersion, migrated to this version's shape. */
export function storedSettings(doc: unknown): { settings: Plain; version: number | null } {
  if (!isPlain(doc)) return { settings: {}, version: null };
  const { _id: _ignored, schemaVersion, ...settings } = doc;
  const version = typeof schemaVersion === 'number' && Number.isInteger(schemaVersion) ? schemaVersion : null;
  return { settings: migrateStored(settings, version ?? 1), version };
}

/**
 * Brings stored settings written by an older version to this version's shape. Version 1 is the first versioned
 * shape (everything stored before versions existed counts as 1): nothing to migrate yet.
 */
export function migrateStored(settings: Plain, _fromVersion: number): Plain {
  return settings;
}

export interface SystemDefault {
  behaviour: Behaviour;
  /** The stored profile was missing or did not fit the schema: the seed is used instead (the server restores it). */
  fromSeed: boolean;
  /** Why the stored profile was not used (paths and messages, no values). */
  issues: string[];
  /** The stored schemaVersion (null: stored before versions existed, or no profile). */
  storedVersion: number | null;
  /** Written by a newer version of AuMeet (a rollback): settings this code does not know are ignored. */
  newerSchema: boolean;
}

/**
 * The system default: the stored profile over the seed, so settings a newer version added are there before the
 * server has filled them into the stored profile. A stored profile that does not fit falls back to the seed.
 */
export function systemDefault(storedDoc: unknown): SystemDefault {
  const { settings, version } = storedSettings(storedDoc);
  const newerSchema = version !== null && version > BEHAVIOUR_SCHEMA_VERSION;
  if (!isPlain(storedDoc)) return { behaviour: SEED, fromSeed: true, issues: ['(root): no stored default profile'], storedVersion: null, newerSchema: false };
  const parsed = Behaviour.safeParse(mergeLayers(SEED, settings));
  if (parsed.success) return { behaviour: parsed.data, fromSeed: false, issues: [], storedVersion: version, newerSchema };
  return { behaviour: SEED, fromSeed: true, issues: issuesOf(parsed.error), storedVersion: version, newerSchema };
}

export interface Resolved {
  behaviour: Behaviour;
  /** Override layers that were left out because they would make the settings invalid (0 = the first override). */
  skipped: Array<{ layer: number; issues: string[] }>;
}

/**
 * The settings in effect: each override layer (account, then meeting) applied over the one below. A layer that would
 * make the result invalid – stored before a range was tightened, say – is left out and reported; the layers below and
 * above it still apply.
 */
export function applyOverrides(base: Behaviour, ...overrides: unknown[]): Resolved {
  let behaviour = base;
  const skipped: Resolved['skipped'] = [];
  overrides.forEach((layer, i) => {
    if (layer === undefined || layer === null) return;
    const next = Behaviour.safeParse(mergeLayers(behaviour, layer));
    if (next.success) behaviour = next.data;
    else skipped.push({ layer: i, issues: issuesOf(next.error) });
  });
  return { behaviour, skipped };
}

/** The whole chain: stored default (over the seed) ← account ← meeting. */
export function resolveBehaviour(storedDefault: unknown, ...overrides: unknown[]): Resolved & { system: SystemDefault } {
  const system = systemDefault(storedDefault);
  return { ...applyOverrides(system.behaviour, ...overrides), system };
}
