#!/usr/bin/env bash
# Tests for deploy/monitor.sh with a fake `docker` and fake /proc files:  bash deploy/tests/monitor.test.sh
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
script="$here/../monitor.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fails=$((fails + 1)); }

# fake docker: `docker stats --no-stream --format ...` as production printed it (2026-12-09)
mkdir -p "$tmp/bin" "$tmp/proc/pressure"
cat > "$tmp/bin/docker" <<'D'
#!/usr/bin/env bash
[ "$1" = stats ] || exit 1
printf '%s\n' 'aumeet-maaya-1|0.32%|142.6MiB / 1.465GiB' 'aumeet-agent-1|2.20%|249.8MiB / 1.792GiB' 'aumeet-worker-1|0.32%|109.4MiB / 768MiB' 'aumeet-redis-cache-1|0.60%|5.305MiB / 192MiB' 'aumeet-agent-2|1.00%|1.2GiB / 1.792GiB' 'aumeet-web-1|0.00%|4.535MiB / 1.792GiB'
D
chmod +x "$tmp/bin/docker"
printf 'MemTotal:        1878016 kB\nMemAvailable:     648192 kB\nSwapTotal:       4194300 kB\nSwapFree:        4002816 kB\n' > "$tmp/proc/meminfo"
printf 'some avg10=1.50 avg60=0.75 avg300=0.10 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n' > "$tmp/proc/pressure/memory"
export PATH="$tmp/bin:$PATH" MONITOR_DIR="$tmp/metrics" MONITOR_PROC="$tmp/proc"

MONITOR_NOW=2026-12-09T17:16 bash "$script" sample || bad "sample exits 0"
f="$tmp/metrics/2026-12-09.tsv"
[ -f "$f" ] && ok "writes the day's file" || bad "writes the day's file"
grep -qP '^2026-12-09T17:16\tagent\t2.20\t250$' "$f" && ok "one line per service: time, service, cpu %, memory MB" || bad "service line (got: $(grep agent "$f" | head -1))"
grep -qP '^2026-12-09T17:16\tredis-cache\t0.60\t5$' "$f" && ok "service names keep their dashes" || bad "redis-cache line"
grep -qP '^2026-12-09T17:16\tagent\t1.00\t1229$' "$f" && ok "GiB converted; a second agent (drain) counted under the same service" || bad "GiB conversion (got: $(grep -c agent "$f") agent lines)"
grep -qP '^2026-12-09T17:16\thost:available\t-\t633$' "$f" && ok "host available memory" || bad "host available"
grep -qP '^2026-12-09T17:16\thost:swap-used\t-\t187$' "$f" && ok "host swap used" || bad "host swap"
grep -qP '^2026-12-09T17:16\thost:pressure\t0.75\t-$' "$f" && ok "memory pressure (avg60 %)" || bad "pressure"

# a busier minute, then the report
sed -i 's/249.8MiB/612.0MiB/; s/648192/204800/' "$tmp/bin/docker" "$tmp/proc/meminfo"
MONITOR_NOW=2026-12-09T17:17 bash "$script" sample
out=$(MONITOR_NOW=2026-12-09T18:00 bash "$script" report 1)
echo "$out" | grep -qE '^agent +peak +1841 MB at 2026-12-09T17:17' && ok "report: peak memory per service (two agent containers in one minute add up)" || bad "report peak (got: $(echo "$out" | grep agent))"
echo "$out" | grep -qE '^web +peak .*cpu peak 0%$' && ok "report: an idle service shows 0 % CPU" || bad "idle cpu (got: $(echo "$out" | grep web))"
echo "$out" | grep -qE '^host:available +lowest +200 MB' && ok "report: lowest available memory" || bad "report lowest available (got: $(echo "$out" | grep available))"

# old files are deleted after MONITOR_KEEP_DAYS
touch -d '20 days ago' "$tmp/metrics/2026-11-19.tsv" && [ -f "$tmp/metrics/2026-11-19.tsv" ] || bad "could not create an old file"
MONITOR_NOW=2026-12-09T17:18 bash "$script" sample
[ ! -f "$tmp/metrics/2026-11-19.tsv" ] && ok "deletes files older than 14 days" || bad "old files kept"

# docker unavailable: host lines still written, exit 0 (cron must not spam)
printf '#!/usr/bin/env bash\nexit 1\n' > "$tmp/bin/docker"
MONITOR_NOW=2026-12-09T17:19 bash "$script" sample && grep -qP '^2026-12-09T17:19\thost:available' "$f" && ok "docker down: host lines still written" || bad "docker down"

# Grafana push: off without the two files; with them, curl gets the header from the file (never on the command line)
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$@" > "$CURL_ARGS"; cat > "$CURL_BODY"\n' > "$tmp/bin/curl"
chmod +x "$tmp/bin/curl"
export CURL_ARGS="$tmp/curl-args" CURL_BODY="$tmp/curl-body" MONITOR_OTLP_DIR="$tmp/otlp"
cat > "$tmp/bin/docker" <<'D'
#!/usr/bin/env bash
printf '%s\n' 'aumeet-agent-1|2.20%|249.8MiB / 1.792GiB' 'aumeet-agent-2|1.00%|1.2GiB / 1.792GiB' 'aumeet-redis-cache-1|0.60%|5.305MiB / 192MiB'
D
MONITOR_NOW=2026-12-09T17:20 bash "$script" sample
[ ! -f "$CURL_ARGS" ] && ok "push: nothing sent without ~/.aumeet-otlp" || bad "push sent without configuration"
mkdir -p "$tmp/otlp" && echo 'http://plain.example/otlp' > "$tmp/otlp/endpoint" && echo 'Authorization: Basic c2VjcmV0' > "$tmp/otlp/headers"
MONITOR_NOW=2026-12-09T17:21 bash "$script" sample
[ ! -f "$CURL_ARGS" ] && ok "push: an http:// endpoint is refused (the header is a credential)" || bad "push to http"
echo 'https://otlp.example/otlp' > "$tmp/otlp/endpoint"
MONITOR_NOW=2026-12-09T17:22 bash "$script" sample || bad "sample with push exits 0"
grep -qx 'https://otlp.example/otlp/v1/metrics' "$CURL_ARGS" && ok "push: posts to <endpoint>/v1/metrics" || bad "push url (got: $(cat "$CURL_ARGS" 2>/dev/null | tr '\n' ' '))"
grep -qx "@$tmp/otlp/headers" "$CURL_ARGS" && ! grep -q 'c2VjcmV0' "$CURL_ARGS" && ok "push: credential read from the file, not on the command line" || bad "push header handling"
body=$(cat "$CURL_BODY")
echo "$body" | python -c 'import json,sys; json.load(sys.stdin)' 2>/dev/null && ok "push: valid JSON" || bad "push body is not JSON: $body"
echo "$body" | grep -q '"name":"aumeet_container_memory_bytes"' && echo "$body" | grep -q "\"asDouble\":$((1479 * 1048576)),\"timeUnixNano\":\"[0-9]*\",\"attributes\":\[{\"key\":\"container\",\"value\":{\"stringValue\":\"agent\"}}" && ok "push: container memory in bytes, two agents add up" || bad "push container memory: $body"
echo "$body" | grep -q '"stringValue":"redis-cache"' && echo "$body" | grep -q '"name":"aumeet_host_swap_used_bytes"' && echo "$body" | grep -q '"stringValue":"host"' && ok "push: every container, host memory and swap, service host" || bad "push contents"
printf '#!/usr/bin/env bash\nexit 7\n' > "$tmp/bin/curl"
MONITOR_NOW=2026-12-09T17:23 bash "$script" sample && ok "push: a failing curl never fails the sample" || bad "failing curl failed the sample"

[ "$fails" -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
