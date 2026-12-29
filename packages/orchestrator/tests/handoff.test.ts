import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  parseRole,
  parseWorkflow,
  readHandoffState,
  readSignedHandoff,
  signHandoff,
  writeHandoff,
} from "../src/index.js";
import type { HandoffState } from "../src/index.js";

const T = new URL("../../../templates/", import.meta.url);
const workflow = parseWorkflow(readFileSync(new URL("workflow.yaml", T), "utf8"));
const role = (n: string) => parseRole(n, readFileSync(new URL(`roles/${n}.md`, T), "utf8"));
const URL1 = "https://github.com/centaur-teamwork/centaur/issues/29#issuecomment-1";

const build: HandoffState = { step: "build", round: 1, result_url: URL1, result: "design_approved" };
const review: HandoffState = { step: "maintainer_review", round: 2, result_url: URL1, result: "review_passed", last_push: "build" };
const first: HandoffState = { step: "triage", round: 1 };

const buildText = () => writeHandoff({ state: build, workflow, role: role("developer") });
const reviewText = () =>
  writeHandoff({ state: review, workflow, role: role("maintainer"), people: ["alice", "bob"] });
const firstText = () => writeHandoff({ state: first, workflow, role: role("product-analyst") });

describe("writeHandoff", () => {
  test("agent step after a result", () => {
    const t = buildText();
    const lines = t.split("\n");
    expect(lines[0]).toBe("🧭 Centaur · build");
    expect(lines[2]).toBe(`Accepted: [/design_approved](${URL1})`);
    expect(lines[4]).toBe("Step `build` starts (round 1): 🤖 Developer");
    expect(t).not.toContain("- `/");
    expect(lines.at(-1)).toBe(
      `<!-- centaur-state: {"step":"build","round":1,"result_url":"${URL1}","result":"design_approved"} -->`,
    );
  });

  test("person step lists people and results", () => {
    const t = reviewText();
    expect(t).toMatch(/Step `maintainer_review` starts \(round 2\): 👤 .* @alice @bob\n/);
    expect(t).toContain(`- \`/pr_merged\`: ${workflow.steps.maintainer_review!.results.pr_merged!.description}`);
    expect(t).toContain(`- \`/changes_requested\`: ${workflow.steps.maintainer_review!.results.changes_requested!.description}`);
  });

  test("first step has no accepted line", () => {
    expect(firstText()).not.toContain("Accepted:");
  });

  test("rejects an unknown step, bad round, url without result", () => {
    const r = role("developer");
    expect(() => writeHandoff({ state: { step: "nope", round: 1 }, workflow, role: r })).toThrow();
    expect(() => writeHandoff({ state: { step: "build", round: 0 }, workflow, role: r })).toThrow();
    expect(() => writeHandoff({ state: { step: "build", round: 1, result_url: URL1 }, workflow, role: r })).toThrow();
  });
});

describe("readHandoffState", () => {
  test("round trip", () => {
    expect(readHandoffState(buildText(), workflow)).toEqual(build);
    expect(readHandoffState(reviewText(), workflow)).toEqual(review);
    expect(readHandoffState(firstText(), workflow)).toEqual(first);
  });

  test("answer_url: Answer line after Accepted, state round trip", () => {
    const state: HandoffState = { ...build, result: "need_input", result_url: URL1, answer_url: "https://x/answer" };
    const text = writeHandoff({ state, workflow, role: role("developer") });
    expect(text).toContain(`Accepted: [/need_input](${URL1})\nAnswer: https://x/answer\n`);
    expect(readHandoffState(text, workflow)).toEqual(state);
    expect(() => writeHandoff({ state: { step: "build", round: 1, answer_url: "u" }, workflow, role: role("developer") })).toThrow();
    expect(readHandoffState(`<!-- centaur-state: {"step":"build","round":1,"answer_url":3} -->`, workflow)).toBeUndefined();
  });

  const line = (j: string) => `🧭 Centaur · build\n\n<!-- centaur-state: ${j} -->`;
  test.each([
    ["no state line", "🧭 Centaur · build\n\nhi"],
    ["broken JSON", line("{nope")],
    ["unknown step", line('{"step":"x","round":1}')],
    ["inherited step name", line('{"step":"constructor","round":1}')],
    ["round 0", line('{"step":"build","round":0}')],
    ["fractional round", line('{"step":"build","round":1.5}')],
    ["string round", line('{"step":"build","round":"1"}')],
    ["bad url type", line('{"step":"build","round":1,"result_url":3}')],
    ["bad last_push type", line('{"step":"build","round":1,"last_push":[]}')],
    ["head too short", line('{"step":"build","round":1,"head":"abc"}')],
    ["head uppercase", line(`{"step":"build","round":1,"head":"${"A".repeat(40)}"}`)],
    ["head not a string", line('{"step":"build","round":1,"head":5}')],
    ["not an object", line("[1]")],
    ["previous 0", line(`{"step":"build","round":1,"previous":0}`)],
    ["previous fractional", line(`{"step":"build","round":1,"previous":1.5}`)],
    ["previous string", line(`{"step":"build","round":1,"previous":"3"}`)],
    ["previous unsafe", line(`{"step":"build","round":1,"previous":9007199254740992}`)],
  ])("nothing for %s", (_n, text) => {
    expect(readHandoffState(text, workflow)).toBeUndefined();
  });

  test("head round trip; bad head not written", () => {
    const head = "0123456789abcdef".repeat(2) + "01234567";
    const state: HandoffState = { ...build, head };
    const text = writeHandoff({ state, workflow, role: role("developer") });
    expect(readHandoffState(text, workflow)).toEqual(state);
    expect(() => writeHandoff({ state: { ...build, head: "xyz" }, workflow, role: role("developer") })).toThrow();
  });

  test("signed round trip", () => {
    const key = new TextEncoder().encode("k".repeat(32));
    const signed = signHandoff(key, "centaur-teamwork/centaur", 29, reviewText());
    const text = readSignedHandoff(key, "centaur-teamwork/centaur", 29, signed);
    expect(text).toBeDefined();
    expect(readHandoffState(text as string, workflow)).toEqual(review);
  });
});

describe("previous", () => {
  test("written and read back; absent when not given", () => {
    const text = writeHandoff({ state: { ...build, previous: 42 }, workflow, role: role("developer") });
    expect(text).toContain('"previous":42');
    expect(readHandoffState(text, workflow)).toEqual({ ...build, previous: 42 });
    expect(writeHandoff({ state: build, workflow, role: role("developer") })).not.toContain("previous");
  });

  test("writing a bad previous throws", () => {
    expect(() => writeHandoff({ state: { ...build, previous: 0 }, workflow, role: role("developer") })).toThrow();
  });
});
