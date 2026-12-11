# One shared AI configuration – design

Date: 2026-12-11 · Branch: `shared-ai-config` (from `memory-scale`) · Status: approved build change ("Build from root");
other decisions delegated by the owner ("which is best, go with that").

Part 2 of the "Priority 2" request (part 1: `2026-12-10-memory-search-scale-design.md`).

## Why

The same AI code exists more than once and has already drifted:

| What | Copies | Drift found |
|---|---|---|
| Key pool, provider router, provider registry | `server/src/ai/{pool,providers,registry}.ts`, `agent/src/ai/…` | comments only (kept by hand) |
| Gemini structured calls | `server/src/ai/gemini.ts` `geminiClient().structured`, `agent/src/gemini.ts` `geminiStructured` | different thinking-error patterns, overload cool-down and model rotation only in the agent, different default temperature/timeout |
| Behaviour schema | `server/src/services/aiBehaviour.ts`, `agent/src/behaviour.ts`, `web/src/app/core/ai.service.ts` | agent: `copilot`, `voice`, `memory`, `watchFor.risks`, `voice.replyTimeoutMs/maxTurnWaitMs` optional, `memory` passthrough; web: `voice` has 2 of 13 fields, `copilot`/`screen` required |
| Layer merge | server `mergeLayers` + `resolve` (invalid → system default), agent `mergeLayers` + `resolveBehaviour` (invalid → **no behaviour**) | the same stored settings can give a full behaviour on the server and none in the agent |

## Decisions

1. **`shared/` at the repository root**, plain TypeScript, no dependencies of its own (`shared/package.json` only marks
   it as an ES module). The server and the agent compile it into their own build (`rootDir: ".."`), so each process has
   exactly one `zod` (the importing package's). TypeScript finds `zod` for files in `shared/` through a `paths` entry;
   at run time compiled files sit inside the package's `dist/` and resolve `zod` normally.
   - Not an npm package (`file:../shared`): npm links it, Node then resolves `zod` from `shared/` itself – a second
     copy or none. Not npm workspaces: one lockfile for three apps is a restructure.
2. **Docker builds from the repository root** (server, worker, agent; the Zoom bot already does). The root
   `.dockerignore` stays an allowlist. The runtime images keep their paths: the build's `dist/<app>/src` becomes
   `/app/dist`, `dist/shared` becomes `/shared` (the same relative place as in the repository) and `/node_modules`
   links to `/app/node_modules`. `node dist/index.js`, `node dist/scripts/…`, `deploy.sh` and `schedule.sh` are
   unchanged. Locally the compiled entry points move to `dist/server/src/…` / `dist/agent/src/…` (`npm start` updated).
3. **What moves to `shared/`:**
   - `ai/pool.ts`, `ai/providers.ts`, `ai/registry.ts` – moved as they are (the copies are deleted).
   - `ai/gemini.ts` – one Gemini structured-call client (the agent's, which has the overload cool-down and model
     rotation, with the server's broader "thinking not supported" check). Each app passes its defaults (server 0.2 /
     45 s, agent 0.1 / 20 s). Embeddings stay in the server. `@google/genai` stays out of `shared/`: the apps pass the
     client factory.
   - `ai/config.ts` – the task names, a check of the AI settings in the environment (`AI_ROUTE_<TASK>`,
     `GEMINI_MODELS_<TASK>`, `AI_PROVIDERS`, provider names) and a fingerprint of them (no keys).
   - `behaviour/schema.ts` + `behaviour/seed.json` – the one schema (`Behaviour`, `BehaviourOverride`), its version,
     the seed (moved from `server/src/config/ai-behaviour.seed.json`), `mergeLayers` and `resolveBehaviour`.
   - Stays where it is: prompt wording (`describeBehaviour`, wake-word matching) and the budget limit (agent), database
     access and HTTP errors (server), the voice provider order (agent only).
4. **One way to resolve settings** (server and agent call the same function):
   - system default = seed ← stored default profile (keys a newer version added come from the seed until the server
     fills them in at start; a damaged stored profile falls back to the seed, as the server did);
   - then the host's account layer, then the meeting's layer; a layer that would make the result invalid is skipped
     and reported, the others still apply. Before: the server dropped *all* overrides, the agent ran without
     settings.
5. **Schema version.** `BEHAVIOUR_SCHEMA_VERSION` (1 = today's shape) is stored on the default profile when the server
   writes it. A stored version newer than the running code (a rollback) is logged as an error with what to do; known
   settings keep working. Migrations from one version to the next go in `shared/behaviour/schema.ts` (`migrate`), none
   needed for 1. No data is rewritten.
6. **Startup checks.** Server and agent check the seed (invalid → refuse to start, as before) and the AI environment:
   unknown task names, routes naming providers without a key, malformed custom providers → logged as errors with the
   variable name (never a value). Starting is not blocked by these (production would otherwise go down on a typo).
7. **Same configuration in server and agent.** The agent sends `x-aumeet-ai-config` (schema version + hashes of the
   schema and of its routing settings) with its signed internal calls; the server compares it with its own, logs a
   difference once and shows it in the admin AI status. Keys are never part of it.
8. **Web.** `web/src/app/core/behaviour.generated.ts` is generated from the shared schema (`npm run gen:web-types` in
   `server/`): the `Behaviour` and `BehaviourOverride` types, the schema version and the keys an override may hold. A
   server test regenerates it and fails when the committed file differs. `ai.service.ts` re-exports these types.
   The web build stays in `web/` (no zod in the browser bundle).

## Tests

- Server and agent: shared code loads the package's own `zod` (one instance).
- Same settings → same result in server and agent: one table of cases (valid layers, invalid host layer, invalid
  meeting layer, damaged default, missing new key, newer schema version) run through the server's `resolve` path and
  the agent's `loadBehaviour` (in-memory MongoDB in the server; a fake `Db` in the agent).
- Provider fallback through the shared router and Gemini client: overload → next model, quota → next key, fatal →
  stop, chosen provider failing → next provider (existing tests, now on the shared code, plus the merged client).
- Live update: a meeting edit changes `prepVersion` and the agent reloads (existing room-state tests still pass).
- Environment check and fingerprint: unknown task, unknown provider in a route, keys never in the output.
- Web: the generated file is current; `behaviourDiff` keeps only override keys.

## Rollout

First deploy rebuilds every image (`deploy.sh` builds all images anyway). No data migration. Rollback: the previous
images ignore the stored `schemaVersion` field.
