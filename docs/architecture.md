# Architecture

Centaur is a software development factory where people and AI agents work together. Each GitHub issue moves
through the team's own workflow, step by step: agents draft, build and review; people decide, approve and
merge.

## Components

Centaur runs on the team's Kubernetes cluster and has four components:

| Component | Does | Holds |
|---|---|---|
| **Orchestrator** | Watches issues, follows the workflow, starts and stops agent jobs. Plain code, no AI. | Both GitHub App keys and the signing key |
| **Agent job** | Runs one step: the Pi coding agent with one role's instructions. | Its own short-lived GitHub token and model access |
| **[AI proxy](../packages/ai-proxy/README.md)** | Checks signed job keys, enforces each job's spend limit, passes model requests to the provider and adds the key. It keeps each job's usage record (turns, tokens, spend); the orchestrator reads it for the status comment. | The model key and the job-key signing secret |
| **Egress proxy** | Lets agents reach only GitHub and the hosts the team allows. | Nothing |

## Rules that don't change

Every design choice is checked against three principles: harmony, not competition; humans steer; agents augment.

- Only people approve and merge.
- The issue is the record: there is no database.
- The GitHub App keys, the signing key and the model keys never enter an agent's job. Centaur uses two GitHub Apps; see [GitHub Apps](github-apps.md).
- The team's workflow and roles live in `.centaur/`, read from the default branch only.

## Handoff comments

The issue is Centaur's only record of where work stands, and that record is its **handoff comments**. A handoff
hands a step to a role. Its header line says which step ended and how (`🧭 **Centaur** · Completed: <step> · Result:
<result>`, the result linked), then comes the line for the step that starts (`**Now: <step>** · Round: <n> · Role:
<role>`) with the people for a person's role, and, for a
person's role, the results to choose from and how to reply. It ends with a hidden state line, `<!-- centaur-state: {...} -->`,
which records the step, its round (the loop counter that `max_rounds` limits), the result that led to it and the agent step that last pushed to the pull
request, and the comment ID of the handoff before it (`previous`; none on the first), and then the signature line.

The `<n>` in the `Now:` line is **not** the state's `round`. It counts how often the step has started on the issue: the
handoffs for that step in the sound chain before this one, plus one. Every handoff is a start, so the opening handoff,
a restart, a result that sends work back or moves it on, a `need_input` answer, a checks or merge-conflict send-back and a resume each
count, and old handoffs count like new ones (the number is worked out when the handoff is posted, from the chain; it
is not stored). So a handoff can say `Round: 3` while its state line says `"round":1`. The reason for the start is the
header's linked result (with `Answer:`, `Checks failed on …` or `Merge conflict on …` where they apply). Two handoffs have no
accepted result and say why in the header instead: `The issue entered the workflow.` for the opening handoff and `A person
started the issue again.` for a restart of a parked issue; a resume after a pause has the line about the job that ended.
`Completed:` names the step whose handoff came before the first one carrying that result, so a resume, which repeats
the result, still names the right step. If the number isn't given, the line shows the state's `round`, as before.

**Only handoffs posted by the orchestrator App count**; a correctly signed copy posted by anyone else, the agent
App included, is just a comment. The orchestrator's handoffs form a **chain**: the first has no `previous` and each
later one names the one before it. Centaur trusts the last handoff of an unbroken chain. If a handoff doesn't fit
the chain, the pass adds `centaur:paused` and posts one comment (marked `<!-- centaur-broken-chain -->`) saying
the handoff record is out of order and a person must check it. The code is in
`packages/orchestrator/src/handoff.ts` and `handoff-signature.ts`.

**Answering `need_input`.** When an agent's accepted result is `need_input`, the pass stops the step's job (see Job life
cycle), adds `centaur:need-input` to the issue and posts nothing. The first comment after that result that comes from a person (not a bot), isn't a
result comment for the step, and whose author has write, maintain or admin permission on the repository is the
answer. Then the pass posts a new signed handoff for the same step and the same state `round` (the loop counter), whose state records the result
`need_input` with the agent's result URL and keeps `last_push`, and whose text links the answer on the line after
the header line (`Answer: <url>`, `answer_url` in the state). After that it removes the label. A label left on the
issue when the accepted result isn't `need_input` is removed. The code is in `pass.ts`.

**Before the next step: merge state and checks.** When an agent step ends with an accepted result that leads to a next step or to closing, and
the issue's pull request is open, the pass first reads whether the pull request merges cleanly (`getMergeable`, GitHub's `mergeable`), then the checks on its head.
*Merge state:* while GitHub hasn't computed it (or reports it for another head than the one the pass read) the pass posts nothing (`merge_pending`); past `checks.max_wait` after the result comment it pauses the issue once (`merge_timeout`, line `<!-- centaur-merge-stop: <result id> -->`). A conflict is read before the checks because CI doesn't run on a conflicting pull request and resolving the conflict runs it again. On a conflict the pass posts a handoff for the step in `last_push`, with the result `merge_conflict`, the same state `round`, a `Merge conflict on #<pr> at commit <sha>: …` line after the header line and `send_backs` in the state. Beyond `checks.max_rounds` send-backs in a row (`merge_limit`, line `<!-- centaur-merge-limit: <result id> -->`), or with no `last_push`, it pauses the issue once instead. Removing `centaur:paused` after this pause restarts the count, as described under *Checks* below. A conflict is only looked for when an agent step's result is accepted, so nothing is sent back while a job runs or during a person's step. If the call to GitHub fails, the pass fails, posts nothing and the next pass tries again.
*Checks:* the pass then reads the checks. While they are pending it
posts nothing (`checks_pending`); past `checks.max_wait` after the result comment it pauses the issue once
(`checks_timeout`, line `<!-- centaur-checks-stop: <result id> -->`, also used for the no-`last_push` pause). Within 5 minutes of the result comment (a fixed grace period, as CI may not have registered its runs on a new head yet) "no checks" counts as pending; after that, no checks or passed checks change nothing. Failed checks send the work back: the pass posts a
handoff for the step in `last_push`, with the result `checks_failed`, the same state `round`, a `Checks failed on #<pr> at
commit <sha>.` line after the header line, and `send_backs` in the state counting the `checks_failed` and `merge_conflict` send-backs in a row (any
other handoff leaves it out; handoffs written with the old key `checks_failures` are still read). Beyond `checks.max_rounds` send-backs in a row (`checks_limit`, line `<!-- centaur-checks-limit: <result id> -->`), or with no `last_push`, the pass pauses the
issue once instead. If a person removes `centaur:paused` after a `checks_limit` or `merge_limit` pause (not after a timeout or the no-`last_push` pause), the count starts again at 1 for whichever kind of send-back comes next, once per pause. Person steps, built-in results and issues without an open pull request never read the merge state or the checks.
The code is in `pass.ts`.

**Entering, step labels and parking.** An issue enters when a person adds the start step's label,
`centaur:<workflow.start>` (`centaur:triage` in the template), and the issue has no accepted handoff. The pass reads
the issue's events (`listIssueEvents`), takes the latest `labeled` event for that label and checks the permission of
whoever added it. With write access or more it posts the opening handoff (the start step, round 1, no `previous`).
Otherwise it posts one note (marked `<!-- centaur-start-refused: <event id> -->`, never twice for the same event) and
removes the label. Every handoff the pass posts, for any reason, goes through one function in `pass.ts` that adds
`centaur:<step>` before posting and removes the label of the step the issue was in before, if it differs; GitHub
creates a label that doesn't exist yet. `centaur:paused`, `centaur:need-input` and `centaur:misses` are never step
labels. If the latest accepted handoff is for step S and the issue lacks `centaur:S`, a person removed it and the
issue is **parked**: the pass stops the issue's jobs, reports `nothing` / `parked` and does nothing else. Adding the
start label again to a parked issue starts over: a handoff for the start step (the state's `round` is 1; the step line shows how often the step has started), with `previous` set to the
latest handoff, after the same write-access check. A closed or paused issue comes first; the start and parking checks
run after the chain check and before everything else. When an issue closes, `run` removes its step labels, `centaur:paused` and `centaur:need-input` by the next cycle (see "Run the loop"); to restart a closed issue, reopen it first, then add the start label. The code is in `entry.ts` and `pass.ts`.

## Results that don't count

On each pass the orchestrator reads the issue's comments and decides where it stands, without calling GitHub
(`assessIssue` in `packages/orchestrator/src/assess.ts`). It trusts only the latest correctly signed handoff of the orchestrator App's unbroken chain,
and only comments after it matter. The first valid result after it counts. Signed handoffs are never results.

- **From the agent App (an agent's step):** a result with a missing or wrong job code is marked
  **Not accepted** and pauses the issue. A second result for the same job, or a late one from a stopped job
  (its code matches an earlier handoff), is marked but doesn't pause. An invalid result is marked and pauses.
- **From a person (an agent's step):** a result-like comment gets a reply that it doesn't count.
- **A person's step:** the first valid result from a person listed for the role counts. An invalid one from
  such a person, or any result from someone else, gets a reply; Centaur never edits a person's comment or
  pauses for it. A result from the agent App is marked and pauses, as an agent can't play a person's role.
- A comment that already starts with the note `⚠️ **Not accepted by Centaur` is skipped, so a pass can run
  again without marking twice.

## Stack

TypeScript on Node.js, in one repository. Installed with a Helm chart.

## Where things are

| Folder | Holds |
|---|---|
| `packages/orchestrator`, `packages/agent-job`, `packages/ai-proxy`, `packages/egress-proxy` | One package per component: code in `src/`, unit tests in `tests/` |
| `prompts/` | The instructions Centaur gives agents itself: the preamble and the retrospective; [the notes there](../prompts/README.md) say what is still to be built. |
| `.centaur/` | This repository's own workflow, roles and settings, which Centaur uses to build itself |
| `templates/` | The default workflow, roles and settings a team starts from |
| `docs/` | This page, [the two GitHub Apps](github-apps.md), the [format of the `.centaur/` files](centaur-files.md) and [how to write roles](writing-roles.md) |

## Building and testing

- `npm ci`, then `npm run typecheck` and `npm test`. CI runs the same commands.
- Every change in behaviour comes with unit tests in the `tests/` folder of the component it changes.
- A dependency is added to the component that uses it, at an exact version.

## Run one pass by hand

Build once, then run one pass over one issue as Centaur's **orchestrator App**:

```sh
npm run build -w @centaur/ai-proxy -w @centaur/orchestrator   # the orchestrator imports the AI proxy's job-key code
CENTAUR_GITHUB_TOKEN=<installation token> \
CENTAUR_KEY_FILE=<path of the key file> \
CENTAUR_ORCHESTRATOR_LOGIN=<the orchestrator App's bot login> \
CENTAUR_AGENT_LOGIN=<the agent App's bot login> \
  node packages/orchestrator/dist/cli.js pass <issue> --repo <owner/name> [--config <dir>] [--dry-run]
```

- `CENTAUR_GITHUB_TOKEN` is an installation token of the **orchestrator App** that you made yourself; `pass` never creates tokens (`run` does, see below).
- `CENTAUR_KEY_FILE` holds the orchestrator's key as raw bytes, at least 32.
- `CENTAUR_ORCHESTRATOR_LOGIN` is the bot login of the orchestrator App, which posts handoffs, for example
  `centaur-teamwork-orchestrator[bot]`. `CENTAUR_AGENT_LOGIN` is the bot login of the agent App, for example
  `centaur-teamwork-agent[bot]`. Both are required.
- `--config` is a directory laid out like `.centaur/` (`centaur.yaml`, `workflow.yaml`, `roles/*.md`). Without it, `pass`
  reads `.centaur/` from the **default branch** of `--repo` on GitHub, with `CENTAUR_GITHUB_TOKEN` (the App needs
  Contents: read). It finds the branch from the repository's `default_branch`, takes the branch's head commit, and reads
  every file at that one commit, so a push during the read can't mix two versions. There is no option or variable to
  name another branch. The same checks and messages apply as for a local folder. If `.centaur/` is missing, the error
  is `.centaur/ not found on <branch>`; a file over 1 MB (1 048 576 bytes) is refused with an error naming it. A GitHub
  error (not a problem in the files) exits with status 1 and one line.
- The command prints the report as JSON on one line. With `--dry-run` it reads from GitHub but only prints each
  write it would make, one per line, before the report.
- **Starting jobs.** When the issue's latest handoff is for an agent step and has no result, the pass makes sure its
  job exists and starts it if not (the pass report then has `"job": "started"` or `"job": "exists"`). This is off
  unless `CENTAUR_AGENT_IMAGE` is set; then these are also required, and a missing one is an error naming it:
  `CENTAUR_JOB_TEMPLATE` (path of the job template, for example `deploy/agent-job/job.yaml`),
  `CENTAUR_AGENT_APP_ID` and `CENTAUR_AGENT_KEY_FILE` (the agent App's ID and private key, PEM),
  `CENTAUR_JOB_KEY_SECRET_FILE` (the AI proxy's job-key secret), and `CENTAUR_GIT_NAME` and `CENTAUR_GIT_EMAIL` (the git name
  and email of every agent commit, passed to each job through the template placeholders `${GIT_NAME}` and `${GIT_EMAIL}`;
  the email is `<bot user ID>+<agent bot login>@users.noreply.github.com`, which is how GitHub links a commit to the bot). Optional: `CENTAUR_NAMESPACE` (default `centaur`) and
  `CENTAUR_KUBE_API` (unset: the Kubernetes API in the cluster; otherwise for example `http://127.0.0.1:8001` for
  `kubectl proxy`). The prompt uses Centaur's `prompts/preamble.md`, or `preamble.file` (relative to the repository root:
  the parent of `--config`, or the root on GitHub) when `preamble.custom` is true. With `--dry-run` it prints `start job <name>` and makes no token and no
  Kubernetes object. The token, the job key and the two secret files are never printed.
- **Run figures.** `CENTAUR_AI_PROXY_URL` (for example `http://centaur-ai-proxy:8080`) lets the pass read each job's usage from the AI proxy for the
  status comment (see "Status comments"). It works with or without `CENTAUR_AGENT_IMAGE`, and needs `CENTAUR_JOB_KEY_SECRET_FILE`; one without
  the other is an error naming the missing variable. Unset, the proxy's figures show "not available".
- **Job life cycle.** A job starts after the handoff for an agent step, and posts its status comment before Pi starts (see "Status comments"). It stops, and its GitHub token is revoked, when
  the work moves on (the pass posts the next handoff), or the issue is paused or closed. It also stops as soon as the
  handoff has an accepted result, whatever happens next: while a person is asked (`need_input`), while checks are
  awaited, and when the work moves on. The stop runs early in the pass and is repeated on every pass, so it is safe when
  the job is already gone; a failed stop doesn't block the result's handling, is reported as `stopError` (unless a later stop in the pass succeeds) and is retried. Stopping revokes the token
  from the job's `-git-token` Secret first, then deletes the Job, and its ConfigMap and Secrets go with it; a revoke
  error is logged without the token and doesn't block the delete. A job that ends without a result (it failed, or
  completed and no result showed up within 2 minutes) pauses the issue with a note naming the step and the reason
  (`<!-- centaur-job-ended: <handoff comment id> -->`), and the job stops. Centaur never retries on its own. When a
  person removes `centaur:paused`, the pass posts a new handoff for the same step and the same state `round`, and its new job has fresh
  limits. Jobs have no `ttlSecondsAfterFinished`. A running job's GitHub token is renewed when less than 20 minutes remain, on a pass: the new token and its expiry (the Secret annotation `centaur-token-expires`) are written to the `-git-token` Secret, then the old token is revoked; a failed renewal is logged and tried again on the next pass. With `--dry-run` the pass prints `stop job <name>` and stops nothing.
- Exit status 1 means an error (one line, never with the token or key); 2 means an unknown command or option.

## Run the loop

`run` does what you would do by hand: it repeats a pass over every issue that needs one, until you stop it.

```sh
CENTAUR_ORCHESTRATOR_APP_ID=<ID of the orchestrator App> \
CENTAUR_ORCHESTRATOR_KEY_FILE=<path of the orchestrator App's private key (PEM)> \
CENTAUR_KEY_FILE=<path of the key file> \
CENTAUR_ORCHESTRATOR_LOGIN=<the orchestrator App's bot login> \
CENTAUR_AGENT_LOGIN=<the agent App's bot login> \
  node packages/orchestrator/dist/cli.js run --repo <owner/name> [--config <dir>] [--interval 1m]
```

- `run` makes its own installation token from `CENTAUR_ORCHESTRATOR_APP_ID` and `CENTAUR_ORCHESTRATOR_KEY_FILE` (no
  `permissions` argument: the App's own) and makes a new one when less than 10 minutes remain. It doesn't read
  `CENTAUR_GITHUB_TOKEN`. The other variables, and the job-starting variables (`CENTAUR_AGENT_IMAGE` and the rest),
  are the same as for `pass`; a missing one is a usage error (status 2) and no cycle runs.
- `--interval` is a whole number then `s`, `m`, `h` or `d` (default `1m`, at least `15s`). The wait is counted from the
  end of a cycle, so cycles never overlap. (The `s` unit is for this option only; durations in `centaur.yaml` are
  unchanged.) `--dry-run` is not available.
- **A cycle** passes, one at a time in ascending order and each at most once: every open issue (pull requests
  excluded) with the label of any workflow step, the start step included, and every issue that has an agent job
  (`app.kubernetes.io/managed-by=centaur`, issue number from the job's `centaur-issue` label), even if the issue is
  closed or parked, so that its job is stopped. A job without a valid `centaur-issue` label is logged and skipped.
  A job whose issue no longer exists is logged as an error on each cycle until the job is gone; `run` never deletes it.
  Retrospective jobs (below) carry the label `centaur-kind=retrospective` and are left out: their issue is closed, and a
  pass would stop them.
- **Retrospectives.** After the passes, a cycle with a config also looks at the issues closed since the last cycle (24 hours
  back at startup, plus a minute of overlap) and starts the retrospective in `prompts/retrospective.md` for each one that
  has an accepted handoff from the orchestrator App, has or had a step label, is not labelled `centaur:misses`, and has no
  retrospective yet. Nothing starts when `learning.enabled` is `false`, or when job starting is off. The job has the step
  name `retrospective`, round 1, the model and limits of `learning`, no thinking, and a token with `comment` access only.
  It posts no workflow result and is never waited for: when it completes, fails or runs out its time it is logged
  (`retrospective_finished` or `retrospective_failed`) and stopped, and the issue is not paused, labelled or commented on.
  **Once per issue:** the orchestrator first posts a note with the line `<!-- centaur-retrospective: started -->`, then
  starts the job, whose name comes from the note's ID. A note from anyone else doesn't count. If the job can't be started
  it is tried again for an hour with the same note, then `retrospective_gave_up` is logged. If the orchestrator stops
  between the note and the job, that issue gets no retrospective, and never two.
- **Closed issues lose their labels.** After the retrospectives, every cycle with a config takes the step labels of the
  workflow, `centaur:paused` and `centaur:need-input` off closed issues, however they closed (merge, a person, or
  `closed_completed` / `closed_not_planned`); `centaur:misses` and labels that aren't Centaur's stay. The first cycle
  after `run` starts sweeps every closed issue that has one of these labels, however long ago it closed, and logs
  `{"event":"labels_removed","issue":…,"labels":[…]}` for each. Later cycles make one request for the closed issues updated
  since the last cycle (plus a minute of overlap). Each issue is read again before a label is removed, and an issue that
  was reopened is left alone. A failure for one issue is logged as an error and retried next cycle (a 404 or 410, an issue that is gone, is logged and not retried); the others go on. The
  watermark and the retry list are in memory only, so a restart sweeps again. This runs after the retrospectives, which
  find an issue whose label is already gone from its `labeled` events, and it starts no retrospective itself. A
  start label added to a closed issue is removed too: reopen the issue first.
- **Errors.** If a pass throws, the error is logged and the cycle goes on. If listing issues or jobs, or making the
  token, fails, the error is logged, the cycle ends and the next one runs on schedule. Every GitHub request times
  out after 30 seconds, so a pass can't hang the loop. A failing label cleanup is logged and doesn't end the cycle.
- **Rate limits.** A 403 or 429 with `x-ratelimit-remaining: 0` or `retry-after` ends the cycle. The next cycle waits
  for the longer of the interval and the later of `retry-after` and `x-ratelimit-reset` (at most 15 minutes), and
  `{"event":"rate_limited","waitMs":…}` is logged. A 403 or 429 without those headers is an ordinary error.
- **Config.** With `--config`, `run` reads the folder once at startup; an invalid one is an error and `run` exits with
  status 1. Without it, `run` reads `.centaur/` from the default branch (see `pass`), and each cycle first compares the
  branch's head commit with the one its config came from (two requests); only a different commit makes it read and
  check the files again, and `{"event":"config_loaded","branch":…,"sha":…}` is logged. The new config takes effect
  from the next cycle on, never in the middle of one. If a new commit's config is invalid, `run` keeps the last good
  config and logs `{"event":"config_invalid","branch","sha","problems"}` once for that commit. If there is no good
  config yet (at startup, or the first commit is invalid, or `.centaur/` is missing), each cycle logs
  `{"event":"no_config"}` and passes no issue until a commit fixes it. A failed read (GitHub error, rate limit, network)
  keeps the last good config, logs `{"event":"config_read_failed","error":…}`, and is tried again on the next cycle.
- **Output.** Stdout gets one JSON line per event, each with `time`: `cycle_start`; `{issue, report}` per pass (the report lists `stopped`, the names of the jobs the pass stopped, and `stopError` when a stop
  failed and no later stop in the pass succeeded, each only when set);
  `{issue?, error}` per error (the message only, one line); `retrospectives` with a report, `retrospective_started`,
  `retrospective_finished`, `retrospective_failed`, `retrospective_gave_up`; `labels_removed`; `cycle_end` with `issues` and `ms`; `rate_limited`; the config events above;
  `stopping`. Tokens and keys are removed from every line, including error messages.
- **Stopping.** On the first SIGTERM or SIGINT the pass in progress finishes, `stopping` is logged and `run` exits
  with status 0; during a wait it exits at once. A second signal exits at once with status 1.

## Run in the cluster

The loop can run as a Deployment in the `centaur` namespace instead of on a person's machine. The image is built from
`packages/orchestrator/Dockerfile`; the manifests are in `deploy/orchestrator/`. It holds the App keys and signing keys in
a Secret that only it mounts, and it is the only pod with a service account token. Only one may run per repository. See
[deploy/README.md](../deploy/README.md).

## Status comments

Each run of an agent step has one **status comment**, so a person can see at a glance whether the agent is working, waiting or finished.

- **Start.** Just before it starts Pi, the job's start program (not the model) posts the comment as the agent App: the
  role, the step, the round (the same number as in the step line of its handoff), **In progress**, and the model and effort the job runs
  with (`effort not set` when the role has none, `effort off` when it is off). The orchestrator renders the text and passes it to the job in
  `CENTAUR_STATUS_REPOSITORY`, `CENTAUR_STATUS_ISSUE` and `CENTAUR_STATUS_BODY` (the placeholders `${STATUS_REPOSITORY}`,
  `${STATUS_ISSUE}` and `${STATUS_BODY}` of the job template, all optional; retrospective jobs leave them empty). If the
  post fails, the failure is logged and Pi starts anyway.
- **Marker.** The last line is `<!-- centaur-status: <handoff ID> <running|waiting|done> -->`. Only comments by the agent App or
  the orchestrator App with that line count. The comment has no `centaur-state`, `centaur-handoff` or `centaur-job` line and its
  second line never starts with `/`, so it is never read as a handoff or a result. It never changes what a pass decides.
- **End.** The token is revoked before the job is deleted, so the job can't finish its own comment; the orchestrator does.
  After every pass (`syncStatus` in `status.ts`) it works out, from the issue's comments, where each comment that is still
  `running` or `waiting` stands, and edits it in place. Nothing is stored: after a restart the next pass does the same.
  Outcomes: result accepted (with a link); waiting for input (`/need_input`, until a person answers or the issue closes, then
  "asked for input"); result not accepted; ended without a result (the job-ended note, with its reason on the pass that posted it);
  paused at the max rounds; stopped because the issue is paused, parked or closed; stopped without a result; replaced by a newer
  run. A `done` comment is never touched again. A new run of the same step (for example after un-pausing) posts a new
  comment and the old one stays as history. Two non-final comments for one handoff: the older one is "replaced".
- **Figures.** Every outcome comment (all of the above) also shows two lines of figures: the model, effort, duration, turns and spend with
  its label and limit, then input, cache read, cache written and output tokens and the refused and retried requests, for example
  `Model \`claude-opus-5-5\` · effort \`high\` · 14m 20s · 37 turns · $1.82 charged (limit $5.00)`. A figure that can't be had shows
  "not available" and never 0; the comment is still edited. Reading figures never fails or blocks a pass and never changes a result decision.
  - **Source.** The AI proxy keeps a usage record per job, the same numbers its spend limit uses, and serves it on `GET /usage/<job id>`
    (see its README). The orchestrator makes a short-lived read-only usage key from the job-key secret and reads the record once,
    when it first edits a comment away from `running`. Set `CENTAUR_AI_PROXY_URL` (with `CENTAUR_JOB_KEY_SECRET_FILE`) to turn this on; without it
    the proxy figures show "not available". The proxy keeps records in memory, so a restart loses them and they show "not available".
  - **Spend** is **charged** when the upstream reported what it charged (`usage.cost`, as OpenRouter does) and **computed** from token counts
    and `MODEL_PRICES` (cache reads and writes at their own rates) when not. A job with both kinds shows "charged, partly computed". The
    spend limit checks the same total.
  - **Turns** are model requests the proxy sent upstream (not `count_tokens` calls, not refused requests). **Refused** are requests the
    proxy answered itself after reading a valid job key (400, 403, 413, 429). **Retried** are repeats of a request whose identical body
    just failed (upstream 429, 5xx, an error event, a timeout); retries with a changed body look like new requests and are not counted.
  - **Model and effort** are kept in a hidden line `<!-- centaur-run: {...} -->` written when the comment is posted, so the outcome shows what the
    run started with even if the role changed since. **Duration** runs from the time the status comment was posted to the time of the
    evidence for the outcome (the result, the marked comment or the job-ended note), or to the time of the edit for a stopped run.
  - **Frozen.** The figures of a `waiting` comment are read once, when it is edited to `waiting`, and kept in the hidden line; they are
    not read again when a person answers. A comment replaced by a newer run shows no proxy figures: the job's record belongs to the newer run.
    If the proxy can't be reached at the moment of the first edit, those figures stay "not available".
    The hidden line carries a signature (HMAC with the orchestrator's key, bound to the repository, issue and handoff). The agent can edit its
    own status comment, so a line without a valid signature is ignored: the proxy is asked instead, and model and effort fall back to the role's settings.
    The signed payload also says whether the comment is final (`final`, set on every state except in progress), so a signed in-progress line
    re-marked as `waiting` is not trusted. A `done` marker alone does not make a comment final either: an unsigned `done` comment is
    rewritten with the proxy's figures when the pass stopped that handoff's job, and left as it is otherwise (old comments stay untouched).
  - Only numbers, the model name (letters, digits and `._:/-`), the effort level and the spend label go into the comment. Nothing of the
    prompt or of a job's output does.
- **Missing comment.** If the pass stopped a job and the run has no status comment (the job couldn't post it, someone deleted it,
  or the run began before this feature), the orchestrator posts one already in its final state, once, with the figures; its duration
  starts when the proxy first saw the job.
- **Failures.** A failed edit or post is logged (first line of the message) and never fails or blocks the pass; the next pass tries
  again. A rate limit is thrown, as everywhere else.
- **Cost.** One more comment listing per pass, except when the pass changed nothing and its list is still valid.
- Text taken from a job (the reason) is the already redacted line, shown in a code span without backticks, cut to 200 characters,
  and dropped if it looks like a secret.

## Why a job ended

When an agent job ends without success, the runner writes one redacted line of at most 200 characters to the
container's termination message. It comes only from the AI proxy's JSON error field (seen through a loopback relay
in the job) and Pi's exit code or signal, never from Pi's output. The orchestrator shows it in the pause note, after
the exit code, in a code span. It drops the message if it holds a token-like string, and cuts it to 200 characters.
Evicted pods and an exceeded deadline are reported as before, without it.

## Keeping this page true

A change that alters anything here updates this page in the same pull request.

A change that builds something described in `prompts/README.md` removes that note in the same pull request, and
moves any rule teams need to know into `docs/`. The change that removes the last note deletes the file and the
mentions of it on this page.
