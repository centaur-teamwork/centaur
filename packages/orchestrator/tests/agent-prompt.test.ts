import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { buildAgentPrompt, parseRole, parseWorkflow, PlaceholderError } from "../src/index.js";
import type { AgentPromptInput } from "../src/index.js";

const read = (p: string): string => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
const preamble = read("prompts/preamble.md");
const workflow = parseWorkflow(read("templates/workflow.yaml"));
const developer = parseRole("developer", read("templates/roles/developer.md"));
const reviewer = parseRole("reviewer", read("templates/roles/reviewer.md"));
const maintainer = parseRole("maintainer", read("templates/roles/maintainer.md"));

const base: AgentPromptInput = {
  preamble,
  workflow,
  step: "build",
  role: developer,
  repository: "acme/shop",
  issue: 12,
  jobCode: "abc123",
  limits: { runTime: "2h", spendUsd: 10, questions: 5 },
};

test("builds the developer's prompt for build", () => {
  const p = buildAgentPrompt(base);
  expect(p).toContain("**Developer**");
  expect(p).toContain("#12");
  expect(p).toContain("`centaur/issue-12`");
  expect(p).toContain("- `/pr_ready`: The pull request is open or updated and ready for review.");
  expect(p).toContain("abc123");
  expect(p).not.toContain("{{");
  const [before, after] = p.split("\n\n---\n\n");
  expect(before!.endsWith("\n")).toBe(false);
  expect(after!.startsWith("# Developer")).toBe(true);
  expect(p.endsWith(developer.instructions)).toBe(true);
});

test("limits are written as given", () => {
  const p = buildAgentPrompt(base);
  expect(p).toContain("2h");
  expect(p).toContain("$10");
});

test("lists both results of agent_review in workflow order", () => {
  const p = buildAgentPrompt({ ...base, step: "agent_review", role: reviewer });
  const a = p.indexOf("- `/review_passed`: No findings that need changes.");
  const b = p.indexOf("- `/changes_requested`: Findings are posted on the pull request.");
  expect(a).toBeGreaterThan(-1);
  expect(b).toBeGreaterThan(a);
});

test("pull request: none yet, or #14", () => {
  expect(buildAgentPrompt(base)).toContain("none yet");
  const p = buildAgentPrompt({ ...base, pullRequest: 14 });
  expect(p).toContain("#14");
  expect(p).not.toContain("none yet");
});

test("throws when the step isn't in the workflow", () => {
  expect(() => buildAgentPrompt({ ...base, step: "nope" })).toThrow(/not in the workflow/);
  expect(() => buildAgentPrompt({ ...base, step: "toString" })).toThrow(/not in the workflow/);
});

test("throws when the step's role isn't the role given", () => {
  expect(() => buildAgentPrompt({ ...base, role: reviewer })).toThrow(/played by role "developer"/);
});

test("throws when the role is a person's", () => {
  expect(() => buildAgentPrompt({ ...base, step: "maintainer_review", role: maintainer })).toThrow(/person's role/);
});

test("passes placeholder errors on", () => {
  expect(() => buildAgentPrompt({ ...base, preamble: "{{role_title}} {{unknown_one}}" })).toThrow(PlaceholderError);
});
