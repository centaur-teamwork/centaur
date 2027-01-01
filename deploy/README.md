# Deploying Centaur to Kubernetes

Plain manifests, applied with the Kustomize built into kubectl. No Helm, no other tools.

## What gets created (namespace `centaur`)

| Folder | Contents |
|---|---|
| `namespace/` | The namespace (Pod Security `restricted`, enforced and warned, latest version) and the NetworkPolicies |
| `ai-proxy/` | ServiceAccount, ConfigMap (non-secret settings), one-replica Deployment, Service (port 8080) |
| `egress-proxy/` | ServiceAccount, ConfigMap `centaur-egress-allowlist` (empty), one-replica Deployment, Service (port 3128) |
| `orchestrator/` | `rbac.yaml`: ServiceAccount `centaur-orchestrator`, a Role and a RoleBinding in `centaur`: jobs (create, get, list, delete), configmaps and secrets (create, get, patch, delete; no list), pods (get, list). No ClusterRole. `configmap.yaml`: its non-secret settings. `deployment.yaml`: the one-replica loop (`Recreate`), the only pod that mounts a service account token. `network-policy.yaml`: no ingress; egress to DNS, GitHub and the API server. |
| `agent-job/job.yaml` | A **template** for the orchestrator. It is not applied by `kubectl apply -k`. The placeholders are listed at the top of the file. It has no `ttlSecondsAfterFinished`: Centaur deletes its jobs itself, always after posting the result or the note that ended them, so a finished job is never started again by a cleanup. |

Network policies: everything is denied by default, both ways. Agent jobs (label `app.kubernetes.io/name: centaur-agent-job`)
may reach only DNS, the AI proxy (8080) and the egress proxy (3128). Each proxy accepts traffic only from agent jobs on its
port (the AI proxy also accepts the orchestrator on 8080, to serve each job's usage record), and may reach only DNS and port 443 outside the private ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`,
`169.254.0.0/16`, `100.64.0.0/10`). The orchestrator accepts no connections. It may reach DNS, port 443 outside the same
private ranges (GitHub), the AI proxy on 8080 (job usage for the status comment), and the Kubernetes API server. The API server's service IP is private, so that rule is a single
`/32` on the API server's real address and port; you set it for your cluster (see below).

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
docker build -f packages/orchestrator/Dockerfile -t centaur-orchestrator:dev .
for i in centaur-ai-proxy centaur-egress-proxy centaur-agent-job centaur-orchestrator; do kind load docker-image $i:dev; done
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

### The orchestrator's Secret

The orchestrator holds the App keys and the signing keys, which must never enter an agent job. They live in the Secret
`centaur-orchestrator` (not in these manifests), mounted read-only as four files. Create each file **outside the
repository**, and use `--from-file` so that no key lands in the repository or in your shell history:

```sh
kubectl -n centaur create secret generic centaur-orchestrator \
  --from-file=orchestrator-app.pem=<path of the orchestrator App's private key> \
  --from-file=agent-app.pem=<path of the agent App's private key> \
  --from-file=orchestrator.key=<path of a file of at least 32 random bytes> \
  --from-file=job-key-secret=<path of a file with the AI proxy's JOB_KEY_SECRET>
```

`orchestrator.key` can be made with `(umask 077; head -c 32 /dev/urandom > <path>)`. **`job-key-secret` must equal
`JOB_KEY_SECRET` in the Secret `centaur-ai-proxy`**, or the AI proxy rejects every job's key (401). To copy it:

```sh
(umask 077; kubectl -n centaur get secret centaur-ai-proxy -o jsonpath='{.data.JOB_KEY_SECRET}' | base64 -d > <path>)
```

Delete the temporary files afterwards.

## Apply

```sh
kubectl apply -k deploy/
kubectl -n centaur get pods
```

The AI proxy reads its ConfigMap only when it starts. After editing `ai-proxy/configmap.yaml`, apply it and run
`kubectl -n centaur rollout restart deployment/centaur-ai-proxy`.

Edit the model, prices and limits in `ai-proxy/configmap.yaml` (a comment shows the gateway form of `UPSTREAM_URL`), and the
allowed hosts in `egress-proxy/configmap.yaml`.

### Set the repository and the API server address

Before applying, edit `orchestrator/configmap.yaml` (or patch it in an overlay): `CENTAUR_REPOSITORY` (`owner/name`),
the two App IDs and bot logins, and `CENTAUR_AGENT_IMAGE` if you use another image name (a Kustomize `images:` entry does
not rewrite it). Also set the git identity of every agent commit: `CENTAUR_GIT_NAME` (the agent App's bot login, for
example `my-team-centaur-agent[bot]`) and `CENTAUR_GIT_EMAIL`, in the form
`<bot user ID>+<agent bot login>@users.noreply.github.com`. GitHub links a commit to the agent bot only with this
email. Find the bot user ID with `gh api 'users/<app-slug>%5Bbot%5D' --jq .id`. Both are required: without them the
orchestrator stops at startup and names the missing setting. **Upgrading:** add both keys to your configmap before you
roll out a version with this change. Then set the API server's address and port in `orchestrator/network-policy.yaml`, in place or with a
Kustomize JSON patch on the policy `orchestrator`:

```sh
kubectl get endpointslices -n default -l kubernetes.io/service-name=kubernetes -o jsonpath='{.items[0].endpoints[0].addresses[0]}:{.items[0].ports[0].port}'
```

The default (`172.18.0.2/32`, TCP 6443) is a typical kind control-plane address. A wrong value shows as request
timeouts in the logs, and no job starts.

### Watch it

```sh
kubectl -n centaur logs -f deploy/centaur-orchestrator
```

Look for `config_loaded` and then `cycle_start` / `cycle_end` lines. A pod stuck in `ContainerCreating` is missing the
Secret or one of its four keys (`kubectl -n centaur describe pod`).

**One orchestrator per repository.** Stop any local `centaur-orchestrator run` (for example on `kubectl proxy`) before
applying, or both will start jobs for the same issues.

## Checks

`npm test` runs `deploy/tests/manifests.test.ts`, which parses every file under `deploy/` and checks container security
settings, resource limits, the job's `tmp` size and ephemeral-storage limit, default-deny, the agent egress rules, the
orchestrator's Deployment, ConfigMap, Secret mounts and network policy, that only the orchestrator mounts a service account
token, and that no Secret is committed. It does not need a cluster. `kubectl kustomize deploy/` is the by-hand check that the
kustomization builds.
