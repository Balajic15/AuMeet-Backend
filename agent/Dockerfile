# AuMeet AI agent (LiveKit Agents worker).
# Debian (glibc) on purpose: @livekit/rtc-node's native bindings and onnxruntime have no musl/Alpine builds.

# ---------- build ----------
FROM node:24-bookworm-slim AS build
WORKDIR /app
ENV MONGOMS_DISABLE_POSTINSTALL=1
COPY package.json package-lock.json ./
COPY scripts ./scripts
RUN npm ci && node scripts/patch-deepgram-speakers.mjs
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---------- runtime ----------
FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
# CA certificates for TLS to LiveKit Cloud, Deepgram, Google and Cartesia.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY scripts ./scripts
# Speaker ids for shared devices (scripts/patch-deepgram-speakers.mjs); runs even if install scripts are skipped.
RUN npm ci --omit=dev && node scripts/patch-deepgram-speakers.mjs && npm cache clean --force
# Speaker-embedding model for shared devices (WeSpeaker ResNet34, CC-BY-4.0), checksum-verified.
RUN node scripts/download-speaker-model.mjs
COPY --from=build /app/dist ./dist
# Spool for transcript lines the database did not take (a volume in docker-compose.yml).
RUN mkdir -p /app/spool && chown node:node /app/spool && chmod 700 /app/spool

USER node
# The worker connects out to LiveKit; nothing needs to reach it from outside.
CMD ["node", "dist/main.js", "start"]
