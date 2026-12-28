# --- deps: only package files, so this layer caches until deps change ---
# Node 22 is required by better-sqlite3 v13 — v20 loads its musl prebuild
# but segfaults on the first DB call.
FROM node:22-alpine AS deps
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm ci

# --- build: bring in the source, produce .next ---
FROM node:22-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

# --- prod deps: installed apart so the compiler stays out of the runtime ---
# `npm ci` re-runs better-sqlite3's install script; if the prebuild download
# fails, it falls back to compiling from source.
FROM deps AS prod-deps
RUN npm ci --omit=dev

# --- runtime: prod deps + built app, nothing else ---
FROM node:22-alpine AS runtime
WORKDIR /app
# npm and yarn aren't used to run the app, and their bundled packages carry
# flaws of their own.
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
# Force IPv4 outbound. Two flags are required:
#   --dns-result-order=ipv4first: return A records before AAAA
#   --no-network-family-autoselection: disable Happy Eyeballs
# The first flag alone is not enough because Node 20+ enables Happy Eyeballs
# by default, which fires SYNs for v4 AND v6 in parallel and takes whichever
# answers first. On hosts whose network has broken IPv6 upstream (Juan's
# laptop), the v6 SYN still "wins" the race often enough to make every
# outbound fetch time out. Both flags together give us pure v4.
ENV NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection"

COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/.next ./.next
COPY --from=build /app/public ./public
# Served at /agent so another machine can install the PC Monitor agent from here.
COPY --from=build /app/agent ./public/agent
COPY --from=build /app/next.config.ts ./next.config.ts

EXPOSE 3000
CMD ["node", "node_modules/next/dist/bin/next", "start", "-H", "0.0.0.0", "-p", "3000"]
