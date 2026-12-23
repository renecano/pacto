# syntax=docker/dockerfile:1.7
# Pacto server + dashboard in one image. Build: docker build -t pacto .
ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-slim AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true NEXT_TELEMETRY_DISABLED=1
RUN corepack enable
WORKDIR /repo
# Manifests first so the dependency layer is cached across source changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/radar/package.json packages/radar/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/cli/package.json apps/cli/
COPY tests/e2e/package.json tests/e2e/
COPY bench/package.json bench/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter @pacto/web build && pnpm --filter @pacto/server build
# Self-contained production tree for the server: its npm deps, no dev deps.
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm --filter @pacto/server deploy --legacy --prod /out \
 && rm -rf /out/src /out/test \
 && cp -r apps/server/dist /out/dist \
 && cp -r apps/web/out /out/dist/public

FROM node:${NODE_VERSION}-slim AS runtime
# DATABASE_URL defaults to a libSQL file on the /data volume (self-hosting);
# in production (Fly.io) it is a Turso libsql:// URL set as a secret.
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0 DATABASE_URL=file:/data/pacto.db
WORKDIR /app
COPY --from=build --chown=node:node /out ./
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
