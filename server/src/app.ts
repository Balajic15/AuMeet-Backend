import express from 'express';
import { httpMetrics } from './httpMetrics.js';
import cors from 'cors';
import { startUsageContext } from './ai/usageContext.js';
import { storeHealth } from './db/stores.js';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { pinoHttp } from 'pino-http';
import { randomUUID } from 'node:crypto';
import { env } from './config/env.js';
import { logger } from './logger.js';
import authRoutes from './routes/auth.js';
import meetingRoutes from './routes/meetings.js';
import memoryRoutes from './routes/memory.js';
import aiRoutes from './routes/ai.js';
import analyticsRoutes from './routes/analytics.js';
import integrationRoutes from './routes/integrations.js';
import zoomRoutes from './routes/zoom.js';
import agentRoutes from './routes/agents.js';
import internalRoutes from './routes/internal.js';
import livekitWebhook from './routes/livekitWebhook.js';
import { csrfGuard, requireAuth } from './middleware/auth.js';
import { auditMutations } from './services/audit.js';
import { errorHandler, notFoundHandler } from './middleware/error.js';
import gateRoutes from './routes/gate.js';
import adminRoutes from './routes/admin.js';
import { inviteGate, securityGuard } from './security/middleware.js';
import { trustedProxies } from './security/ip.js';

function limiter(limit: number) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: env.NODE_ENV === 'test' ? 10_000 : limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  });
}

export function createApp() {
  const app = express();
  const startLimiter = limiter(30);

  // Real client IPs for rate limits, bans and logs: X-Forwarded-For is read only through the proxies we trust –
  // by network (TRUSTED_PROXIES, e.g. the Docker network of Caddy and nginx), else the older hop count.
  app.set('trust proxy', trustedProxies());
  app.disable('x-powered-by');
  app.use(
    pinoHttp({
      logger,
      genReqId: (req, res) => {
        const id = (req.headers['x-request-id'] as string) || randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
      // Health checks every few seconds would drown the logs.
      autoLogging: { ignore: (req) => req.url === '/api/health' },
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
    }),
  );
  app.use(httpMetrics);
  app.use(helmet());
  app.use(cors({ origin: env.corsOrigins, credentials: true }));
  // Temporarily banned sources are refused before anything else; every API request counts against its IP limit.
  app.use('/api', securityGuard);

  // Mounted before express.json(): the webhook needs the raw body for signature checks.
  app.use('/api/livekit/webhook', livekitWebhook);
  // Whose AI budget a request's model calls count against (filled in by requireAuth).
  app.use((_req, _res, next) => startUsageContext(next));
  // Agent → server (signed with the shared LiveKit secret; raw body for the signature).
  app.use('/api/internal', limiter(600), internalRoutes);

  app.use(express.json({ limit: '100kb' }));
  app.use('/api', csrfGuard);
  // Every successful change (and every failed sign-in) goes to the audit log.
  app.use('/api', auditMutations);
  // The invitation gate: without an account session, only the gate and the sign-in routes (with a grant) answer.
  app.use('/api', inviteGate);
  app.use('/api/gate', gateRoutes);
  app.use('/api/admin/security', limiter(300), adminRoutes);

  /** Liveness + readiness: 503 while the database is unreachable so orchestrators hold traffic. */
  app.get('/api/health', (_req, res) => {
    const stores = storeHealth();
    const db = Object.values(stores).every(Boolean);
    res.status(db ? 200 : 503).json({ ok: db, db: db ? 'connected' : 'disconnected', stores });
  });

  /**
   * Diagnostics for a signed-in user: AI providers (calls, failures, latency, open circuits, last error, routes per
   * task), memory-cache hit rate and latency, database stores, and a live check of the user's own Jira connection
   * (account, project permissions, sprint support). No secrets or hostnames.
   */
  app.get('/api/health/details', requireAuth, async (req, res) => {
    const { aiProviderStatus } = await import('./ai/gemini.js');
    const { agentConfigReports } = await import('./services/aiConfigCheck.js');
    const { memoryCache } = await import('./memory/cache.js');
    const { jiraHealth } = await import('./integrations/jiraIssues.js');
    const jira = await jiraHealth(req.auth!.sub).catch((err: Error) => ({ ok: false, error: err.message.slice(0, 200) }));
    const agents = await agentConfigReports().catch(() => []);
    res.json({ at: new Date().toISOString(), stores: storeHealth(), ai: { ...aiProviderStatus(), agents }, memoryCache: memoryCache.stats(), jira });
  });

  // Brute-force protection where credentials or emails are involved.
  app.use(['/api/auth/login', '/api/auth/register'], limiter(30));
  app.use('/api/auth/password', limiter(10));
  app.use('/api/auth/email', limiter(10));
  app.use('/api/auth', authRoutes);
  // Invitations send real email.
  app.use('/api/meetings/:code/invite', limiter(20));
  app.use('/api/meetings/:code/documents', limiter(60));
  // Model calls: learning from corrections, analytics recommendations, re-planning follow-ups.
  app.use(['/api/ai/feedback/learn', '/api/analytics/insights', '/api/meetings/:code/insights/:sessionId/actions/plan'], limiter(30));
  app.use('/api/meetings', meetingRoutes);
  // Each question costs an embedding + a model call.
  app.use('/api/memory/ask', limiter(40));
  app.use('/api/memory', memoryRoutes);
  app.use('/api/ai', aiRoutes);
  app.use('/api/analytics', analyticsRoutes);
  app.use('/api/integrations', limiter(120), integrationRoutes);
  app.use('/api/zoom', limiter(60), zoomRoutes);
  // Agent tasks: starting one costs several model calls; decisions and polling are cheap.
  app.use('/api/agents/runs', (req, res, next) => (req.method === 'POST' && req.path === '/' ? startLimiter(req, res, next) : next()));
  app.use('/api/agents', limiter(600), agentRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
