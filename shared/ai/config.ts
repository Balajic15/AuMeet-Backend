import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Behaviour, BEHAVIOUR_SCHEMA_VERSION } from '../behaviour/schema.js';
import { modelsForTask } from './pool.js';
import { routeFor } from './providers.js';
import { KNOWN_PROVIDERS, providerId } from './registry.js';

/*
 * The AI configuration both apps must agree on: the tasks model calls are made for, Gemini's default models, the order
 * providers are tried in, a check of the environment for mistakes that would otherwise be skipped silently, and a
 * fingerprint of it all (no keys or other secrets) the agent puts in its heartbeat so the server can tell when the two
 * .env files (server/.env, agent/.env) route the same task differently.
 */

/** Every task a model call names (AI_ROUTE_<TASK>, GEMINI_MODELS_<TASK>, <ID>_MODELS_<TASK>). */
export const AI_TASKS = ['default', 'agents', 'brain', 'copilot', 'jira', 'memory', 'notes', 'router', 'vision', 'voice'] as const;
export type AiTask = (typeof AI_TASKS)[number];
/** Tasks only the agent has (the spoken-reply fallback); left out when the two apps are compared. */
const AGENT_ONLY_TASKS: readonly string[] = ['voice'];

/** Gemini settings both apps use when the environment names none. */
export const GEMINI_DEFAULTS = {
  // Fast models first: a live conversation needs ~1 s answers. Measured Nov 2026:
  // 3.5-flash-lite ~1 s, 3-flash-preview ~1.3 s, 3.5-flash 10–100 s under load.
  model: 'gemini-3.5-flash-lite',
  // Tried in order when the primary is overloaded (503), over quota (429) or too slow.
  fallbackModels: 'gemini-3-flash-preview,gemini-3.1-flash-lite',
  // Internal "thinking" before answering; 'minimal' keeps replies fast.
  thinking: 'minimal',
} as const;

/** GEMINI_MODEL then GEMINI_FALLBACK_MODELS, without repeats. */
export function geminiModelList(primary: string, fallbacks: string | undefined): string[] {
  return [...new Set([primary, ...(fallbacks ?? '').split(',')].map((m) => m.trim()).filter(Boolean))];
}

/** What an app has configured, as the router sees it (ids and model names only). */
export interface AiSetup {
  /** Gemini first when it has a key, then the providers from ai/registry.ts in order. */
  providers: Array<{ id: string; models: string[] }>;
  /** Other names routes may use (routerAliases). */
  aliases: Record<string, string>;
  thinking: string;
  env: Record<string, string | undefined>;
}

/**
 * Environment variables that change which provider or model a call goes to. Matched by name; the names of keys and
 * secrets never match, and only a hash of each value leaves this module.
 */
const ROUTING_VAR = /^(AI_PROVIDERS|AI_ROUTE_[A-Z0-9_]+|AI_CUSTOM_PROVIDERS|OPENAI_PROVIDER_NAME|GEMINI_MODELS_[A-Z0-9_]+|[A-Z][A-Z0-9_]*_MODELS(_[A-Z0-9_]+)?|[A-Z][A-Z0-9_]*_REASONING_EFFORT|[A-Z][A-Z0-9_]*_MAX_TOKENS(_[A-Z0-9_]+)?|[A-Z][A-Z0-9_]*_BASE_URL)$/;
const SECRET_VAR = /(KEY|KEYS|SECRET|PASSWORD|PASS|CREDENTIALS?)$/;
/** Prefixes of AI provider settings (other apps' *_BASE_URL and the like are not compared). */
const providerPrefixes = (env: Record<string, string | undefined>): string[] => [
  'AI_',
  'GEMINI_',
  'OPENAI_',
  ...Object.keys(KNOWN_PROVIDERS).map((id) => `${id.toUpperCase()}_`),
  ...(env['AI_CUSTOM_PROVIDERS'] ?? '').split(',').map((s) => providerId(s)).filter((id): id is string => !!id).map((id) => `${id.toUpperCase()}_`),
];

const hash = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 12);

/** Problems in the AI environment that would otherwise be skipped silently (variable names only, never values). */
export function checkAiEnv(setup: AiSetup): string[] {
  const problems: string[] = [];
  const configured = new Set(setup.providers.map((p) => p.id));
  const known = (name: string) => configured.has(setup.aliases[name] ?? name);
  if (!configured.size) problems.push('No AI provider is configured (GOOGLE_API_KEY, or a provider key such as GROQ_API_KEY).');
  for (const [name, value] of Object.entries(setup.env)) {
    if (!value) continue;
    const route = /^AI_ROUTE_([A-Z0-9_]+)$/.exec(name);
    const models = /^GEMINI_MODELS_([A-Z0-9_]+)$/.exec(name);
    const task = (route ?? models)?.[1]?.toLowerCase();
    if (task && !(AI_TASKS as readonly string[]).includes(task)) {
      problems.push(`${name}: there is no AI task "${task}" (tasks: ${AI_TASKS.join(', ')}), so this setting is never used.`);
    }
    if (route || name === 'AI_PROVIDERS') {
      for (const raw of value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
        if (!providerId(raw)) problems.push(`${name}: "${raw}" is not a provider name.`);
        else if (!known(raw)) problems.push(`${name}: provider "${raw}" has no key in this app's .env, so it is skipped.`);
      }
    }
  }
  return problems;
}

/** The comparable part of an app's AI configuration: no secrets, values only as hashes. */
export interface AiConfigFingerprint {
  /** Version and hash of the behaviour schema this code was built with. */
  schema: string;
  /** Hash of the routing below. */
  routing: string;
  /** Per routing variable (and the configured providers), a hash of its value: names say what differs. */
  parts: Record<string, string>;
}

export function aiConfigFingerprint(setup: AiSetup): AiConfigFingerprint {
  const parts: Record<string, string> = {};
  const prefixes = providerPrefixes(setup.env);
  // Sorted: the order a process lists its environment in differs between processes (it made equal settings differ).
  for (const [name, value] of Object.entries(setup.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!value || SECRET_VAR.test(name) || !ROUTING_VAR.test(name) || !prefixes.some((p) => name.startsWith(p))) continue;
    if (AGENT_ONLY_TASKS.some((t) => name.endsWith(`_${t.toUpperCase()}`))) continue;
    parts[name] = hash(value.trim());
  }
  parts['(providers)'] = hash(setup.providers.map((p) => p.id).join(','));
  parts['(thinking)'] = hash(setup.thinking);
  const ids = setup.providers.map((p) => p.id);
  const effective = AI_TASKS.filter((t) => !AGENT_ONLY_TASKS.includes(t)).map((task) => ({
    task,
    route: routeFor(ids, setup.env, setup.aliases, task),
    gemini: modelsForTask(task, setup.providers.find((p) => p.id === 'gemini')?.models ?? [], setup.env),
    models: setup.providers.filter((p) => p.id !== 'gemini').map((p) => [p.id, p.models]),
  }));
  parts['(gemini models)'] = hash(JSON.stringify(effective.map((e) => e.gemini)));
  return {
    schema: `v${BEHAVIOUR_SCHEMA_VERSION}:${hash(JSON.stringify(z.toJSONSchema(Behaviour)))}`,
    routing: hash(JSON.stringify({ effective, thinking: setup.thinking, parts })),
    parts,
  };
}

/** What differs between two fingerprints, as names a person can look up in the .env files (empty: the same). */
export function fingerprintDifferences(a: AiConfigFingerprint, b: AiConfigFingerprint): string[] {
  const out: string[] = [];
  if (a.schema !== b.schema) out.push(`the AI settings schema (${a.schema.split(':')[0]} vs ${b.schema.split(':')[0]}: deploy both from the same version)`);
  if (a.routing !== b.routing || out.length) {
    const names = [...new Set([...Object.keys(a.parts), ...Object.keys(b.parts)])].filter((n) => a.parts[n] !== b.parts[n]).sort();
    out.push(...names);
    if (a.routing !== b.routing && !names.length) out.push('(routing)');
  }
  return out;
}
