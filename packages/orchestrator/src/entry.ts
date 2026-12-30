import type { IssueComment } from "./assess.js";
import type { GitHubClient } from "./github.js";
import type { Workflow } from "./workflow.js";

export const PAUSED_LABEL = "centaur:paused";
export const NEED_INPUT_LABEL = "centaur:need-input";
export const MISSES_LABEL = "centaur:misses";

/** Labels Centaur uses for other things; never step labels. */
export const BUILT_IN_LABELS: readonly string[] = [PAUSED_LABEL, NEED_INPUT_LABEL, MISSES_LABEL];

const WRITE_PERMISSIONS: readonly string[] = ["write", "maintain", "admin"];

/** The label that marks `step`; `undefined` if it would be a built-in label. */
export function stepLabel(step: string): string | undefined {
  const label = `centaur:${step}`;
  return BUILT_IN_LABELS.includes(label) ? undefined : label;
}

const refusedLine = (eventId: number) => `<!-- centaur-start-refused: ${eventId} -->`;

export type StartCheck =
  /** The person who added the start label has write access or more. */
  | { kind: "allowed" }
  /** They don't: the label is removed and the note is posted (once). */
  | { kind: "refused" }
  /** The start label is not on the issue, or the events don't say who added it. Nothing to do. */
  | { kind: "none" };

/**
 * Looks at the start label: who added it (the latest `labeled` event for it) and whether they may start Centaur.
 * When they may not, posts the note (once per event) and then removes the label.
 */
export async function checkStart(
  client: GitHubClient,
  workflow: Workflow,
  issue: number,
  labels: readonly string[],
  comments: readonly IssueComment[],
): Promise<StartCheck> {
  const label = stepLabel(workflow.start);
  if (label === undefined || !labels.includes(label)) return { kind: "none" };
  const events = (await client.listIssueEvents(issue)).filter((e) => e.event === "labeled" && e.label === label);
  const latest = events.at(-1);
  if (latest === undefined) return { kind: "none" };
  if (latest.actor !== "" && WRITE_PERMISSIONS.includes(await client.getPermission(latest.actor))) return { kind: "allowed" };
  const line = refusedLine(latest.id);
  // The note first: if the pass stops half way, the label is still there and the next pass finishes.
  if (!comments.some((c) => c.isOrchestrator && c.body.split(/\r?\n/).some((l) => l.trim() === line))) {
    await client.postComment(
      issue,
      `🧭 Centaur · start refused\n\nOnly people with write access can start Centaur on an issue. The label \`${label}\` was removed.\n\n${line}`,
    );
  }
  await client.removeLabel(issue, label);
  return { kind: "refused" };
}

/**
 * Whether the issue is parked: its latest handoff is for a step whose label a person removed.
 * A step whose label would be a built-in one can't be parked.
 */
export function isParked(step: string, labels: readonly string[]): boolean {
  const label = stepLabel(step);
  return label !== undefined && !labels.includes(label);
}
