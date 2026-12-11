# Maaya's Zoom bot: the agent (Node, agent/) running directly behind the native Zoom Meeting SDK program
# (zoom-bot/native). No LiveKit. Linux arm64: the SDK in zoom-bot/sdk/ is Zoom's arm64 build (the server is aarch64),
# 7.2.1 or later (7.1.x arm64 never answers SDKAuth).
# Build context: the repository root (docker-compose.yml → maaya); .dockerignore keeps it to what the images need
# (here agent/, shared/ – the AI code the agent shares with the server – and zoom-bot/).
#
# The SDK runs on Ubuntu 22.04: on Debian 12 (GLib 2.74) the arm64 SDK signs in and then never gets past
# "connecting" – not even "meeting does not exist" – while on Ubuntu 22.04 (GLib 2.72, what the SDK bundles) the same
# program and SDK answer within ~2 s. Node and the agent's modules come from the official Debian-based Node image
# (prebuilt binaries; nothing is compiled), copied in.

# ---------- native Zoom program ----------
FROM ubuntu:22.04 AS native
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends cmake g++ make xz-utils && rm -rf /var/lib/apt/lists/*
# Zoom's SDK (downloaded from the Zoom Marketplace; never committed).
COPY zoom-bot/sdk/zoom-meeting-sdk-linux_*.tar.xz /tmp/sdk.tar.xz
RUN mkdir -p /sdk && tar -xJf /tmp/sdk.tar.xz -C /sdk && rm /tmp/sdk.tar.xz
WORKDIR /build
COPY zoom-bot/native ./
RUN cmake -S . -B out -DZOOM_SDK_DIR=/sdk -DCMAKE_BUILD_TYPE=Release && cmake --build out -j2

# ---------- agent ----------
FROM node:24-bookworm-slim AS agent
WORKDIR /app/agent
ENV MONGOMS_DISABLE_POSTINSTALL=1
COPY agent/package.json agent/package-lock.json ./
COPY agent/scripts ./scripts
RUN npm ci && node scripts/patch-deepgram-speakers.mjs
COPY shared /app/shared
COPY agent/tsconfig.json ./
COPY agent/src ./src
# → dist/agent/src (the agent) and dist/shared
RUN npm run build

# ---------- runtime modules + speaker model ----------
FROM node:24-bookworm-slim AS deps
WORKDIR /app
ENV MONGOMS_DISABLE_POSTINSTALL=1
COPY agent/package.json agent/package-lock.json ./
COPY agent/scripts ./scripts
RUN npm ci --omit=dev && node scripts/patch-deepgram-speakers.mjs && npm cache clean --force
# Speaker-embedding model for shared devices (checksum-verified), as in the agent image.
RUN node scripts/download-speaker-model.mjs

# ---------- runtime ----------
FROM ubuntu:22.04
ENV DEBIAN_FRONTEND=noninteractive NODE_ENV=production
# TLS to the AI services; PulseAudio: the SDK needs an audio system even though all audio goes through raw data;
# the rest are libraries libmeetingsdk.so links against (checked with ldd below).
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates pulseaudio \
      libx11-xcb1 libxcb-xfixes0 libxcb-shape0 libxcb-shm0 libxcb-randr0 libxcb-image0 libxcb-keysyms1 libxcb-xtest0 \
      libxcb-xinerama0 libxcb-icccm4 libxkbcommon-x11-0 libdbus-1-3 libgbm1 libgl1 libegl1 libdrm2 libxfixes3 \
      libgssapi-krb5-2 libcurl4 libssl3 libasound2 libpulse0 libsm6 libice6 libxrender1 libfontconfig1 libfreetype6 \
      libatomic1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 1000 --shell /bin/sh node
COPY --from=deps /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=native /sdk /app/zoom-native
COPY --from=native /build/out/zoom-bot /app/zoom-native/zoom-bot
# Every library the program needs must resolve now, not when the first meeting starts.
RUN missing="$(ldd /app/zoom-native/zoom-bot /app/zoom-native/libmeetingsdk.so /usr/local/bin/node | grep 'not found' || true)"; \
    if [ -n "$missing" ]; then echo "missing libraries:"; echo "$missing"; exit 1; fi
COPY agent/package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/models ./models
# As in the agent image: the app in /app/dist, the shared code in /shared (finds the modules through /node_modules).
COPY --from=agent /app/agent/dist/agent/src ./dist
COPY --from=agent /app/agent/dist/shared /shared
COPY shared/package.json /shared/package.json
COPY zoom-bot/entrypoint.sh /app/entrypoint.sh
RUN chmod 755 /app/entrypoint.sh && ln -s /app/node_modules /node_modules && mkdir -p /app/spool && chown node:node /app/spool && chmod 700 /app/spool \
    && node -e "require('node:fs').accessSync('/app/models/wespeaker-resnet34.onnx')"
USER node
ENV ZOOM_NATIVE_BIN=/app/zoom-native/zoom-bot
# The bot only connects out (AuMeet's internal API on the Docker network, Zoom, the AI services).
CMD ["/app/entrypoint.sh"]
