import 'dotenv/config';
import { z } from 'zod';

const Env = z.object({
  /** Only for AuMeet's own LiveKit rooms (main.ts, being removed); Maaya in Zoom (zoom/main.ts) does not use LiveKit. */
  LIVEKIT_URL: z.string().default(''),
  LIVEKIT_API_KEY: z.string().default(''),
  LIVEKIT_API_SECRET: z.string().default(''),
  /** Zoom bot (zoom/main.ts): the native Zoom program, this bot's id, how often to ask for a meeting, how long to wait to be let in. */
  ZOOM_NATIVE_BIN: z.string().default('/app/zoom-native/zoom-bot'),
  ZOOM_BOT_ID: z.string().regex(/^[\w.-]{1,64}$/).optional(),
  ZOOM_POLL_SECONDS: z.coerce.number().min(1).max(60).default(3),
  ZOOM_JOIN_TIMEOUT_MINUTES: z.coerce.number().min(1).max(120).default(15),
  /** Signs calls to the server's internal API (optional; falls back to LIVEKIT_API_SECRET). Same value as the server. */
  INTERNAL_API_SECRET: z.union([z.literal(''), z.string().min(32)]).optional(),
  /**
   * On SIGTERM (deploy) running meetings may finish for this long before the worker exits. Must be at least your
   * longest meeting; Docker's stop_grace_period (AGENT_STOP_GRACE in docker-compose.yml) must be a bit longer.
   */
  AGENT_DRAIN_MINUTES: z.coerce.number().int().min(1).max(24 * 60).default(180),
  /**
   * Meeting processes kept started and waiting (each holds the voice-activity model, ~200 MB). More = a faster
   * first join under bursts, at that memory cost while idle. The framework needs at least 1.
   */
  AGENT_IDLE_PROCESSES: z.coerce.number().int().min(1).max(8).default(1),
  /** Run the framework's local end-of-turn model (its own ~450 MB process). Off: AuMeet decides turns itself. */
  AGENT_LOCAL_TURN_DETECTOR: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  AGENT_NAME: z.string().default('aumeet'),
  DEEPGRAM_API_KEY: z.string().min(1, 'DEEPGRAM_API_KEY is required'),
  // First Gemini key; more keys: GEMINI_API_KEY_2, GEMINI_API_KEY_3 … or GEMINI_API_KEYS=a,b,c (rotated, see ai/pool.ts).
  GOOGLE_API_KEY: z.string().min(1, 'GOOGLE_API_KEY is required'),
  // Where the AuMeet server is (Jira issues and screen recordings go through its internal API).
  AUMEET_API_URL: z.string().url().default('http://localhost:4000'),
  // Fast models first: a live conversation needs ~1 s answers. Measured Nov 2026:
  // 3.5-flash-lite ~1 s, 3-flash-preview ~1.3 s, 3.5-flash 10–100 s under load.
  GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),
  // Tried in order when the primary is overloaded (503), over quota (429) or too slow.
  GEMINI_FALLBACK_MODELS: z.string().default('gemini-3-flash-preview,gemini-3.1-flash-lite'),
  // Internal "thinking" before answering. 'minimal' keeps replies fast.
  GEMINI_THINKING: z.enum(['minimal', 'low', 'off']).default('minimal'),
  // Deadline per model attempt for spoken/chat replies before trying the next model. Google rejects
  // deadlines under 10 s, so values below that are raised to 10.
  VOICE_LLM_TIMEOUT_SECONDS: z.coerce.number().min(1).max(120).default(12),
  // Live voice (AI settings → voice.engine = 'live'): Gemini Live speaks the reply itself. Measured Dec 2026 from the
  // production host: first audio ~0.5–0.8 s (gemini-3.8-live) vs ~1–4.5 s for text + Cartesia.
  /** A Gemini model that answered "overloaded" is tried last for this long (0 = off). */
  GEMINI_OVERLOAD_COOLDOWN_MS: z.coerce.number().int().min(0).max(3_600_000).default(60_000),
  GEMINI_LIVE_MODEL: z.string().default('gemini-3.8-live'),
  GEMINI_LIVE_VOICE: z.string().default('Aoede'),
  CARTESIA_API_KEY: z.string().min(1, 'CARTESIA_API_KEY is required'),
  CARTESIA_VOICE_ID: z.string().optional(),
  CARTESIA_MODEL: z.string().default('sonic-3.6'),
  MONGODB_URI: z.string().optional(),
  // Must match the server worker so history search compares like with like.
  EMBEDDING_MODEL: z.string().default('gemini-embedding-001'),
  EMBEDDING_DIMS: z.coerce.number().int().positive().default(768),
});

export type Config = z.infer<typeof Env>;

let cached: Config | null = null;

/** Validated lazily so unit tests can import modules without real keys. */
export function config(): Config {
  if (cached) return cached;
  const parsed = Env.superRefine((e, ctx) => {
    if (process.env['NODE_ENV'] === 'production' && !e.INTERNAL_API_SECRET) ctx.addIssue({ code: 'custom', path: ['INTERNAL_API_SECRET'], message: 'required in production (same value as the server)' });
  }).safeParse(process.env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid agent environment:\n${lines.join('\n')}`);
  }
  cached = parsed.data;
  return cached;
}

/**
 * Fallback name of the AI participant (tile and transcript) until the behaviour profile is loaded; after that the
 * profile's name is used (stored data, editable). Deployment setting AGENT_DISPLAY_NAME.
 */
export const AGENT_DISPLAY_NAME = process.env['AGENT_DISPLAY_NAME']?.trim() || 'Maaya';

/** How the AI appears in the room: its name marked as AI, e.g. "Maaya (AI)" (the platform itself is AuMeet). */
export const tileName = (name: string) => (/\(AI\)\s*$/i.test(name.trim()) ? name.trim() : `${name.trim()} (AI)`);
