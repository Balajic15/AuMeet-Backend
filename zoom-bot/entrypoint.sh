#!/bin/sh
# Maaya's Zoom bot: an audio system for the Zoom SDK (a silent PulseAudio – all real audio goes through raw data),
# Zoom's per-user settings, then the bot (agent/src/zoom/main.ts).
set -e

mkdir -p "$HOME/.config"
# The SDK reads its audio settings here; "default" = the PulseAudio below.
printf '[General]\nsystem.audio.type=default\n' > "$HOME/.config/zoomus.conf"

# A per-user PulseAudio with a null sink and source (no sound card in a container).
pulseaudio -D --exit-idle-time=-1 --system=false --disallow-exit \
  --load="module-null-sink sink_name=maaya_out" \
  --load="module-null-source source_name=maaya_in" 2>/dev/null || pulseaudio -D --exit-idle-time=-1
pactl set-default-sink maaya_out 2>/dev/null || true
pactl set-default-source maaya_in 2>/dev/null || true

exec node dist/zoom/main.js
