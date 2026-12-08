import { z } from 'zod';
import { col } from '../db/stores.js';
import seed from '../config/ai-behaviour.seed.json' with { type: 'json' };
import { logger } from '../logger.js';
import { availableProviders } from '../ai/gemini.js';
import { badRequest } from '../utils/httpError.js';
import { MeetingModel } from '../models/Meeting.js';
import { UserModel } from '../models/User.js';

/*
 * The AI's behaviour is data: a system default in MongoDB (`ai_profiles`, _id "default"), the host's
 * account default (users.aiBehaviour) and a per-meeting override (meetings.aiBehaviour). The agent
 * layers them the same way (agent/src/behaviour.ts). The seed file only fills an empty database.
 */

const Limits = z.object({
  minGapSeconds: z.number().int().min(5).max(900),
  maxPerTenMinutes: z.number().int().min(0).max(30),
  pauseMs: z.number().int().min(400).max(8000),
  warmupSeconds: z.number().int().min(0).max(600),
  repeatTopicMinutes: z.number().int().min(1).max(240),
  minCheckSeconds: z.number().int().min(3).max(300),
});
const Engine = z.object({
  analysisBatchLines: z.number().int().min(1).max(50),
  analysisIdleSeconds: z.number().int().min(2).max(120),
  analysisMinIntervalSeconds: z.number().int().min(2).max(300),
  contextLines: z.number().int().min(5).max(200),
});
const WatchFor = z.object({
  decisions: z.boolean(),
  owners: z.boolean(),
  disputes: z.boolean(),
  goal: z.boolean(),
  time: z.boolean(),
  followUps: z.boolean(),
  contradictions: z.boolean(),
  risks: z.boolean(),
});

const Copilot = z.object({
  enabled: z.boolean(),
  /** 0–1: a suggestion needs at least this relevance to be shown. */
  minRelevance: z.number().min(0).max(1),
  maxSuggestions: z.number().int().min(1).max(8),
});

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

export const Behaviour = z.object({
  /**
   * The AI provider tried first for this meeting's decisions, notes and answers: "auto" (the server's usual order) or
   * a provider id configured on the server (GET /api/ai/providers). The others take over when it fails.
   */
  provider: z.string().regex(/^(auto|[a-z][a-z0-9_]{1,29})$/).optional(),
  name: z.string().trim().min(1).max(30),
  wakeWords: z.array(z.string().trim().min(2).max(40)).max(30),
  talkativeness: z.number().min(0).max(1),
  tone: z.enum(['formal', 'neutral', 'casual']),
  replyLength: z.enum(['brief', 'normal', 'detailed']),
  watchFor: WatchFor,
  customInstructions: z.string().max(2000),
  learnFromReactions: z.boolean(),
  copilot: Copilot,
  screen: Screen,
  camera: Camera.optional(),
  voice: Voice,
  memory: Memory,
  limits: Limits,
  engine: Engine,
});
export type Behaviour = z.infer<typeof Behaviour>;

/** An override: any subset of the settings (engine tuning stays system-wide). */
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

type Plain = Record<string, unknown>;
const isPlain = (v: unknown): v is Plain => !!v && typeof v === 'object' && !Array.isArray(v);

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

const profiles = () => col<{ _id: string } & Plain>('ai_profiles');

/**
 * Fill an empty database with the seed profile. An existing profile is never overwritten; settings added
 * in a newer version (missing from the stored profile) are filled in from the seed.
 */
export async function ensureDefaultProfile(): Promise<void> {
  const valid = Behaviour.parse(seed);
  const res = await profiles().updateOne({ _id: 'default' }, { $setOnInsert: valid }, { upsert: true });
  if (res.upsertedCount) {
    logger.info('AI behaviour: default profile created from the seed');
    return;
  }
  const doc = await profiles().findOne({ _id: 'default' });
  const { _id: _ignored, ...stored } = (doc ?? {}) as Plain;
  // Stored values win; only settings the stored profile does not have yet are taken from the seed (also optional
  // ones, so they show up in the settings and can be changed).
  const merged = mergeLayers(valid, stored);
  if (JSON.stringify(merged) === JSON.stringify(stored) && Behaviour.safeParse(stored).success) return;
  const filled = Behaviour.safeParse(merged);
  if (filled.success && JSON.stringify(filled.data) !== JSON.stringify(stored)) {
    await profiles().replaceOne({ _id: 'default' }, filled.data);
    logger.info('AI behaviour: new settings added to the stored default profile');
  }
}

export async function defaultBehaviour(): Promise<Behaviour> {
  const doc = await profiles().findOne({ _id: 'default' });
  const { _id: _ignored, ...rest } = (doc ?? {}) as Plain;
  const parsed = Behaviour.safeParse(rest);
  if (parsed.success) return parsed.data;
  // Missing or damaged in the database: restore from the seed rather than run without a profile.
  await ensureDefaultProfile();
  return Behaviour.parse(seed);
}

export function resolve(base: Behaviour, ...overrides: unknown[]): Behaviour {
  const merged = Behaviour.safeParse(mergeLayers(base, ...overrides));
  return merged.success ? merged.data : base;
}

/**
 * A newly chosen AI provider must be "auto" or one this server has a key for. Called only when the choice changes, so a
 * stored choice whose key was later removed (meetings then run on Automatic) never blocks other edits.
 */
export function assertProviderChoice(b: { provider?: string } | null | undefined): void {
  const id = b?.provider;
  if (!id || id === 'auto') return;
  if (!availableProviders().some((p) => p.id === id)) throw badRequest('That AI provider is not available on this server');
}

/** The AI provider a meeting runs on (system default ← host ← meeting); null for Automatic or an unknown meeting. */
export async function meetingProvider(code: string): Promise<string | null> {
  const meeting = await MeetingModel.findOne({ code }).select({ host: 1, aiBehaviour: 1 }).lean();
  if (!meeting) return null;
  const host = await UserModel.findById(meeting.host).select({ aiBehaviour: 1 }).lean();
  const provider = mergeLayers(await defaultBehaviour(), (host as { aiBehaviour?: unknown } | null)?.aiBehaviour, (meeting as { aiBehaviour?: unknown }).aiBehaviour)['provider'];
  return typeof provider === 'string' && provider !== 'auto' ? provider : null;
}
