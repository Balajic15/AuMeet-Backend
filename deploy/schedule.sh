#!/usr/bin/env bash
# AuMeet on/off hours (India time), run by cron every 10 minutes:
#   Mon-Fri 01:00-19:00 IST  everything down (stopped only once no meeting is live) except Caddy, which answers the
#                            domain with "The Server is currently down. Please check again later." (deploy/Caddyfile)
#   Mon-Fri 19:00-01:00 IST  up
#   Sat-Sun                  up all day
# Install on the host:  cp deploy/schedule.sh ~/aumeet-schedule.sh && (crontab -l; echo '*/10 * * * * $HOME/aumeet-schedule.sh') | crontab -
set -uo pipefail
cd "$HOME/aumeet" || exit 1
compose() { docker compose --profile https --profile zoom "$@"; }
log() { echo "$(TZ=Asia/Kolkata date '+%F %T IST') $*" >> "$HOME/aumeet-schedule.log"; }

dow=$(TZ=Asia/Kolkata date +%u)   # 1=Mon .. 7=Sun
hour=$(TZ=Asia/Kolkata date +%H)
h=$((10#$hour))
if [ "$dow" -le 5 ] && [ "$h" -ge 1 ] && [ "$h" -lt 19 ]; then want=down; else want=up; fi

running=$(compose ps -q --status running | wc -l)
# Everything but Caddy, which stays up to show the "down" page.
app=$(compose config --services | grep -vx caddy)
app_running=$(compose ps -q --status running $app | wc -l)
if [ "$want" = up ] && [ "$running" -lt "$(compose config --services | wc -l)" ]; then
  compose start >/dev/null 2>&1 && log "started ($running were running)" || log "start FAILED"
elif [ "$want" = down ] && [ "$app_running" -gt 0 ]; then
  out=$(compose exec -T server node dist/scripts/live-rooms.js 2>/dev/null | grep -oE '^[0-9]+ live meeting')
  n=${out%% *}
  # No running server = nothing can be serving a meeting.
  [ -z "$(compose ps -q --status running server)" ] && n=0
  if [ "${n:-x}" = 0 ]; then
    # shellcheck disable=SC2086
    compose stop $app >/dev/null 2>&1 && log "stopped (Caddy shows the down page)" || log "stop FAILED"
  else
    log "stop postponed: ${n:-unknown} live meeting(s); retrying in 10 min"
  fi
fi
