FROM node:24-slim AS frontend
WORKDIR /build/app
COPY app/package*.json ./
RUN npm ci
COPY app/index.html app/tsconfig*.json app/vite.config.ts ./
COPY app/src ./src
COPY app/public ./public
RUN npm run build

FROM node:24-slim AS backend
WORKDIR /build/server
COPY server/package*.json ./
RUN npm ci
COPY server/tsconfig.json ./
COPY server/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production DATABASE_PATH=/data/journal.sqlite RELEASES_DIR=/data/releases BACKUP_DIR=/backups PORT=3000
COPY --from=backend /build/server/package*.json ./
COPY --from=backend /build/server/node_modules ./node_modules
COPY --from=backend /build/server/dist ./dist
COPY --from=frontend /build/app/dist ./public
COPY server/assets ./assets
COPY server/schema.sql ./schema.sql
COPY server/scripts/backup.mjs ./scripts/backup.mjs
RUN mkdir -p /data /data/releases /backups && chown node:node /data /data/releases /backups
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:3000/healthz').then(r => { if (!r.ok) process.exitCode = 1 }).catch(() => { process.exitCode = 1 })"]
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/index.js"]
