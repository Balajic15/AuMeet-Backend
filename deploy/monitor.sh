#!/usr/bin/env bash
# Resource record for the production host: memory and CPU of every service, plus the host's available memory, swap
# and memory pressure, once a minute – the measured basis for container limits and reservations.
#
#   deploy/monitor.sh sample        one sample (cron, every minute)
#   deploy/monitor.sh report [days] peak / average memory per service, lowest available memory, most swap (default 1)
#
# Install on the host:  (crontab -l; echo '* * * * * bash $HOME/aumeet/deploy/monitor.sh sample') | crontab -
# Files: ~/aumeet-metrics/<YYYY-MM-DD>.tsv (UTC days), tab-separated: time, name, cpu %, memory MB; kept 14 days.
# Reads only: `docker stats` and /proc. Nothing about meetings or their content is recorded.
set -uo pipefail
dir=${MONITOR_DIR:-$HOME/aumeet-metrics}
proc=${MONITOR_PROC:-/proc}
keep=${MONITOR_KEEP_DAYS:-14}
now=${MONITOR_NOW:-$(date -u +%Y-%m-%dT%H:%M)}

sample() {
  mkdir -p "$dir"
  local f="$dir/${now:0:10}.tsv"
  # Containers: "aumeet-agent-1|2.20%|249.8MiB / 1.792GiB" -> "agent 2.20 250" (a second agent while one drains is
  # a second line for the same service).
  timeout 20 docker stats --no-stream --format '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}' 2>/dev/null | awk -F'|' -v t="$now" '
    {
      name = $1; sub(/^[^-]*-/, "", name); sub(/-[0-9]+$/, "", name)
      cpu = $2; sub(/%/, "", cpu)
      split($3, m, " / "); v = m[1]; mb = v + 0
      if (v ~ /GiB/) mb *= 1024; else if (v ~ /KiB/) mb /= 1024; else if (v ~ /[0-9]B$/) mb /= 1048576
      printf "%s\t%s\t%s\t%d\n", t, name, cpu, mb + 0.5
    }' >> "$f"
  # Host (from /proc: inside or outside a container it describes the whole host).
  awk -v t="$now" '
    /^MemAvailable:/ { a = $2 } /^SwapTotal:/ { st = $2 } /^SwapFree:/ { sf = $2 }
    END { printf "%s\thost:available\t-\t%d\n%s\thost:swap-used\t-\t%d\n", t, a / 1024 + 0.5, t, (st - sf) / 1024 + 0.5 }' "$proc/meminfo" >> "$f"
  if [ -r "$proc/pressure/memory" ]; then
    awk -v t="$now" '/^some/ { for (i = 1; i <= NF; i++) if ($i ~ /^avg60=/) { sub(/avg60=/, "", $i); printf "%s\thost:pressure\t%s\t-\n", t, $i } }' "$proc/pressure/memory" >> "$f"
  fi
  find "$dir" -name '*.tsv' -mtime +"$keep" -delete 2>/dev/null
  return 0
}

report() {
  local days=${1:-1} files=()
  for i in $(seq 0 $((days - 1))); do
    local d
    d=$(date -u -d "${now:0:10} -$i day" +%F)
    [ -f "$dir/$d.tsv" ] && files+=("$dir/$d.tsv")
  done
  [ ${#files[@]} -gt 0 ] || { echo "no samples in $dir for the last $days day(s)"; return 1; }
  echo "last $days day(s), $(cat "${files[@]}" | awk -F'\t' '$2 == "host:available"' | wc -l) samples"
  awk -F'\t' '
    $2 == "host:available" { if (!($2 in lo) || $4 < lo[$2]) { lo[$2] = $4; at[$2] = $1 } next }
    $2 == "host:swap-used" { if ($4 > hi[$2]) { hi[$2] = $4; at[$2] = $1 } next }
    $2 == "host:pressure"  { if ($3 + 0 > pr) { pr = $3 + 0; pat = $1 } next }
    {
      key = $2 SUBSEP $1; sum[key] += $4          # two containers of one service in the same minute add up
      if ($3 + 0 > cpu[$2]) cpu[$2] = $3 + 0
    }
    END {
      for (k in sum) { split(k, p, SUBSEP); s = p[1]; n[s]++; tot[s] += sum[k]; if (sum[k] > peak[s]) { peak[s] = sum[k]; when[s] = p[2] } }
      for (s in peak) printf "%-16s peak %5d MB at %s   average %5d MB   cpu peak %s%%\n", s, peak[s], when[s], tot[s] / n[s], cpu[s] + 0
      printf "%-16s lowest %4d MB at %s\n", "host:available", lo["host:available"], at["host:available"]
      printf "%-16s most %6d MB at %s\n", "host:swap-used", hi["host:swap-used"], at["host:swap-used"]
      if (pat != "") printf "%-16s highest %.2f%% at %s\n", "host:pressure", pr, pat
    }' "${files[@]}" | sort
}

case "${1:-}" in
  sample) sample ;;
  report) report "${2:-1}" ;;
  *) echo "usage: $0 sample | report [days]"; exit 2 ;;
esac
