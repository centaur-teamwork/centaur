import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  parseRole,
  parseWorkflow,
  readHandoffState,
  readSignedHandoff,
  signHandoff,
  completedStep,
  startNumber,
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

describe("checks fields", () => {
  const head = "abcdef0123456789abcdef0123456789abcdef01";
  const failed: HandoffState = { step: "build", round: 2, result_url: URL1, result: "checks_failed", last_push: "build", send_backs: 2 };

  test("the Checks failed line follows the header line, and send_backs round-trips", () => {
    const t = writeHandoff({ state: failed, workflow, role: role("developer"), checks: { pr: 7, head } });
    const lines = t.split("\n");
    expect(lines[0]).toBe(`🧭 **Centaur** · Result: [\`checks_failed\`](${URL1})`);
    expect(lines[1]).toBe("Checks failed on #7 at commit abcdef0.");
    expect(readHandoffState(t, workflow)).toEqual(failed);
  });

  test("no checks input: no line; send_backs is left out when absent", () => {
    expect(buildText()).not.toContain("Checks failed");
    expect(buildText()).not.toContain("send_backs");
  });

  test("bad values are refused", () => {
    for (const send_backs of [0, 1.5, -1]) {
      expect(() => writeHandoff({ state: { ...failed, send_backs }, workflow, role: role("developer") })).toThrow();
    }
    expect(() => writeHandoff({ state: failed, workflow, role: role("developer"), checks: { pr: 0, head } })).toThrow();
    expect(() => writeHandoff({ state: failed, workflow, role: role("developer"), checks: { pr: 7, head: "abc" } })).toThrow();
    expect(() => writeHandoff({ state: build, workflow, role: role("developer"), checks: { pr: 7, head } })).not.toThrow();
    expect(() => writeHandoff({ state: first, workflow, role: role("product-analyst"), checks: { pr: 7, head } })).toThrow();
  });

  test("an invalid send_backs in a state line is not read", () => {
    for (const bad of ["0", "1.5", '"2"']) {
      const t = buildText().replace('"result":"design_approved"', `"result":"design_approved","send_backs":${bad}`);
      expect(readHandoffState(t, workflow)).toBeUndefined();
    }
  });
});

describe("writeHandoff", () => {
  test("agent step after a result", () => {
    const t = buildText();
    const lines = t.split("\n");
    expect(lines[0]).toBe(`🧭 **Centaur** · Result: [\`design_approved\`](${URL1})`);
    expect(lines[2]).toBe("**Now: `build`** · Round: 1 · Role: 🤖 Developer");
    expect(t).not.toContain("- `/");
    expect(lines.at(-1)).toBe(
      `<!-- centaur-state: {"step":"build","round":1,"result_url":"${URL1}","result":"design_approved"} -->`,
    );
  });

  test("person step lists people and results", () => {
    const t = reviewText();
    expect(t).toMatch(/\*\*Now: `maintainer_review`\*\* · Round: 2 · Role: 👤 .* @alice @bob\n/);
    expect(t).toContain(`- \`/pr_merged\`: ${workflow.steps.maintainer_review!.results.pr_merged!.description}`);
    expect(t).toContain(`- \`/changes_requested\`: ${workflow.steps.maintainer_review!.results.changes_requested!.description}`);
  });

  test("the header names the completed step; person steps say how to reply, agent steps don't", () => {
    const state: HandoffState = { step: "requirements_review", round: 1, result_url: URL1, result: "analysis_ready" };
    const t = writeHandoff({ state, workflow, role: role("product-owner"), people: ["alice"], completed: "triage" });
    const results = workflow.steps.requirements_review!.results;
    expect(t.split("\n").slice(0, -1)).toEqual([
      `🧭 **Centaur** · Completed: \`triage\` · Result: [\`analysis_ready\`](${URL1})`,
      "",
      "**Now: `requirements_review`** · Round: 1 · Role: 👤 Product owner @alice",
      "",
      "Please respond with one of these as the first line of your comment, with any details on the lines below:",
      ...Object.entries(results).map(([n, r]) => `- \`/${n}\`: ${r.description}`),
      "",
    ]);
    expect(buildText()).not.toContain("Please respond");
  });

  test("completedStep: the step that gave the result, also after a restart; none without a result", () => {
    const h = (state: HandoffState) => ({ state });
    const chain = [h({ step: "design_approval", round: 1, result_url: "u0", result: "design_ready" }), h(build)];
    expect(completedStep(chain.slice(0, 1), build)).toBe("design_approval");
    expect(completedStep(chain, { ...build, previous: 2 })).toBe("design_approval");
    expect(completedStep([h(first)], { ...build, result: "analysis_ready" })).toBe("triage");
    expect(completedStep([h(first)], { ...first, previous: 1 })).toBeUndefined();
    expect(completedStep([], build)).toBeUndefined();
  });

  test("first step has no result", () => {
    expect(firstText()).not.toContain("Result:");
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

  test("answer_url: Answer line after the header, state round trip", () => {
    const state: HandoffState = { ...build, result: "need_input", result_url: URL1, answer_url: "https://x/answer" };
    const text = writeHandoff({ state, workflow, role: role("developer") });
    expect(text).toContain(`Result: [\`need_input\`](${URL1})\nAnswer: https://x/answer\n`);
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

describe("start number and reason line", () => {
  const body = (text: string) => text.split("\n");

  test("startNumber counts the step's earlier handoffs, whoever sent the work back; empty chain gives 1", () => {
    const chain = [{ state: { step: "triage" } }, { state: { step: "requirements_review" } }, { state: { step: "triage" } }];
    expect(startNumber([], "triage")).toBe(1);
    expect(startNumber(chain, "triage")).toBe(3);
    expect(startNumber(chain, "requirements_review")).toBe(2);
    expect(startNumber(chain, "build")).toBe(1);
  });

  test("the number replaces the loop counter in the line; the state keeps its round", () => {
    const s: HandoffState = { step: "build", round: 1, result_url: URL1, result: "changes_requested", previous: 5 };
    const t = writeHandoff({ state: s, workflow, role: role("developer"), startNumber: 4 });
    expect(t).toContain("**Now: `build`** · Round: 4");
    expect(t).toContain('"round":1');
    expect(readHandoffState(t, workflow)).toEqual(s);
  });

  test("without a usable number the old line shows state.round (fallback)", () => {
    const s: HandoffState = { step: "build", round: 3, result_url: URL1, result: "changes_requested" };
    for (const n of [undefined, 0, 1.5, Number.NaN]) {
      expect(writeHandoff({ state: s, workflow, role: role("developer"), ...(n === undefined ? {} : { startNumber: n }) })).toContain("**Now: `build`** · Round: 3");
    }
  });

  test("no accepted result: first start and restart get a short reason; a resume gets only its own line", () => {
    const p = role("product-analyst");
    expect(body(writeHandoff({ state: first, workflow, role: p }))).toContain("🧭 **Centaur** · The issue entered the workflow.");
    const again = writeHandoff({ state: { ...first, previous: 9 }, workflow, role: p, startNumber: 2 });
    expect(again).toContain("A person started the issue again.");
    expect(again).not.toContain("entered the workflow");
    const resumed = writeHandoff({ state: { ...first, previous: 9 }, workflow, role: p, restarted: true });
    expect(resumed).not.toContain("A person started");
    expect(resumed).toContain("The job ended without a result.");
  });

  test("an accepted result is the reason: no extra line; merge_conflict is accepted as a result name", () => {
    const t = writeHandoff({ state: { step: "build", round: 1, result_url: URL1, result: "merge_conflict", previous: 5 }, workflow, role: role("developer"), startNumber: 2 });
    expect(t).toContain(`Result: [\`merge_conflict\`](${URL1})`);
    expect(t).not.toContain("A person started");
    expect(t).not.toContain("entered the workflow");
  });
});

describe("merge conflict and send_backs", () => {
  const head = "abcdef0123456789abcdef0123456789abcdef01";
  const conflict: HandoffState = { step: "build", round: 2, result_url: URL1, result: "merge_conflict", last_push: "build", head, send_backs: 1 };

  test("the Merge conflict line follows the header line", () => {
    const t = writeHandoff({ state: conflict, workflow, role: role("developer"), conflict: { pr: 7, head } });
    const lines = t.split("\n");
    expect(lines[0]).toBe(`🧭 **Centaur** · Result: [\`merge_conflict\`](${URL1})`);
    expect(lines[1]).toBe("Merge conflict on #7 at commit abcdef0: it no longer merges cleanly with its base branch. Merge it in, resolve the conflict and push.");
    expect(readHandoffState(t, workflow)).toEqual(conflict);
  });

  test("no conflict input: no line", () => {
    expect(buildText()).not.toContain("Merge conflict");
  });

  test("bad conflict values are refused", () => {
    const w = (conflict_: { pr: number; head: string }, state = conflict, checks?: { pr: number; head: string }) =>
      writeHandoff({ state, workflow, role: role("developer"), conflict: conflict_, ...(checks ? { checks } : {}) });
    expect(() => w({ pr: 0, head })).toThrow();
    expect(() => w({ pr: 7, head: "abc" })).toThrow();
    expect(() => w({ pr: 7, head }, first)).toThrow();
    expect(() => w({ pr: 7, head }, conflict, { pr: 7, head })).toThrow();
  });

  test("the old key checks_failures is read as send_backs, and never written", () => {
    const t = buildText().replace('"result":"design_approved"', '"result":"design_approved","checks_failures":2');
    expect(readHandoffState(t, workflow)).toMatchObject({ send_backs: 2 });
    const written = writeHandoff({ state: { ...build, send_backs: 2 }, workflow, role: role("developer") });
    expect(written).toContain('"send_backs":2');
    expect(written).not.toContain("checks_failures");
  });
});
