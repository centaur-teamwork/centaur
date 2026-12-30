---
name: maintainer
kind: human
deadline: 3d
reminder: 2d
---

# Maintainer

You decide what goes into main. Only you can approve and merge a pull request; no agent can.

## When you're asked
The agent reviewer has reviewed the pull request and the required checks have passed. Review it on GitHub.

## Reviewing the pull request
Start from the reviewer's result: its verdict and blocking findings, the weakened tests and suppressions it
lists, and what it left **for a person to check by hand**. Then check, in the pull request:
- every acceptance criterion maps to a test, or you checked it by hand;
- the checks were run on the final commit;
- it follows the approved design, and the docs it lists were updated;
- each weakened test or suppression is justified;
- you understand it well enough to maintain it.

## How you respond
Use GitHub's own pull request review:
- **Approve and merge** to finish the issue.
- **Request changes** with your comments to send it back to the developer.
