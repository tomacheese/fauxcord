# syntax=docker/dockerfile:1

# ===== Stage 1: builder =====
# Stage that installs dependencies
FROM node:26-alpine AS builder

# Tools required for the native better-sqlite3 build (build tools need no version pin)
# hadolint ignore=DL3018
RUN apk add --no-cache python3 make g++

WORKDIR /app

# Install the pnpm version pinned by "packageManager" in package.json so the image cannot drift from it (installed via npm because Node 25+ no longer bundles corepack; a trailing "+sha..." hash is stripped)
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
# hadolint ignore=DL3016
RUN npm install -g "pnpm@$(node -p "require('./package.json').packageManager.split('@')[1].split('+')[0]")"

# Install dependencies (build scripts are allow-listed)
RUN pnpm install --frozen-lockfile

# Compile the TypeScript sources into dist/ (the dev compose service targets this stage and still runs the sources with tsx)
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm run build

# ===== Stage 2: prod-deps =====
# Stage that prunes devDependencies, leaving production dependencies only
# (the built better-sqlite3 binary is a dependency, so it is kept)
FROM builder AS prod-deps
RUN pnpm prune --prod

# ===== Stage 3: runner =====
# Lightweight runtime stage (no build tools or devDependencies)
FROM node:26-alpine AS runner

ENV NODE_ENV=production

WORKDIR /app

# Create a non-root user so the server does not run as root
RUN addgroup -S -g 1001 nodejs && adduser -S discord-mock -u 1001 -G nodejs

# Create the data directory and make it writable by the non-root user
RUN mkdir -p /data/uploads && chown -R discord-mock:nodejs /data

# Copy production dependencies and the compiled output (package.json is needed for "type": "module"); no TypeScript sources or tsconfig
COPY --from=prod-deps --chown=discord-mock:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=discord-mock:nodejs /app/dist ./dist
COPY --from=builder --chown=discord-mock:nodejs /app/package.json ./package.json

USER 1001:1001

EXPOSE 3000

# Healthcheck (start-period is generous because DB initialization slows startup)
# Note: busybox wget resolves localhost to ::1 (IPv6), which cannot reach a
# server listening on IPv4 only, so 127.0.0.1 is explicit
HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
  CMD ["wget", "-qO-", "http://127.0.0.1:3000/_mock/health"]

# Run the compiled output with node (exec form: node is PID 1 and receives signals directly)
CMD ["node", "dist/index.js"]
