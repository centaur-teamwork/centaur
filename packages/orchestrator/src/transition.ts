import type { HandoffState } from "./handoff.js";
import type { Role } from "./role.js";
import { show } from "./show.js";
import type { Workflow } from "./workflow.js";

export interface TransitionInput {
  workflow: Workflow;
  /** Roles by name, as the workflow's steps refer to them. */
  roles: Readonly<Record<string, Role>>;
  state: HandoffState;
  /** The accepted result: its name (without the slash) and URL. */
  result: { name: string; url: string };
}

export type Transition =
  | { kind: "step"; state: HandoffState }
  | { kind: "closed"; outcome: "closed_completed" | "closed_not_planned" }
  | { kind: "limit_reached" };

/** Where the issue goes after the current step ends with an accepted result. */
export function nextState(input: TransitionInput): Transition {
  const { workflow, roles, state, result } = input;
  if (!Object.hasOwn(workflow.steps, state.step)) throw new Error(`Unknown step ${show(state.step)}.`);
  const step = workflow.steps[state.step]!;
  if (!Object.hasOwn(step.results, result.name)) {
    throw new Error(`Step ${show(state.step)} has no result ${show(result.name)}.`);
  }
  const chosen = step.results[result.name]!;
  const next = chosen.next;
  if (next === "closed_completed" || next === "closed_not_planned") return { kind: "closed", outcome: next };
  if (!Object.hasOwn(workflow.steps, next)) throw new Error(`Result ${show(result.name)} leads to unknown step ${show(next)}.`);

  const kindOf = (stepName: string): Role["kind"] => {
    const roleName = workflow.steps[stepName]!.role;
    if (!Object.hasOwn(roles, roleName)) throw new Error(`Unknown role ${show(roleName)} for step ${show(stepName)}.`);
    return roles[roleName]!.kind;
  };

  let round = state.round;
  if (chosen.max_rounds !== undefined) {
    round += 1;
    if (round > chosen.max_rounds + 1) return { kind: "limit_reached" };
  } else if (kindOf(state.step) === "human" && kindOf(next) === "ai") {
    round = 1;
  }

  const out: HandoffState = { step: next, round, result_url: result.url, result: result.name };
  if (state.last_push !== undefined) out.last_push = state.last_push;
  return { kind: "step", state: out };
}
