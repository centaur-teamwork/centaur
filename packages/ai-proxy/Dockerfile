# AI proxy image. Build from the repository root:
#   docker build -f packages/ai-proxy/Dockerfile -t centaur-ai-proxy .
# No secrets here: UPSTREAM_API_KEY and JOB_KEY_SECRET arrive as environment variables at run time.

# node:24-slim, pinned by digest (the same as the other images).
FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/ai-proxy/package.json packages/ai-proxy/
# The other workspaces' manifests are needed so the lock file matches.
COPY packages/agent-job/package.json packages/agent-job/
COPY packages/egress-proxy/package.json packages/egress-proxy/
COPY packages/orchestrator/package.json packages/orchestrator/
COPY packages/ai-proxy/tsconfig.json packages/ai-proxy/tsconfig.build.json packages/ai-proxy/
COPY packages/ai-proxy/src packages/ai-proxy/src
# Build with tsc in a throwaway copy that has the dev dependencies; keep only dist/ in the final image.
# The proxy has no runtime dependencies, so nothing else is installed.
RUN cp -r /app /build && cd /build && npm ci --include-workspace-root -w @centaur/ai-proxy \
    && npm run build -w @centaur/ai-proxy \
    && mkdir -p /app/dist && cp -r packages/ai-proxy/dist/. /app/dist/ \
    && rm -rf /build /app/packages /app/package-lock.json /app/tsconfig.base.json

ENV PORT=8080
EXPOSE 8080
USER 1000
ENTRYPOINT ["node", "/app/dist/main.js"]
