import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  jobCode, parseRole, parseWorkflow, readHandoffState, readSignedHandoff, runPass, signHandoff, writeHandoff,
} from "../src/index.js";
import { createClosedLabelCleanup } from "../src/index.js";
import { BUILT_IN_LABELS, jobName, stepLabel } from "../src/index.js";
import type { ChecksResult, PullRequestInfo, Permission, GitHubClient, GitHubComment, GitHubIssueEvent, HandoffState, JobStatus, PassContext } from "../src/index.js";

const T = new URL("../../../templates/", import.meta.url);
const workflow = parseWorkflow(readFileSync(new URL("workflow.yaml", T), "utf8"));
const roles = Object.fromEntries(
  readdirSync(new URL("roles/", T)).map((f) => {
    const n = f.replace(/\.md$/, "");
    return [n, parseRole(n, readFileSync(new URL(`roles/${f}`, T), "utf8"))];
  }),
);
const key = new Uint8Array(32).fill(7);
const repo = "o/r";
const issue = 37;
const BOT = "centaur-teamwork-agent[bot]";
const ORCH = "centaur-teamwork-orchestrator[bot]";
const people = { "product-owner": ["alice"], maintainer: ["maya"] };
const T0 = "2026-01-01T00:00:00Z";
const ctx: PassContext = { key, repository: repo, workflow, roles, people, orchestratorLogin: ORCH, agentLogin: BOT, checks: { maxWait: "6h", maxRounds: 3 } };

function fake(initial: GitHubComment[] = [], state: "open" | "closed" = "open", labels?: string[], perms: Record<string, string> = {}) {
  const comments = [...initial];
  // The issue carries (a test that parks it removes the label) the label of its latest handoff's step, as Centaur keeps it.
  const latest = comments.map((c) => readSignedHandoff(key, repo, issue, c.body)).filter((t) => t !== undefined).map((t) => readHandoffState(t!, workflow)).at(-1);
  labels = [...(labels ?? []), ...(latest === undefined ? [] : [`centaur:${latest.step}`])];
  const f = {
    pr: undefined as PullRequestInfo | undefined,
    state, labels: [...labels], closed: undefined as string | undefined, comments,
    nextId: 1000,
    events: [] as GitHubIssueEvent[],
    async listIssueEvents() { return f.events.map((e) => ({ ...e })); },
    branches: [] as string[],
    async getIssue() { return { state: f.state, labels: [...f.labels] }; },
    async listComments() { return comments.map((c) => ({ ...c })); },
    async postComment(_i: number, body: string) {
      const id = f.nextId++;
      comments.push({ id, url: `u${id}`, author: ORCH, isApp: true, createdAt: T0, body });
      return { id, url: `u${id}` };
    },
    async editComment(id: number, body: string) { comments.find((c) => c.id === id)!.body = body; },
    async addLabel(_i: number, l: string) { if (!f.labels.includes(l)) f.labels.push(l); },
    async removeLabel(_i: number, l: string) { f.labels = f.labels.filter((x) => x !== l); },
    async getPermission(login: string) { return (perms[login] ?? "none") as Permission; },
    async closeIssue(_i: number, r: string) { f.closed = r; f.state = "closed"; },
    async findPullRequest(branch: string) { f.branches.push(branch); return f.pr; },
    checks: "none" as ChecksResult,
    checkReads: 0,
    async getChecks() { f.checkReads++; return f.checks; },
    mergeable: "clean" as "clean" | "conflicting" | "unknown",
    mergeHead: undefined as string | undefined,
    mergeReads: 0,
    mergeFails: false,
    async getMergeable() {
      f.mergeReads++;
      if (f.mergeFails) throw new Error("boom");
      return { mergeable: f.mergeable, head: f.mergeHead ?? f.pr!.head };
    },
    async listOpenIssuesWithLabel(): Promise<number[]> { return []; },
    async listClosedIssuesSince() { return f.state === "closed" ? [{ number: issue, closedAt: T0, labels: [...f.labels] }] : []; },
    async listClosedIssuesWithLabel(l: string) { return f.state === "closed" && f.labels.includes(l) ? [issue] : []; },
  };
  return f satisfies GitHubClient & object;
}

const handoffBody = (state: HandoffState) => {
  const role = roles[workflow.steps[state.step]!.role]!;
  const text = writeHandoff({ state, workflow, role, people: people[workflow.steps[state.step]!.role as keyof typeof people] ?? [] });
  return signHandoff(key, repo, issue, text);
};
const handoff = (id: number, state: HandoffState): GitHubComment => ({ id, url: `u${id}`, author: ORCH, isApp: true, createdAt: T0, body: handoffBody(state) });
const agent = (id: number, title: string, step: string, result: string, code: string, author = BOT): GitHubComment => ({
  id, url: `u${id}`, author, isApp: true, createdAt: T0,
  body: `🤖 ${title} · ${step}\n\n${result}\n\nDone.\n\n<!-- centaur-job: ${code} -->`,
});
const human = (id: number, author: string, body: string): GitHubComment => ({ id, url: `u${id}`, author, isApp: false, createdAt: T0, body });
const code = (id: number) => jobCode(key, repo, issue, id);
/** The labels that aren't step labels. */
const builtIn = (labels: string[]) => labels.filter((l) => l === "centaur:paused" || l === "centaur:need-input");

describe("runPass", () => {
  test("build + /pr_ready: posts a signed handoff for agent_review; second pass does nothing", async () => {
    const c = fake([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/pr_ready", code(10))]);
    const r = await runPass(c, ctx, issue);
    expect(r).toEqual({ outcome: "handoff", commentId: 1000, marked: [], replied: [] });
    const body = c.comments.at(-1)!.body;
    const text = readSignedHandoff(key, repo, issue, body)!;
    expect(readHandoffState(text, workflow)).toEqual({ step: "agent_review", round: 1, result_url: "u11", result: "pr_ready", previous: 10 });
    expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "no_result" });
    expect(c.comments).toHaveLength(3);
  });

  test("maintainer_review + /pr_merged from listed person closes as completed", async () => {
    const c = fake([handoff(10, { step: "maintainer_review", round: 1 }), human(11, "maya", "/pr_merged")]);
    expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "closed", reason: "completed" });
    expect(c.closed).toBe("completed");
    expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "closed" });
  });

  test("not_planned closes as not_planned", async () => {
    const c = fake([handoff(10, { step: "requirements_review", round: 1 }), human(11, "alice", "/not_planned\nno")]);
    await runPass(c, ctx, issue);
    expect(c.closed).toBe("not_planned");
  });

  test("the 4th /changes_requested pauses with a comment", async () => {
    const c = fake([handoff(10, { step: "agent_review", round: 4 }), agent(11, "Reviewer", "agent_review", "/changes_requested", code(10))]);
    const r = await runPass(c, ctx, issue);
    expect(r.outcome).toBe("limit_reached");
    expect(builtIn(c.labels)).toEqual(["centaur:paused"]);
    expect(c.comments.at(-1)!.body).toContain("max_rounds");
    expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "paused" });
  });

  test("the 3rd /changes_requested still goes on", async () => {
    const c = fake([handoff(10, { step: "agent_review", round: 3 }), agent(11, "Reviewer", "agent_review", "/changes_requested", code(10))]);
    expect((await runPass(c, ctx, issue)).outcome).toBe("handoff");
    expect(readHandoffState(readSignedHandoff(key, repo, issue, c.comments.at(-1)!.body)!, workflow)).toMatchObject({ step: "build", round: 4 });
  });

  test("wrong job code: marked, paused, no handoff; second pass does nothing", async () => {
    const original = agent(11, "Developer", "build", "/pr_ready", "0".repeat(32));
    const originalBody = original.body;
    const c = fake([handoff(10, { step: "build", round: 1 }), original]);
    const r = await runPass(c, ctx, issue);
    expect(r).toMatchObject({ outcome: "paused", marked: [11] });
    expect(builtIn(c.labels)).toEqual(["centaur:paused"]);
    expect(c.comments).toHaveLength(2);
    expect(c.comments[1]!.body).toMatch(/^⚠️ \*\*Not accepted by Centaur:\*\* .+\n\n---\n\n/);
    expect(c.comments[1]!.body.endsWith(`\n\n---\n\n${originalBody}`)).toBe(true);
    expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "paused" });
  });

  test("unlisted person gets one reply, not two", async () => {
    const c = fake([handoff(10, { step: "requirements_review", round: 1 }), human(11, "mallory", "/requirements_approved")]);
    const r = await runPass(c, ctx, issue);
    expect(r).toMatchObject({ outcome: "nothing", replied: [11], marked: [] });
    expect(c.comments).toHaveLength(3);
    expect(c.comments[2]!.body).toMatch(/^@mallory you don't play product owner\n\n<!-- centaur-reply: 11 -->$/);
    expect(await runPass(c, ctx, issue)).toMatchObject({ replied: [] });
    expect(c.comments).toHaveLength(3);
  });

  test("a different bot's result is a person's comment: no effect, no pause", async () => {
    const c = fake([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/pr_ready", code(10), "other[bot]")]);
    expect(await runPass(c, ctx, issue)).toEqual({ outcome: "nothing", reason: "no_result", marked: [], replied: [] });
    expect(builtIn(c.labels)).toEqual([]);
    expect(c.comments).toHaveLength(2);
  });

  test("closed or paused issue: nothing, no calls beyond getIssue", async () => {
    const body = [handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/pr_ready", code(10))];
    const a = fake(body, "closed");
    expect(await runPass(a, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "closed" });
    const b = fake(body, "open", ["centaur:paused"]);
    expect(await runPass(b, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "paused" });
    expect(a.comments).toHaveLength(2);
    expect(b.comments).toHaveLength(2);
  });

  test("no handoff: nothing", async () => {
    const c = fake([human(1, "alice", "hi")]);
    expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "no_handoff" });
  });

  describe("head and last_push", () => {
    const A = "a".repeat(40);
    const B = "b".repeat(40);
    const pr = (head: string, headAuthor: string): PullRequestInfo => ({ number: 5, state: "open", head, headAuthor });
    const stateOf = (c: ReturnType<typeof fake>) => readHandoffState(readSignedHandoff(key, repo, issue, c.comments.at(-1)!.body)!, workflow)!;
    const built = () => fake([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/pr_ready", code(10))]);

    test("an agent push sets last_push and records head", async () => {
      const c = built();
      c.pr = pr(A, BOT);
      await runPass(c, ctx, issue);
      expect(c.branches).toEqual(["centaur/issue-37"]);
      expect(stateOf(c)).toMatchObject({ step: "agent_review", last_push: "build", head: A });
    });

    test("a person's push leaves last_push alone but records head", async () => {
      const c = fake([handoff(10, { step: "build", round: 1, last_push: "build", head: A }), agent(11, "Developer", "build", "/pr_ready", code(10))]);
      c.pr = pr(B, "maya");
      await runPass(c, ctx, issue);
      expect(stateOf(c)).toMatchObject({ last_push: "build", head: B });
      const d = built();
      d.pr = pr(B, "");
      await runPass(d, ctx, issue);
      expect(stateOf(d).last_push).toBeUndefined();
      expect(stateOf(d).head).toBe(B);
    });

    test("same head: last_push kept", async () => {
      const c = fake([handoff(10, { step: "build", round: 2, last_push: "agent_review", head: A }), agent(11, "Developer", "build", "/pr_ready", code(10))]);
      c.pr = pr(A, BOT);
      await runPass(c, ctx, issue);
      expect(stateOf(c)).toMatchObject({ last_push: "agent_review", head: A });
    });

    test("no pull request: no head, last_push kept", async () => {
      const c = built();
      await runPass(c, ctx, issue);
      expect(stateOf(c).head).toBeUndefined();
      expect(stateOf(c).last_push).toBeUndefined();
    });

    test("a step played by a person never sets last_push", async () => {
      const c = fake([handoff(10, { step: "maintainer_review", round: 1 }), human(11, "maya", "/changes_requested")]);
      c.pr = pr(A, BOT);
      const r = await runPass(c, ctx, issue);
      if (r.outcome === "handoff") expect(stateOf(c)).toMatchObject({ head: A });
      expect(stateOf(c).last_push).toBeUndefined();
    });

    test("the need_input restart records head", async () => {
      const c = fake([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/need_input", code(10)), human(12, "maya", "Use 2.")], "open", [], { maya: "write" });
      c.pr = pr(A, "maya");
      await runPass(c, ctx, issue);
      expect(stateOf(c)).toMatchObject({ step: "build", result: "need_input", head: A });
    });
  });

  describe("checks", () => {
    const A = "a".repeat(40);
    const B = "b".repeat(40);
    const pr = (head = B, state: PullRequestInfo["state"] = "open"): PullRequestInfo => ({ number: 5, state, head, headAuthor: BOT });
    const at = (iso: string): PassContext => ({ ...ctx, now: () => new Date(iso) });
    const buildDone = (state: Partial<HandoffState> = {}) => [
      handoff(10, { step: "build", round: 1, last_push: "build", head: A, ...state }),
      agent(11, "Developer", "build", "/pr_ready", code(10)),
    ];
    const stateOf = (body: string) => readHandoffState(readSignedHandoff(key, repo, issue, body)!, workflow)!;

    test("pending: waits, posts nothing, reports checks_pending", async () => {
      const c = fake(buildDone());
      c.pr = pr();
      c.checks = "pending";
      expect(await runPass(c, at("2026-01-01T05:59:00Z"), issue)).toMatchObject({ outcome: "checks_pending" });
      expect(await runPass(c, at("2026-01-01T06:00:00Z"), issue)).toMatchObject({ outcome: "checks_pending" });
      expect(c.comments).toHaveLength(2);
      expect(builtIn(c.labels)).toEqual([]);
    });

    test("pending past max_wait: pauses once with one comment", async () => {
      const c = fake(buildDone());
      c.pr = pr();
      c.checks = "pending";
      expect(await runPass(c, at("2026-01-01T06:00:01Z"), issue)).toMatchObject({ outcome: "checks_timeout" });
      expect(builtIn(c.labels)).toEqual(["centaur:paused"]);
      expect(c.comments).toHaveLength(3);
      expect(c.comments[2]!.body).toContain("didn't finish");
      expect(c.comments[2]!.body).toContain("<!-- centaur-checks-stop: 11 -->");
      c.labels = c.labels.filter((l) => l !== "centaur:paused"); // a person removed the label without a new result: no second comment
      expect(await runPass(c, at("2026-01-02T00:00:00Z"), issue)).toMatchObject({ outcome: "checks_timeout" });
      expect(c.comments).toHaveLength(3);
    });

    test("none within the 5-minute grace period waits like pending", async () => {
      const c = fake(buildDone());
      c.pr = pr();
      c.checks = "none";
      expect(await runPass(c, at("2026-01-01T00:05:00Z"), issue)).toMatchObject({ outcome: "checks_pending" });
      expect(c.comments).toHaveLength(2);
    });

    test("passed or none after the grace period: the next handoff is posted as before", async () => {
      for (const result of ["passed", "none"] as const) {
        const c = fake(buildDone());
        c.pr = pr();
        c.checks = result;
        expect(await runPass(c, at("2026-01-01T00:05:01Z"), issue)).toMatchObject({ outcome: "handoff" });
        expect(stateOf(c.comments.at(-1)!.body)).toMatchObject({ step: "agent_review", head: B });
        expect(stateOf(c.comments.at(-1)!.body).send_backs).toBeUndefined();
      }
    });

    test("failed: sends the work back to last_push with checks_failed and send_backs 1", async () => {
      const c = fake(buildDone());
      c.pr = pr(B);
      c.checks = "failed";
      const r = await runPass(c, ctx, issue);
      expect(r).toMatchObject({ outcome: "checks_failed", commentId: 1000 });
      const body = c.comments.at(-1)!.body;
      expect(stateOf(body)).toEqual({
        step: "build", round: 1, result_url: "u11", result: "checks_failed", last_push: "build", head: B, previous: 10, send_backs: 1,
      });
      expect(body).toContain("Result: [`checks_failed`](u11)\nChecks failed on #5 at commit bbbbbbb.");
      // the second start of `build`, while the state's loop round stays 1
      expect(body).toContain("**Now: `build`** · Round: 2");
      expect(c.checks).toBe("failed");
    });

    test("failed in a later step: goes back to the step that last pushed, in the current round", async () => {
      const c = fake([
        handoff(10, { step: "agent_review", round: 2, last_push: "build", head: A }),
        agent(11, "Reviewer", "agent_review", "/review_passed", code(10)),
      ]);
      c.pr = pr(A);
      c.checks = "failed";
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "checks_failed" });
      expect(stateOf(c.comments.at(-1)!.body)).toMatchObject({ step: "build", round: 2, last_push: "build", send_backs: 1 });
    });

    test("failures in a row count up; the 4th with max_rounds 3 pauses once", async () => {
      const c = fake(buildDone({ result: "checks_failed", result_url: "u1", send_backs: 2 }));
      c.pr = pr(B);
      c.checks = "failed";
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "checks_failed" });
      expect(stateOf(c.comments.at(-1)!.body).send_backs).toBe(3);

      const d = fake(buildDone({ result: "checks_failed", result_url: "u1", send_backs: 3 }));
      d.pr = pr(B);
      d.checks = "failed";
      expect(await runPass(d, ctx, issue)).toMatchObject({ outcome: "checks_limit" });
      expect(builtIn(d.labels)).toEqual(["centaur:paused"]);
      expect(d.comments).toHaveLength(3);
      const body = d.comments[2]!.body;
      expect(body).toContain(
        "still fail after the work was sent back 3 times in a row (failed checks or merge conflicts). The issue is paused; a person decides what happens next.",
      );
      expect(body).not.toContain("failed 3 times in a row");
      expect(body).toContain("<!-- centaur-checks-limit: 11 -->");
      expect(body).not.toContain("centaur-checks-stop");
      // AC-1: a person's resume sends the work back once, with the count started again
      d.labels = d.labels.filter((l) => l !== "centaur:paused");
      expect(await runPass(d, ctx, issue)).toMatchObject({ outcome: "checks_failed" });
      expect(d.comments).toHaveLength(4);
      expect(stateOf(d.comments[3]!.body)).toMatchObject({ step: "build", result: "checks_failed", send_backs: 1, previous: 10 });
    });

    const limitNote = (id: number, line: string): GitHubComment => ({ id, url: `u${id}`, author: ORCH, isApp: true, createdAt: T0, body: `🧭 Centaur · paused\n\nnote\n\n${line}` });

    test("a limit line of an older result doesn't reset; each limit pause is reset by its own resume (AC-2, AC-3)", async () => {
      const c = fake([...buildDone({ result: "checks_failed", result_url: "u1", send_backs: 3 }), limitNote(7, "<!-- centaur-checks-limit: 7 -->")]);
      c.pr = pr(B);
      c.checks = "failed";
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "checks_limit" });
      expect(c.comments).toHaveLength(4);
      expect(c.comments[3]!.body).toContain("<!-- centaur-checks-limit: 11 -->");
      c.labels = c.labels.filter((l) => l !== "centaur:paused");
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "checks_failed" });
      expect(stateOf(c.comments.at(-1)!.body).send_backs).toBe(1);
    });

    test("a resume after checks_limit with passing checks sends nothing back (AC-6)", async () => {
      const c = fake([...buildDone({ result: "checks_failed", result_url: "u1", send_backs: 3 }), limitNote(12, "<!-- centaur-checks-limit: 11 -->")]);
      c.pr = pr(B);
      c.checks = "passed";
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "handoff" });
      expect(stateOf(c.comments.at(-1)!.body)).toMatchObject({ step: "agent_review" });
      expect(stateOf(c.comments.at(-1)!.body).send_backs).toBeUndefined();
    });

    test("a resume after a checks timeout is no reset: the count goes up by one (AC-4)", async () => {
      const c = fake(buildDone({ result: "checks_failed", result_url: "u1", send_backs: 2 }));
      c.pr = pr(B);
      c.checks = "pending";
      expect(await runPass(c, at("2026-01-01T06:00:01Z"), issue)).toMatchObject({ outcome: "checks_timeout" });
      c.labels = c.labels.filter((l) => l !== "centaur:paused");
      c.checks = "failed";
      expect(await runPass(c, at("2026-01-01T06:00:02Z"), issue)).toMatchObject({ outcome: "checks_failed" });
      expect(stateOf(c.comments.at(-1)!.body).send_backs).toBe(3);
    });

    test("a resume after checks_limit with a conflict, or after merge_limit with failed checks, sends back once (shared reset)", async () => {
      const c = fake([...buildDone({ result: "checks_failed", result_url: "u1", send_backs: 3 }), limitNote(12, "<!-- centaur-checks-limit: 11 -->")]);
      c.pr = pr(B);
      c.mergeable = "conflicting";
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "merge_conflict" });
      expect(stateOf(c.comments.at(-1)!.body).send_backs).toBe(1);

      const d = fake([...buildDone({ result: "merge_conflict", result_url: "u1", send_backs: 3 }), limitNote(12, "<!-- centaur-merge-limit: 11 -->")]);
      d.pr = pr(B);
      d.checks = "failed";
      expect(await runPass(d, ctx, issue)).toMatchObject({ outcome: "checks_failed" });
      expect(stateOf(d.comments.at(-1)!.body).send_backs).toBe(1);
    });

    test("any other handoff leaves send_backs out", async () => {
      const c = fake(buildDone({ result: "checks_failed", result_url: "u1", send_backs: 2 }));
      c.pr = pr(B);
      c.checks = "passed";
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "handoff" });
      expect(stateOf(c.comments.at(-1)!.body).send_backs).toBeUndefined();
    });

    test("failed without last_push: pauses once with a comment", async () => {
      const c = fake([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/pr_ready", code(10))]);
      c.pr = { ...pr(A), headAuthor: "maya" }; // not pushed by the agent
      c.checks = "failed";
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "paused" });
      expect(builtIn(c.labels)).toEqual(["centaur:paused"]);
      expect(c.comments).toHaveLength(3);
      expect(c.comments[2]!.body).toContain("no agent step has pushed");
      c.labels = c.labels.filter((l) => l !== "centaur:paused");
      await runPass(c, ctx, issue);
      expect(c.comments).toHaveLength(3);
    });

    test("an agent push in this very step counts as last_push", async () => {
      const c = fake([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/pr_ready", code(10))]);
      c.pr = pr(B);
      c.checks = "failed";
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "checks_failed" });
      expect(stateOf(c.comments.at(-1)!.body)).toMatchObject({ step: "build", last_push: "build" });
    });

    test("checks apply before closing, too", async () => {
      const wf = parseWorkflow(readFileSync(new URL("workflow.yaml", T), "utf8").replace(/next: agent_review/, "next: closed_completed"));
      const c = fake(buildDone());
      c.pr = pr();
      c.checks = "pending";
      expect(await runPass(c, { ...at("2026-01-01T01:00:00Z"), workflow: wf }, issue)).toMatchObject({ outcome: "checks_pending" });
      expect(c.closed).toBeUndefined();
      c.checks = "passed";
      expect(await runPass(c, { ...at("2026-01-01T01:00:00Z"), workflow: wf }, issue)).toMatchObject({ outcome: "closed" });
    });

    test("the pass that closes the issue stops its jobs", async () => {
      const wf = parseWorkflow(readFileSync(new URL("workflow.yaml", T), "utf8").replace(/next: agent_review/, "next: closed_completed"));
      const stops: unknown[] = [];
      const jobs = { ensureJob: async () => "exists" as const, jobStatus: async () => ({ state: "running" as const }), renewToken: async () => "fresh" as const, stopJobs: async (_i: number, except?: unknown) => { stops.push(except); return [] as string[]; } };
      const c = fake(buildDone());
      c.pr = pr();
      c.checks = "passed";
      expect(await runPass(c, { ...at("2026-01-01T01:00:00Z"), workflow: wf, jobs }, issue)).toMatchObject({ outcome: "closed" });
      expect(c.closed).toBeDefined();
      expect(stops).toEqual([undefined, undefined]); // the early stop, then the close
    });

    test("closed or merged PR, no PR, person step: checks aren't read", async () => {
      for (const state of ["closed", "merged"] as const) {
        const c = fake(buildDone());
        c.pr = pr(B, state);
        c.checks = "failed";
        expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "handoff" });
        expect(c.checkReads).toBe(0);
      }
      const none = fake(buildDone());
      none.checks = "failed";
      expect(await runPass(none, ctx, issue)).toMatchObject({ outcome: "handoff" });
      expect(none.checkReads).toBe(0);

      const person = fake([handoff(10, { step: "maintainer_review", round: 1, last_push: "build", head: A }), human(11, "maya", "/pr_merged")]);
      person.pr = pr(B);
      person.checks = "failed";
      expect(await runPass(person, ctx, issue)).toMatchObject({ outcome: "closed" });
      expect(person.checkReads).toBe(0);
    });
  });

  describe("merge state", () => {
    const A = "a".repeat(40);
    const B = "b".repeat(40);
    const pr = (head = B, state: PullRequestInfo["state"] = "open", headAuthor = BOT): PullRequestInfo => ({ number: 5, state, head, headAuthor });
    const at = (iso: string): PassContext => ({ ...ctx, now: () => new Date(iso) });
    const buildDone = (state: Partial<HandoffState> = {}) => [
      handoff(10, { step: "build", round: 1, last_push: "build", head: A, ...state }),
      agent(11, "Developer", "build", "/pr_ready", code(10)),
    ];
    const stateOf = (body: string) => readHandoffState(readSignedHandoff(key, repo, issue, body)!, workflow)!;
    const conflicting = (comments: GitHubComment[]) => {
      const c = fake(comments);
      c.pr = pr(B);
      c.mergeable = "conflicting";
      return c;
    };

    test("a conflict sends the work back to last_push with merge_conflict (AC-1, AC-2)", async () => {
      const c = conflicting(buildDone());
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "merge_conflict", commentId: 1000 });
      const body = c.comments.at(-1)!.body;
      expect(stateOf(body)).toEqual({
        step: "build", round: 1, result_url: "u11", result: "merge_conflict", last_push: "build", head: B, previous: 10, send_backs: 1,
      });
      expect(body).toContain("Result: [`merge_conflict`](u11)\nMerge conflict on #5 at commit bbbbbbb");
      expect(body).toContain("**Now: `build`** · Round: 2");
      expect(c.checkReads).toBe(0); // assumption 3: the conflict comes before the checks
    });

    test("from a later agent step it goes back to the step that last pushed, and starts its job", async () => {
      const c = conflicting([
        handoff(10, { step: "agent_review", round: 2, last_push: "build", head: A }),
        agent(11, "Reviewer", "agent_review", "/review_passed", code(10)),
      ]);
      c.checks = "failed";
      c.pr = pr(A);
      const ensured: unknown[] = [];
      const j = { ensureJob: async (i: unknown) => { ensured.push(i); return "started" as const; }, jobStatus: async () => ({ state: "running" as const }), renewToken: async () => "fresh" as const, stopJobs: async () => [] as string[] };
      expect(await runPass(c, { ...ctx, jobs: j }, issue)).toMatchObject({ outcome: "merge_conflict" });
      expect(stateOf(c.comments.at(-1)!.body)).toMatchObject({ step: "build", round: 2, last_push: "build", send_backs: 1 });
      expect(ensured).toHaveLength(1);
      expect(ensured[0]).toMatchObject({ step: "build", handoffId: 1000 });
    });

    test("unknown waits and posts nothing; the conflict is acted on once reported (AC-3)", async () => {
      const c = conflicting(buildDone());
      c.mergeable = "unknown";
      expect(await runPass(c, at("2026-01-01T06:00:00Z"), issue)).toMatchObject({ outcome: "merge_pending" });
      expect(c.comments).toHaveLength(2);
      expect(c.checkReads).toBe(0);
      c.mergeable = "conflicting";
      expect(await runPass(c, at("2026-01-01T06:00:00Z"), issue)).toMatchObject({ outcome: "merge_conflict" });
    });

    test("an answer for another head waits (AC-3)", async () => {
      const c = conflicting(buildDone());
      c.mergeHead = A;
      expect(await runPass(c, at("2026-01-01T01:00:00Z"), issue)).toMatchObject({ outcome: "merge_pending" });
      expect(c.comments).toHaveLength(2);
    });

    test("unknown past max_wait pauses once", async () => {
      const c = conflicting(buildDone());
      c.mergeable = "unknown";
      expect(await runPass(c, at("2026-01-01T06:00:01Z"), issue)).toMatchObject({ outcome: "merge_timeout" });
      expect(builtIn(c.labels)).toEqual(["centaur:paused"]);
      expect(c.comments).toHaveLength(3);
      expect(c.comments[2]!.body).toContain("<!-- centaur-merge-stop: 11 -->");
      c.labels = c.labels.filter((l) => l !== "centaur:paused");
      expect(await runPass(c, at("2026-01-02T00:00:00Z"), issue)).toMatchObject({ outcome: "merge_timeout" });
      expect(c.comments).toHaveLength(3);
    });

    test("clean: never sent back; the checks run and the work moves on, without send_backs (AC-3, AC-7)", async () => {
      const c = fake(buildDone({ result: "merge_conflict", result_url: "u1", send_backs: 2 }));
      c.pr = pr(B);
      c.checks = "passed";
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "handoff" });
      expect(c.mergeReads).toBe(1);
      expect(stateOf(c.comments.at(-1)!.body)).toMatchObject({ step: "agent_review" });
      expect(stateOf(c.comments.at(-1)!.body).send_backs).toBeUndefined();
    });

    test("a running job is not asked about; a need_input result neither (AC-4)", async () => {
      const running = conflicting([handoff(10, { step: "build", round: 1, last_push: "build", head: A })]);
      const j = { ensureJob: async () => "exists" as const, jobStatus: async () => ({ state: "running" as const }), renewToken: async () => "fresh" as const, stopJobs: async () => [] as string[] };
      expect(await runPass(running, { ...ctx, jobs: j }, issue)).toMatchObject({ outcome: "nothing", reason: "no_result" });
      expect(running.mergeReads).toBe(0);
      const asking = conflicting([handoff(10, { step: "build", round: 1, last_push: "build", head: A }), agent(11, "Developer", "build", "/need_input", code(10))]);
      expect(await runPass(asking, ctx, issue)).toMatchObject({ outcome: "need_input_asked" });
      expect(asking.mergeReads).toBe(0);
    });

    test("the limit is shared with failed checks and pauses once (AC-5)", async () => {
      const c = conflicting(buildDone({ result: "checks_failed", result_url: "u1", send_backs: 2 }));
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "merge_conflict" });
      expect(stateOf(c.comments.at(-1)!.body).send_backs).toBe(3);

      const d = conflicting(buildDone({ result: "merge_conflict", result_url: "u1", send_backs: 3 }));
      expect(await runPass(d, ctx, issue)).toMatchObject({ outcome: "merge_limit" });
      expect(builtIn(d.labels)).toEqual(["centaur:paused"]);
      expect(d.comments).toHaveLength(3);
      expect(d.comments[2]!.body).toContain("<!-- centaur-merge-limit: 11 -->");
      expect(d.comments[2]!.body).toContain("still doesn't merge cleanly");
      expect(await runPass(d, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "paused" });

      const e = fake(buildDone({ result: "merge_conflict", result_url: "u1", send_backs: 3 }));
      e.pr = pr(B);
      e.checks = "failed";
      expect(await runPass(e, ctx, issue)).toMatchObject({ outcome: "checks_limit" });
    });

    test("without last_push: pauses once, no handoff (AC-6)", async () => {
      const c = conflicting([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/pr_ready", code(10))]);
      c.pr = pr(A, "open", "maya");
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "paused" });
      expect(builtIn(c.labels)).toEqual(["centaur:paused"]);
      expect(c.comments).toHaveLength(3);
      expect(c.comments[2]!.body).toContain("no agent step has pushed");
      c.labels = c.labels.filter((l) => l !== "centaur:paused");
      await runPass(c, ctx, issue);
      expect(c.comments).toHaveLength(3);
    });

    test("a push that still conflicts counts up; a person's resume after merge_limit starts again at 1 (AC-7)", async () => {
      const c = conflicting(buildDone({ result: "merge_conflict", result_url: "u1", send_backs: 1 }));
      await runPass(c, ctx, issue);
      expect(stateOf(c.comments.at(-1)!.body).send_backs).toBe(2);

      const d = conflicting(buildDone({ result: "merge_conflict", result_url: "u1", send_backs: 3 }));
      expect(await runPass(d, ctx, issue)).toMatchObject({ outcome: "merge_limit" });
      d.labels = d.labels.filter((l) => l !== "centaur:paused");
      expect(await runPass(d, ctx, issue)).toMatchObject({ outcome: "merge_conflict" });
      expect(stateOf(d.comments.at(-1)!.body)).toMatchObject({ step: "build", send_backs: 1 });
    });

    test("removing the pause after merge_timeout keeps the count (TQ2a)", async () => {
      const c = conflicting(buildDone({ result: "merge_conflict", result_url: "u1", send_backs: 3 }));
      c.mergeable = "unknown";
      expect(await runPass(c, at("2026-01-01T06:00:01Z"), issue)).toMatchObject({ outcome: "merge_timeout" });
      c.labels = c.labels.filter((l) => l !== "centaur:paused");
      c.mergeable = "conflicting";
      expect(await runPass(c, at("2026-01-01T06:00:02Z"), issue)).toMatchObject({ outcome: "merge_limit" });
    });

    test("person steps, closed and merged PRs, and no PR are not read (AC-8)", async () => {
      const person = conflicting([handoff(10, { step: "maintainer_review", round: 1, last_push: "build", head: A }), human(11, "maya", "/changes_requested")]);
      expect(await runPass(person, ctx, issue)).toMatchObject({ outcome: "handoff" });
      expect(person.mergeReads).toBe(0);
      for (const state of ["closed", "merged"] as const) {
        const c = conflicting(buildDone());
        c.pr = pr(B, state);
        expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "handoff" });
        expect(c.mergeReads).toBe(0);
      }
      const none = conflicting(buildDone());
      none.pr = undefined;
      none.mergeFails = true;
      expect(await runPass(none, ctx, issue)).toMatchObject({ outcome: "handoff" });
      const paused = conflicting(buildDone());
      paused.labels.push("centaur:paused");
      expect(await runPass(paused, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "paused" });
      expect(paused.mergeReads).toBe(0);
    });

    test("the same conflict is not sent back twice (AC-9)", async () => {
      const c = conflicting(buildDone());
      await runPass(c, ctx, issue);
      const reads = c.mergeReads;
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "no_result" });
      expect(c.comments).toHaveLength(3);
      expect(c.mergeReads).toBe(reads);
    });

    test("a failing mergeability call posts and pauses nothing; the next pass retries (AC-10)", async () => {
      const c = conflicting(buildDone());
      c.mergeFails = true;
      await expect(runPass(c, ctx, issue)).rejects.toThrow("boom");
      expect(c.comments).toHaveLength(2);
      expect(builtIn(c.labels)).toEqual([]);
      c.mergeFails = false;
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "merge_conflict" });
    });

    test("a restarted merge_conflict step repeats the conflict line", async () => {
      const state: HandoffState = { step: "build", round: 1, result_url: "u9", result: "merge_conflict", last_push: "build", head: B, send_backs: 1 };
      const c = fake([handoff(10, state), { id: 12, url: "u12", author: ORCH, isApp: true, createdAt: T0, body: "🧭 Centaur · paused\n\nnote\n\n<!-- centaur-job-ended: 10 -->" }]);
      c.pr = pr(B);
      const j = { ensureJob: async () => "started" as const, jobStatus: async () => ({ state: "missing" as const }), renewToken: async () => "fresh" as const, stopJobs: async () => [] as string[] };
      expect(await runPass(c, { ...ctx, jobs: j }, issue)).toMatchObject({ outcome: "handoff" });
      const body = c.comments.at(-1)!.body;
      expect(body).toContain("Merge conflict on #5 at commit bbbbbbb");
      expect(body).toContain("The job ended without a result");
      expect(stateOf(body)).toMatchObject({ result: "merge_conflict", send_backs: 1 });
    });
  });

  describe("chain", () => {
    test("three handoffs in a row form a chain", async () => {
      const c = fake([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/pr_ready", code(10))]);
      await runPass(c, ctx, issue);
      c.comments.push(agent(1001, "Reviewer", "agent_review", "/review_passed", code(1000)));
      await runPass(c, ctx, issue);
      const states = c.comments
        .map((x) => readSignedHandoff(key, repo, issue, x.body))
        .filter((t): t is string => t !== undefined)
        .map((t) => readHandoffState(t, workflow)!);
      expect(states.map((x) => x.previous)).toEqual([undefined, 10, 1000]);
    });

    test("a broken chain pauses once with one comment; the next pass does nothing", async () => {
      const c = fake([handoff(10, { step: "build", round: 1 }), handoff(11, { step: "build", round: 1, previous: 99 })]);
      expect(await runPass(c, ctx, issue)).toEqual({ outcome: "paused", marked: [], replied: [] });
      expect(builtIn(c.labels)).toEqual(["centaur:paused"]);
      expect(c.comments).toHaveLength(3);
      expect(c.comments.at(-1)!.body).toContain("out of order");
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "paused" });
      expect(c.comments).toHaveLength(3);
      // Even if the label is removed, the explanation is not posted twice.
      c.labels = c.labels.filter((l) => l !== "centaur:paused");
      await runPass(c, ctx, issue);
      expect(c.comments).toHaveLength(3);
    });
  });

  describe("need_input", () => {
    const base = () => [handoff(10, { step: "build", round: 2, last_push: "build" }), agent(11, "Developer", "build", "/need_input", code(10))];
    const perms = { maya: "write", ann: "read", boss: "admin", mo: "maintain" };

    test("asking adds the label and posts nothing; waiting does nothing more", async () => {
      const c = fake(base(), "open", [], perms);
      expect(await runPass(c, ctx, issue)).toEqual({ outcome: "need_input_asked", marked: [], replied: [] });
      expect(builtIn(c.labels)).toEqual(["centaur:need-input"]);
      expect(await runPass(c, ctx, issue)).toEqual({ outcome: "need_input_waiting", marked: [], replied: [] });
      expect(builtIn(c.labels)).toEqual(["centaur:need-input"]);
      expect(c.comments).toHaveLength(2);
    });

    test("answer from a writer: same step and round, Answer line, label removed; then nothing", async () => {
      const c = fake([...base(), human(12, "maya", "Use option 2.")], "open", ["centaur:need-input"], perms);
      expect(await runPass(c, ctx, issue)).toEqual({ outcome: "need_input_answered", commentId: 1000, marked: [], replied: [] });
      expect(builtIn(c.labels)).toEqual([]);
      const text = readSignedHandoff(key, repo, issue, c.comments.at(-1)!.body)!;
      expect(text).toContain("Result: [`need_input`](u11)\nAnswer: u12\n");
      expect(readHandoffState(text, workflow)).toEqual({
        step: "build", round: 2, result: "need_input", result_url: "u11", answer_url: "u12", last_push: "build", previous: 10,
      });
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "no_result" });
      expect(c.comments).toHaveLength(4);
    });

    test("maintain and admin count; the first qualifying comment wins", async () => {
      for (const who of ["mo", "boss"]) {
        const c = fake([...base(), human(12, who, "ok"), human(13, "maya", "later")], "open", [], perms);
        await runPass(c, ctx, issue);
        const state = readHandoffState(readSignedHandoff(key, repo, issue, c.comments.at(-1)!.body)!, workflow)!;
        expect(state.answer_url).toBe("u12");
      }
    });

    test("read-only people, bots, result comments and strangers don't answer", async () => {
      const comments = [
        ...base(),
        human(12, "ann", "my answer"),
        human(13, "stranger", "hi"),
        { ...human(14, "other[bot]", "bot answer"), isApp: true },
        human(15, "maya", "/pr_ready"),
        { id: 16, url: "u16", author: "", isApp: false, createdAt: T0, body: "ghost" },
      ];
      const c = fake(comments, "open", ["centaur:need-input"], { ...perms, "other[bot]": "write" });
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "need_input_waiting" });
      expect(c.comments).toHaveLength(8); // the reply to the person's /pr_ready
      expect(builtIn(c.labels)).toEqual(["centaur:need-input"]);
    });

    test("a comment before the result doesn't answer", async () => {
      const c = fake([base()[0]!, human(9, "maya", "early"), base()[1]!], "open", [], perms);
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "need_input_asked" });
    });

    test("leftover label without a need_input result is removed", async () => {
      const a = fake([handoff(10, { step: "build", round: 1 })], "open", ["centaur:need-input"], perms);
      expect(await runPass(a, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "no_result" });
      expect(builtIn(a.labels)).toEqual([]);
      const b = fake([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/pr_ready", code(10))], "open", ["centaur:need-input"]);
      expect(await runPass(b, ctx, issue)).toMatchObject({ outcome: "handoff" });
      expect(builtIn(b.labels)).toEqual([]);
    });
  });
});

describe("runPass starting jobs", () => {
  function jobs(answer: "started" | "exists" = "started") {
    const calls: { step: string; round: number; handoffId: number; role: string; pullRequest?: number | undefined }[] = [];
    return {
      calls,
      ensureJob: async (i: { step: string; round: number; handoffId: number; role: { name: string }; pullRequest?: number | undefined }) => {
        calls.push({ step: i.step, round: i.round, handoffId: i.handoffId, role: i.role.name, pullRequest: i.pullRequest });
        return answer;
      },
      jobStatus: async () => ({ state: "missing" as const }),
      stopJobs: async () => [] as string[],
      renewToken: async () => { throw new Error("renewToken must not be called here"); },
    };
  }
  const withJobs = (j: ReturnType<typeof jobs>): PassContext => ({ ...ctx, jobs: j });
  const pr = (state: "open" | "closed" = "open"): PullRequestInfo => ({ number: 4, state, head: "a".repeat(40), headAuthor: "someone" });

  test("a fresh handoff to an agent step starts its job, with the new handoff's ID", async () => {
    const j = jobs();
    const c = fake([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/pr_ready", code(10))]);
    const r = await runPass(c, withJobs(j), issue);
    expect(r).toMatchObject({ outcome: "handoff", commentId: 1000, job: "started" });
    expect(j.calls).toEqual([{ step: "agent_review", round: 1, handoffId: 1000, role: workflow.steps["agent_review"]!.role, pullRequest: undefined }]);
  });

  test("an earlier handoff with no result and no job starts the job; the job is found on the next pass", async () => {
    const j = jobs();
    const c = fake([handoff(10, { step: "build", round: 2 })]);
    c.pr = pr();
    expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "nothing", reason: "no_result", job: "started" });
    expect(j.calls).toEqual([{ step: "build", round: 2, handoffId: 10, role: workflow.steps["build"]!.role, pullRequest: 4 }]);
    const again = jobs("exists");
    expect(await runPass(c, withJobs(again), issue)).toMatchObject({ outcome: "nothing", job: "exists" });
    expect(c.comments).toHaveLength(1);
  });

  test("without jobs there is no job field and no extra calls", async () => {
    const c = fake([handoff(10, { step: "build", round: 1 })]);
    const r = await runPass(c, ctx, issue);
    expect(r).toEqual({ outcome: "nothing", reason: "no_result", marked: [], replied: [] });
    expect(c.branches).toEqual([]);
  });

  test("a person's step starts nothing", async () => {
    const j = jobs();
    const c = fake([handoff(10, { step: "maintainer_review", round: 1 })]);
    const r = await runPass(c, withJobs(j), issue);
    expect(r).toMatchObject({ outcome: "nothing", reason: "no_result" });
    expect(r).not.toHaveProperty("job");
    expect(j.calls).toEqual([]);
  });

  test("closed and paused issues start nothing", async () => {
    for (const [state, labels] of [["closed", []], ["open", ["centaur:paused"]]] as const) {
      const j = jobs();
      await runPass(fake([handoff(10, { step: "build", round: 1 })], state, [...labels]), withJobs(j), issue);
      expect(j.calls).toEqual([]);
    }
  });

  test("an issue paused by this pass starts nothing", async () => {
    const j = jobs();
    const c = fake([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/pr_ready", "0".repeat(32))]);
    expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "paused" });
    expect(j.calls).toEqual([]);
  });

  test("waiting for checks starts nothing", async () => {
    const j = jobs();
    const c = fake([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/pr_ready", code(10))]);
    c.pr = pr();
    c.checks = "pending";
    const soon: PassContext = { ...withJobs(j), now: () => new Date("2026-01-01T00:10:00Z") };
    expect(await runPass(c, soon, issue)).toMatchObject({ outcome: "checks_pending" });
    expect(j.calls).toEqual([]);
  });

  test("a loop over max_rounds starts nothing", async () => {
    const j = jobs();
    const c = fake([handoff(10, { step: "agent_review", round: 4 }), agent(11, "Reviewer", "agent_review", "/changes_requested", code(10))]);
    expect((await runPass(c, withJobs(j), issue)).outcome).toBe("limit_reached");
    expect(j.calls).toEqual([]);
  });

  test("need_input: asking and waiting start nothing; the answer starts the restarted step", async () => {
    const j = jobs();
    const base = [handoff(10, { step: "build", round: 2, last_push: "build" }), agent(11, "Developer", "build", "/need_input", code(10))];
    const c = fake(base, "open", [], { maya: "write" });
    expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "need_input_asked" });
    expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "need_input_waiting" });
    expect(j.calls).toEqual([]);
    c.comments.push(human(12, "maya", "Use 2."));
    expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "need_input_answered", job: "started" });
    expect(j.calls).toEqual([{ step: "build", round: 2, handoffId: 1000, role: workflow.steps["build"]!.role, pullRequest: undefined }]);
  });

  test("failed checks send the work back and start that step's job", async () => {
    const j = jobs();
    const c = fake([handoff(10, { step: "build", round: 1, last_push: "build" }), agent(11, "Developer", "build", "/pr_ready", code(10))]);
    c.pr = { ...pr(), headAuthor: BOT };
    c.checks = "failed";
    expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "checks_failed", job: "started" });
    expect(j.calls.map((x) => [x.step, x.handoffId])).toEqual([["build", 1000]]);
  });

  test("a failing starter makes the pass fail, and the next pass tries again", async () => {
    let n = 0;
    const bad = { ...jobs(), ensureJob: async () => { if (n++ === 0) throw new Error("kube down"); return "started" as const; } };
    const c = fake([handoff(10, { step: "build", round: 1 })]);
    await expect(runPass(c, { ...ctx, jobs: bad }, issue)).rejects.toThrow("kube down");
    expect(await runPass(c, { ...ctx, jobs: bad }, issue)).toMatchObject({ job: "started" });
  });
});

describe("runPass ending and stopping jobs", () => {
  type Ref = { issue: number; step: string; round: number; handoffId: number };
  function jobs(status: JobStatus = { state: "running" }) {
    const f = {
      status,
      ensured: [] as number[],
      stops: [] as (Ref | undefined)[],
      statusFor: [] as Ref[],
      ensureJob: async (i: { handoffId: number }) => { f.ensured.push(i.handoffId); return "exists" as const; },
      jobStatus: async (r: Ref) => { f.statusFor.push(r); return f.status; },
      stopJobs: async (_i: number, except?: Ref) => { f.stops.push(except); return [] as string[]; },
      renewed: [] as Ref[],
      renewToken: async (i: Ref) => { f.renewed.push(i); return "renewed" as const; },
    };
    return f;
  }
  const withJobs = (j: ReturnType<typeof jobs>, now = "2026-01-01T00:10:00Z"): PassContext => ({ ...ctx, jobs: j, now: () => new Date(now) });
  const endedNote = (id: number, handoffId: number): GitHubComment => ({
    id, url: `u${id}`, author: ORCH, isApp: true, createdAt: T0, body: `🧭 Centaur · paused\n\nnote\n\n<!-- centaur-job-ended: ${handoffId} -->`,
  });
  const start = handoff(10, { step: "build", round: 2 });

  test("a failed job pauses the issue, posts a note with the reason, and stops the job", async () => {
    const j = jobs({ state: "failed", reason: "the run time was used up (`DeadlineExceeded`)" });
    const c = fake([start]);
    const r = await runPass(c, withJobs(j), issue);
    expect(r).toMatchObject({ outcome: "job_ended", commentId: 10 });
    expect(builtIn(c.labels)).toEqual(["centaur:paused"]);
    const note = c.comments[1]!.body;
    expect(note).toContain("`build`");
    expect(note).toContain("the run time was used up");
    expect(note).toContain("Removing `centaur:paused` starts the step again with fresh limits");
    expect(note.trim().endsWith("<!-- centaur-job-ended: 10 -->")).toBe(true);
    expect(j.stops).toEqual([undefined]);
    expect(j.ensured).toEqual([]);
    expect(j.statusFor).toEqual([{ issue, step: "build", round: 2, handoffId: 10 }]);
  });

  test("a job that completed without a result: nothing within 2 minutes, a pause after", async () => {
    const j = jobs({ state: "complete", finishedAt: new Date("2026-01-01T00:09:00Z") });
    const c = fake([start]);
    expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "nothing", reason: "no_result" });
    expect(builtIn(c.labels)).toEqual([]);
    expect(c.comments).toHaveLength(1);
    expect(j.stops).toEqual([{ issue, step: "build", round: 2, handoffId: 10 }]);
    expect(await runPass(c, withJobs(j, "2026-01-01T00:11:00Z"), issue)).toMatchObject({ outcome: "job_ended" });
    expect(builtIn(c.labels)).toEqual(["centaur:paused"]);
    expect(c.comments[1]!.body).toContain("finished without posting a result");
    expect(j.stops).toEqual([{ issue, step: "build", round: 2, handoffId: 10 }, undefined]);
  });

  test("a running or missing job is not ended", async () => {
    for (const status of [{ state: "running" }, { state: "missing" }] as JobStatus[]) {
      const j = jobs(status);
      const c = fake([start]);
      expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "nothing", reason: "no_result", job: "exists" });
      expect(builtIn(c.labels)).toEqual([]);
    }
  });

  test("the token is renewed only while an agent job is running", async () => {
    for (const status of [{ state: "running" }, { state: "missing" }, { state: "complete", finishedAt: new Date("2026-01-01T00:09:00Z") }, { state: "failed", reason: "x" }] as JobStatus[]) {
      const j = jobs(status);
      await runPass(fake([start]), withJobs(j), issue);
      expect(j.renewed).toEqual(status.state === "running" ? [{ issue, step: "build", round: 2, handoffId: 10, repository: "o/r", role: expect.anything() }] : []);
    }
    const person = jobs();
    await runPass(fake([handoff(10, { step: "maintainer_review", round: 1 })]), withJobs(person), issue);
    expect(person.renewed).toEqual([]);
  });

  test("a result that arrived is accepted even if the job failed", async () => {
    const j = jobs({ state: "failed", reason: "x" });
    const c = fake([start, agent(11, "Developer", "build", "/pr_ready", code(10))]);
    expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "handoff" });
    expect(j.statusFor).toEqual([]);
  });

  test("a person's step has no job to end", async () => {
    const j = jobs({ state: "failed", reason: "x" });
    const c = fake([handoff(10, { step: "maintainer_review", round: 1 })]);
    expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "nothing", reason: "no_result" });
    expect(j.statusFor).toEqual([]);
  });

  test("a note by someone else doesn't count; after a note and an unpause, the same step starts again", async () => {
    const forged = human(11, "mallory", "<!-- centaur-job-ended: 10 -->");
    const j = jobs({ state: "running" });
    const c = fake([start, forged]);
    expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "nothing", reason: "no_result" });
    expect(c.comments).toHaveLength(2);

    // state round 1, but this is the second start of `build`: the text shows 2, not the state's round
    const c2 = fake([handoff(10, { step: "build", round: 1 }), endedNote(11, 10)]);
    const j2 = jobs({ state: "failed", reason: "should not be asked" });
    const r = await runPass(c2, withJobs(j2), issue);
    expect(r).toMatchObject({ outcome: "handoff", commentId: 1000 });
    const body = c2.comments[2]!.body;
    expect(body).toContain("**Now: `build`** · Round: 2");
    expect(body).toContain("starts again with fresh limits");
    expect(body).toContain('"previous":10');
    expect(j2.statusFor).toEqual([]);
    expect(body).toContain('"round":1');
    expect(j2.stops).toEqual([{ issue, step: "build", round: 1, handoffId: 1000 }]);
    expect(j2.ensured).toEqual([1000]);
    // the new handoff has no note yet: the next pass looks at the new job
    const j3 = jobs({ state: "running" });
    expect(await runPass(c2, withJobs(j3), issue)).toMatchObject({ outcome: "nothing", job: "exists" });
    expect(j3.statusFor).toEqual([{ issue, step: "build", round: 1, handoffId: 1000 }]);
  });

  test("while the note is there and the issue is paused, nothing starts and the jobs stop", async () => {
    const j = jobs();
    const c = fake([start, endedNote(11, 10)], "open", ["centaur:paused"]);
    expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "nothing", reason: "paused" });
    expect(c.comments).toHaveLength(2);
    expect(j.ensured).toEqual([]);
    expect(j.stops).toEqual([undefined]);
  });

  test("an accepted result stops the previous job when the next handoff is posted", async () => {
    const j = jobs();
    const c = fake([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/pr_ready", code(10))]);
    expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "handoff", commentId: 1000 });
    expect(j.stops).toEqual([undefined, { issue, step: "agent_review", round: 1, handoffId: 1000 }]);
  });

  test("an accepted result for a person's step stops the previous job too", async () => {
    const j = jobs();
    const c = fake([handoff(10, { step: "agent_review", round: 1 }), agent(11, "Reviewer", "agent_review", "/review_passed", code(10))]);
    const r = await runPass(c, withJobs(j), issue);
    expect(r).toMatchObject({ outcome: "handoff" });
    expect(j.stops).toHaveLength(2);
  });

  test("a pause by a person stops jobs, and so does a close", async () => {
    for (const [state, labels] of [["open", ["centaur:paused"]], ["closed", []]] as const) {
      const j = jobs();
      await runPass(fake([start], state, [...labels]), withJobs(j), issue);
      expect(j.stops).toEqual([undefined]);
    }
  });

  test("a pause by the pass stops jobs", async () => {
    const j = jobs();
    const c = fake([start, agent(11, "Developer", "build", "/pr_ready", "0".repeat(32))]);
    expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "paused" });
    expect(j.stops).toEqual([undefined]);
  });

  test("a late result from the old job isn't accepted after the step started again", async () => {
    const j = jobs();
    const c = fake([start, endedNote(11, 10)]);
    await runPass(c, withJobs(j), issue); // posts handoff 1000
    c.comments.push(agent(12, "Developer", "build", "/pr_ready", code(10)));
    const r = await runPass(c, withJobs(j), issue);
    expect(r).toMatchObject({ outcome: "nothing", reason: "no_result", marked: [12] });
    expect(c.comments.find((x) => x.id === 12)!.body).toContain("its result came too late");
    // the new job's own result counts
    c.comments.push(agent(13, "Developer", "build", "/pr_ready", code(1000)));
    expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "handoff" });
  });

  test("a waiting pass stops every job but the latest handoff's, so a failed stop is retried", async () => {
    const j = jobs();
    expect(await runPass(fake([start]), withJobs(j), issue)).toMatchObject({ reason: "no_result" });
    expect(j.stops).toEqual([{ issue, step: "build", round: 2, handoffId: 10 }]);
    expect(j.ensured).toEqual([10]);
  });

  test("a failing stop makes the pass fail so the next pass tries again", async () => {
    const j = jobs();
    j.stopJobs = async () => { throw new Error("kube down"); };
    await expect(runPass(fake([start], "closed"), withJobs(j), issue)).rejects.toThrow("kube down");
  });
});

describe("runPass stops the job of a handoff that has a result", () => {
  type Ref = { issue: number; step: string; round: number; handoffId: number };
  function jobs(names: string[] = ["centaur-95-build-r2-aaaaaa"]) {
    const f = {
      names,
      stops: [] as (Ref | undefined)[],
      ensured: [] as number[],
      renewed: 0,
      ensureJob: async (i: { handoffId: number }) => { f.ensured.push(i.handoffId); return "started" as const; },
      jobStatus: async () => ({ state: "running" as const }),
      stopJobs: async (_i: number, except?: Ref) => { f.stops.push(except); return f.stops.length === 1 ? f.names : []; },
      renewToken: async () => { f.renewed++; return "renewed" as const; },
    };
    return f;
  }
  const withJobs = (j: ReturnType<typeof jobs>): PassContext => ({ ...ctx, jobs: j, now: () => new Date("2026-01-01T00:10:00Z") });
  const start = handoff(10, { step: "build", round: 2, last_push: "build" });
  const result = (body: string) => [start, agent(11, "Developer", "build", body, code(10))];
  const perms = { maya: "write" };

  test("need_input: stops the job, adds the label, reports the names; waiting passes add no field", async () => {
    const j = jobs();
    const c = fake(result("/need_input"), "open", [], perms);
    expect(await runPass(c, withJobs(j), issue)).toEqual({ outcome: "need_input_asked", marked: [], replied: [], stopped: ["centaur-95-build-r2-aaaaaa"] });
    expect(j.stops).toEqual([undefined]);
    expect(builtIn(c.labels)).toEqual(["centaur:need-input"]);
    j.names = [];
    expect(await runPass(c, withJobs(j), issue)).toEqual({ outcome: "need_input_waiting", marked: [], replied: [] });
    expect(j.stops).toEqual([undefined, undefined]);
  });

  test("the answer starts a job with a different name from the stopped one", async () => {
    const j = jobs();
    const c = fake([...result("/need_input"), human(12, "maya", "Use option 2.")], "open", ["centaur:need-input"], perms);
    expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "need_input_answered", commentId: 1000 });
    expect(j.ensured).toEqual([1000]);
    const before = jobName(issue, "build", 2, "10").name;
    const after = jobName(issue, "build", 2, "1000").name;
    expect(before).not.toBe(after);
  });

  test("limit_reached stops the job", async () => {
    const j = jobs();
    const c = fake([handoff(10, { step: "agent_review", round: 4 }), agent(11, "Reviewer", "agent_review", "/changes_requested", code(10))]);
    expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "limit_reached", stopped: ["centaur-95-build-r2-aaaaaa"] });
    expect(j.stops.length).toBeGreaterThan(0);
  });

  test("checks_failed stops the job before the work goes back", async () => {
    const j = jobs();
    const c = fake(result("/pr_ready"));
    c.pr = { number: 5, state: "open", head: "b".repeat(40), headAuthor: "bot" };
    c.checks = "failed";
    expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "checks_failed", stopped: ["centaur-95-build-r2-aaaaaa"] });
    expect(j.stops[0]).toBeUndefined();
  });

  test("an ordinary handoff stops the job", async () => {
    const j = jobs();
    const r = await runPass(fake(result("/pr_ready")), withJobs(j), issue);
    expect(r).toMatchObject({ outcome: "handoff", stopped: ["centaur-95-build-r2-aaaaaa"] });
    expect(j.stops[0]).toBeUndefined();
  });

  test("checks_pending stops the job", async () => {
    const j = jobs();
    const c = fake(result("/pr_ready"));
    c.pr = { number: 4, state: "open", head: "a".repeat(40), headAuthor: "someone" };
    c.checks = "pending";
    expect(await runPass(c, withJobs(j), issue)).toMatchObject({ outcome: "checks_pending", stopped: ["centaur-95-build-r2-aaaaaa"] });
    expect(j.stops[0]).toBeUndefined();
  });

  test("a running job with no result is not stopped early and gets its token renewed", async () => {
    const j = jobs();
    expect(await runPass(fake([start]), withJobs(j), issue)).toMatchObject({ outcome: "nothing", reason: "no_result" });
    expect(j.stops).toEqual([{ issue, step: "build", round: 2, handoffId: 10 }]);
    expect(j.renewed).toBe(1);
  });

  test("a failing stop is reported, the result is still handled, and the next pass stops again", async () => {
    const j = jobs();
    j.stopJobs = async () => { throw new Error("kube down\nmore"); };
    const c = fake(result("/need_input"), "open", [], perms);
    expect(await runPass(c, withJobs(j), issue)).toEqual({ outcome: "need_input_asked", marked: [], replied: [], stopError: "kube down" });
    expect(builtIn(c.labels)).toEqual(["centaur:need-input"]);
    const ok = jobs();
    expect(await runPass(c, withJobs(ok), issue)).toMatchObject({ outcome: "need_input_waiting", stopped: ["centaur-95-build-r2-aaaaaa"] });
  });

  test("a failed early stop is not reported when a later stop in the same pass succeeds", async () => {
    const j = jobs();
    const calls: unknown[] = [];
    j.stopJobs = async (_issue: number, except?: unknown) => {
      calls.push(except);
      if (calls.length === 1) throw new Error("kube down");
      return ["centaur-95-build-r2-aaaaaa"];
    };
    const r = await runPass(fake(result("/pr_ready")), withJobs(j), issue);
    expect(r).toMatchObject({ outcome: "handoff", stopped: ["centaur-95-build-r2-aaaaaa"] });
    expect(r).not.toHaveProperty("stopError");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toBeDefined();
  });

  test("without jobs nothing is stopped", async () => {
    expect(await runPass(fake(result("/need_input"), "open", [], perms), ctx, issue)).toEqual({ outcome: "need_input_asked", marked: [], replied: [] });
  });
});

describe("entry, step labels and parking", () => {
  const ev = (id: number, label: string, actor: string, event = "labeled"): GitHubIssueEvent => ({ id, event, label, actor, createdAt: T0 });
  const stateOf = (c: ReturnType<typeof fake>, i = -1) => readHandoffState(readSignedHandoff(key, repo, issue, c.comments.at(i)!.body)!, workflow)!;
  function jobs() {
    const f = {
      ensured: [] as { step: string; round: number }[],
      stops: 0,
      ensureJob: async (i: { step: string; round: number }) => { f.ensured.push({ step: i.step, round: i.round }); return "started" as const; },
      jobStatus: async () => ({ state: "missing" as const }),
      stopJobs: async () => { f.stops++; return [] as string[]; },
      renewToken: async () => "renewed" as const,
    };
    return f;
  }

  test("a writer's start label posts the opening handoff and adds the step label", async () => {
    const c = fake([], "open", ["centaur:triage"], { alice: "write" });
    c.events = [ev(1, "centaur:triage", "alice")];
    const r = await runPass(c, ctx, issue);
    expect(r).toMatchObject({ outcome: "handoff", commentId: 1000 });
    expect(stateOf(c)).toEqual({ step: "triage", round: 1 });
    expect(c.labels).toEqual(["centaur:triage"]);
    expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "no_result" });
    expect(c.comments).toHaveLength(1);
  });

  test("the #101 case: three starts of triage read round 1, 2, 3, each with its own reason", async () => {
    const c = fake([], "open", ["centaur:triage"], { alice: "write" });
    c.events = [ev(1, "centaur:triage", "alice")];
    await runPass(c, ctx, issue); // 1000: entered the workflow
    c.comments.push(agent(2001, "Product analyst", "triage", "/need_input", code(1000)), human(2002, "alice", "Use option 2."));
    await runPass(c, ctx, issue); // 1000+: answer
    const answered = c.comments.at(-1)!;
    c.comments.push(agent(2003, "Product analyst", "triage", "/analysis_ready", code(answered.id)));
    await runPass(c, ctx, issue); // requirements_review
    const review = c.comments.at(-1)!;
    c.comments.push(human(2004, "alice", "/revise_analysis\nmore"));
    await runPass(c, ctx, issue); // triage again
    const triage = c.comments.filter((x) => x.body.includes("**Now: `triage`**"));
    expect(triage).toHaveLength(3);
    const [a, b, d] = triage.map((x) => x.body);
    expect(a).toContain("The issue entered the workflow.");
    expect(a).toContain("**Now: `triage`** · Round: 1");
    expect(b).toContain("Result: [`need_input`](u2001)\nAnswer: u2002\n");
    expect(b).toContain("**Now: `triage`** · Round: 2");
    expect(b).not.toContain("entered the workflow");
    expect(d).toContain("Completed: `requirements_review` · Result: [`revise_analysis`](u2004)");
    expect(d).toContain("**Now: `triage`** · Round: 3");
    expect(review.body).toContain("**Now: `requirements_review`** · Round: 1");
    // the signed state keeps the loop counter
    expect(stateOf(c).round).toBe(1);
  });

  test("the latest labeled event decides who started it; admin and maintain count", async () => {
    for (const permission of ["admin", "maintain"]) {
      const c = fake([], "open", ["centaur:triage"], { alice: permission, bob: "read" });
      c.events = [ev(1, "centaur:triage", "bob"), ev(2, "centaur:other", "bob"), ev(3, "centaur:triage", "bob", "unlabeled"), ev(4, "centaur:triage", "alice")];
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "handoff" });
    }
  });

  test("a reader's start is refused: label removed, one note, none twice for the same event", async () => {
    const c = fake([], "open", ["centaur:triage"], { bob: "read" });
    c.events = [ev(7, "centaur:triage", "bob")];
    expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "no_handoff" });
    expect(c.labels).toEqual([]);
    expect(c.comments).toHaveLength(1);
    expect(c.comments[0]!.body).toContain("write access");
    expect(c.comments[0]!.body.trim().endsWith("<!-- centaur-start-refused: 7 -->")).toBe(true);
    // the label comes back for the same event (a failed removal, say): no second note
    c.labels = ["centaur:triage"];
    await runPass(c, ctx, issue);
    expect(c.comments).toHaveLength(1);
    expect(c.labels).toEqual([]);
    // a new event gets its own note
    c.labels = ["centaur:triage"];
    c.events.push(ev(8, "centaur:triage", "bob"));
    await runPass(c, ctx, issue);
    expect(c.comments).toHaveLength(2);
    expect(c.comments[1]!.body).toContain("centaur-start-refused: 8");
  });

  test("an unknown actor or no event starts nothing", async () => {
    const a = fake([], "open", ["centaur:triage"]);
    a.events = [ev(1, "centaur:triage", "stranger")];
    expect(await runPass(a, ctx, issue)).toMatchObject({ outcome: "nothing" });
    expect(a.comments).toHaveLength(1); // the refusal note
    const b = fake([], "open", ["centaur:triage"]);
    expect(await runPass(b, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "no_handoff" });
    expect(b.comments).toHaveLength(0);
    expect(b.labels).toEqual(["centaur:triage"]);
  });

  test("an issue without the start label and without a handoff stays untouched", async () => {
    const c = fake();
    expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "no_handoff" });
    expect(c.comments).toHaveLength(0);
  });

  test("a start starts the agent job of the start step", async () => {
    const j = jobs();
    const c = fake([], "open", ["centaur:triage"], { alice: "write" });
    c.events = [ev(1, "centaur:triage", "alice")];
    await runPass(c, { ...ctx, workflow: { ...workflow, start: "build" }, jobs: j }, issue);
    expect(j.ensured).toEqual([]); // label centaur:triage isn't the start label of this workflow: nothing starts
    c.labels = ["centaur:build"];
    c.events = [ev(2, "centaur:build", "alice")];
    await runPass(c, { ...ctx, workflow: { ...workflow, start: "build" }, jobs: j }, issue);
    expect(j.ensured).toEqual([{ step: "build", round: 1 }]);
  });

  test("a step label follows each kind of handoff and the old one goes", async () => {
    // next step
    const a = fake([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/pr_ready", code(10))]);
    await runPass(a, ctx, issue);
    expect(a.labels).toEqual(["centaur:agent_review"]);
    // sent back
    const b = fake([handoff(10, { step: "agent_review", round: 1 }), agent(11, "Reviewer", "agent_review", "/changes_requested", code(10))]);
    await runPass(b, ctx, issue);
    expect(b.labels).toEqual(["centaur:build"]);
    // need_input answered: same step, label kept
    const c = fake([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/need_input", code(10)), human(12, "maya", "Use 2.")], "open", ["centaur:need-input"], { maya: "write" });
    await runPass(c, ctx, issue);
    expect(c.labels).toEqual(["centaur:build"]);
    // checks failed: back to last_push
    const sha = "a".repeat(40);
    const d = fake([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/pr_ready", code(10))]);
    d.pr = { number: 4, state: "open", head: sha, headAuthor: BOT };
    d.checks = "failed";
    expect(await runPass(d, ctx, issue)).toMatchObject({ outcome: "checks_failed" });
    expect(d.labels).toEqual(["centaur:build"]);
    // the person step after agent_review
    const e = fake([handoff(10, { step: "agent_review", round: 1 }), agent(11, "Reviewer", "agent_review", "/review_passed", code(10))]);
    await runPass(e, ctx, issue);
    expect(e.labels).toEqual(["centaur:maintainer_review"]);
  });

  test("a job that ended and restarted keeps the step label", async () => {
    const j = { ...jobs(), jobStatus: async () => ({ state: "failed" as const, reason: "boom" }) };
    const c = fake([handoff(10, { step: "build", round: 1 })]);
    await runPass(c, { ...ctx, jobs: j }, issue);
    expect(c.labels).toContain("centaur:paused");
    c.labels = c.labels.filter((l) => l !== "centaur:paused");
    expect(await runPass(c, { ...ctx, jobs: j }, issue)).toMatchObject({ outcome: "handoff" });
    expect(c.labels).toEqual(["centaur:build"]);
  });

  test("built-in labels are never step labels", async () => {
    expect(stepLabel("paused")).toBeUndefined();
    expect(stepLabel("misses")).toBeUndefined();
    expect(stepLabel("build")).toBe("centaur:build");
    expect(BUILT_IN_LABELS).toEqual(["centaur:paused", "centaur:need-input", "centaur:misses"]);
  });

  test("parked: the step label was removed; jobs stop, nothing else happens", async () => {
    const j = jobs();
    const c = fake([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/pr_ready", code(10))]);
    c.labels = [];
    const r = await runPass(c, { ...ctx, jobs: j }, issue);
    expect(r).toEqual({ outcome: "nothing", reason: "parked", marked: [], replied: [] });
    expect(j.stops).toBe(1);
    expect(j.ensured).toEqual([]);
    expect(c.comments).toHaveLength(2);
    expect(c.labels).toEqual([]);
  });

  test("parked: a built-in label doesn't count as the step label", async () => {
    const c = fake([handoff(10, { step: "build", round: 1 })]);
    c.labels = ["centaur:need-input", "centaur:misses"];
    expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "parked" });
  });

  test("restart from parked: start label by a writer posts triage round 1 with the chain kept", async () => {
    const j = jobs();
    const c = fake([handoff(10, { step: "build", round: 2 }), agent(11, "Developer", "build", "/pr_ready", code(10))], "open", [], { alice: "write" });
    c.labels = ["centaur:triage"];
    c.events = [ev(5, "centaur:triage", "alice")];
    expect(await runPass(c, { ...ctx, jobs: j }, issue)).toMatchObject({ outcome: "handoff", commentId: 1000 });
    expect(stateOf(c)).toEqual({ step: "triage", round: 1, previous: 10 });
    expect(c.labels).toEqual(["centaur:triage"]);
    expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "no_result" });
  });

  test("restart from parked: the text counts earlier starts of the step, the state's round is 1", async () => {
    const c = fake([handoff(9, { step: "triage", round: 1 }), handoff(10, { step: "build", round: 2, previous: 9 }), agent(11, "Developer", "build", "/pr_ready", code(10))], "open", [], { alice: "write" });
    c.labels = ["centaur:triage"];
    c.events = [ev(5, "centaur:triage", "alice")];
    expect(await runPass(c, { ...ctx, jobs: jobs() }, issue)).toMatchObject({ outcome: "handoff", commentId: 1000 });
    const body = c.comments.at(-1)!.body;
    expect(body).toContain("A person started the issue again.");
    expect(body).toContain("**Now: `triage`** · Round: 2");
    expect(stateOf(c)).toEqual({ step: "triage", round: 1, previous: 10 });
  });

  test("restart from parked by a reader is refused and the issue stays parked", async () => {
    const c = fake([handoff(10, { step: "build", round: 1 })], "open", [], { bob: "read" });
    c.labels = ["centaur:triage"];
    c.events = [ev(5, "centaur:triage", "bob")];
    expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "parked" });
    expect(c.labels).toEqual([]);
    expect(c.comments).toHaveLength(2);
    expect(c.comments[1]!.body).toContain("centaur-start-refused: 5");
  });

  test("a closed issue still wins over start and parking; so does paused", async () => {
    const a = fake([], "closed", ["centaur:triage"], { alice: "write" });
    a.events = [ev(1, "centaur:triage", "alice")];
    expect(await runPass(a, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "closed" });
    expect(a.comments).toHaveLength(0);
    const b = fake([handoff(10, { step: "build", round: 1 })], "closed");
    b.labels = [];
    expect(await runPass(b, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "closed" });
    const p = fake([handoff(10, { step: "build", round: 1 })], "open", ["centaur:paused"]);
    expect(await runPass(p, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "paused" });
  });
});

describe("closed issues lose their labels after runPass closes them", () => {
  const A = "a".repeat(40);
  const stepLabels = Object.keys(workflow.steps).map((s) => stepLabel(s)!).filter((l) => l !== undefined);
  const cleanup = () => createClosedLabelCleanup({ client: async () => c0!, now: () => new Date("2026-01-01T02:00:00Z"), log: () => {} });
  let c0: ReturnType<typeof fake> | undefined;
  const wfClose = parseWorkflow(readFileSync(new URL("workflow.yaml", T), "utf8").replace(/next: agent_review/, "next: closed_completed"));
  const atCtx: PassContext = { ...ctx, now: () => new Date("2026-01-01T01:00:00Z") };
  const stateOf = (c: ReturnType<typeof fake>) => readHandoffState(readSignedHandoff(key, repo, issue, c.comments.at(-1)!.body)!, workflow)!;

  test("(a) a person's /pr_merged: closed completed, then no Centaur label; others kept", async () => {
    const c = c0 = fake([handoff(10, { step: "maintainer_review", round: 1 }), human(11, "maya", "/pr_merged")], "open", ["bug", "centaur:misses"]);
    expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "closed", reason: "completed" });
    c.labels.push("centaur:paused", "centaur:need-input"); // left on the issue by earlier parking
    expect(c.labels).toContain("centaur:maintainer_review");
    expect((await cleanup().runCycle(stepLabels)).cleaned).toEqual([issue]);
    expect(c.labels.sort()).toEqual(["bug", "centaur:misses"]);
  });

  test("(b) /not_planned: closed not planned, then no step label", async () => {
    const c = c0 = fake([handoff(10, { step: "requirements_review", round: 1 }), human(11, "alice", "/not_planned\nno")]);
    await runPass(c, ctx, issue);
    expect(c.closed).toBe("not_planned");
    expect(c.labels).toContain("centaur:requirements_review");
    await cleanup().runCycle(stepLabels);
    expect(c.labels).toEqual([]);
  });

  test("(c) an agent step whose result closes, behind the merge-state check", async () => {
    const c = c0 = fake([handoff(10, { step: "build", round: 1, last_push: "build", head: A }), agent(11, "Developer", "build", "/pr_ready", code(10))]);
    c.pr = { number: 5, state: "open", head: A, headAuthor: BOT };
    c.mergeable = "clean";
    c.checks = "passed";
    expect(await runPass(c, { ...atCtx, workflow: wfClose }, issue)).toMatchObject({ outcome: "closed" });
    expect(c.state).toBe("closed");
    expect(c.labels).toContain("centaur:build");
    await cleanup().runCycle(stepLabels);
    expect(c.labels).toEqual([]);
  });

  test("(d) the window path: a cycle ran before the close, the next one cleans", async () => {
    const c = c0 = fake([handoff(10, { step: "maintainer_review", round: 1 }), human(11, "maya", "/pr_merged")]);
    const k = cleanup();
    expect((await k.runCycle(stepLabels)).cleaned).toEqual([]);
    await runPass(c, ctx, issue);
    expect(c.state).toBe("closed");
    expect((await k.runCycle(stepLabels)).cleaned).toEqual([issue]);
    expect(c.labels).toEqual([]);
  });

  test("AC-4: closed, cleaned, reopened; the start label restarts it", async () => {
    const c = c0 = fake([handoff(10, { step: "build", round: 2 }), agent(11, "Developer", "build", "/pr_ready", code(10))], "closed", ["centaur:build"], { alice: "write" });
    await cleanup().runCycle(stepLabels);
    expect(c.labels).toEqual([]);
    c.state = "open";
    expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "parked" });
    c.labels = ["centaur:triage"];
    c.events = [{ id: 5, event: "labeled", label: "centaur:triage", actor: "alice", createdAt: T0 }];
    expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "handoff" });
    expect(c.comments.at(-1)!.body).toContain("A person started the issue again.");
    expect(stateOf(c)).toMatchObject({ step: "triage", round: 1 });
  });

  test("AC-4/A5: closed while paused, cleaned, reopened; the start label restarts it", async () => {
    const c = c0 = fake([handoff(10, { step: "build", round: 1 })], "closed", ["centaur:paused"], { alice: "write" });
    await cleanup().runCycle(stepLabels);
    expect(c.labels).toEqual([]);
    c.state = "open";
    c.labels = ["centaur:triage"];
    c.events = [{ id: 5, event: "labeled", label: "centaur:triage", actor: "alice", createdAt: T0 }];
    expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "handoff" });
    expect(c.comments.at(-1)!.body).toContain("A person started the issue again.");
  });
});
