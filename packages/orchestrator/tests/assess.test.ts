import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { assessIssue, jobCode, parseRole, parseWorkflow, signHandoff, writeHandoff } from "../src/index.js";
import type { AssessContext, HandoffState, IssueComment } from "../src/index.js";

const T = new URL("../../../templates/", import.meta.url);
const workflow = parseWorkflow(readFileSync(new URL("workflow.yaml", T), "utf8"));
const roles = Object.fromEntries(
  readdirSync(new URL("roles/", T)).map((f) => {
    const n = f.replace(/\.md$/, "");
    return [n, parseRole(n, readFileSync(new URL(`roles/${f}`, T), "utf8"))];
  }),
);
const key = new Uint8Array(32).fill(7);
const repo = "centaur-teamwork/centaur";
const issue = 33;
const people = { "product-owner": ["alice"] };
const ctx: AssessContext = { key, repository: repo, issue, workflow, roles, people };

const handoff = (id: number, state: HandoffState, signKey = key): IssueComment => {
  const role = roles[workflow.steps[state.step]!.role]!;
  const text = writeHandoff({ state, workflow, role, people: ["alice"] });
  return { id, url: `u${id}`, author: "orch", isApp: false, isOrchestrator: true, createdAt: "2026-01-01T00:00:00Z", body: signHandoff(signKey, repo, issue, text) };
};
const build: HandoffState = { step: "build", round: 1 };
const review: HandoffState = { step: "requirements_review", round: 1 };
const agentResult = (id: number, code: string, result = "/pr_ready"): IssueComment => ({
  id, url: `u${id}`, author: "app", isApp: true, isOrchestrator: false, createdAt: "2026-01-01T00:00:00Z",
  body: `🤖 Developer · build\n\n${result}\n\nDone.\n\n<!-- centaur-job: ${code} -->`,
});
const person = (id: number, author: string, body: string, isApp = false): IssueComment => ({
  id, url: `u${id}`, author, isApp, isOrchestrator: false, createdAt: "2026-01-01T00:00:00Z", body,
});
const code = (id: number) => jobCode(key, repo, issue, id);

describe("assessIssue", () => {
  test("no handoff: none, or forged", () => {
    expect(assessIssue([], ctx)).toEqual({ kind: "no_handoff" });
    expect(assessIssue([person(1, "x", "hi"), handoff(2, build, new Uint8Array(32).fill(1))], ctx)).toEqual({ kind: "no_handoff" });
  });

  test("agent step: accepted result, then second result marked without pause", () => {
    const r = assessIssue([handoff(10, build), person(11, "bob", "discussion"), agentResult(12, code(10)), agentResult(13, code(10))], ctx);
    expect(r).toEqual({
      kind: "handoff",
      handoff: { commentId: 10, state: build },
      accepted: { name: "pr_ready", url: "u12", commentId: 12 },
      actions: [{ kind: "mark", commentId: 13, reason: expect.any(String), pause: false }],
      broken: [],
      handoffs: [{ commentId: 10, state: build }],
    });
  });

  test("agent step: wrong code pauses; earlier handoff's code doesn't; invalid pauses", () => {
    const r = assessIssue(
      [handoff(5, build), handoff(10, { ...build, previous: 5 }), agentResult(11, "0".repeat(32)), agentResult(12, code(5)), agentResult(13, code(10), "/nope")],
      ctx,
    );
    if (r.kind !== "handoff") throw new Error();
    expect(r.accepted).toBeUndefined();
    expect(r.actions.map((a) => [a.commentId, a.kind === "mark" && a.pause])).toEqual([[11, true], [12, false], [13, true]]);
  });

  test("agent step: missing job line is marked with pause", () => {
    const r = assessIssue([handoff(10, build), { ...agentResult(11, "x"), body: "🤖 Developer · build\n\n/pr_ready\n\nDone." }], ctx);
    expect(r).toMatchObject({ actions: [{ kind: "mark", commentId: 11, pause: true }] });
  });

  test("person's /pr_ready during developer's step gets a reply", () => {
    const r = assessIssue([handoff(10, build), person(11, "alice", "/pr_ready")], ctx);
    expect(r).toMatchObject({ actions: [{ kind: "reply", commentId: 11 }] });
    expect((r as { accepted?: unknown }).accepted).toBeUndefined();
  });

  test("person step: listed accepted, unlisted replied, App marked with pause", () => {
    const r = assessIssue(
      [handoff(10, review), person(11, "mallory", "/requirements_approved"), person(12, "app", "/requirements_approved", true), person(13, "Alice", "/requirements_approved\nok")],
      ctx,
    );
    expect(r).toMatchObject({
      accepted: { name: "requirements_approved", url: "u13", commentId: 13 },
      actions: [
        { kind: "reply", commentId: 11, reason: "you don't play product owner" },
        { kind: "mark", commentId: 12, pause: true },
      ],
    });
  });

  test("person step: invalid result from listed person gets a reply", () => {
    const r = assessIssue([handoff(10, review), person(11, "alice", "/bogus")], ctx);
    expect(r).toMatchObject({ actions: [{ kind: "reply", commentId: 11 }] });
  });

  test("already-marked comment is skipped", () => {
    const marked = { ...agentResult(11, "0".repeat(32)), body: "⚠️ **Not accepted by Centaur**: x\n\n" + agentResult(11, "0".repeat(32)).body };
    const r = assessIssue([handoff(10, build), marked], ctx);
    expect(r).toMatchObject({ actions: [] });
  });

  test("only comments after the latest handoff count", () => {
    const r = assessIssue([handoff(10, build), agentResult(11, code(10)), handoff(12, { ...review, previous: 10 }), person(13, "alice", "/not_planned")], ctx);
    expect(r).toMatchObject({ handoff: { commentId: 12, state: review }, accepted: { name: "not_planned", commentId: 13 }, actions: [] });
    const s = assessIssue([handoff(10, build), agentResult(11, code(10)), handoff(12, { ...review, previous: 10 })], ctx);
    expect((s as { accepted?: unknown }).accepted).toBeUndefined();
  });

  describe("orchestrator trust and chain", () => {
    const asPerson = (c: IssueComment): IssueComment => ({ ...c, author: "mallory", isApp: false, isOrchestrator: false });
    const asAgent = (c: IssueComment): IssueComment => ({ ...c, author: "agent", isApp: true, isOrchestrator: false });

    test("a copy posted by a person or the agent App is ignored", () => {
      const first = handoff(10, build);
      const copy = handoff(11, review);
      for (const make of [asPerson, asAgent]) {
        const r = assessIssue([first, agentResult(12, code(10)), make(copy)], ctx);
        expect(r).toMatchObject({ handoff: { commentId: 10 }, accepted: { commentId: 12 }, broken: [] });
      }
      expect(assessIssue([asPerson(first)], ctx)).toEqual({ kind: "no_handoff" });
    });

    test("a chain of three is sound; the last is the latest", () => {
      const r = assessIssue(
        [handoff(10, build), handoff(20, { ...review, previous: 10 }), handoff(30, { ...build, round: 2, previous: 20 })],
        ctx,
      );
      expect(r).toMatchObject({ handoff: { commentId: 30 }, broken: [] });
    });

    test("a wrong or missing previous is reported and doesn't become the latest", () => {
      const a = handoff(10, build);
      const b = handoff(20, { ...review, previous: 10 });
      expect(assessIssue([a, b, handoff(30, { ...build, previous: 10 })], ctx)).toMatchObject({ handoff: { commentId: 20 }, broken: [30] });
      expect(assessIssue([a, b, handoff(30, build)], ctx)).toMatchObject({ handoff: { commentId: 20 }, broken: [30] });
    });

    test("a first handoff with a previous is broken", () => {
      expect(assessIssue([handoff(10, { ...build, previous: 5 })], ctx)).toEqual({ kind: "no_handoff", broken: [10] });
    });
  });
});
