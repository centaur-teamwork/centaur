# Notes on the prompts

Notes for building and running Centaur itself; teams using Centaur don't need them. The pull
request that builds what a note describes also removes the note
([how](../docs/architecture.md#keeping-this-page-true)).

Each prompt file holds only what the agent reads. When you change a placeholder in a prompt, update its note
here.

## Preamble

Centaur puts [`preamble.md`](preamble.md) in front of every agent's prompt, before the role file. Placeholders in `{{ }}` are
filled in by Centaur when the job starts:

| Placeholder | Filled in with |
|---|---|
| `{{role_title}}`, `{{role_icon}}` | The role's title and icon, e.g. `Developer`, `🤖` |
| `{{repository}}`, `{{issue}}`, `{{step}}` | Where the job works, e.g. `acme/shop`, `12`, `build` |
| `{{pull_request}}` | The issue's pull request, e.g. `#14`, or `none yet` |
| `{{branch}}` | `centaur/issue-<number>`, which is known from the start |
| `{{results}}` | One line per result of this step, from `workflow.yaml`: `` `/<name>`: <description> `` |
| `{{job_code}}` | A one-time code Centaur creates for this job. It proves the result comes from this job; the agent only copies it. |
| `{{run_time}}`, `{{spend_usd}}`, `{{questions}}` | The role's limits for this step |

**The token file.** `/var/run/centaur/git-token` holds the job's GitHub token, and Centaur replaces it when it
renews the token. Git reads it because Centaur starts the container with these environment variables:

```sh
GIT_CONFIG_COUNT=1
GIT_CONFIG_KEY_0=credential.https://github.com.helper
GIT_CONFIG_VALUE_0='!f() { test "$1" = get && echo username=x-access-token && echo "password=$(cat /var/run/centaur/git-token)"; }; f'
```

**Which results count.** Agents read the whole issue, so the orchestrator makes clear which results are facts:

- Each handoff comment links the result that led to it: the comment, or the pull request's merge or review.
- **A result from Centaur's App without the exact job line:** the orchestrator marks it, adds `centaur:paused`
  and comments why. A person removes the label to run the step again.
- **A second result for the same job, or a late one from a job that was stopped:** the orchestrator marks it and
  doesn't pause. The first result for a job is the one that counts.
- **A result from a person who doesn't play the step's role:** the orchestrator replies that it doesn't count. It
  never edits a person's comment, and doesn't pause.

To mark a comment, the orchestrator adds a note above the original text, which stays as evidence. It does so
before anything else on that issue:

```markdown
⚠️ **Not accepted by Centaur: the job line is missing.** Ignore this result.
```

**Running it by hand:** there is no token file. Leave out the preamble's lines about it, and use `git` and
`gh` with your own login.

## Retrospective

Centaur runs this agent when an issue that went through the workflow closes, for any reason, unless
`learning.enabled` is `false` in `centaur.yaml`. It is built in: it has no role file and no step in the workflow.
Its instructions are in [`retrospective.md`](retrospective.md). Placeholders in `{{ }}` are
filled in by Centaur:

| Placeholder | Filled in with |
|---|---|
| `{{repository}}`, `{{issue}}` | The issue that closed, e.g. `acme/shop`, `12` |
| `{{run_time}}`, `{{spend_usd}}` | `learning.limits` from `centaur.yaml`, or `20m` and `2` when they aren't set |
| `{{issues_before_fix}}` | `learning.issues_before_fix` from `centaur.yaml`, or `3` when it isn't set |

It uses the model in `learning.model`, or `claude-sonnet-5-5` when it isn't set. Its token can comment on issues
and open issues; it can't push or change files. Issues labelled
`centaur:misses` don't start it.

**Running it by hand** (while a person plays the orchestrator), each time an issue closes:
1. Once per repository, create the label: `gh label create centaur:misses`.
2. Start a fresh agent session in the repository, on an up-to-date default branch.
3. Paste all of `retrospective.md`, with its placeholders filled in from the table above.
4. The session runs with your own GitHub access, not a scoped token, so afterwards check it touched only the
   `Misses: <role>` issues, the fix issues it opened, and one comment on the closed issue.
