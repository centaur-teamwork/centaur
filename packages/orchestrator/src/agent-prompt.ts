import { fillPlaceholders } from "./prompt.js";
import type { Role } from "./role.js";
import type { Workflow } from "./workflow.js";

export interface AgentPromptInput {
  /** The text of the preamble, with its placeholders. */
  preamble: string;
  workflow: Workflow;
  /** Name of the step to build the prompt for. */
  step: string;
  /** The role that plays the step; it must be an agent role. */
  role: Role;
  /** `owner/name` */
  repository: string;
  issue: number;
  /** The issue's pull request, or undefined when there is none yet. */
  pullRequest?: number | undefined;
  jobCode: string;
  /** Written as given, e.g. `2h`, `10`, `5`. */
  limits: { runTime: string; spendUsd: string | number; questions: string | number };
}

/**
 * Builds the prompt for one agent step: the filled preamble, a line `---`, then the role's instructions,
 * with one blank line between the parts. Throws when the step isn't in the workflow, when the step's
 * role isn't the role given, or when the role is a person's. Placeholder errors are passed on.
 */
export function buildAgentPrompt(input: AgentPromptInput): string {
  const { workflow, step, role } = input;
  if (!Object.hasOwn(workflow.steps, step)) {
    throw new Error(`Step "${step}" is not in the workflow`);
  }
  const wfStep = workflow.steps[step]!;
  if (wfStep.role !== role.name) {
    throw new Error(`Step "${step}" is played by role "${wfStep.role}", not "${role.name}"`);
  }
  if (role.kind !== "ai") {
    throw new Error(`Role "${role.name}" is a person's role; only agent roles get a prompt`);
  }

  const results = Object.entries(wfStep.results)
    .map(([name, r]) => `- \`/${name}\`: ${r.description}`)
    .join("\n");

  const preamble = fillPlaceholders(input.preamble, {
    role_title: role.title,
    role_icon: role.icon,
    repository: input.repository,
    issue: String(input.issue),
    step,
    job_code: input.jobCode,
    pull_request: input.pullRequest === undefined ? "none yet" : `#${input.pullRequest}`,
    branch: `centaur/issue-${input.issue}`,
    results,
    run_time: input.limits.runTime,
    spend_usd: String(input.limits.spendUsd),
    questions: String(input.limits.questions),
  });

  return `${preamble.replace(/\n+$/, "")}\n\n---\n\n${role.instructions}`;
}
