import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  jobCode, parseRole, parseWorkflow, readHandoffState, readSignedHandoff, runPass, signHandoff, writeHandoff,
} from "../src/index.js";
import type { PullRequestInfo, Permission, GitHubClient, GitHubComment, HandoffState, PassContext } from "../src/index.js";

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
const ctx: PassContext = { key, repository: repo, workflow, roles, people, orchestratorLogin: ORCH, agentLogin: BOT };

function fake(initial: GitHubComment[] = [], state: "open" | "closed" = "open", labels: string[] = [], perms: Record<string, string> = {}) {
  const comments = [...initial];
  const f = {
    pr: undefined as PullRequestInfo | undefined,
    state, labels: [...labels], closed: undefined as string | undefined, comments,
    nextId: 1000,
    branches: [] as string[],
    async getIssue() { return { state: f.state, labels: [...f.labels] }; },
    async listComments() { return comments.map((c) => ({ ...c })); },
    async postComment(_i: number, body: string) {
      const id = f.nextId++;
      comments.push({ id, url: `u${id}`, author: ORCH, isApp: true, body });
      return { id, url: `u${id}` };
    },
    async editComment(id: number, body: string) { comments.find((c) => c.id === id)!.body = body; },
    async addLabel(_i: number, l: string) { f.labels.push(l); },
    async removeLabel(_i: number, l: string) { f.labels = f.labels.filter((x) => x !== l); },
    async getPermission(login: string) { return (perms[login] ?? "none") as Permission; },
    async closeIssue(_i: number, r: string) { f.closed = r; f.state = "closed"; },
    async findPullRequest(branch: string) { f.branches.push(branch); return f.pr; },
    async getChecks() { return "none" as const; },
  };
  return f satisfies GitHubClient & object;
}

const handoffBody = (state: HandoffState) => {
  const role = roles[workflow.steps[state.step]!.role]!;
  const text = writeHandoff({ state, workflow, role, people: people[workflow.steps[state.step]!.role as keyof typeof people] ?? [] });
  return signHandoff(key, repo, issue, text);
};
const handoff = (id: number, state: HandoffState): GitHubComment => ({ id, url: `u${id}`, author: ORCH, isApp: true, body: handoffBody(state) });
const agent = (id: number, title: string, step: string, result: string, code: string, author = BOT): GitHubComment => ({
  id, url: `u${id}`, author, isApp: true,
  body: `🤖 ${title} · ${step}\n\n${result}\n\nDone.\n\n<!-- centaur-job: ${code} -->`,
});
const human = (id: number, author: string, body: string): GitHubComment => ({ id, url: `u${id}`, author, isApp: false, body });
const code = (id: number) => jobCode(key, repo, issue, id);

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
    expect(c.labels).toEqual(["centaur:paused"]);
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
    expect(c.labels).toEqual(["centaur:paused"]);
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
    expect(c.labels).toEqual([]);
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
      expect(c.labels).toEqual(["centaur:paused"]);
      expect(c.comments).toHaveLength(3);
      expect(c.comments.at(-1)!.body).toContain("out of order");
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "paused" });
      expect(c.comments).toHaveLength(3);
      // Even if the label is removed, the explanation is not posted twice.
      c.labels = [];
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
      expect(c.labels).toEqual(["centaur:need-input"]);
      expect(await runPass(c, ctx, issue)).toEqual({ outcome: "need_input_waiting", marked: [], replied: [] });
      expect(c.labels).toEqual(["centaur:need-input"]);
      expect(c.comments).toHaveLength(2);
    });

    test("answer from a writer: same step and round, Answer line, label removed; then nothing", async () => {
      const c = fake([...base(), human(12, "maya", "Use option 2.")], "open", ["centaur:need-input"], perms);
      expect(await runPass(c, ctx, issue)).toEqual({ outcome: "need_input_answered", commentId: 1000, marked: [], replied: [] });
      expect(c.labels).toEqual([]);
      const text = readSignedHandoff(key, repo, issue, c.comments.at(-1)!.body)!;
      expect(text).toContain("Accepted: [/need_input](u11)\nAnswer: u12\n");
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
        { id: 16, url: "u16", author: "", isApp: false, body: "ghost" },
      ];
      const c = fake(comments, "open", ["centaur:need-input"], { ...perms, "other[bot]": "write" });
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "need_input_waiting" });
      expect(c.comments).toHaveLength(8); // the reply to the person's /pr_ready
      expect(c.labels).toEqual(["centaur:need-input"]);
    });

    test("a comment before the result doesn't answer", async () => {
      const c = fake([base()[0]!, human(9, "maya", "early"), base()[1]!], "open", [], perms);
      expect(await runPass(c, ctx, issue)).toMatchObject({ outcome: "need_input_asked" });
    });

    test("leftover label without a need_input result is removed", async () => {
      const a = fake([handoff(10, { step: "build", round: 1 })], "open", ["centaur:need-input"], perms);
      expect(await runPass(a, ctx, issue)).toMatchObject({ outcome: "nothing", reason: "no_result" });
      expect(a.labels).toEqual([]);
      const b = fake([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/pr_ready", code(10))], "open", ["centaur:need-input"]);
      expect(await runPass(b, ctx, issue)).toMatchObject({ outcome: "handoff" });
      expect(b.labels).toEqual([]);
    });
  });
});
