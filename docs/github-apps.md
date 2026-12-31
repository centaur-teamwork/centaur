# GitHub Apps

Centaur needs **two GitHub Apps**, not one:

- The **orchestrator App** is used only by the orchestrator. It posts the handoff comments, marks and replies to
  results, sets labels and closes issues.
- The **agent App** is shared by every agent. It pushes branches, comments, opens pull requests and reviews. The
  job's start program also uses it to post the run's "in progress" status comment, and the orchestrator edits that
  comment to the outcome (an App with Issues write permission can edit any comment on the repository).

**Why two.** With one shared App, an agent could post a copy of an old handoff, or a handoff of its own, and so
rewind the issue. With a separate orchestrator App, Centaur trusts only handoffs that App posted. Handoffs are
protected by their signature, not by who may edit comments: an App with Issues write permission can edit any
comment, but an edited handoff no longer matches its signature, so Centaur detects it and pauses the issue.

## Minimum settings

Give each App these permissions and no others.

### Orchestrator App

| Permission | Access | Reason |
|---|---|---|
| Issues | Read and write | Post handoffs, mark and reply to results, set labels, close issues |
| Pull requests | Read-only | See merges and pushes |
| Checks | Read-only | Wait for required checks |
| Commit statuses | Read-only | Wait for required checks |
| Contents | Read-only | Read `.centaur/` from the default branch |
| Metadata | Read-only | Required by GitHub; also used to look up a person's permission |

The orchestrator App can't read branch protection (that needs the Administration permission), so Centaur counts **all** checks and statuses on a commit, not only the required ones.

### Agent App

| Permission | Access | Reason |
|---|---|---|
| Contents | Read and write | Push branches |
| Issues | Read and write | Comment |
| Pull requests | Read and write | Open pull requests, review |
| Actions | Read-only | Read CI results |
| Checks | Read-only | Read CI results |
| Metadata | Read-only | Required by GitHub |

Never give the agent App **Workflows**. Agents then can't change CI workflows.

### Both Apps

- No organization or account permissions.
- Webhook off. The orchestrator polls.
- Installable by **Only on this account**.
- Installed on the chosen repositories only, not on all repositories.

## Keys and tokens

- Each agent job's token is narrowed further: to one repository and the `access` of the role.
- Both private keys stay with the orchestrator and never enter an agent's job.

## Create each App

Do this twice, once for each App. Use a clear name, such as `<team>-centaur-orchestrator` and
`<team>-centaur-agent`.

1. On GitHub, open **Settings** of your account or organization, then **Developer settings**, then
   **GitHub Apps**, then **New GitHub App**.
2. Fill in the name and a homepage URL (any page about your team will do).
3. Under **Webhook**, clear **Active**.
4. Under **Permissions**, set **Repository permissions** as in the table above. Leave every other permission,
   including all organization and account permissions, at **No access**.
5. Under **Where can this GitHub App be installed?**, choose **Only on this account**.
6. Click **Create GitHub App**.
7. On the App's page, under **Private keys**, click **Generate a private key**. GitHub downloads a `.pem` file.
   Keep it secret and give it only to the orchestrator.
8. In the left menu, click **Install App**, pick your account, choose **Only select repositories**, and select the
   repositories Centaur works on. Click **Install**.

9. For the agent App, find its bot user ID with `gh api 'users/<app-slug>%5Bbot%5D' --jq .id` and note it. You need it
   for `CENTAUR_GIT_EMAIL` (`<bot user ID>+<app-slug>[bot]@users.noreply.github.com`), see [Deploying](../deploy/README.md).

Never put an App ID, an installation ID or a key in the repository or in an issue.

See also [Architecture](architecture.md).
