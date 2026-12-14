# Build context: repository root.
#   runner  (default) the web app, a Next.js standalone server
#   migrate           one-off job: applies database migrations (needs DATABASE_URL, and
#                     DIRECT_DATABASE_URL when DATABASE_URL points at a transaction pooler)
#   builder           build stage; also used by the storage-setup job
FROM node:22-bookworm-slim AS base
ENV NEXT_TELEMETRY_DISABLED=1

FROM base AS builder
# Prisma's migration engine needs OpenSSL.
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
RUN npm install --global pnpm@10.28.0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/web/package.json apps/web/
COPY apps/processor/package.json apps/processor/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile
COPY scripts/next-with-env.mjs scripts/
COPY apps/web apps/web
COPY packages/shared packages/shared
RUN pnpm --filter @clipping/web run build

FROM builder AS migrate
ENV NODE_ENV=production
CMD ["pnpm", "--filter", "@clipping/web", "run", "db:deploy"]

FROM base AS runner
ARG APP_RELEASE=""
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 APP_ENV=production LOG_FORMAT=json \
    APP_RELEASE=${APP_RELEASE}
WORKDIR /app
COPY --from=builder --chown=node:node /app/apps/web/.next/standalone ./
COPY --from=builder --chown=node:node /app/apps/web/.next/static ./apps/web/.next/static
USER node
EXPOSE 3000
# Liveness only: it does not depend on the database, so an outage elsewhere does not mark the
# web container unhealthy. Use /api/health/ready for load balancers and deployment gates.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=4 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# Next.js drains in-flight requests on SIGTERM. Run with an init process (docker --init, or
# `init: true` in Compose) so signals and zombie processes are handled.
STOPSIGNAL SIGTERM
CMD ["node", "apps/web/server.js"]
