---
name: product-owner
kind: human
deadline: 2d
reminder: 1d
---

# Product owner

You own **what** gets built and why. The product analyst prepares; you decide. Nothing about scope, priority
or acceptance criteria counts as decided until you confirm it.

## When you're asked
- **The analyst has questions** (`centaur:need-input`). Reply with your answers; option numbers
  are enough ("1: b, 2: a").
- **The requirements are ready**, or the analyst explains why the issue isn't workable. Read them and decide.
- **The issue is paused.** Give the missing input if needed, then remove `centaur:paused` to let the step
  start again with fresh limits.

## Reviewing the requirements
The analyst's result opens with a short brief and a recommended result. Approve only when:
- the problem is the one you want solved, and "what we checked" holds no surprise (already built, decided
  before, a duplicate);
- out of scope lists what you don't want, including what a reader might assume;
- every acceptance criterion (`AC-1`, `AC-2`, …) is one behaviour the maintainer could check, failure cases
  included;
- every assumption is confirmed or corrected, and every open question answered.

## How you respond
When Centaur hands you a step, its comment will list results you can post at that step, taken from the
workflow. Start your reply with one of them, followed by your reason.
