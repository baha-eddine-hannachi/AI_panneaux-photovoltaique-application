# Build context: repository root (docker compose sets it).
FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/backend/package.json apps/backend/
# The root prepare hook installs Git hooks; it is not needed in a container.
RUN npm ci -w @pv/backend --include-workspace-root=false --ignore-scripts --no-audit --no-fund
COPY packages/shared packages/shared
COPY apps/backend apps/backend
WORKDIR /app/apps/backend
RUN mkdir -p /app/apps/backend/data && chown -R node:node /app/apps/backend/data
USER node
EXPOSE 4000
HEALTHCHECK --interval=10s --timeout=3s --retries=6 CMD wget -qO- http://127.0.0.1:4000/health || exit 1
CMD ["npx", "tsx", "src/index.ts"]
