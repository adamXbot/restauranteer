# --- build stage ---
FROM node:24-alpine AS build
WORKDIR /app

RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm run build && pnpm prune --prod

# --- runtime stage ---
FROM node:24-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0
ENV VAULT_PATH=/data
ENV VAULT_SUBDIR=Restaurants
# Optional derived-state isolation & polling watcher (set at runtime / in compose):
#   RESTAURANTEER_STATE_DIR=/state  — stores SQLite index + temp files outside /data
#                                     so WAL/temp churn stays out of synced vaults
#                                     (iCloud Drive, Syncthing, Dropbox, Obsidian Sync).
#                                     Left unset by default so existing deploys without
#                                     a /state volume keep their existing index location.
#   WATCH_POLLING=1                 — enables chokidar polling mode (recommended on
#                                     macOS Docker Desktop / VirtioFS and network mounts).
#   WATCH_POLL_INTERVAL_MS=1000     — poll interval in ms (clamped 250..30000).
# Max request body the Node server accepts. adapter-node defaults to 512K,
# which truncates multi-photo visit/dish uploads and surfaces as a generic 400.
ENV BODY_SIZE_LIMIT=64M

COPY --from=build /app/build ./build
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json

# Default vault (/data) and local derived-state (/state) mount points — override in docker-compose
RUN mkdir -p /data /state

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
	CMD wget -qO- http://127.0.0.1:3000/health || exit 1

CMD ["node", "build"]
