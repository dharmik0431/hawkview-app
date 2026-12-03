FROM node:22-slim AS builder

WORKDIR /app
ENV DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build

RUN apt-get update -y \
    && apt-get install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY prisma ./prisma
COPY prisma.config.ts tsconfig.json ./
COPY src ./src
# `npm run build` begins with `tsc -p tsconfig.json --noEmit`, whose program is
# `src/**/*.ts`. One file in that program -- the HAW-70 mixed-version witness --
# imports its materializer from `scripts/`, so without this the image build
# typechecks a program it cannot resolve and fails on TS2307 while the identical
# CI typecheck passes. Copied into the BUILDER only: the runtime stage still
# takes just the three scripts it actually runs, so the shipped image is
# unchanged.
COPY scripts ./scripts

RUN npm run db:generate
RUN npm run build

FROM node:22-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

RUN apt-get update -y \
    && apt-get install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/prisma.config.ts ./prisma.config.ts
COPY --from=builder /app/dist ./dist
COPY scripts/trigger-scheduled-sync.mjs ./scripts/trigger-scheduled-sync.mjs
COPY scripts/scheduled-sync-trigger.mjs ./scripts/scheduled-sync-trigger.mjs
COPY scripts/prepare-geolite.mjs ./scripts/prepare-geolite.mjs

EXPOSE 8080

# Apply committed Prisma migrations before accepting requests. Container hosts
# may start more than one instance at a time; Prisma serializes migrations with
# a PostgreSQL advisory lock, so concurrent starts remain safe.
CMD ["sh", "-c", "node scripts/prepare-geolite.mjs && npm run db:migrate:deploy && exec node dist/main.js"]
