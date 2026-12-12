import { z } from 'zod';
import seedJson from '../config/agents.seed.json' with { type: 'json' };
import { TOOL_NAMES } from './tools.js';

/*
 * The agents Maaya coordinates: data, not code (config/agents.seed.json). The planner's instructions and each
 * specialist's purpose, instructions and tools come from the seed; what they do in a run is decided by the model.
 * Custom agents (stored per user or organisation) are a later phase; the built-ins are their first entries.
 */

const AgentProfile = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/),
  name: z.string().min(1).max(60),
  purpose: z.string().min(1).max(300),
  instructions: z.string().min(1).max(4000),
  tools: z.array(z.enum(TOOL_NAMES)).min(1),
});
export type AgentProfile = z.infer<typeof AgentProfile>;

const Seed = z.object({
  planner: z.object({ name: z.string().min(1).max(30), instructions: z.string().min(1).max(4000) }),
  agents: z.array(AgentProfile).min(1),
});

/** Checked at import: a seed that does not fit stops the app before it serves anything. */
const SEED = Seed.parse(seedJson);
if (new Set(SEED.agents.map((a) => a.key)).size !== SEED.agents.length) throw new Error('agents.seed.json: agent keys must be unique');

export const PLANNER = SEED.planner;
export const AGENTS: readonly AgentProfile[] = SEED.agents;
export const agentByKey = (key: string): AgentProfile | undefined => AGENTS.find((a) => a.key === key);
