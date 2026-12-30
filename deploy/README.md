# Deploying Centaur to Kubernetes

Plain manifests, applied with the Kustomize built into kubectl. No Helm, no other tools.

## What gets created (namespace `centaur`)

| Folder | Contents |
|---|---|
| `namespace/` | The namespace (Pod Security `restricted`, enforced and warned, latest version) and the NetworkPolicies |
| `ai-proxy/` | ServiceAccount, ConfigMap (non-secret settings), one-replica Deployment, Service (port 8080) |
| `egress-proxy/` | ServiceAccount, ConfigMap `centaur-egress-allowlist` (empty), one-replica Deployment, Service (port 3128) |
| `orchestrator/rbac.yaml` | ServiceAccount `centaur-orchestrator`, a Role and a RoleBinding in `centaur`: jobs (create, get, list, delete), configmaps and secrets (create, get, patch, delete; no list), pods (get, list). No ClusterRole. The orchestrator's own Deployment is not here yet. |
| `agent-job/job.yaml` | A **template** for the orchestrator. It is not applied by `kubectl apply -k`. The placeholders are listed at the top of the file. It has no `ttlSecondsAfterFinished`: Centaur deletes its jobs itself, always after posting the result or the note that ended them, so a finished job is never started again by a cleanup. |

Network policies: everything is denied by default, both ways. Agent jobs (label `app.kubernetes.io/name: centaur-agent-job`)
may reach only DNS, the AI proxy (8080) and the egress proxy (3128). Each proxy accepts traffic only from agent jobs on its
port, and may reach only DNS and port 443 outside the private ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`,
`169.254.0.0/16`, `100.64.0.0/10`).

Each agent job gets 1 GiB for `home`, 4 GiB for `work` and 2 GiB for `tmp` (a 200 MiB `/tmp` got jobs evicted in #22), with an
ephemeral-storage limit of 8 GiB.

**NetworkPolicies need a CNI that enforces them.** Without one they are accepted and silently do nothing. kind's default
CNI (kindnet) enforces them in current kind versions. On kind under WSL, the `nfnetlink_queue` kernel module must be
loaded (`sudo modprobe nfnetlink_queue`), or the policies are silently not enforced. The agent job refuses to start while
direct egress is still open, so a missing policy shows up as a failed job, not as silent access.

## Build the images and load them into kind

From the repository root, on a machine with Docker (not inside an agent job):

```sh
docker build -f packages/ai-proxy/Dockerfile -t centaur-ai-proxy:dev .
docker build -f packages/egress-proxy/Dockerfile -t centaur-egress-proxy:dev .
docker build -f packages/agent-job/Dockerfile -t centaur-agent-job:dev .
for i in centaur-ai-proxy centaur-egress-proxy centaur-agent-job; do kind load docker-image $i:dev; done
```

(Add `--name <cluster>` to `kind load` if your cluster isn't called `kind`.) To use other names or tags, add an `images:`
entry to `deploy/kustomization.yaml`; see the comment there.

## Create the Secrets

The manifests reference the Secret `centaur-ai-proxy` but never contain it. Create it first:

```sh
kubectl create namespace centaur --dry-run=client -o yaml | kubectl apply -f -   # only if the namespace doesn't exist yet
kubectl -n centaur create secret generic centaur-ai-proxy \
  --from-literal=UPSTREAM_API_KEY='<the model key>' \
  --from-literal=JOB_KEY_SECRET="$(openssl rand -hex 32)"
```

Each agent job also reads its own GitHub token Secret (key `git-token`, mounted at `/var/run/centaur`) and its own job key
Secret (key `job-key`); the orchestrator creates those for every job.

## Apply

```sh
kubectl apply -k deploy/
kubectl -n centaur get pods
```

Edit the model, prices and limits in `ai-proxy/configmap.yaml` (a comment shows the gateway form of `UPSTREAM_URL`), and the
allowed hosts in `egress-proxy/configmap.yaml`.

## Checks

`npm test` runs `deploy/tests/manifests.test.ts`, which parses every file under `deploy/` and checks container security
settings, resource limits, the job's `tmp` size and ephemeral-storage limit, default-deny, the agent egress rules and that
no Secret with data is committed. It does not need a cluster. `kubectl kustomize deploy/` is the by-hand check that the
kustomization builds.
