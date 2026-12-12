import { Router } from 'express';
import { z } from 'zod';
import { aiConfigured } from '../ai/gemini.js';
import { requireAuth } from '../middleware/auth.js';
import { AGENTS, PLANNER } from '../agents/profiles.js';
import { TOOLS } from '../agents/tools.js';
import { cancelRun, createRun, decideStep, getRun, listRuns, publicRun, taskLimits } from '../agents/runner.js';
import { HttpError } from '../utils/httpError.js';

/*
 * Agent tasks (agents/runner.ts). Every route is the signed-in person's own: they see, decide and cancel only the
 * runs they started.
 */

const router = Router();
router.use(requireAuth);

/** The planner, the specialists with their tools, and this server's limits. */
router.get('/', async (_req, res) => {
  const limits = await taskLimits();
  res.json({
    planner: { name: PLANNER.name },
    agents: AGENTS.map((a) => ({ key: a.key, name: a.name, purpose: a.purpose, tools: a.tools })),
    tools: Object.values(TOOLS).map((t) => ({ name: t.name, risk: t.risk, description: t.description })),
    limits,
  });
});

const ListQuery = z.object({ before: z.coerce.date().optional(), limit: z.coerce.number().int().min(1).max(100).default(30) });

router.get('/runs', async (req, res) => {
  const q = ListQuery.parse(req.query);
  res.json({ runs: await listRuns(req.auth!.sub, q.limit, q.before) });
});

const CreateBody = z.object({ goal: z.string().trim().min(3).max(2000) });

router.post('/runs', async (req, res) => {
  const { goal } = CreateBody.parse(req.body);
  if (!aiConfigured()) throw new HttpError(503, 'AI features are not configured on this server');
  const run = await createRun(req.auth!.sub, goal);
  res.status(201).json({ run: publicRun(run) });
});

router.get('/runs/:id', async (req, res) => {
  res.json({ run: await getRun(req.auth!.sub, req.params['id'] as string) });
});

router.post('/runs/:id/cancel', async (req, res) => {
  res.json({ run: await cancelRun(req.auth!.sub, req.params['id'] as string) });
});

const DecisionBody = z.object({ decision: z.enum(['approve', 'reject']), fingerprint: z.string().regex(/^[a-f0-9]{32}$/) });

router.post('/runs/:id/steps/:stepId/decision', async (req, res) => {
  const { decision, fingerprint } = DecisionBody.parse(req.body);
  res.json({ run: await decideStep(req.auth!.sub, req.params['id'] as string, req.params['stepId'] as string, decision, fingerprint) });
});

export default router;
