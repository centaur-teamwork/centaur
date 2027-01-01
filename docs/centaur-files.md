# The `.centaur/` files

The format of the files that tell Centaur how a team works. Centaur reads them from the default branch only,
so a pull request can't change its own rules. Working examples are in [`templates/`](../templates).

```
.centaur/
  centaur.yaml      who plays each person role, default limits, allowed hosts
  workflow.yaml     the workflow
  roles/<role>.md   one file per role
```

## `workflow.yaml`

A workflow is a directed graph: steps are the nodes, results are the edges.

```yaml
version: 1
start: triage                 # the step an issue enters when a person adds the label `centaur:triage`
steps:
  triage:                     # step name
    role: product-analyst     # a file in roles/, without .md
    results:
      analysis_ready:         # the role ends the step by commenting `/analysis_ready`
        next: requirements_review
        description: When to use this result.
```

| Field | Required | Meaning |
|---|---|---|
| `version` | Yes | `1` |
| `start` | Yes | The first step |
| `steps.<step>` | Yes, at least one | A step. You choose its name, and it becomes the label `centaur:<step>` on issues in that step (removed when the issue closes). |
| `steps.<step>.role` | Yes | The role that plays the step |
| `steps.<step>.results.<result>` | Yes, at least one | A way the step can end. You choose its name, and the role ends the step by commenting `/<result>`. |
| `steps.<step>.results.<result>.next` | Yes | The next step, or `closed_completed` or `closed_not_planned` to end the workflow and close the issue |
| `steps.<step>.results.<result>.description` | Yes | When to use the result; shown to whoever plays the step |
| `steps.<step>.results.<result>.max_rounds` | In loops with no person step | How many times the loop may repeat before the issue pauses for a person. A result with `max_rounds: n` can send the work back `n` times; the next time, the issue pauses for a person. |

**Rules**

- Every step can reach an end.
- Every loop that no person step interrupts has a `max_rounds`.
- A person's step has at most one result that leads to `closed_completed`. When it has one, it has at most one
  that leads back to an earlier step.
- Step and result names use only lowercase letters, digits and underscores.
- These names are reserved, and can't be a step or a result:
  - built-in results: `need_input`, `limit_reached`, `merge_conflict`, `checks_failed`;
  - built-in steps: `closed_completed`, `closed_not_planned`;
  - labels: `need-input`, `paused`, `overdue`, `misses`;
  - the setup command: `init`.

Every step has the built-in results without defining them. The comments at the top of
[`templates/workflow.yaml`](../templates/workflow.yaml) say what each one does.

**Pull requests**

The workflow doesn't say which steps happen on a pull request; Centaur sees whether the issue has one open.

- When an agent's step ends with one of its own results and the pull request is open, Centaur waits for the
  pull request to merge cleanly into its base (if not, the work goes back with `merge_conflict`), then for the
  required checks before starting the next step. If one fails, the work goes back with `checks_failed`. If they
  take longer than `checks.max_wait`, the issue pauses for a person.
- During a person's step, merging the pull request is the step's result that leads to `closed_completed`, and a
  review requesting changes is its result that leads back. If the step has no such result, the issue pauses.

## `centaur.yaml`

| Field | Meaning |
|---|---|
| `version` | `1` |
| `people.<role>` | GitHub usernames of the people who play a person role. Every role with `kind: human` needs at least one. |
| `defaults.agent` | `run_time`, `spend_usd` and `questions` for agent roles that don't set their own. A limit set in neither place is `1h`, `5` and `5`. |
| `defaults.person` | `deadline` and `reminder` for person roles that don't set their own |
| `defaults.issue.spend_usd` | Total model spend for one issue; no new step starts beyond it |
| `checks.max_wait` | How long to wait for the required checks on a pull request before the issue pauses. Default `6h`. |
| `checks.max_rounds` | How many times in a row failed checks or merge conflicts (counted together) send the work back to the agent before the issue pauses. At least `1`; default `3`. Removing `centaur:paused` after that pause sends the work back once more, with the count started again. |
| `egress.allowed_hosts` | Hosts agents may reach besides GitHub and the AI proxy, such as package registries. Code in a job can send data to them. |
| `learning.enabled` | `false` turns the retrospective off. Default `true`. |
| `learning.issues_before_fix` | The retrospective logs a fix once the same kind of miss has happened in this many different issues. At least `1`; default `3`. A missing fact is always logged at the first miss. |
| `learning.model` | The model the retrospective uses. Default `claude-sonnet-5-5`. |
| `learning.limits` | `run_time` and `spend_usd` for one retrospective. Default `20m` and `2`. |
| `preamble.custom`, `preamble.file` | Replaces Centaur's preamble with a file in the repository; `file` is relative to the repository root, not to `.centaur/`. Leave it out unless you must fix a gap. |

Centaur refuses any file in `.centaur/` (and the preamble file) larger than 1 MB.

Durations are written like `45m`, `2h` or `3d`.

## `roles/<role>.md`

YAML front matter that Centaur enforces, then the instructions ([how to write them](writing-roles.md)).

| Field | For | Meaning |
|---|---|---|
| `name` | All | The same as the file name, without `.md` |
| `kind` | All | `ai` or `human` |
| `model.default` | Agents | The model used unless a person picks another |
| `model.allowed` | Agents | The models a person may pick from, including the default |
| `model.thinking` | Agents | How hard the model thinks, such as `medium` or `high` |
| `limits.run_time`, `limits.spend_usd` | Agents | The most one step may take and spend |
| `limits.questions` | Agents | How many times one step may stop with `need_input` |
| `access` | Agents | What the job's GitHub token allows; see below |
| `deadline`, `reminder` | People | When the step is overdue, and when to remind |

`limits`, `deadline` and `reminder` can be left out; the role then uses the `defaults` in `centaur.yaml`. Every
other field is required for the kind of role it applies to.

The role's title is the first `# ` heading of its instructions, and Centaur shows 🤖 before an agent role's
title and 👤 before a person's.

| `access` | The agent can |
|---|---|
| `comment` | Comment on its issue |
| `review` | Also review its pull request |
| `code` | Also push to its branch and open or update its pull request |

No access level can merge, or change CI workflows.
