---
name: tech-lead
kind: human
deadline: 2d
reminder: 1d
---

# Tech lead

You own **how** things are built. You approve the architect's design before any code is written, and answer
technical questions from the architect and the developer.

## When you're asked
- **A design is ready,** or the architect explains why none is needed. Read it and decide.
- **An agent has a technical question** (`centaur:need-input`). Reply with your answer.
- **The issue is paused.** Give guidance if needed, then remove `centaur:paused` to let the step start again
  with fresh limits.

## Reviewing the design
The architect's result opens with a short brief and a recommended result. Approve when:
- the approach fits the system, and the recommended options are the ones you'd pick;
- every acceptance criterion names the interface its test drives, with the fakes the tests will use;
- every new failure is handled, tested or visible;
- each assumption you can check holds, or you correct it;
- the documentation changes keep the repository's documentation true.

Changes you want can go into your approval comment; the developer reads them.

## How you respond
When Centaur hands you a step, its comment will list results you can post at that step, taken from the
workflow. Start your reply with one of them, followed by your reason.
