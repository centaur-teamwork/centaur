# @centaur/agent-job

Each agent step runs in its own **agent job**: a container that runs the Pi coding agent once with the step's
prompt, then exits. This package is the start program (`src/main.ts`, built to `dist/main.js`) and the image.

## What the job does

In order, when the container starts:

1. **Reads the environment** (below). A missing required variable exits with status 1 and a one-line error that
   never contains the key.
2. **Fails closed on the network.** It tries a direct connection to `1.1.1.1:443` (or `CENTAUR_EGRESS_PROBE`,
   `host:port`) once a second for up to 30 seconds. The first refused, dropped or timed-out attempt means go on
   (the network policy takes a few seconds to apply to a new pod). If connections still succeed after 30 seconds,
   it exits with status 1.
3. **Sets up GitHub access** when `/var/run/centaur/git-token` is readable (see below).
4. **Starts a local relay and writes `$HOME/.pi/agent/models.json`.** The relay listens on `127.0.0.1` only and
   passes Pi's model requests to `CENTAUR_AI_PROXY_URL` unchanged; it keeps only the status and the proxy's JSON
   `error` field of the last failed request (or "unreachable"). The file has the `anthropic` provider pointing at the relay, with
   `apiKey` set to the reference `$CENTAUR_JOB_KEY`. Pi resolves the reference itself; the key is never written
   to the file.
5. **Runs Pi:** `pi --print --offline --no-session --no-mcp --provider anthropic --model <model> [--thinking <level>] -- <prompt>`,
   with Pi's output straight to the container's output, and exits with Pi's exit status.
6. **Says why it failed.** When the job ends without success, it writes one line of at most 200 characters to
   `/dev/termination-log` (the container's termination message), for example
   `AI proxy refused the request (429: [ai-proxy] this job has reached its spend limit)`. It is built only from the
   relay's recorded status and error text and from Pi's exit code or signal, never from Pi's output, and it is
   redacted (GitHub tokens, `sk-` keys, job keys, `Bearer` values, long token-like strings, the job key). A
   failed write is ignored. A successful run writes nothing.

## Environment

| Variable | |
| --- | --- |
| `CENTAUR_PROMPT_FILE` | required: a mounted file with the prompt |
| `CENTAUR_MODEL` | required: the model id |
| `CENTAUR_AI_PROXY_URL` | required: base URL of the AI proxy |
| `CENTAUR_JOB_KEY` | required: the signed job key; Pi reads it from its environment |
| `CENTAUR_THINKING` | optional: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max` |
| `CENTAUR_GIT_NAME`, `CENTAUR_GIT_EMAIL` | optional: git's user name and email. Centaur's job template sets them from the orchestrator's `CENTAUR_GIT_NAME` and `CENTAUR_GIT_EMAIL`; the job itself works without them |
| `CENTAUR_STATUS_REPOSITORY`, `CENTAUR_STATUS_ISSUE`, `CENTAUR_STATUS_BODY` | optional, all three or none: the repository, the issue number and the text of the "in progress" status comment. If one is missing the comment is skipped (logged), and the job still runs. They are not passed on to Pi |
| `CENTAUR_EGRESS_PROBE` | optional: `host:port` to probe instead of `1.1.1.1:443` |

## The status comment

Just before it starts Pi (after the network check and the git setup), the start program posts the comment text it
got in `CENTAUR_STATUS_BODY` on the issue, with `gh api -X POST repos/<repo>/issues/<n>/comments`. The token is put in
the environment of that one `gh` process only, never Pi's. It waits at most 15 seconds. A failure (GitHub
unreachable, a missing permission, a timeout) is logged as one redacted line and Pi starts anyway; Centaur then posts the
final status itself. The program never edits the comment: Centaur does, when the step ends.

## The token file

`/var/run/centaur/git-token` holds the job's GitHub token. Centaur renews it while the job runs, so nothing
copies it:

- git gets a credential helper (set with `GIT_CONFIG_COUNT` and matching key and value variables) that runs
  `cat` on the file each time git asks.
- `gh` runs through a wrapper, `$HOME/bin/gh`, put first on `PATH`. It sets `GH_TOKEN` from the file for that one
  call and runs `/usr/local/bin/gh`.

The token never goes into an environment variable of the agent's process, a config file or a log.

## The image

`Dockerfile` is built from the repository root:

```sh
docker build -f packages/agent-job/Dockerfile -t centaur-agent-job .
```

It is based on `node:24-slim` (pinned by digest), adds git, ca-certificates and gh 2.108.0 (checked against its
published SHA-256; curl is removed again), installs the package with `npm ci --omit=dev -w @centaur/agent-job`,
and runs as user 1000 in `/work`. The key, the token and the prompt arrive at run time, never in the image.

**It can't be built inside an agent job:** there is no Docker there. Build it on a machine with Docker, and load
it into the local cluster.

## Development

```sh
npm run typecheck
npm test
npm run build -w @centaur/agent-job
```
