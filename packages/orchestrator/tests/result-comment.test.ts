import { describe, expect, test } from "vitest";
import { readResultComment } from "../src/index.js";
import type { ExpectedResult } from "../src/index.js";

const agent: ExpectedResult = {
  step: "build",
  results: ["pr_ready"],
  author: { kind: "agent", title: "Developer", icon: "🤖" },
};
const person: ExpectedResult = {
  step: "requirements",
  results: ["requirements_approved"],
  author: { kind: "person" },
};
const header = "🤖 Developer · build";
const job = "<!-- centaur-job: 3f9a0c…21e -->";

const problems = (body: string, e: ExpectedResult): string[] => {
  const r = readResultComment(body, e);
  if (r.kind !== "invalid") throw new Error(`expected invalid, got ${r.kind}`);
  return r.problems;
};

describe("agent", () => {
  test("reads the example", () => {
    expect(readResultComment(`${header}\n\n/pr_ready\n\nDetails…\n\n${job}\n`, agent)).toEqual({
      kind: "result",
      name: "pr_ready",
      jobCode: "3f9a0c…21e",
    });
  });
  test("need_input is allowed", () => {
    expect(readResultComment(`${header}\n\n/need_input\n\nWhy\n\n${job}`, agent)).toEqual({
      kind: "result",
      name: "need_input",
      jobCode: "3f9a0c…21e",
    });
  });
  test("ignores surrounding spaces and CRLF", () => {
    const body = `  ${header}  \r\n\r\n  /pr_ready \r\nx\r\n ${job} \r\n`;
    expect(readResultComment(body, agent)).toMatchObject({ kind: "result", name: "pr_ready" });
  });
  test("plain discussion is not a result", () => {
    expect(readResultComment("Looks good to me, thanks.", agent)).toEqual({ kind: "none" });
    expect(readResultComment(`${header}\n\nSome notes`, agent)).toEqual({ kind: "none" });
    expect(readResultComment("", agent)).toEqual({ kind: "none" });
  });
  test("wrong header", () => {
    expect(problems(`🤖 Reviewer · build\n/pr_ready\n${job}`, agent)).toHaveLength(1);
    expect(problems(`🤖 Developer · build\n/pr_ready\n${job}`.replace("🤖", "🧭"), agent)).toHaveLength(1);
  });
  test("missing header", () => {
    const p = problems(`/pr_ready\n${job}`, agent);
    expect(p).toHaveLength(1);
    expect(p[0]).toContain("header");
  });
  test("result the step doesn't have", () => {
    const p = problems(`${header}\n/merged\n${job}`, agent);
    expect(p).toHaveLength(1);
    expect(p[0]).toContain("/merged");
  });
  test("/pr_ready. and /PR_READY are invalid", () => {
    expect(problems(`${header}\n/pr_ready.\n${job}`, agent)).toHaveLength(1);
    expect(problems(`${header}\n/PR_READY\n${job}`, agent)).toHaveLength(1);
    expect(problems(`${header}\n/pr_ready now\n${job}`, agent)).toHaveLength(1);
  });
  test("missing job line", () => {
    const p = problems(`${header}\n/pr_ready\nDetails`, agent);
    expect(p).toHaveLength(1);
    expect(p[0]).toContain("centaur-job");
  });
  test("job line that isn't last", () => {
    expect(problems(`${header}\n/pr_ready\n${job}\nMore text`, agent)).toHaveLength(1);
  });
  test("malformed job line", () => {
    expect(problems(`${header}\n/pr_ready\n<!-- centaur-job: -->`, agent)).toHaveLength(1);
    expect(problems(`${header}\n/pr_ready\n<!-- centaur-job: a b -->`, agent)).toHaveLength(1);
  });
  test("a header and job line alone is not a result", () => {
    expect(readResultComment(`${header}\n${job}`, agent)).toEqual({ kind: "none" });
  });
  test("lists every problem", () => {
    const p = problems(`🤖 Reviewer · build\n/merged\nDetails`, agent);
    expect(p).toHaveLength(3);
  });
});

describe("person", () => {
  test("reads a result with text below", () => {
    expect(readResultComment("/requirements_approved\n\nLooks good.\nThanks!", person)).toEqual({
      kind: "result",
      name: "requirements_approved",
    });
  });
  test("ignores leading blank lines, spaces and CRLF", () => {
    expect(readResultComment("\r\n  /requirements_approved  \r\nok", person)).toEqual({
      kind: "result",
      name: "requirements_approved",
    });
  });
  test("plain discussion is not a result", () => {
    expect(readResultComment("I think we should add X.\n/requirements_approved", person)).toEqual({
      kind: "none",
    });
  });
  test("need_input is for agents only", () => {
    expect(problems("/need_input", person)).toHaveLength(1);
  });
  test("result the step doesn't have, and near misses", () => {
    expect(problems("/pr_ready", person)).toHaveLength(1);
    expect(problems("/requirements_approved.", person)).toHaveLength(1);
    expect(problems("/Requirements_approved", person)).toHaveLength(1);
  });
  test("doesn't need a header or job line", () => {
    expect(readResultComment("/requirements_approved", person)).toMatchObject({ kind: "result" });
  });
});
