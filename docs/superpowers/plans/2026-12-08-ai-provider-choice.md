# AI Provider Choice Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Hosts pick the AI provider for a meeting (or as their default) from a dropdown; keys stay in `.env`; several OpenAI-compatible providers can be configured at once.

**Architecture:** A provider registry (`ai/registry.ts`, duplicated in `agent/` and `server/` like `ai/providers.ts`) turns `.env` into configured providers. `ProviderRouter` takes an optional preferred provider per call and falls back as today. The preference is a new `provider` field in the layered AI behaviour (system ← host ← meeting), shown as a dropdown in the shared `BehaviourEditor`.

**Tech Stack:** TypeScript, Node (Express server, LiveKit Agents worker), zod, vitest, Angular (signals, standalone components), MongoDB.

**Spec:** `docs/superpowers/specs/2026-12-08-ai-provider-choice-design.md`

## Global Constraints

- API keys never reach the browser, an API response, a log line or `ProviderRouter.status()`.
- `agent/src/ai/registry.ts` and `server/src/ai/registry.ts` are identical apart from import paths ("kept in sync"), as `ai/providers.ts` is today.
- Known provider ids and base URLs: `groq` https://api.groq.com/openai/v1 · `openai` https://api.openai.com/v1 · `cerebras` https://api.cerebras.ai/v1 · `openrouter` https://openrouter.ai/api/v1 · `mistral` https://api.mistral.ai/v1 · `together` https://api.together.xyz/v1.
- Built-in default models only where verified against the provider's live list: Groq `qwen/qwen3.8-27b,openai/gpt-oss-20b`, reasoning effort `qwen/qwen3.8-27b=none,openai/gpt-oss-20b=low`, router max tokens 300 (verified 2026-12-08). Every other known provider requires `<ID>_MODELS`; without it the provider is not listed and a warning names the missing setting.
- Behaviour field `provider`: `"auto"` or a configured id; seed value `"auto"`; ids match `/^[a-z][a-z0-9_]{1,29}$/`.
- `"auto"` (or no preference) behaves exactly as today: `AI_ROUTE_<TASK>`, else `AI_PROVIDERS`, else Gemini then the others in registry order.
- UI copy: section title "AI provider"; first option "Automatic (recommended)"; hint "Used for Maaya's decisions, notes and answers in meetings. Her voice always uses Gemini Live. If the chosen provider fails, the others take over."; unavailable stored choice: "<Label> (not available – Automatic is used)".
- Gemini Live, embeddings, speech-to-text and the post-meeting worker are not affected by the choice.
- Nothing configured today stops working: `OPENAI_API_KEY` + `OPENAI_BASE_URL` (+ `OPENAI_PROVIDER_NAME`) keep registering a provider.

## Review Focus

- A host's saved choice whose key was later removed from `.env` → meetings run on Automatic; the editor shows the choice as "(not available – Automatic is used)" and saving it unchanged still works. Test in Tasks 3 and 6.
- The agent's `.env` lacks a key the server's has → the agent's calls use the usual order and warn once per meeting, no error per call. Test in Task 5.
- A custom provider missing `_BASE_URL` or `_MODELS`, or a known one without `_MODELS` → not listed, one warning, nothing crashes. Test in Task 1.
- Ids written with spaces or capitals in `AI_CUSTOM_PROVIDERS` / `AI_ROUTE_*` (`" Groq, OpenAI"`) → normalised to lowercase ids. Test in Tasks 1 and 2.
- A key value appearing in any listing, status or warning → never. Test in Tasks 1 and 4.

---

### Task 1: Provider registry from `.env`

**Files:**
- Create: `agent/src/ai/registry.ts`, `server/src/ai/registry.ts` (same content)
- Test: `agent/tests/registry.test.ts`, `server/tests/registry.test.ts` (same content, import paths aside)

**Interfaces:**
- Consumes: `openAiCompatStructured(o: OpenAiCompatOptions): StructuredFn` (existing; `envPrefix` selects `<PREFIX>_MODELS_<TASK>`, `_REASONING_EFFORT`, `_MAX_TOKENS[_<TASK>]`), `ProviderUsage`.
- Produces:
  - `export interface ConfiguredProvider { id: string; label: string; structured: StructuredFn; voice: { baseUrl: string; models: string[]; apiKey: string } }` — `voice.apiKey` defined non-enumerable (`Object.defineProperty`), so `JSON.stringify` never includes it.
  - `export const KNOWN_PROVIDERS: Record<string, { label: string; baseUrl: string; models?: string[]; reasoningEffort?: string; routerMaxTokens?: number }>`
  - `export function providersFromEnv(env: Record<string, string | undefined>, onUsage?: (u: ProviderUsage) => void, warn?: (msg: string) => void): ConfiguredProvider[]` — known ones (in `KNOWN_PROVIDERS` order), then custom (in `AI_CUSTOM_PROVIDERS` order), then legacy `OPENAI_*` when not already registered. Built-in reasoning effort / router max tokens apply only when `<ID>_REASONING_EFFORT` / `<ID>_MAX_TOKENS_ROUTER` are unset (pass them through the env view given to `openAiCompatStructured`).
  - `export const providerId = (raw: string): string | null` — trims, lowercases, validates against the id pattern.

- [ ] **Step 1: Write the failing tests** (`registry.test.ts`)
  - `known provider from its key alone`: `providersFromEnv({ GROQ_API_KEY: 'k' })` → one provider, `id 'groq'`, `label 'Groq'`, `voice.baseUrl 'https://api.groq.com/openai/v1'`, `voice.models ['qwen/qwen3.8-27b','openai/gpt-oss-20b']`.
  - `known provider without verified defaults needs MODELS`: `{ OPENAI_API_KEY: 'k' }` alone → `[]` and `warn` called once with a message containing `OPENAI_MODELS`; with `OPENAI_MODELS: 'gpt-x'` → one provider `openai`.
  - `overrides`: `{ GROQ_API_KEY: 'k', GROQ_MODELS: 'a,b', GROQ_BASE_URL: 'https://proxy/v1' }` → models `['a','b']`, baseUrl `https://proxy/v1`.
  - `custom provider`: `{ AI_CUSTOM_PROVIDERS: ' Acme ', ACME_API_KEY: 'k', ACME_BASE_URL: 'https://acme/v1', ACME_MODELS: 'm1', ACME_LABEL: 'Acme AI' }` → `{ id: 'acme', label: 'Acme AI' }`; missing `ACME_MODELS` → not listed, one warning; `AI_CUSTOM_PROVIDERS: 'groq'` → ignored with a warning.
  - `legacy OPENAI_*`: `{ OPENAI_API_KEY: 'k', OPENAI_BASE_URL: 'https://api.groq.com/openai/v1', OPENAI_PROVIDER_NAME: 'groq', OPENAI_MODELS: 'x' }` → one provider `groq` with models `['x']`; when `GROQ_API_KEY` is also set, the `GROQ_*` one wins and a warning is given.
  - `keys never serialised`: for any of the above, `JSON.stringify(providers)` does not contain `'k'`-valued secrets (use key `'secret-key-123'`), and no `warn` message contains it.
  - `Groq request carries built-in tuning`: with a fake `fetchImpl` injected via an exported test seam or by asserting the env view — the request body for a `task: 'router'` call has `reasoning_effort: 'none'` for `qwen/qwen3.8-27b` and `max_completion_tokens: 300`.

- [ ] **Step 2: Run to verify failure** — `cd agent && npx vitest run tests/registry.test.ts` → FAIL (module not found).

- [ ] **Step 3: Implement `agent/src/ai/registry.ts`**, then copy to `server/src/ai/registry.ts` (adjust imports only). To let the Groq test inject `fetchImpl`, accept an optional 4th parameter `fetchImpl?: typeof fetch` passed to `openAiCompatStructured`.

- [ ] **Step 4: Run** — `cd agent && npx vitest run tests/registry.test.ts` and `cd server && npx vitest run tests/registry.test.ts` → PASS; `npx tsc --noEmit` in both → no errors.

- [ ] **Step 5: Commit** — `git add agent/src/ai/registry.ts server/src/ai/registry.ts agent/tests/registry.test.ts server/tests/registry.test.ts && git commit -m "AI providers: registry of providers from .env (known by key name, custom list, legacy OPENAI_*)"`

### Task 2: Preferred provider in `ProviderRouter`

**Files:**
- Modify: `agent/src/ai/providers.ts` and `server/src/ai/providers.ts` (`StructuredOpts`, `ProviderRouter.route`, `ProviderRouter.structured`; add `has`)
- Test: `agent/tests/provider-preference.test.ts`

**Interfaces:**
- Consumes: none new.
- Produces: `StructuredOpts.provider?: string`; `ProviderRouter.route(task?: string, prefer?: string): string[]`; `ProviderRouter.has(id: string): boolean`; `ProviderRouter.labels: Array<{ id: string; label: string }>` — constructor gains optional 5th parameter `labels?: Record<string, string>` (id → label; default: the id).

- [ ] **Step 1: Write the failing tests**
  - `preference goes first`: providers `gemini`, `groq`, `openai`; `AI_PROVIDERS` unset → `route('notes', 'openai')` equals `['openai','gemini','groq']`; `route('notes')` equals `['gemini','groq','openai']`.
  - `per-task route kept after the preference`: `AI_ROUTE_ROUTER: ' Groq, Gemini'` → `route('router')` `['groq','gemini','openai']`; `route('router','openai')` `['openai','groq','gemini']`.
  - `unconfigured preference is ignored`: `route('notes','cerebras')` equals `route('notes')`.
  - `failing preferred provider hands over`: `structured(schema, { system:'', prompt:'', provider:'groq' })` where groq throws a 429 `ProviderError` and gemini answers → resolves with gemini's answer; groq was called first.
  - `open circuit skipped even when preferred`: after three groq failures, a call with `provider:'groq'` calls gemini first.

- [ ] **Step 2: Run** — `cd agent && npx vitest run tests/provider-preference.test.ts` → FAIL.
- [ ] **Step 3: Implement** in both copies: `route` lowercases/trims names from env specs; `structured` uses `this.route(opts.task, opts.provider)` and keeps the existing circuit-breaker logic.
- [ ] **Step 4: Run** the new test, the existing `agent/tests/*` and `server/tests/providers.test.ts` → PASS; `tsc --noEmit` both.
- [ ] **Step 5: Commit** — `git commit -am "AI providers: a preferred provider per call, others as fallback"` (plus the new test file).

### Task 3: The `provider` setting in the behaviour layers

**Files:**
- Modify: `agent/src/behaviour.ts` (schema), `server/src/services/aiBehaviour.ts` (`Behaviour`, `BehaviourOverride`), `server/src/config/ai-behaviour.seed.json` (`"provider": "auto"`), `server/src/routes/ai.ts` (PUT `/behaviour`), `server/src/routes/meetings.ts` (meeting `aiBehaviour` save, ~line 231)
- Modify: `server/src/ai/gemini.ts` — add `availableProviders()`
- Test: `server/tests/behaviour.test.ts` (extend)

**Interfaces:**
- Consumes: `providersFromEnv` (Task 1).
- Produces: `Behaviour.provider?: string` (agent and server); `export function availableProviders(): Array<{ id: string; label: string }>` in `server/src/ai/gemini.ts` (Gemini first when it has a key, then `providersFromEnv(process.env)` ids/labels; no secrets); `export function assertProviderChoice(b: { provider?: string } | null | undefined): void` in `server/src/services/aiBehaviour.ts` — throws `badRequest('That AI provider is not available on this server')` unless `provider` is absent, `'auto'`, or an id from `availableProviders()`.

- [ ] **Step 1: Write the failing tests** (in `behaviour.test.ts`)
  - `provider defaults to auto from the seed`: resolved default behaviour has `provider: 'auto'`.
  - `layering`: host `{ provider: 'groq' }`, meeting `{ provider: 'gemini' }` → effective `'gemini'`; meeting override absent → `'groq'`.
  - `save accepts configured ids and auto`: with `process.env.GROQ_API_KEY` set in the test, `assertProviderChoice({ provider: 'groq' })` and `{ provider: 'auto' }` do not throw; `{ provider: 'cerebras' }` throws with the exact message.
  - `stored unavailable choice does not block other edits`: an override that already holds `provider: 'cerebras'` (key removed) and changes only `tone` → saved (validation applies only when `provider` changes from the stored value).
- [ ] **Step 2: Run** — `cd server && npx vitest run tests/behaviour.test.ts` → FAIL.
- [ ] **Step 3: Implement**: schema field `provider: z.string().regex(/^(auto|[a-z][a-z0-9_]{1,29})$/).optional()` (both apps; also in `BehaviourOverride`); call `assertProviderChoice` in both save paths only when the incoming `provider` differs from the stored one.
- [ ] **Step 4: Run** the behaviour tests and `tsc --noEmit` in `agent` and `server` → PASS.
- [ ] **Step 5: Commit** — `git commit -m "AI behaviour: provider setting (auto or a configured provider)"`

### Task 4: Server uses the registry and the meeting's choice; providers API

**Files:**
- Modify: `server/src/ai/gemini.ts` (`getAi`, `AiClient.withProvider`, `aiProviderStatus`), `server/src/routes/ai.ts` (`GET /providers`), `server/src/routes/internal.ts` (`/memory/ask`, `/memory/context`)
- Modify: `server/src/services/aiBehaviour.ts` — add `meetingProvider(code)`
- Test: `server/tests/ai-providers-route.test.ts`

**Interfaces:**
- Consumes: `providersFromEnv`, `ConfiguredProvider` (Task 1); `ProviderRouter` with labels/preference (Task 2); `availableProviders` (Task 3).
- Produces: `AiClient.withProvider(id: string | null | undefined): AiClient` (same client; `structured` adds `provider: id` unless `id` is falsy or `'auto'`); `export async function meetingProvider(code: string): Promise<string | null>` (effective `provider` of default ← host ← meeting; `null` for `'auto'`/missing); `GET /api/ai/providers` (signed in) → `{ providers: Array<{ id, label }>, liveVoice: 'gemini' }`.

- [ ] **Step 1: Write the failing tests**
  - `lists only configured providers, without secrets`: env `GOOGLE_API_KEY`, `GROQ_API_KEY: 'secret-key-123'` → response `providers` equals `[{ id:'gemini', label:'Gemini' }, { id:'groq', label:'Groq' }]`; raw response text does not contain `secret-key-123`.
  - `memory ask uses the meeting's provider`: with `setAiForTests` (existing `override` seam) capturing `structured` opts, a meeting whose `aiBehaviour.provider` is `'groq'` → every structured call from `/internal/memory/ask` carries `provider: 'groq'`; with `'auto'` → no `provider`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement**: `getAi()` builds providers as `gemini` + `providersFromEnv(process.env, recordUsage, (m) => logger.warn(m))`, passes labels to `ProviderRouter`; `withProvider` on the client (also on the test override); the two internal routes call `getAi().withProvider(await meetingProvider(body.meetingCode))`; `aiProviderStatus().routes` unchanged in shape.
- [ ] **Step 4: Run** the new test, `tests/providers.test.ts`, `tests/behaviour.test.ts`, `tsc --noEmit` → PASS.
- [ ] **Step 5: Commit** — `git commit -m "Server: providers from the registry, meeting's provider for live lookups, GET /api/ai/providers"`

### Task 5: Agent follows the meeting's choice

**Files:**
- Modify: `agent/src/meeting.ts` (provider setup ~lines 95–104; voice fallback ~lines 161–168)
- Create: `agent/src/ai/preference.ts`
- Test: `agent/tests/provider-preference.test.ts` (extend)

**Interfaces:**
- Consumes: `providersFromEnv`, `ConfiguredProvider` (Task 1); `ProviderRouter` (Task 2); `Behaviour.provider` (Task 3).
- Produces: `export function preferring(structured: StructuredFn, current: () => string | null | undefined, has: (id: string) => boolean, warnOnce: (id: string) => void): StructuredFn` — adds `provider` from `current()` at call time when it is not `'auto'`/empty and `has(id)`; when `!has(id)`, calls `warnOnce(id)` and adds nothing.

- [ ] **Step 1: Write the failing tests**
  - `preference read at call time`: `current` returns `'groq'` then `'gemini'` → two calls carry `provider: 'groq'` then `'gemini'`.
  - `auto adds nothing`: `'auto'` and `undefined` → no `provider` key.
  - `unconfigured choice warns once`: `has` false for `'cerebras'`, three calls → `warnOnce` called with `'cerebras'` (the meeting dedupes; the test asserts it is passed the id each time and no `provider` is added).
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** `preference.ts`; in `meeting.ts`: build the providers map from `gemini` + `providersFromEnv(process.env, (u) => usage.add(u), (m) => logger.warn(m))`; `structured = preferring(aiRouter.structured, () => (behaviour as Behaviour | null)?.provider, (id) => aiRouter.has(id), warnOnce)` with `warnOnce` logging `'chosen AI provider not configured in the agent – using Automatic'` once per id; standard-voice fallback LLMs = Gemini options + one `openai.LLM` per registry provider model (`voice.baseUrl`, `voice.apiKey`), with the chosen provider's models first at meeting start. Remove the old single-provider `OPENAI_MODELS_VOICE`/`openaiKey` voice code paths except `OPENAI_STT_MODEL` (STT keeps using `OPENAI_API_KEY`).
- [ ] **Step 4: Run** all agent tests and `npx tsc --noEmit` → PASS.
- [ ] **Step 5: Commit** — `git commit -m "Agent: the meeting's chosen provider first for every AI call; voice fallback from the registry"`

### Task 6: Dropdown in the settings editor

**Files:**
- Modify: `web/src/app/core/ai.service.ts` (`Behaviour.provider?`, `BehaviourOverride` picks it up, `providers()`), `web/src/app/shared/behaviour-editor.ts` (new section)
- Test: `web/src/app/shared/behaviour-editor.spec.ts` (create; style as `web/src/app/core/gate.service.spec.ts`, run with `ng test`)

**Interfaces:**
- Consumes: `GET /api/ai/providers` (Task 4).
- Produces: `AiService.providers(): Promise<{ providers: Array<{ id: string; label: string }>; liveVoice: string }>`.

- [ ] **Step 1: Write the failing test**: editor with `value.provider = 'groq'` and providers `[gemini, groq]` → `<select id="be-provider">` options are `Automatic (recommended)`, `Gemini`, `Groq`, with `Groq` selected; choosing `Gemini` emits `changed` with `provider: 'gemini'`; `value.provider = 'cerebras'` (not listed) → an extra selected option `cerebras (not available – Automatic is used)`.
- [ ] **Step 2: Run** — `cd web && npx ng test --watch=false --include=src/app/shared/behaviour-editor.spec.ts` → FAIL.
- [ ] **Step 3: Implement**: the editor loads the list once (`AiService.providers()`, signal); new `<section class="sec">` after "How it talks" with `<h3>AI provider</h3>`, the select (`[value]="b.provider ?? 'auto'"`, `(change)` → `set({ provider })`) and the hint copy from Global Constraints. Unknown stored id label uses the id when no label is known.
- [ ] **Step 4: Verify**: the Step 2 command → PASS, and the full `npx ng test --watch=false` → PASS; then `cd web && npx ng build` → succeeds; in the browser (local server with `GROQ_API_KEY` set), Account page and the "AI in this meeting" dialog both show the dropdown, saving persists the id, and reloading shows it selected.
- [ ] **Step 5: Commit** — `git commit -m "Web: AI provider dropdown in the AI settings (account default and per meeting)"`

### Task 7: Production configuration (applied at deploy, with the owner's approval)

**Files:**
- Modify on the EC2 host (not in git): `~/aumeet/agent/.env`, `~/aumeet/server/.env` (back up first as `*.bak-before-registry-<stamp>`, `chmod 600`)

- [ ] **Step 1:** In both files replace the 2026-12-08 Groq block (`OPENAI_API_KEY` … `AI_ROUTE_ROUTER=openai,gemini`) with `GROQ_API_KEY=<same key>` and `AI_ROUTE_ROUTER=groq,gemini`. Keep `OPENAI_MAX_TOKENS` behaviour via `GROQ_MAX_TOKENS=4096`. Both files must get the same keys (agent and server read separate files); say so in the deploy notes in `deploy/` if such a file lists settings.
- [ ] **Step 2:** After the approved deploy: `curl` `GET /api/ai/providers` with a signed-in session → `gemini`, `groq`; agent log at the next meeting shows `AI providers` with `["gemini","groq"]`; `ai_usage` shows `provider: "groq"` rows for `task: "router"`.
- [ ] **Step 3:** Update memory note `aumeet-groq-provider.md` to the new `GROQ_*` settings.
