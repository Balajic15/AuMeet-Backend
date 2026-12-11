# AuMeet AI agent (LiveKit Agents worker).
# Build context: the repository root (the agent compiles ../shared, the AI code it shares with the server).
# Debian (glibc) on purpose: @livekit/rtc-node's native bindings and onnxruntime have no musl/Alpine builds.

# ---------- build ----------
FROM node:24-bookworm-slim AS build
WORKDIR /app/agent
ENV MONGOMS_DISABLE_POSTINSTALL=1
COPY agent/package.json agent/package-lock.json ./
COPY agent/scripts ./scripts
RUN npm ci && node scripts/patch-deepgram-speakers.mjs
COPY shared /app/shared
COPY agent/tsconfig.json ./
COPY agent/src ./src
# → dist/agent/src (this app) and dist/shared
RUN npm run build

# ---------- runtime ----------
FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
# CA certificates for TLS to LiveKit Cloud, Deepgram, Google and Cartesia.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY agent/package.json agent/package-lock.json ./
COPY agent/scripts ./scripts
# Speaker ids for shared devices (scripts/patch-deepgram-speakers.mjs); runs even if install scripts are skipped.
RUN npm ci --omit=dev && node scripts/patch-deepgram-speakers.mjs && npm cache clean --force
# Speaker-embedding model for shared devices (WeSpeaker ResNet34, CC-BY-4.0), checksum-verified.
RUN node scripts/download-speaker-model.mjs
# Same relative places as in the repository (agent/src ↔ shared): the app in /app/dist, the shared code in /shared,
# which finds the app's modules through /node_modules.
COPY --from=build /app/agent/dist/agent/src ./dist
COPY --from=build /app/agent/dist/shared /shared
COPY shared/package.json /shared/package.json
RUN ln -s /app/node_modules /node_modules
# Spool for transcript lines the database did not take (a volume in docker-compose.yml).
RUN mkdir -p /app/spool && chown node:node /app/spool && chmod 700 /app/spool

USER node
# The worker connects out to LiveKit; nothing needs to reach it from outside.
CMD ["node", "dist/main.js", "start"]
