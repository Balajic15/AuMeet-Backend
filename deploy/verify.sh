#!/usr/bin/env bash
# Is the running version healthy? Used by deploy/deploy.sh after a deploy (failure -> automatic rollback); also
# safe to run by hand at any time (reads only).
#
#   deploy/verify.sh [seconds]     wait up to this long (default 240) for every check to pass
#
# Checks: the API answers /api/health; agent, worker – and maaya with the "zoom" profile – report healthy (their
# Docker health checks, docker-compose.yml: the agent while connected to LiveKit, the others while running).
set -uo pipefail
cd "$(dirname "$0")/.."
PROFILE=${COMPOSE_PROFILES:-https}
compose() {
  local args="" p
  for p in $(echo "$PROFILE" | tr ',' ' '); do args="$args --profile $p"; done
  # shellcheck disable=SC2086
  docker compose $args "$@"
}
limit=${1:-240}
url=${HEALTH_URL:-http://localhost:${WEB_PORT:-8080}/api/health}
services="agent worker"
echo ",$PROFILE," | grep -q ",zoom," && services="$services maaya"

status_of() {
  local id
  id=$(compose ps -q "$1" 2>/dev/null | head -1)
  [ -n "$id" ] || { echo "not running"; return; }
  docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2>/dev/null || echo "unknown"
}

deadline=$((SECONDS + limit))
pending="api $services"
while :; do
  next=""
  for c in $pending; do
    if [ "$c" = api ]; then
      if curl -fsS -m 5 "$url" >/dev/null 2>&1; then echo "ok   api"; else next="$next api"; fi
    elif [ "$(status_of "$c")" = healthy ]; then
      echo "ok   $c"
    else
      next="$next $c"
    fi
  done
  pending=$next
  { [ -z "$pending" ] || [ "$SECONDS" -ge "$deadline" ]; } && break
  sleep "${VERIFY_INTERVAL:-5}"
done
for c in $pending; do
  if [ "$c" = api ]; then echo "FAIL api: no answer from $url"; else echo "FAIL $c: $(status_of "$c")"; fi
done
[ -z "$pending" ]
