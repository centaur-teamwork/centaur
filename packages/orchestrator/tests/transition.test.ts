import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { nextState, parseRole, parseWorkflow } from "../src/index.js";
import type { HandoffState, Transition } from "../src/index.js";

const T = new URL("../../../templates/", import.meta.url);
const workflow = parseWorkflow(readFileSync(new URL("workflow.yaml", T), "utf8"));
const roles = Object.fromEntries(
  readdirSync(new URL("roles/", T)).map((f) => {
    const n = f.replace(/\.md$/, "");
    return [n, parseRole(n, readFileSync(new URL(`roles/${f}`, T), "utf8"))];
  }),
);
const U = "https://github.com/centaur-teamwork/centaur/issues/31#issuecomment-";
const go = (state: HandoffState, name: string, id = 1): Transition =>
  nextState({ workflow, roles, state, result: { name, url: U + id } });

describe("nextState", () => {
  test("triage to requirements_review", () => {
    expect(go({ step: "triage", round: 1 }, "analysis_ready")).toEqual({
      kind: "step",
      state: { step: "requirements_review", round: 1, result: "analysis_ready", result_url: U + 1 },
    });
  });

  test("round sequence through limit reached", () => {
    let state: HandoffState = { step: "build", round: 1 };
    const step = (name: string) => {
      const t = go(state, name);
      if (t.kind !== "step") throw new Error("expected a step");
      state = t.state;
    };
    step("pr_ready");
    expect(state).toMatchObject({ step: "agent_review", round: 1 });
    for (const round of [2, 3, 4]) {
      step("changes_requested");
      expect(state).toMatchObject({ step: "build", round });
      step("pr_ready");
      expect(state).toMatchObject({ step: "agent_review", round });
    }
    expect(go(state, "changes_requested")).toEqual({ kind: "limit_reached" });
  });

  test("entering an agent step from a person's step restarts at round 1", () => {
    const t = go({ step: "maintainer_review", round: 4 }, "changes_requested");
    expect(t).toMatchObject({ kind: "step", state: { step: "build", round: 1 } });
  });

  test("closing", () => {
    expect(go({ step: "maintainer_review", round: 1 }, "pr_merged")).toEqual({ kind: "closed", outcome: "closed_completed" });
    expect(go({ step: "requirements_review", round: 1 }, "not_planned")).toEqual({ kind: "closed", outcome: "closed_not_planned" });
  });

  test("keeps last_push", () => {
    const t = go({ step: "agent_review", round: 1, last_push: "build" }, "review_passed");
    expect(t).toMatchObject({ kind: "step", state: { step: "maintainer_review", last_push: "build" } });
    const u = go({ step: "build", round: 1 }, "pr_ready");
    expect(u.kind === "step" && "last_push" in u.state).toBe(false);
  });

  test("errors", () => {
    expect(() => go({ step: "nope", round: 1 }, "pr_ready")).toThrow(/Unknown step/);
    expect(() => go({ step: "toString", round: 1 }, "pr_ready")).toThrow(/Unknown step/);
    expect(() => go({ step: "build", round: 1 }, "nope")).toThrow(/no result/);
    expect(() => go({ step: "build", round: 1 }, "toString")).toThrow(/no result/);
    for (const r of ["need_input", "limit_reached", "merge_conflict", "checks_failed"]) {
      expect(() => go({ step: "build", round: 1 }, r)).toThrow(/no result/);
    }
  });
});
