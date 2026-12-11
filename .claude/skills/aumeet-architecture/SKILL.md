---
name: aumeet-architecture
description: Use when changing AuMeet architecture, cross-service features, data flow, configuration, the code server and agent share (shared/), or MongoDB store boundaries.
---

# AuMeet Architecture

## Goal
Make cross-cutting changes safely without breaking existing meeting, agent, Zoom, or historical-memory behavior.

## First inspect
- Repository tree and package manifests.
- Docker Compose files and service definitions.
- Frontend routes, API client, auth flow, and state management.
- Express routes, middleware, service layer, and validation.
- Agent entrypoints and LiveKit worker registration.
- Worker/BullMQ producers and consumers.
- MongoDB connection modules, schemas/models, and indexes.
- Settings/defaults/environment precedence.
- Tests covering the affected path.

## Architecture map to verify
The verified map (folders, the four MongoDB stores, the hand-synced file pairs, settings layers, provider routing, test commands) is in the repository's `CLAUDE.md`; start there and re-check only what your change touches.

Owner-provided stack: Angular + TypeScript; Node.js + Express; MongoDB Atlas (four stores are mentioned); LiveKit/WebRTC; Gemini with provider routing; Redis + BullMQ; Zoom bot; Jira integration; AWS/Docker Compose.

Do not assume exact folder names, service names, collection names, or store responsibilities. Build a verified map from source before editing.

## Cross-service change procedure
1. Write the user-visible behavior and acceptance criteria.
2. Trace request/event flow across every affected service.
3. Identify contracts: HTTP payloads, websocket events, queue payloads, database records, and agent/server RPC or signed requests.
4. Identify retry, timeout, duplicate-delivery, reconnect, and partial-failure behavior.
5. Code the server and the agent both need goes into `shared/` (compiled into each; see CLAUDE.md), not into two copies. The web app's AI settings types are generated from `shared/behaviour/schema.ts`. If you find any other hand-kept copy, change all of it in the same change and say so.
6. Add contract tests and failure-path tests.
7. Run focused tests; for shared code run `shared/tests` from both the server and the agent.
8. Document any migration, rollout ordering, or backward-compatibility requirement.

## Configuration rules
- Follow the existing settings layers and provider-routing design.
- Do not introduce a second competing configuration system.
- Do not bake defaults into UI components or agent prompts when the project has a settings layer.
- Validate configuration at startup and fail with actionable, secret-safe messages.
- Never print secret values.

## Data-store rules
The project owner mentions four MongoDB stores. Discover their actual purpose and access boundaries before choosing where new data belongs.
- Keep tenant/user/meeting access controls consistent.
- Add indexes based on measured query patterns.
- Use migrations or backward-compatible schema evolution where needed.
- Do not move historical meeting data between stores without an explicit migration plan and approval.
- Avoid unbounded transcript queries; use pagination, time bounds, and relevant indexes.

## Output
Provide a concise architecture impact summary: services touched, contracts changed, data changes, shared code changed, tests run, rollout risks.
