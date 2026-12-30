# Orchestrator image. Build from the repository root:
#   docker build -f packages/orchestrator/Dockerfile -t centaur-orchestrator:dev .
# No secrets here: the App keys and the job-key secret are mounted from a Secret at run time (see deploy/README.md).

# node:24-slim, pinned by digest (the same as the other images).
FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/orchestrator/package.json packages/orchestrator/
# The orchestrator imports @centaur/ai-proxy/job-key, so that package ships too.
COPY packages/ai-proxy/package.json packages/ai-proxy/
# The other workspaces' manifests are needed so the lock file matches.
COPY packages/agent-job/package.json packages/agent-job/
COPY packages/egress-proxy/package.json packages/egress-proxy/
# Run-time dependencies only (yaml, and the link to @centaur/ai-proxy).
RUN npm ci --omit=dev -w @centaur/orchestrator
COPY packages/ai-proxy/tsconfig.json packages/ai-proxy/tsconfig.build.json packages/ai-proxy/
COPY packages/ai-proxy/src packages/ai-proxy/src
COPY packages/orchestrator/tsconfig.json packages/orchestrator/tsconfig.build.json packages/orchestrator/
COPY packages/orchestrator/src packages/orchestrator/src
# Build with tsc in a throwaway copy that has the dev dependencies; keep only the dist/ folders.
# The proxy is built first: the orchestrator's types come from its dist/*.d.ts.
RUN cp -r /app /build && cd /build && npm ci --include-workspace-root -w @centaur/orchestrator \
    && npm run build -w @centaur/ai-proxy \
    && npm run build -w @centaur/orchestrator \
    && cp -r packages/ai-proxy/dist /app/packages/ai-proxy/dist \
    && cp -r packages/orchestrator/dist /app/packages/orchestrator/dist \
    && cd /app && rm -rf /build packages/*/src packages/*/tsconfig*.json tsconfig.base.json
COPY prompts/ prompts/
COPY deploy/agent-job/job.yaml deploy/agent-job/job.yaml

USER 1000
ENTRYPOINT ["node", "/app/packages/orchestrator/dist/cli.js"]
