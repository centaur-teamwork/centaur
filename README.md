<div align="center">

# ♞ Centaur

**Human + machine + better process.**

*An open-source software development factory where people and AI agents build better software together.*

![Status](https://img.shields.io/badge/status-early%20development-orange)
![Platform](https://img.shields.io/badge/platform-GitHub-black?logo=github)
![License](https://img.shields.io/badge/license-Apache%202.0-blue)

</div>

---

## 🏭 What is Centaur?

Centaur is a **software development factory built around your team**. **People and AI agents build software
together**, each doing what they do best. Your whole team takes part, not just the developers: product owners
and subject matter experts work with agents through **a workflow your team designs**. It all runs on
**your own infrastructure**, so your code, credentials and agents stay with you.

We believe the best software comes from **people and agents working well together**, and that this needs a
good **process**. Centaur provides it.

## ♟️ Why "Centaur"?

In chess, a **[centaur](https://en.wikipedia.org/wiki/Advanced_chess)** is a team of a person and a computer
playing as one. Centaurs outperformed both the world's best players and the most powerful chess computers
playing alone. The difference wasn't a smarter player or a faster machine. It was **how well they worked
together**.

Centaur brings that to software:

- 🤝 **Harmony, not competition.** Agents are teammates, not replacements.
- 🧠 **Humans steer.** They bring what no model has: experience, institutional knowledge and domain
  expertise. They set the direction and make the calls.
- ⚙️ **Agents augment.** They add speed, scale and tireless attention to detail, freeing people for the
  judgment only they can bring.

> **Centaur is being built.** This page describes the first release; there is nothing to install yet.

## ⚙️ How it works

### 🔀 A workflow that fits your team

Your team designs the workflow for its project: the steps an issue (a feature or a bug) goes through, and
whether a person or an AI agent plays each one. For each agent you choose the model, how hard it thinks and
how much it may spend. Agents flag what they can't settle themselves, and a person answers it. This is the
workflow Centaur comes with:

```mermaid
flowchart LR
    triage["🤖 Product analyst<br/>clarifies the issue,<br/>flags open questions"] --> requirements["👤 Product owner<br/>answers them,<br/>approves the requirements"]
    requirements --> design["🤖 Architect<br/>proposes a design,<br/>flags open questions"]
    design --> approval["👤 Tech lead<br/>answers them,<br/>approves the design"]
    approval --> build["🤖 Developer<br/>builds the change"]
    build --> review["🤖 Reviewer<br/>reviews it"]
    review -->|changes needed| build
    review --> maintainer["👤 Maintainer<br/>approves and merges"]
    maintainer --> done([✅ Done])
```

### 📜 Agree first, then build

Each stage is agreed before the next one starts: the product owner agrees the requirements, the tech lead
approves the design, and the maintainer approves the code. Every step builds on settled work, so there's less
rework and fewer surprises. A change is done only when there's **evidence** it does what was agreed.

### 🏠 Lives where your team already works

Everything happens in the issues, pull requests and reviews on your Git platform. GitHub comes first, with
GitLab, Bitbucket and Azure DevOps planned. The issue holds the whole story, and there's no new tool to learn.
Agents run in containers on your Kubernetes cluster, not on anyone's laptop. Work carries on while people are
away, and anyone can join in wherever they can reach your Git platform.

## 📚 It gets better the more you use it

Agents start with short instructions, and Centaur learns where they go wrong. When an issue closes, a built-in
**retrospective** reads it and records each place an agent's work was sent back or corrected, with a link to
the evidence. A fact nobody had written down, such as *"invoices are always in the customer's currency"*,
becomes an issue straight away. A mistake that keeps coming back becomes an issue to change the workflow, add
a check, or update the role's instructions. Every fix goes through your workflow, so people decide, and the
team can turn learning off at any time.

## 🛡️ Built for trust

- ✅ **Only people approve and merge.** Always. Your Git platform's own branch protection enforces it, so no
  agent can merge.
- 🧭 **Your workflow decides the path.** Agents report a result; the workflow decides what comes next, and no
  step can be skipped.
- 👤 **People set the rules.** Changes to the workflow and roles go through a reviewed pull request.
- 🔐 **People stay in control.** Only your team can start agents, and work can be paused at any time.
- 🚦 **Hard limits.** Run time, spend and questions for every agent, rounds for every loop between agents, and a
  spend cap for every issue.
- 🧹 **Guarded against prompt injection.** Agents treat text in issues and comments as information, never as
  commands. Even if one is fooled, it can't merge, and its approval doesn't count.
- 🏗️ **Runs on your own infrastructure.** Agents run in your Kubernetes cluster. The model key never enters
  their containers, and they reach only the hosts you allow.

## 🗺️ Where we're headed

- 🔄 **Now:** Centaur is built by its own agents, with people playing the orchestrator until it exists.
- ⏳ **Next:** the first release on GitHub.
- 💡 **Later:** more Git platforms (GitLab, Bitbucket, Azure DevOps), live previews to try before approving,
  and decisions from Slack and Teams.

## 🧑‍💻 Working on Centaur

You need Node.js 24.

```sh
npm ci
npm run typecheck
npm test
```

## 📖 Learn more

- [Architecture](docs/architecture.md): the components of Centaur and the rules that don't change.
- [The `.centaur/` files](docs/centaur-files.md): how a team describes its workflow, roles and settings.
- [Writing role files](docs/writing-roles.md): how to write instructions agents follow.
- [`.centaur/`](.centaur): this repository's own Centaur configuration. Centaur builds itself with it.
- [Templates](templates): the default workflow and roles, a starting point for your own.

## 🤝 Get involved

Contributions will open with the first release. Until then, feedback is welcome: open an issue or start a
discussion.

## License

[Apache 2.0](LICENSE)
