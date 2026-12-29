# Egress proxy image. Build from the repository root:
#   docker build -f packages/egress-proxy/Dockerfile -t centaur-egress-proxy .
# No secrets here: the allowlist file is mounted at run time (CENTAUR_ALLOWED_HOSTS_FILE).

# node:24-slim, pinned by digest (the same as the agent job image).
FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/egress-proxy/package.json packages/egress-proxy/
# The other workspaces' manifests are needed so the lock file matches.
COPY packages/agent-job/package.json packages/agent-job/
COPY packages/ai-proxy/package.json packages/ai-proxy/
COPY packages/orchestrator/package.json packages/orchestrator/
COPY packages/egress-proxy/tsconfig.json packages/egress-proxy/tsconfig.build.json packages/egress-proxy/
COPY packages/egress-proxy/src packages/egress-proxy/src
# Build with tsc in a throwaway copy that has the dev dependencies; keep only dist/ in the final image.
# The proxy has no runtime dependencies, so nothing else is installed.
RUN cp -r /app /build && cd /build && npm ci --include-workspace-root -w @centaur/egress-proxy \
    && npm run build -w @centaur/egress-proxy \
    && mkdir -p /app/dist && cp -r packages/egress-proxy/dist/. /app/dist/ \
    && rm -rf /build /app/packages /app/package-lock.json /app/tsconfig.base.json

ENV CENTAUR_PORT=3128
EXPOSE 3128
USER 1000
ENTRYPOINT ["node", "/app/dist/main.js"]
