# syntax=docker/dockerfile:1

# ---------- 1. Build: compile TypeScript and the dashboard ----------
# Debian (not Alpine) here: the TypeScript and Vite compilers ship native binaries built for glibc.
FROM node:22-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY dashboard/package.json dashboard/package-lock.json ./dashboard/
RUN npm --prefix dashboard ci

COPY . .
RUN npm run build && npm run dashboard:build

# ---------- 2. Run: only what production needs ----------
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY --from=build /app/dashboard/dist ./dashboard/dist
COPY migrations ./migrations

# Don't run as root inside the container.
USER node
EXPOSE 3000

# Apply pending migrations, then start the API. Migrations are safe to run on every start:
# they're advisory-locked and skip files that were already applied.
# The worker uses the same image:  docker run ... node dist/worker.js
CMD ["sh", "-c", "node dist/db/migrate.js && node dist/index.js"]
