import type { Role } from "./role.js";
import type { Workflow } from "./workflow.js";
import { show } from "./show.js";

/** Where an issue stands: the step that starts and how it got there. */
export interface HandoffState {
  step: string;
  /** 1 the first time the step runs on the issue. */
  round: number;
  /** URL of the result that led to this step; none for the first step. */
  result_url?: string;
  /** Name of that result, without the slash. Given with `result_url`. */
  result?: string;
  /** The agent step that last pushed to the pull request; none before any push. */
  last_push?: string;
  /** SHA (40 lowercase hex characters) of the pull request's head when the handoff was posted; none without a pull request. */
  head?: string;
  /** URL of the answer that restarted the step after `need_input`. Given only in the restarting handoff. */
  answer_url?: string;
  /** Comment ID of the handoff this one follows; none on the first handoff of the issue. */
  previous?: number;
  /** How many `checks_failed` or `merge_conflict` handoffs in a row led to this one; none otherwise. */
  send_backs?: number;
}

export interface HandoffInput {
  state: HandoffState;
  workflow: Workflow;
  /** The role that plays `state.step`. */
  role: Role;
  /** GitHub usernames playing a person's role. Ignored for an agent's role. */
  people?: readonly string[];
  /** The pull request whose checks failed; adds the `Checks failed` line. */
  checks?: { pr: number; head: string };
  /** The pull request that no longer merges cleanly; adds the `Merge conflict` line. Not together with `checks`. */
  conflict?: { pr: number; head: string };
  /** The step starts again after its job ended without a result; adds a line saying so. */
  restarted?: boolean;
  /**
   * How often `state.step` has started on the issue, this start included (see `startNumber`). Shown as "round n".
   * Without it the line shows `state.round`, the loop counter.
   */
  startNumber?: number;
  /** The step that ended with `state.result` (see `completedStep`). Without it the header shows the result alone. */
  completed?: string;
}

/** How often `step` has started on the issue: its handoffs among `earlier` (the sound chain before this handoff), plus this start. */
export function startNumber(earlier: readonly { state: { step: string } }[], step: string): number {
  return earlier.filter((h) => h.state.step === step).length + 1;
}

/**
 * The step that ended with `state`'s result: the step of the last handoff in `earlier` (the sound chain before this
 * handoff) that doesn't carry the same result. A restart repeats the result of the handoff it restarts, so those are skipped.
 */
export function completedStep(earlier: readonly { state: HandoffState }[], state: HandoffState): string | undefined {
  if (state.result_url === undefined) return undefined;
  return earlier.findLast((h) => h.state.result_url !== state.result_url)?.state.step;
}

const STATE_LINE = /^<!-- centaur-state: (.*) -->$/;

/** Builds the handoff's text. Callers sign it with `signHandoff`. */
export function writeHandoff(input: HandoffInput): string {
  const { state, workflow, role } = input;
  const step = workflow.steps[state.step];
  if (!step) throw new Error(`Unknown step ${show(state.step)}.`);
  if (!Number.isInteger(state.round) || state.round < 1) {
    throw new Error(`The round must be a whole number of 1 or more, not ${show(state.round)}.`);
  }
  if (state.previous !== undefined && !(Number.isSafeInteger(state.previous) && state.previous > 0)) {
    throw new Error(`The previous handoff must be a comment ID above 0, not ${show(state.previous)}.`);
  }
  if (state.head !== undefined && !/^[0-9a-f]{40}$/.test(state.head)) {
    throw new Error(`The head must be 40 lowercase hex characters, not ${show(state.head)}.`);
  }
  if (state.send_backs !== undefined && !(Number.isSafeInteger(state.send_backs) && state.send_backs >= 1)) {
    throw new Error(`The send-backs must be a whole number of 1 or more, not ${show(state.send_backs)}.`);
  }
  if (input.checks !== undefined) {
    if (state.result_url === undefined) throw new Error("A checks line needs the result URL.");
    if (!Number.isSafeInteger(input.checks.pr) || input.checks.pr < 1) {
      throw new Error(`The pull request must be a number above 0, not ${show(input.checks.pr)}.`);
    }
    if (!/^[0-9a-f]{40}$/.test(input.checks.head)) {
      throw new Error(`The checks head must be 40 lowercase hex characters, not ${show(input.checks.head)}.`);
    }
  }
  if (input.conflict !== undefined) {
    if (input.checks !== undefined) throw new Error("A handoff can't have both a checks line and a merge conflict line.");
    if (state.result_url === undefined) throw new Error("A merge conflict line needs the result URL.");
    if (!Number.isSafeInteger(input.conflict.pr) || input.conflict.pr < 1) {
      throw new Error(`The pull request must be a number above 0, not ${show(input.conflict.pr)}.`);
    }
    if (!/^[0-9a-f]{40}$/.test(input.conflict.head)) {
      throw new Error(`The conflict head must be 40 lowercase hex characters, not ${show(input.conflict.head)}.`);
    }
  }
  if (state.result_url !== undefined && !state.result) {
    throw new Error("A result URL needs the result's name.");
  }
  if (state.answer_url !== undefined && state.result_url === undefined) throw new Error("An answer URL needs the result URL.");

  // The header: what ended and how. The lines below it say more about why this step starts.
  let header = "🧭 **Centaur**";
  if (state.result_url !== undefined) {
    if (input.completed !== undefined) header += ` · Completed: \`${input.completed}\``;
    header += ` · Result: [\`${state.result}\`](${state.result_url})`;
  } else if (input.restarted !== true) {
    header += state.previous === undefined ? " · The issue entered the workflow." : " · A person started the issue again.";
  }
  const out: string[] = [header];
  if (input.checks !== undefined) out.push(`Checks failed on #${input.checks.pr} at commit ${input.checks.head.slice(0, 7)}.`);
  if (input.conflict !== undefined) {
    out.push(
      `Merge conflict on #${input.conflict.pr} at commit ${input.conflict.head.slice(0, 7)}: it no longer merges cleanly with its base branch. Merge it in, resolve the conflict and push.`,
    );
  }
  if (state.answer_url !== undefined) out.push(`Answer: ${state.answer_url}`);
  if (input.restarted === true) out.push("The job ended without a result. The step starts again with fresh limits.");

  const shown = input.startNumber !== undefined && Number.isSafeInteger(input.startNumber) && input.startNumber >= 1 ? input.startNumber : state.round;
  let start = `**Now: \`${state.step}\`** · Round: ${shown} · Role: ${role.icon} ${role.title}`;
  if (role.kind === "human") {
    const people = input.people ?? [];
    if (people.length > 0) start += ` ${people.map((p) => `@${p}`).join(" ")}`;
  }
  out.push("", start, "");
  const results = Object.entries(step.results);
  if (role.kind === "human" && results.length > 0) {
    out.push("Please respond with one of these as the first line of your comment, with any details on the lines below:");
    for (const [name, result] of results) out.push(`- \`/${name}\`: ${result.description}`);
    out.push("");
  }
  out.push(`<!-- centaur-state: ${JSON.stringify(stateJson(state))} -->`);
  return out.join("\n");
}

function stateJson(state: HandoffState): Record<string, unknown> {
  const json: Record<string, unknown> = { step: state.step, round: state.round };
  if (state.result_url !== undefined) json.result_url = state.result_url;
  if (state.result !== undefined) json.result = state.result;
  if (state.last_push !== undefined) json.last_push = state.last_push;
  if (state.head !== undefined) json.head = state.head;
  if (state.answer_url !== undefined) json.answer_url = state.answer_url;
  if (state.previous !== undefined) json.previous = state.previous;
  if (state.send_backs !== undefined) json.send_backs = state.send_backs;
  return json;
}

/** The state from a handoff's state line, or `undefined` if there is none or it isn't valid. */
export function readHandoffState(text: string, workflow: Workflow): HandoffState | undefined {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let raw: string | undefined;
  for (const line of lines) {
    const m = STATE_LINE.exec(line);
    if (m) raw = m[1];
  }
  if (raw === undefined) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return undefined;
  const o = json as Record<string, unknown>;
  if (typeof o.step !== "string" || !Object.hasOwn(workflow.steps, o.step)) return undefined;
  if (typeof o.round !== "number" || !Number.isInteger(o.round) || o.round < 1) return undefined;
  for (const key of ["result_url", "result", "last_push", "answer_url"]) {
    if (o[key] !== undefined && typeof o[key] !== "string") return undefined;
  }
  if (o.head !== undefined && (typeof o.head !== "string" || !/^[0-9a-f]{40}$/.test(o.head))) return undefined;
  if (o.previous !== undefined && (typeof o.previous !== "number" || !Number.isSafeInteger(o.previous) || o.previous < 1)) {
    return undefined;
  }
  // `checks_failures` is the old name of `send_backs`, read so that issues already in a checks loop keep their count.
  const sendBacks = o.send_backs ?? o.checks_failures;
  if (sendBacks !== undefined && (typeof sendBacks !== "number" || !Number.isSafeInteger(sendBacks) || sendBacks < 1)) {
    return undefined;
  }
  const state: HandoffState = { step: o.step, round: o.round };
  if (sendBacks !== undefined) state.send_backs = sendBacks;
  if (o.previous !== undefined) state.previous = o.previous;
  if (o.result_url !== undefined) state.result_url = o.result_url as string;
  if (o.result !== undefined) state.result = o.result as string;
  if (o.last_push !== undefined) state.last_push = o.last_push as string;
  if (o.head !== undefined) state.head = o.head as string;
  if (o.answer_url !== undefined) state.answer_url = o.answer_url as string;
  return state;
}
