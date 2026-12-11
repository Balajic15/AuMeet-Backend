import 'dotenv/config';
import { z } from 'zod';
import { GEMINI_DEFAULTS } from '../../../shared/ai/config.js';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  // Reverse proxies in front of the API (nginx = 1; Caddy + nginx = 2). Needed for real client IPs.
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(1),
  CORS_ORIGINS: z.string().default('http://localhost:4200'),
  MONGODB_URI: z.string().min(1, 'MONGODB_URI is required'),
  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
  JWT_EXPIRES_IN: z.string().default('7d'),
  LIVEKIT_URL: z.string().min(1, 'LIVEKIT_URL is required'),
  LIVEKIT_API_KEY: z.string().min(1, 'LIVEKIT_API_KEY is required'),
  LIVEKIT_API_SECRET: z.string().min(1, 'LIVEKIT_API_SECRET is required'),
  /** Signs the agent's calls to /api/internal (optional; falls back to LIVEKIT_API_SECRET). Same value in agent/.env. */
  INTERNAL_API_SECRET: z.union([z.literal(''), z.string().min(32)]).optional(),
  /** Rotation: the secret before INTERNAL_API_SECRET, still accepted while agents that use it drain. */
  INTERNAL_API_SECRET_PREVIOUS: z.union([z.literal(''), z.string().min(32)]).optional(),
  /** Migration only: also accept agents that sign with the LiveKit secret (agents from before INTERNAL_API_SECRET). */
  INTERNAL_API_ACCEPT_LIVEKIT_SECRET: z.enum(['true', 'false']).default('false'),
  // Background jobs (meeting recaps + memory indexing). Required by `npm run worker`.
  REDIS_URL: z.string().optional(),
  // How often the worker looks for finished meetings to recap (fewer Redis commands = cheaper).
  MEMORY_SWEEP_SECONDS: z.coerce.number().int().min(30).default(300),
  // Follow-through agent: how often due reminders and overdue tasks are checked.
  FOLLOW_THROUGH_SWEEP_SECONDS: z.coerce.number().int().min(60).default(900),
  // Execution memory (memory/execution.ts): Jira items whose status is read per sweep (0 = off), and how often one item is re-read.
  ISSUE_STATUS_SYNC_LIMIT: z.coerce.number().int().min(0).default(20),
  ISSUE_STATUS_RECHECK_HOURS: z.coerce.number().min(0.25).default(6),
  // How often corrections to the AI notes are turned into lessons for the note-taker.
  LEARN_SWEEP_SECONDS: z.coerce.number().int().min(300).default(3600),
  // Gemini – used by the worker (recaps, embeddings) and by "Ask your meetings".
  GOOGLE_API_KEY: z.string().optional(),
  // Fast models first (recaps, "Ask your meetings"); fallbacks when overloaded, over quota or slow. Defaults shared
  // with the agent (shared/ai/config.ts).
  GEMINI_MODEL: z.string().default(GEMINI_DEFAULTS.model),
  GEMINI_FALLBACK_MODELS: z.string().default(GEMINI_DEFAULTS.fallbackModels),
  GEMINI_THINKING: z.enum(['minimal', 'low', 'off']).default(GEMINI_DEFAULTS.thinking),
  EMBEDDING_MODEL: z.string().default('gemini-embedding-001'),
  EMBEDDING_DIMS: z.coerce.number().int().positive().default(768),
  // Block creating meetings / sending invites until the email address is verified.
  REQUIRE_EMAIL_VERIFICATION: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // Email (password reset, invitations), e.g. smtps://user:pass@smtp.resend.com:465
  SMTP_URL: z.string().optional(),
  MAIL_FROM: z.string().default('AuMeet <no-reply@aumeet.local>'),
  // Delete transcripts, notes and memory older than this many days (0 = keep forever).
  DATA_RETENTION_DAYS: z.coerce.number().int().min(0).default(0),
  // Audit events are kept this long (TTL index on audit_events).
  AUDIT_RETENTION_DAYS: z.coerce.number().int().min(30).default(365),
  // Atlas Vector Search index names (optional; definitions: npm run memory:search-indexes). Without them, meaning is
  // scored in the app over the newest MEMORY_FALLBACK_WINDOW rows in scope plus the keyword matches.
  MEMORY_VECTOR_INDEX: z.string().optional(),
  KNOWLEDGE_VECTOR_INDEX: z.string().optional(),
  // Keyword matches taken from the text index per search, and the fallback window (rows whose embeddings are scored).
  MEMORY_KEYWORD_LIMIT: z.coerce.number().int().min(1).max(500).default(50),
  MEMORY_FALLBACK_WINDOW: z.coerce.number().int().min(0).max(5000).default(1000),
  // Longest a database word search may take before words are matched in the app over the recent rows instead.
  MEMORY_KEYWORD_TIMEOUT_MS: z.coerce.number().int().min(10).max(10_000).default(300),
  // Recording (LiveKit Egress → S3-compatible storage: AWS S3, Cloudflare R2, MinIO…). Off unless set.
  RECORDING_S3_BUCKET: z.string().optional(),
  RECORDING_S3_REGION: z.string().default('us-east-1'),
  RECORDING_S3_ACCESS_KEY: z.string().optional(),
  RECORDING_S3_SECRET: z.string().optional(),
  RECORDING_S3_ENDPOINT: z.string().optional(),
  RECORDING_S3_FORCE_PATH_STYLE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // ---------- operations ----------
  // Nightly backups of every database (all stores) to S3: BACKUP_S3_BUCKET, else the recording bucket.
  BACKUP_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  BACKUP_S3_BUCKET: z.string().optional(),
  BACKUP_S3_PREFIX: z.string().default('backups/'),
  BACKUP_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(14),
  // Cron (UTC) for the nightly backup. A run missed while the worker was off runs late, when it starts.
  BACKUP_CRON: z.string().default('30 2 * * *'),
  // Background jobs the worker runs at once. docker-compose.yml sets 1 for the small production host.
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  // The watchdog alerts when the host has less memory available than this (MB), when processes waited for memory more
  // than this share of the last minute (%, i.e. swapping – live speech stutters), or when a job waited this long.
  HOST_MEMORY_ALERT_MB: z.coerce.number().int().min(0).default(150),
  MEMORY_PRESSURE_ALERT_PCT: z.coerce.number().min(0).max(100).default(10),
  JOB_WAIT_ALERT_MINUTES: z.coerce.number().int().min(1).default(30),
  // The watchdog alerts when the newest backup is older than this.
  BACKUP_ALERT_HOURS: z.coerce.number().int().min(1).max(24 * 30).default(48),
  // Who hears about outages and failed jobs: comma-separated emails and/or a Slack/Discord/Teams webhook.
  ALERT_EMAILS: z.string().optional(),
  ALERT_WEBHOOK_URL: z.string().url().optional(),
  ALERT_REPEAT_MINUTES: z.coerce.number().int().min(5).max(1440).default(60),
  // A check alerts after this many failures in a row (1 = at once).
  ALERT_AFTER_FAILURES: z.coerce.number().int().min(1).max(20).default(2),
  // The worker checks the API here (docker: http://server:4000/api/health). Unset = not checked.
  HEALTH_URL: z.string().url().optional(),
  // The agent worker counts as down after this long without a heartbeat.
  AGENT_HEARTBEAT_MINUTES: z.coerce.number().int().min(2).max(120).default(5),
  /** Alert when the job queue's Redis uses more than this share of its maxmemory. */
  /** The agent's transcript spool (shared volume): the worker uploads what dead agents left; deletion purges it. */
  TRANSCRIPT_SPOOL_DIR: z.string().optional(),
  REDIS_MEMORY_ALERT_RATIO: z.coerce.number().min(0.1).max(1).default(0.8),
  // Must match AGENT_NAME in the agent worker (explicit dispatch).
  AGENT_NAME: z.string().default('aumeet'),
  // Where the web app lives (OAuth sends the user back here after sign-in).
  WEB_URL: z.string().url().default('http://localhost:4200'),
  // Public origin the browser uses to reach `/api`. In dev the Angular proxy serves
  // `/api` on :4200, which keeps the OAuth state cookie on the same origin.
  PUBLIC_API_URL: z.string().url().default('http://localhost:4200'),
  // Optional: each provider is enabled only when its credentials are set.
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  // Encrypts integration credentials at rest (Gmail/Calendar, Jira, Linear, Asana). 32+ random characters.
  // Falls back to a key derived from JWT_SECRET.
  INTEGRATIONS_KEY: z.string().min(32).optional(),
  // Zoom app (Meeting SDK + OAuth, scopes user:read:token and optionally user:read:user): Maaya joins Zoom calls on
  // behalf of a user who connected Zoom and is in the meeting (Zoom's "on behalf of" token).
  ZOOM_CLIENT_ID: z.string().optional(),
  ZOOM_CLIENT_SECRET: z.string().optional(),
  // Optional: where Zoom sends the user back after consent, when it can't be PUBLIC_API_URL. Zoom refuses
  // "localhost" redirect URLs, so locally this is http://127.0.0.1:4200/api/integrations/zoom/callback; the callback
  // then hops back to PUBLIC_API_URL, where the browser holds the session and state cookies.
  ZOOM_REDIRECT_URL: z.string().url().optional(),
  GITHUB_CLIENT_ID: z.string().optional(),
  GITHUB_CLIENT_SECRET: z.string().optional(),
});

const parsed = EnvSchema.superRefine((e, ctx) => {
  // The agent's API must not share its key with LiveKit in production.
  if (e.NODE_ENV === 'production' && !e.INTERNAL_API_SECRET) ctx.addIssue({ code: 'custom', path: ['INTERNAL_API_SECRET'], message: 'required in production (32+ random characters, same value in agent/.env)' });
}).safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:');
  for (const issue of parsed.error.issues) {
    console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}

export const env = {
  ...parsed.data,
  corsOrigins: parsed.data.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean),
};
