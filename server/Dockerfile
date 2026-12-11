# API + background worker (same image, different command – see docker-compose.yml)
# Build context: the repository root (the server compiles ../shared, the AI code it shares with the agent);
# .dockerignore keeps it to what the images need.

# ---------- build ----------
FROM node:24-bookworm-slim AS build
WORKDIR /app/server
# Dev-only in-memory MongoDB for tests would download a ~100 MB mongod binary – skip it.
ENV MONGOMS_DISABLE_POSTINSTALL=1
COPY server/package.json server/package-lock.json ./
RUN npm ci
COPY shared /app/shared
COPY server/tsconfig.json ./
COPY server/src ./src
# → dist/server/src (this app) and dist/shared
RUN npm run build

# ---------- runtime ----------
FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
# Same relative places as in the repository (server/src ↔ shared), so `node dist/index.js` and dist/scripts/* keep
# their paths: the app in /app/dist, the shared code in /shared, which finds the app's modules through /node_modules.
COPY --from=build /app/server/dist/server/src ./dist
COPY --from=build /app/server/dist/shared /shared
COPY shared/package.json /shared/package.json
RUN ln -s /app/node_modules /node_modules
# Mount point of the agent's transcript spool (shared volume; same uid as the agent's node user, owner-only files).
RUN mkdir -p /spool && chown node:node /spool && chmod 700 /spool

USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://localhost:4000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
