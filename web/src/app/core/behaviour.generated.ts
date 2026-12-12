// Generated from shared/behaviour/schema.ts by `npm run gen:web-types` (in server/). Do not edit by hand: the server
// test tests/web-types.test.ts fails when this file is not what the generator writes.

/** The shape of the AI settings this build understands (stored on the system default as schemaVersion). */
export const BEHAVIOUR_SCHEMA_VERSION = 1;

/** How Maaya behaves: the settings in effect (system default ← account ← meeting), as the server resolves them. */
export interface Behaviour {
  /** matches ^(auto|[a-z][a-z0-9_]{1,29})$ */
  provider?: string;
  /** 1–30 characters */
  name: string;
  /** at most 30 */
  wakeWords: string[];
  /** 0–1 */
  talkativeness: number;
  tone: 'formal' | 'neutral' | 'casual';
  replyLength: 'brief' | 'normal' | 'detailed';
  watchFor: {
    decisions: boolean;
    owners: boolean;
    disputes: boolean;
    goal: boolean;
    time: boolean;
    followUps: boolean;
    contradictions: boolean;
    risks: boolean;
  };
  /** 0–2000 characters */
  customInstructions: string;
  learnFromReactions: boolean;
  copilot: {
    enabled: boolean;
    /** 0–1 */
    minRelevance: number;
    /** whole number 1–8 */
    maxSuggestions: number;
  };
  screen: {
    enabled: boolean;
    /** whole number 3–600 */
    minIntervalSeconds: number;
    /** whole number 1–120 */
    maxPerTenMinutes: number;
    /** 0.01–0.9 */
    changeThreshold: number;
    /** whole number 480–2048 */
    maxSide: number;
  };
  camera?: {
    enabled: boolean;
    continuous: boolean;
    /** whole number 5–600 */
    minIntervalSeconds: number;
    /** whole number 1–60 */
    maxPerTenMinutes: number;
    /** 0.01–0.9 */
    changeThreshold: number;
    /** whole number 320–1920 */
    maxSide: number;
  };
  voice: {
    /** whole number 300–60000 */
    slowReplyMs: number;
    alertSlow: boolean;
    /** whole number 3000–120000 */
    replyTimeoutMs: number;
    /** whole number 1000–60000 */
    maxTurnWaitMs: number;
    /** whole number 300–10000 */
    noWordsPauseMs?: number;
    /** whole number 1–10 */
    interruptMinWords?: number;
    /** whole number 10–2000 */
    endpointingMs?: number;
    /** whole number 0–10000 */
    routeHedgeMs?: number;
    /** whole number 1000–30000 */
    routeTimeoutMs?: number;
    aloneQuestionsSkipCheck?: boolean;
    /** whole number 0–30000 */
    slowLookupMs?: number;
    engine?: 'live' | 'standard';
    greet?: boolean;
  };
  memory: {
    enabled: boolean;
    reviewAfterDays: {
      /** whole number 0–3650 */
      decision: number;
      /** whole number 0–3650 */
      commitment: number;
      /** whole number 0–3650 */
      update: number;
      /** whole number 0–3650 */
      dependency: number;
      /** whole number 0–3650 */
      issue: number;
      /** whole number 0–3650 */
      explanation?: number;
    };
    /** whole number 10–500 */
    candidateThreads: number;
    /** whole number 0–60 */
    liveItems: number;
    /** whole number 1–60 */
    liveRefreshMinutes: number;
  };
  limits: {
    /** whole number 5–900 */
    minGapSeconds: number;
    /** whole number 0–30 */
    maxPerTenMinutes: number;
    /** whole number 400–8000 */
    pauseMs: number;
    /** whole number 0–600 */
    warmupSeconds: number;
    /** whole number 1–240 */
    repeatTopicMinutes: number;
    /** whole number 3–300 */
    minCheckSeconds: number;
  };
  engine: {
    /** whole number 1–50 */
    analysisBatchLines: number;
    /** whole number 2–120 */
    analysisIdleSeconds: number;
    /** whole number 2–300 */
    analysisMinIntervalSeconds: number;
    /** whole number 5–200 */
    contextLines: number;
  };
  tasks?: {
    enabled: boolean;
    /** whole number 1–12 */
    maxSteps: number;
    /** whole number 1–12 */
    maxToolCallsPerStep: number;
    /** whole number 0–500 */
    maxRunsPerDay: number;
  };
}

/** An account or meeting layer: any subset of the settings (engine tuning stays system-wide). */
export interface BehaviourOverride {
  /** matches ^(auto|[a-z][a-z0-9_]{1,29})$ */
  provider?: string;
  /** 1–30 characters */
  name?: string;
  /** at most 30 */
  wakeWords?: string[];
  /** 0–1 */
  talkativeness?: number;
  tone?: 'formal' | 'neutral' | 'casual';
  replyLength?: 'brief' | 'normal' | 'detailed';
  watchFor?: {
    decisions?: boolean;
    owners?: boolean;
    disputes?: boolean;
    goal?: boolean;
    time?: boolean;
    followUps?: boolean;
    contradictions?: boolean;
    risks?: boolean;
  };
  /** 0–2000 characters */
  customInstructions?: string;
  learnFromReactions?: boolean;
  copilot?: {
    enabled?: boolean;
    /** 0–1 */
    minRelevance?: number;
    /** whole number 1–8 */
    maxSuggestions?: number;
  };
  screen?: {
    enabled?: boolean;
    /** whole number 3–600 */
    minIntervalSeconds?: number;
    /** whole number 1–120 */
    maxPerTenMinutes?: number;
    /** 0.01–0.9 */
    changeThreshold?: number;
    /** whole number 480–2048 */
    maxSide?: number;
  };
  camera?: {
    enabled?: boolean;
    continuous?: boolean;
    /** whole number 5–600 */
    minIntervalSeconds?: number;
    /** whole number 1–60 */
    maxPerTenMinutes?: number;
    /** 0.01–0.9 */
    changeThreshold?: number;
    /** whole number 320–1920 */
    maxSide?: number;
  };
  voice?: {
    /** whole number 300–60000 */
    slowReplyMs?: number;
    alertSlow?: boolean;
    /** whole number 3000–120000 */
    replyTimeoutMs?: number;
    /** whole number 1000–60000 */
    maxTurnWaitMs?: number;
    /** whole number 300–10000 */
    noWordsPauseMs?: number;
    /** whole number 1–10 */
    interruptMinWords?: number;
    /** whole number 10–2000 */
    endpointingMs?: number;
    /** whole number 0–10000 */
    routeHedgeMs?: number;
    /** whole number 1000–30000 */
    routeTimeoutMs?: number;
    aloneQuestionsSkipCheck?: boolean;
    /** whole number 0–30000 */
    slowLookupMs?: number;
    engine?: 'live' | 'standard';
    greet?: boolean;
  };
  memory?: {
    enabled?: boolean;
    reviewAfterDays?: {
      /** whole number 0–3650 */
      decision?: number;
      /** whole number 0–3650 */
      commitment?: number;
      /** whole number 0–3650 */
      update?: number;
      /** whole number 0–3650 */
      dependency?: number;
      /** whole number 0–3650 */
      issue?: number;
      /** whole number 0–3650 */
      explanation?: number;
    };
    /** whole number 10–500 */
    candidateThreads?: number;
    /** whole number 0–60 */
    liveItems?: number;
    /** whole number 1–60 */
    liveRefreshMinutes?: number;
  };
  limits?: {
    /** whole number 5–900 */
    minGapSeconds?: number;
    /** whole number 0–30 */
    maxPerTenMinutes?: number;
    /** whole number 400–8000 */
    pauseMs?: number;
    /** whole number 0–600 */
    warmupSeconds?: number;
    /** whole number 1–240 */
    repeatTopicMinutes?: number;
    /** whole number 3–300 */
    minCheckSeconds?: number;
  };
}

/** The top-level settings an override may hold. */
export const OVERRIDE_KEYS = ['provider', 'name', 'wakeWords', 'talkativeness', 'tone', 'replyLength', 'watchFor', 'customInstructions', 'learnFromReactions', 'copilot', 'screen', 'camera', 'voice', 'memory', 'limits'] as const;
