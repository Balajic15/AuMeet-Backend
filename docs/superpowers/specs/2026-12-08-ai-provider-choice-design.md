# Choosing the AI provider for meetings – design

Date: 2026-12-08 · Status: draft for approval

## Why

On 8 Dec 2026 Gemini was overloaded during a meeting: the "should I answer?" check averaged ~4 s, and a backup Gemini model hung for 20 s. Groq answered the same check in ~0.15 s from the production server. The owner wants several AI providers available (Gemini, Groq, OpenAI and others), with the choice of which one a meeting uses made **in the web app from a dropdown**, not by editing server files.

## What was decided (by the owner)

- **API keys stay in the server's `.env` files** (`server/.env` and `agent/.env` on the host). They are never entered in, or sent to, the web app.
- **The provider is chosen in the frontend**, from a dropdown listing the providers that have keys.
- **"Automatic" is an option and the default**: today's behaviour – each kind of AI work goes to the provider configured for it (`AI_ROUTE_<TASK>` / `AI_PROVIDERS`), the others as backup.
- **A chosen provider that fails mid-meeting hands over to the others**, so a meeting never goes silent because of the choice.
- **Maaya's fast voice stays on Gemini Live** whatever is chosen (no other real-time voice is connected); the dropdown says so.
- **How providers are described in `.env`: approach A** (below).

## Goals

- A host picks the provider for one meeting (the "AI in this meeting" dialog) or as their default (Account page), from the providers the server has keys for.
- Several OpenAI-compatible providers at once (today: only one besides Gemini).
- Adding a well-known provider is usually one `.env` line: its key.
- The choice applies live: changing it during a meeting affects the next AI call.

## Non-goals

- Entering or storing API keys through the web app.
- A different provider per kind of work in the UI (per-task routing stays in `.env`: `AI_ROUTE_<TASK>`).
- Choosing models in the UI.
- Replacing Gemini Live (real-time voice) or Gemini embeddings (meeting search – stored vectors must stay comparable).

## Anti-goals (failure even if it "works")

- A meeting where Maaya goes silent or stops taking notes because the chosen provider is down, rate-limited, or its key was removed.
- An API key reaching the browser, a log line, or an API response.
- Today's production setup (Gemini + Groq) breaking during the change.

## Approaches considered for describing providers in `.env`

- **A. Known providers recognised by their key name, plus a list for any others – chosen.** `GROQ_API_KEY=…` alone makes Groq available; the address, sensible models and per-model settings are built in for Groq, OpenAI, Cerebras, OpenRouter, Mistral and Together. Any other OpenAI-compatible service: `AI_CUSTOM_PROVIDERS=name` plus `<NAME>_API_KEY`, `<NAME>_BASE_URL`, `<NAME>_MODELS`. Least to type; built-in defaults need upkeep.
- B. Every provider spelled out (name list + key, address, models per provider). Least code, 3–4 lines per provider, easy typos.
- C. One JSON setting describing all providers. Most flexible, awkward to edit, easy to break.

## Design

### 1. Provider registry (`ai/registry.ts`, in `agent/` and `server/`, kept in sync like `ai/providers.ts`)

Reads the environment once and returns the configured providers: `{ id, label, structured, voiceModels }`.

- **Gemini**: as today (`GOOGLE_API_KEY` / `GEMINI_API_KEY*`, `GEMINI_MODEL`, `GEMINI_FALLBACK_MODELS`, `GEMINI_MODELS_<TASK>`). id `gemini`.
- **Known OpenAI-compatible providers**, enabled by `<ID>_API_KEY` (or `<ID>_API_KEYS=a,b`): built-in `label`, `baseUrl`, default `models` and default per-model `reasoning_effort`. `<ID>_MODELS`, `<ID>_MODELS_<TASK>`, `<ID>_BASE_URL`, `<ID>_REASONING_EFFORT`, `<ID>_MAX_TOKENS[_<TASK>]`, `<ID>_TIMEOUT_MS` override them (the existing `envPrefix` support in `openAiCompatStructured`).
  - ids: `groq`, `openai`, `cerebras`, `openrouter`, `mistral`, `together`.
  - Built-in models must be checked against each provider's live `/models` list when implemented; a provider whose defaults cannot be verified then requires `<ID>_MODELS` (it is not listed without models, and the server logs why).
  - Groq defaults (verified 2026-12-08): models `qwen/qwen3.8-27b,openai/gpt-oss-20b`; reasoning effort `qwen/qwen3.8-27b=none,openai/gpt-oss-20b=low`; router max tokens 300.
- **Custom providers**: `AI_CUSTOM_PROVIDERS=together2,acme` → each needs `<ID>_API_KEY`, `<ID>_BASE_URL`, `<ID>_MODELS`; optional `<ID>_LABEL`. Ids: lowercase letters, digits, `_`; an id that collides with a known one is ignored with a warning.
- **Backward compatibility**: the existing `OPENAI_API_KEY` + `OPENAI_BASE_URL` keep working. An `OPENAI_BASE_URL` that is not OpenAI's registers the provider under `OPENAI_PROVIDER_NAME` (or `openai`), as today. Nothing configured today stops working.
- Keys are never logged; provider health/status output carries ids, labels, counts and error kinds only.

### 2. Routing with a preference (`ProviderRouter`)

- `StructuredOpts` gains `provider?: string`.
- Order for a call: the preferred provider first (if it is configured and its circuit is not open), then the task's usual order (`AI_ROUTE_<TASK>`, else `AI_PROVIDERS`, else Gemini then the others in registry order). Unknown/unconfigured preference → the usual order, warned once per meeting.
- Failure handling is unchanged: errors, rate limits (429) and timeouts move to the next provider at once; three failures in a row open a one-minute circuit. This is what keeps a meeting going when the chosen provider fails.
- "Automatic" = no preference (exactly today's behaviour).

### 3. The setting (behaviour layers)

- New optional top-level field `provider: string` in the behaviour schema (agent `behaviour.ts`, server `services/aiBehaviour.ts`, web `ai.service.ts`), default `"auto"` (seed). It follows the existing layers: system default ← host's account default ← this meeting.
- Server validation on save: `"auto"` or the id of a provider the server has configured; anything else → 400 "That AI provider is not available on this server".

### 4. Where the choice applies

- **Agent (live meeting)**: every structured call (should-I-answer, notes, copilot, speaking up, screens/cameras, Jira) passes `provider: behaviour.provider` (read at call time, so a change during the meeting applies to the next call). The standard-voice fallback chain (used only when Gemini Live fails) puts the chosen provider's voice models first, fixed at meeting start.
- **Server, during the meeting**: `/internal/memory/ask` and `/internal/memory/context` resolve the meeting's effective behaviour and use `getAi().withProvider(id)` (an `AiClient` view that adds the preference to every structured call).
- **Not affected**: Gemini Live, embeddings, speech-to-text, and post-meeting processing in the worker (stays Automatic – *builder's call, see below*).

### 5. API and UI

- `GET /api/ai/providers` (signed-in users): `{ providers: [{ id, label }], liveVoice: 'gemini' }` – what the server has keys for. No keys, URLs or models.
- `BehaviourEditor` (shared by the Account page and the "AI in this meeting" dialog) gets a section **"AI provider"**:

  ```
  AI provider
  [ Automatic (recommended) ▾ ]      options: Automatic · Gemini · Groq · OpenAI …
  Used for Maaya's decisions, notes and answers in meetings. Her voice always
  uses Gemini Live. If the chosen provider fails, the others take over.
  ```
  A stored choice the server no longer offers shows as "Groq (not available – Automatic is used)".
- Usage records (`ai_usage.provider`) already carry the provider id, so Analytics shows spend and failures per provider without changes.

### 6. Production migration

Replace the `OPENAI_*` Groq lines added on 2026-12-08 in both `.env` files with `GROQ_API_KEY=…` (the built-in Groq defaults cover the rest), and `AI_ROUTE_ROUTER=openai,gemini` with `AI_ROUTE_ROUTER=groq,gemini`. Backups as before. Takes effect at the next deploy.

## Tests

- Registry: known provider from its key alone; overrides; custom provider (missing base URL/models → not listed); backward-compatible `OPENAI_*`; no key in any output.
- Router: preference first; unconfigured preference → usual order; failure of the preferred provider → next one; open circuit skipped.
- Behaviour: `provider` accepted for configured ids and `auto`, rejected otherwise; layering.
- Server: `/api/ai/providers` lists only configured ones, no secrets; `/internal/memory/ask` passes the meeting's preference.
- Agent: structured calls carry the current preference (changes mid-meeting apply).
- Web: the dropdown lists the server's providers and saves the id.

## Left to the builder (marked calls)

- Post-meeting processing (worker summaries, knowledge extraction) stays Automatic: the choice is about the live meeting. *(Builder's call.)*
- Any host may choose among the providers the admin configured; the admin controls availability (and cost) through `.env`. *(Builder's call.)*
- Agent and server read separate `.env` files; both need the same keys. If the agent lacks a key the server lists, the agent's calls fall back to Automatic and log it once. *(Builder's call; the deploy docs should say "add keys to both files".)*
