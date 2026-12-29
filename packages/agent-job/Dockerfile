# Agent job image. Build from the repository root:
#   docker build -f packages/agent-job/Dockerfile -t centaur-agent-job .
# No secrets here: the job key, the GitHub token and the prompt arrive at run time.

# node:24-slim, pinned by digest.
# TODO(maintainer): replace the placeholder digest with the current `node:24-slim` digest
# (`docker buildx imagetools inspect node:24-slim`); the build fails until you do.
FROM node:24-slim@sha256:0000000000000000000000000000000000000000000000000000000000000000

ARG GH_VERSION=2.108.0
ARG GH_SHA256_AMD64=09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e
ARG GH_SHA256_ARM64=46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02

# git and ca-certificates stay; curl is only needed to download gh, so it is removed in the same layer.
RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends git ca-certificates curl; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
      amd64) sha="$GH_SHA256_AMD64" ;; \
      arm64) sha="$GH_SHA256_ARM64" ;; \
      *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/gh.tar.gz "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${arch}.tar.gz"; \
    echo "${sha}  /tmp/gh.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/gh.tar.gz -C /tmp; \
    install -m 0755 "/tmp/gh_${GH_VERSION}_linux_${arch}/bin/gh" /usr/local/bin/gh; \
    rm -rf /tmp/gh.tar.gz "/tmp/gh_${GH_VERSION}_linux_${arch}"; \
    apt-get purge -y --auto-remove curl; \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/agent-job/package.json packages/agent-job/
# The other workspaces' manifests are needed so the lock file matches; only agent-job is installed.
COPY packages/ai-proxy/package.json packages/ai-proxy/
COPY packages/egress-proxy/package.json packages/egress-proxy/
COPY packages/orchestrator/package.json packages/orchestrator/
RUN npm ci --omit=dev -w @centaur/agent-job
COPY packages/agent-job/tsconfig.json packages/agent-job/tsconfig.build.json packages/agent-job/
COPY packages/agent-job/src packages/agent-job/src
# Build with tsc in a throwaway copy that has the dev dependencies; keep only dist/ in the final image.
RUN cp -r /app /build && cd /build && npm ci -w @centaur/agent-job \
    && npm run build -w @centaur/agent-job \
    && cp -r packages/agent-job/dist /app/packages/agent-job/dist \
    && rm -rf /build

ENV PATH="/app/node_modules/.bin:${PATH}" \
    HOME=/home/node
RUN mkdir -p /work /home/node && chown 1000:1000 /work /home/node
USER 1000
WORKDIR /work
ENTRYPOINT ["node", "/app/packages/agent-job/dist/main.js"]
