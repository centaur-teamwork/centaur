import { fillPlaceholders } from "./prompt.js";
import type { Settings } from "./settings.js";

export interface RetrospectivePromptInput {
  /** The text of `prompts/retrospective.md`, with its placeholders. */
  text: string;
  /** `owner/name` */
  repository: string;
  issue: number;
  learning: Settings["learning"];
}

/** Fills the five placeholders of the retrospective prompt. Throws a PlaceholderError if the file and these values disagree. */
export function buildRetrospectivePrompt(input: RetrospectivePromptInput): string {
  return fillPlaceholders(input.text, {
    repository: input.repository,
    issue: String(input.issue),
    run_time: input.learning.limits.run_time,
    spend_usd: String(input.learning.limits.spend_usd),
    issues_before_fix: String(input.learning.issues_before_fix),
  });
}
