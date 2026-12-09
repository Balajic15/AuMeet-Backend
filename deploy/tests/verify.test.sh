#!/usr/bin/env bash
# Tests for deploy/verify.sh with fake docker and curl:  bash deploy/tests/verify.test.sh
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fails=$((fails + 1)); }

mkdir -p "$tmp/bin" "$tmp/state"
# fake docker: `docker compose ... ps -q <svc>` prints "id-<svc>" unless state/<svc>.missing;
# `docker inspect -f ... id-<svc>` prints the content of state/<svc> (healthy, starting, unhealthy, …)
cat > "$tmp/bin/docker" <<D
#!/usr/bin/env bash
state="$tmp/state"
if [ "\$1" = compose ]; then
  svc="\${@: -1}"
  [ -f "\$state/\$svc.missing" ] || echo "id-\$svc"
  exit 0
fi
if [ "\$1" = inspect ]; then
  svc="\${@: -1}"; svc="\${svc#id-}"
  # a status file may hold several lines: one per call (the last one repeats)
  f="\$state/\$svc"; n="\$state/\$svc.n"; i=\$(( \$(cat "\$n" 2>/dev/null || echo 0) + 1 )); echo \$i > "\$n"
  line=\$(sed -n "\${i}p" "\$f"); [ -n "\$line" ] || line=\$(tail -1 "\$f")
  echo "\$line"; exit 0
fi
exit 1
D
cat > "$tmp/bin/curl" <<D
#!/usr/bin/env bash
[ -f "$tmp/state/api.down" ] && exit 7
exit 0
D
chmod +x "$tmp/bin/docker" "$tmp/bin/curl"
export PATH="$tmp/bin:$PATH" VERIFY_INTERVAL=0
reset() { rm -f "$tmp/state"/*; for s in agent worker maaya; do echo healthy > "$tmp/state/$s"; done; }
run() { bash "$here/../verify.sh" "$@" 2>&1; }

reset
out=$(COMPOSE_PROFILES=https,zoom run 5) && ok "all healthy: exit 0" || bad "all healthy (got: $out)"
echo "$out" | grep -q '^ok   maaya' && ok "checks the Zoom bot with the zoom profile" || bad "maaya checked"
out=$(COMPOSE_PROFILES=https run 5); echo "$out" | grep -q maaya && bad "maaya checked without the zoom profile" || ok "no Zoom bot check without the zoom profile"

reset; printf 'starting\nstarting\nhealthy\n' > "$tmp/state/agent"
out=$(COMPOSE_PROFILES=https run 5) && ok "waits while a service is still starting" || bad "waits for starting (got: $out)"

reset; echo unhealthy > "$tmp/state/worker"
out=$(COMPOSE_PROFILES=https run 1); code=$?
[ $code -ne 0 ] && echo "$out" | grep -q '^FAIL worker: unhealthy' && ok "an unhealthy service fails, and says which" || bad "unhealthy worker (exit $code, got: $out)"

reset; touch "$tmp/state/api.down"
out=$(COMPOSE_PROFILES=https run 1) && bad "API down passed" || { echo "$out" | grep -q '^FAIL api' && ok "API not answering fails" || bad "api message (got: $out)"; }

reset; touch "$tmp/state/agent.missing"
out=$(COMPOSE_PROFILES=https run 1) && bad "missing agent passed" || { echo "$out" | grep -q '^FAIL agent: not running' && ok "a missing container fails" || bad "missing message (got: $out)"; }

[ "$fails" -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
