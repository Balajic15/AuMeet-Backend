---
name: aumeet-production-engineering
description: Use when changing production infrastructure, Docker, AWS, CI/CD, monitoring, reliability, resource usage, or incident response for AuMeet.
---

# AuMeet Production Engineering

## Goal
Keep the production service reliable on its constrained host while avoiding disruption to active meetings.

## Verify actual state
Verified commands, service names, schedule and health checks are in the `aumeet-deploy` skill; re-check them against `deploy/` and `docker-compose.yml` when those files changed.

Before making changes, inspect repository deployment scripts, Compose profiles, service names, host sizing, schedule scripts, health checks, and current git state. Project notes describe an arm64 EC2 host with approximately 1.8 GB RAM; verify this rather than assuming it remains true.

The supplied notes describe services including server, worker, web, agent, Redis, Redis cache, Caddy under the `https` profile, and the Zoom bot (`maaya`) under the `zoom` profile. Verify the current Compose file.

## Reliability rules
- Measure memory/CPU/disk before proposing resource changes.
- Avoid enabling Docker BuildKit if the repository's deploy procedure explicitly relies on the legacy builder.
- Keep health checks unauthenticated only where intentionally designed; do not treat protected API routes as health checks.
- Preserve transcript durability and job recovery behavior.
- Ensure workers and agents handle shutdown/restart safely.
- Add monitoring for service health, queue depth, job age, provider failures, meeting dispatch, reconnects, and resource exhaustion.
- Never log secrets or raw meeting content.

## Deployment and incident boundaries
- The detailed approval gate and exact production commands live in `aumeet-deploy`.
- Do not independently push `main`, deploy, rollback, restart services, pause schedules, or change production environment variables.
- Read-only diagnostics may be performed only within the user's authorized environment and must not expose secrets.
- For active meetings, use the verified live-room check. Only the documented no-live-meetings result permits disruptive recreation.
- A rollback requires its own explicit approval.
- Do not resize or replace infrastructure without presenting cost, downtime, and resource implications and obtaining approval.

## What a restart interrupts
- `agent` or `maaya`: ends every meeting it is in – only after `live-rooms.js` exits 0 (see `aumeet-deploy`).
- `server`: a few seconds without API; running agents retry their calls; meetings continue.
- `worker`: queued recaps wait and resume (BullMQ); no meeting is affected.
- `redis`: queued jobs survive (append-only file); `redis-cache` loses only cache.
Every restart still needs the user's OK; this list is what to tell them it costs.

## Incident response
1. Establish whether the issue is scheduled downtime or an actual outage.
2. Run read-only checks first: service status, unauthenticated health endpoint, recent relevant logs, disk/memory, and agent registration.
3. Separate symptoms: website unavailable, AuMeet agent not joining, Zoom bot not joining, AI slow/silent, queue backlog, database connectivity.
4. Report evidence and likely causes before proposing a change.
5. Obtain approval for any restart, config edit, rollback, schedule change, or deployment.
6. After an approved change, verify each affected service and report the exact commit/version and checks.

## Resource-aware testing
Prefer focused tests for quick iteration. The project notes say the full server suite may take 20–30 minutes. Do not skip tests silently; state what was not run.
