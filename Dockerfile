# syntax=docker/dockerfile:1.7
# One image recipe for every service: docker build --build-arg SERVICE=orders .

FROM node:22-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /repo

FROM base AS build
ARG SERVICE
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/platform/package.json packages/platform/
COPY services/${SERVICE}/package.json services/${SERVICE}/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter @orderly/${SERVICE}...
COPY packages packages
COPY services/${SERVICE} services/${SERVICE}
RUN pnpm --filter @orderly/${SERVICE}... build \
 && pnpm --filter @orderly/${SERVICE} deploy --prod /out

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
# The same image runs the service (default) and its migrations (node dist/migrate.js).
CMD ["node", "dist/main.js"]
