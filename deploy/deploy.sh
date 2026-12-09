#!/usr/bin/env bash
# Deploy (or roll back) AuMeet on the single Docker host without cutting running meetings.
#
#   deploy/deploy.sh [--idle-only] [commit-or-tag]
#
#   --idle-only   refuse while any meeting has people in it. Use it for a deploy that changes the agent <-> server
#                 protocol (e.g. the first deploy with approval fingerprints and room scope): an old agent still
#                 draining would talk to the new server.
#   commit        default origin/main; rollback = the commit in deploy/.previous
#
# Order:
#   0. checks before anything changes: INTERNAL_API_SECRET set in both .env files; the host has memory for a second
#      agent (old and new run side by side while the old one drains); with --idle-only, no live meetings
#   1. fetch + check out the version, remember the running one (deploy/.previous) for rollback
#   2. build every image (a failed build changes nothing)
#   3. server, worker, web, caddy are replaced (seconds)
#   4. agent: a second container with the new image starts and registers with LiveKit; only then the old one gets
#      SIGTERM – LiveKit gives it no new meetings and it lets running ones finish (AGENT_DRAIN_MINUTES; Docker waits
#      AGENT_STOP_GRACE). The transcript spool is a named volume, kept when the container is removed.
#   5. checks (deploy/verify.sh): the API answers, agent / worker / Zoom bot report healthy. On failure the previous
#      version is deployed again, once, the same way (DEPLOY_AUTO_ROLLBACK=0: only print the command instead)
set -euo pipefail
cd "$(dirname "$0")/.."

IDLE_ONLY=0
if [ "${1:-}" = "--idle-only" ]; then IDLE_ONLY=1; shift; fi
# Comma-separated, like Docker's own COMPOSE_PROFILES: "https" (Caddy), plus "zoom" for Maaya in Zoom calls (needs
# Zoom's SDK in zoom-bot/sdk/).
PROFILE=${COMPOSE_PROFILES:-https}
compose() {
  local args="" p
  for p in $(echo "$PROFILE" | tr ',' ' '); do args="$args --profile $p"; done
  # shellcheck disable=SC2086
  docker compose $args "$@"
}
DRAIN_MIN=${AGENT_DRAIN_MINUTES:-180}

# ---- 0. checks ----
for f in server/.env agent/.env; do
  grep -Eq '^INTERNAL_API_SECRET=.{32,}' "$f" || { echo "set INTERNAL_API_SECRET (32+ random chars, same value) in server/.env and agent/.env"; exit 1; }
done
[ "$(grep -E '^INTERNAL_API_SECRET=' server/.env)" = "$(grep -E '^INTERNAL_API_SECRET=' agent/.env)" ] || { echo "INTERNAL_API_SECRET differs between server/.env and agent/.env"; exit 1; }
avail_mb=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
# Only a drain deploy runs two agents at once (--idle-only replaces the agent directly).
# What the second agent needs is measured, not assumed: the running agent's current memory (it includes any live
# meetings, so it is an upper bound for a new, idle agent), at least 300 MB. AGENT_MEMORY_MB overrides the estimate.
agent_mb() {
  local id usage
  id=$(compose ps -q agent 2>/dev/null | head -1)
  [ -n "$id" ] || { echo 0; return; }
  usage=$(docker stats --no-stream --format '{{.MemUsage}}' "$id" 2>/dev/null | awk '{print $1}')
  case "$usage" in
    *GiB) awk -v v="${usage%GiB}" 'BEGIN { print int(v * 1024) }' ;;
    *MiB) awk -v v="${usage%MiB}" 'BEGIN { print int(v) }' ;;
    *) echo 0 ;;
  esac
}
need_mb=${AGENT_MEMORY_MB:-$(agent_mb)}
[ "$need_mb" -lt 300 ] && need_mb=300
if [ "$IDLE_ONLY" = 0 ] && [ "$avail_mb" -lt $((need_mb + 256)) ]; then
  echo "only ${avail_mb} MB available; a second agent needs about ${need_mb} MB (+256 MB headroom) while the old one drains."
  echo "free memory, lower AGENT_MEMORY, or deploy with --idle-only after the last meeting (the old agent then stops at once)."
  exit 1
fi

target=${1:-origin/main}
previous=$(git rev-parse HEAD)
git fetch --quiet origin
git checkout --quiet --detach "$target"
now=$(git rev-parse HEAD)
echo "deploying $(git log -1 --format='%h %s' "$now") (previous: ${previous:0:7})"

compose build

if [ "$IDLE_ONLY" = 1 ]; then
  # Asked with the NEW server image (the old one may not have the script).
  set +e
  compose run --rm --no-deps -T server node dist/scripts/live-rooms.js
  code=$?
  set -e
  if [ "$code" != 0 ]; then
    git checkout --quiet --detach "$previous"
    [ "$code" = 10 ] && echo "meetings are running – nothing was changed; try again when they have ended." || echo "LiveKit could not be asked – nothing was changed."
    exit 1
  fi
fi
echo "$previous" > deploy/.previous

compose up -d --no-deps redis redis-cache
compose up -d --no-deps server worker web
compose up -d --no-deps caddy 2>/dev/null || true

old=$(compose ps -q agent || true)
if [ -n "$old" ] && [ "$IDLE_ONLY" = 0 ]; then
  compose up -d --no-deps --no-recreate --scale agent=2 agent
  new=$(compose ps -q agent | grep -v -F "$old" | head -1)
  echo "waiting for the new agent ($new) to register with LiveKit …"
  for _ in $(seq 1 60); do
    if docker logs "$new" 2>&1 | grep -q 'registered worker'; then break; fi
    sleep 2
  done
  docker logs "$new" 2>&1 | grep -q 'registered worker' || { echo "new agent did not register – the old agent keeps running; check: docker logs $new"; exit 1; }
  for c in $old; do
    echo "draining old agent $c: running meetings finish first (up to ${DRAIN_MIN} min) …"
    docker stop -t $(( (DRAIN_MIN + 5) * 60 )) "$c" >/dev/null
    docker rm "$c" >/dev/null
  done
else
  # No meetings (or no agent yet): replace it directly.
  compose up -d --no-deps --force-recreate agent
fi

# Maaya in Zoom calls (profile "zoom"): as for the agent, the new bot takes new meetings while the old one finishes
# its current Zoom meeting (it stops asking for meetings on SIGTERM; AGENT_DRAIN_MINUTES at most).
if echo ",$PROFILE," | grep -q ",zoom,"; then
  old_m=$(compose ps -q maaya || true)
  if [ -n "$old_m" ] && [ "$IDLE_ONLY" = 0 ]; then
    compose up -d --no-deps --no-recreate --scale maaya=2 maaya
    for c in $old_m; do
      echo "old Maaya bot $c: its Zoom meeting may finish first (up to ${DRAIN_MIN} min) …"
      docker stop -t $(( (DRAIN_MIN + 5) * 60 )) "$c" >/dev/null
      docker rm "$c" >/dev/null
    done
  else
    compose up -d --no-deps --force-recreate maaya
  fi
fi

# ---- 5. checks; on failure, back to the previous version ----
if bash deploy/verify.sh "${VERIFY_SECONDS:-240}"; then
  echo "healthy: ${now:0:7}"
  # Build cache is capped by size, not age (frequent deploys keep every layer "recent"): 6+ GB had piled up on the
  # host. The most recently used layers, up to the cap, stay so the next build is still fast.
  docker builder prune -f --keep-storage "${BUILD_CACHE_KEEP:-2gb}" >/dev/null 2>&1 || true
  docker image prune -f >/dev/null 2>&1 || true
  exit 0
fi
mode=""
[ "$IDLE_ONLY" = 1 ] && mode="--idle-only"
if [ -n "${DEPLOY_ROLLING_BACK:-}" ]; then
  # This run was itself the rollback: never roll back again.
  echo "the rollback to ${now:0:7} failed its checks too."
  exit 1
fi
if [ "${DEPLOY_AUTO_ROLLBACK:-1}" = 0 ] || [ "$previous" = "$now" ]; then
  echo "health check failed – roll back with: deploy/deploy.sh${mode:+ $mode} $previous"
  exit 1
fi
echo "${now:0:7} failed its checks – rolling back to ${previous:0:7} …"
# shellcheck disable=SC2086
if DEPLOY_ROLLING_BACK=1 bash deploy/deploy.sh $mode "$previous"; then
  echo "rolled back to ${previous:0:7}: healthy. ${now:0:7} is still on origin/main – the next deploy would bring it back."
else
  echo "the rollback to ${previous:0:7} also failed – check: docker compose ps; bash deploy/verify.sh"
fi
exit 1
