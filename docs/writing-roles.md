# Writing role files

How to write instructions that agents follow. Much of this was learned by others who tested agent
instructions; where a point comes from them, it names the source.

## What goes where

| File | Owned by | Holds | Doesn't hold |
|---|---|---|---|
| Preamble (built in) | Centaur | What every agent does the same way: GitHub mechanics, whose instructions count, how to ask, how to end a step, claiming only what was checked | Anything role-specific |
| Role file (`.centaur/roles/<role>.md`) | The team | Agent or person, model, limits, access; what the role is for; what to read in this repository and the commands to run; what its result must contain for whoever acts next; what to do when sent back; its boundaries | How to do the role's trade well, until the retrospective shows agents keep missing something |
| Documentation (such as `docs/`) | The team | Facts about the system, for people and agents | Instructions to agents |

To place a line, ask what would make it change:

- **The same for every role and every team:** the preamble.
- **Changes when the team rewires its workflow or its repository setup:** the role file.
- **A fact about this system:** the repository's documentation, with a line in the role file saying which
  document to read.

## Start short; let the retrospective add lines

A role file starts with only what the role needs to play its part in the workflow. Don't add good practice in
advance: a capable model already knows how to write requirements, a design, code or a review, and a list
written before any miss is a guess. When an issue closes, the retrospective records what agents missed, and
logs an issue to fix it once the same kind of miss has happened in enough different issues (3 by default)
([the retrospective's instructions](../prompts/retrospective.md)). When working on that issue, prefer the fixes ranked
first: a workflow change or an automatic check works without anyone remembering it.

## Principles

1. **Say what, not how.** A capable model knows how to write a test first or review a pull request; what it
   needs is to be told what this team expects.
2. **Ask for evidence in the result.** A practice is followed far more reliably when the result has to show
   it: "list each check you ran and its result", not "be thorough". (Superpowers: evidence before claims.)
3. **Say what the result must contain** for whoever acts next, so they can decide without asking, and a
   skipped part is visible.
4. **Write what to do, not what to avoid,** when the line shapes something the agent writes. A prohibition of
   a pattern can make it more likely. "Don't" is fine for a single action the agent has no reason to want,
   such as pushing to main. (Superpowers measured this; Matt Pocock's writing-for-agents agrees.)
5. **One line per point.** Longer instructions are followed less reliably as they grow, and a line that
   restates what the model already does well only costs attention. (gstack deleted skills that did no better
   than a plain request.)
6. **Describe behaviour, not file paths,** in anything that outlives the step: an issue can wait while the
   code moves. (Matt Pocock: agent briefs.)
7. **Don't repeat the workflow or the preamble.** A role file never names workflow results; Centaur's handoff
   lists them, so the same role file works in any workflow.

## Adding a role

For a role Centaur's [templates](../templates/roles) don't have, such as a UI designer or a security auditor:

1. **Write the role file** in `.centaur/roles/`: front matter, what the role is for, what to read in this
   repository, what its result must contain, what to do when sent back, and its boundaries.
2. **Add a step for it** in `workflow.yaml`, with its results.

The retrospective learns its misses like any other role's.
