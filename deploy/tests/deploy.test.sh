#!/usr/bin/env bash
# Tests for deploy/deploy.sh's check-and-roll-back step with fake git, docker and verify.sh:
#   bash deploy/tests/deploy.test.sh
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fails=$((fails + 1)); }

repo="$tmp/repo"; st="$tmp/state"
mkdir -p "$repo/deploy" "$repo/server" "$repo/agent" "$tmp/bin" "$st"
cp "$here/../deploy.sh" "$repo/deploy/deploy.sh"
for f in server/.env agent/.env; do echo "INTERNAL_API_SECRET=0123456789abcdef0123456789abcdef" > "$repo/$f"; done
# fake verify.sh: healthy unless the checked-out commit is listed in state/unhealthy
cat > "$repo/deploy/verify.sh" <<V
#!/usr/bin/env bash
c=\$(cat "$st/head"); echo "verify \$c" >> "$st/log"
grep -qx "\$c" "$st/unhealthy" 2>/dev/null && { echo "FAIL agent: unhealthy"; exit 1; }
echo "ok   agent"
V
# fake git: HEAD in state/head; origin/main = state/origin
cat > "$tmp/bin/git" <<G
#!/usr/bin/env bash
case "\$1" in
  rev-parse) cat "$st/head" ;;
  fetch) ;;
  checkout) t="\${@: -1}"; [ "\$t" = origin/main ] && t=\$(cat "$st/origin"); echo "\$t" > "$st/head"; echo "checkout \$t" >> "$st/log" ;;
  log) echo "\$(cat "$st/head" | cut -c1-7) subject" ;;
esac
G
# fake docker: everything succeeds; compose run (live-rooms.js) says no live meeting
cat > "$tmp/bin/docker" <<D
#!/usr/bin/env bash
echo "docker \$*" >> "$st/log"
case "\$*" in *"ps -q"*) echo "id-agent" ;; esac
exit 0
D
# no real network or waiting in tests
printf '#!/usr/bin/env bash
exit 7
' > "$tmp/bin/curl"
printf '#!/usr/bin/env bash
exit 0
' > "$tmp/bin/sleep"
chmod +x "$tmp/bin/git" "$tmp/bin/docker" "$tmp/bin/curl" "$tmp/bin/sleep"
export PATH="$tmp/bin:$PATH"
deploy() { (cd "$repo" && COMPOSE_PROFILES=https bash deploy/deploy.sh --idle-only "$@" 2>&1); }
reset() { rm -f "$st"/*; echo old1111 > "$st/head"; echo new2222 > "$st/origin"; }

reset
out=$(deploy); code=$?
[ $code -eq 0 ] && echo "$out" | grep -q '^healthy: new2222' && ok "healthy deploy: exit 0" || bad "healthy deploy (exit $code): $out"
[ "$(cat "$repo/deploy/.previous")" = old1111 ] && ok "remembers the previous version" || bad ".previous"

reset; echo new2222 > "$st/unhealthy"
out=$(deploy); code=$?
[ $code -ne 0 ] && ok "failed checks: exit non-zero" || bad "failed checks exit 0: $out"
[ "$(cat "$st/head")" = old1111 ] && ok "rolled back to the previous version" || bad "not rolled back (head $(cat "$st/head")): $out"
echo "$out" | grep -q 'rolled back to old1111.*healthy' && ok "says it rolled back and that the old version is healthy" || bad "rollback message: $out"

reset; printf 'new2222\nold1111\n' > "$st/unhealthy"
out=$(deploy); code=$?
[ $code -ne 0 ] && [ "$(grep -c '^verify' "$st/log")" -eq 2 ] && ok "a rollback that also fails: stops after one rollback" || bad "rollback loop? verifies: $(grep -c '^verify' "$st/log"): $out"
echo "$out" | grep -qi 'rollback.*also failed' && ok "says the rollback failed too" || bad "double failure message: $out"

reset; echo new2222 > "$st/unhealthy"
out=$(DEPLOY_AUTO_ROLLBACK=0 deploy); code=$?
[ $code -ne 0 ] && [ "$(cat "$st/head")" = new2222 ] && echo "$out" | grep -q 'roll back with: deploy/deploy.sh --idle-only old1111' && ok "DEPLOY_AUTO_ROLLBACK=0: no rollback, prints the command" || bad "no-rollback mode: $out"

reset; echo old1111 > "$st/origin"; echo old1111 > "$st/unhealthy"
out=$(deploy); code=$?
[ $code -ne 0 ] && [ "$(grep -c '^verify' "$st/log")" -eq 1 ] && ok "same version redeployed and failing: nothing to roll back to" || bad "same-version: $out"

[ "$fails" -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
