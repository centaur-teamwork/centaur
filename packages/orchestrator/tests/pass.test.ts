import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  jobCode, parseRole, parseWorkflow, readHandoffState, readSignedHandoff, runPass, signHandoff, writeHandoff,
} from "../src/index.js";
import type { GitHubClient, GitHubComment, HandoffState, PassContext } from "../src/index.js";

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
const people = { "product-owner": ["alice"], maintainer: ["maya"] };
const ctx: PassContext = { key, repository: repo, workflow, roles, people, botLogin: BOT };

function fake(initial: GitHubComment[] = [], state: "open" | "closed" = "open", labels: string[] = []) {
  const comments = [...initial];
  const f = {
    state, labels: [...labels], closed: undefined as string | undefined, comments,
    nextId: 1000,
    async getIssue() { return { state: f.state, labels: [...f.labels] }; },
    async listComments() { return comments.map((c) => ({ ...c })); },
    async postComment(_i: number, body: string) {
      const id = f.nextId++;
      comments.push({ id, url: `u${id}`, author: BOT, isApp: true, body });
      return { id, url: `u${id}` };
    },
    async editComment(id: number, body: string) { comments.find((c) => c.id === id)!.body = body; },
    async addLabel(_i: number, l: string) { f.labels.push(l); },
    async closeIssue(_i: number, r: string) { f.closed = r; f.state = "closed"; },
  };
  return f satisfies GitHubClient & object;
}

const handoffBody = (state: HandoffState) => {
  const role = roles[workflow.steps[state.step]!.role]!;
  const text = writeHandoff({ state, workflow, role, people: people[workflow.steps[state.step]!.role as keyof typeof people] ?? [] });
  return signHandoff(key, repo, issue, text);
};
const handoff = (id: number, state: HandoffState): GitHubComment => ({ id, url: `u${id}`, author: BOT, isApp: true, body: handoffBody(state) });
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
    expect(readHandoffState(text, workflow)).toEqual({ step: "agent_review", round: 1, result_url: "u11", result: "pr_ready" });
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

  test("/need_input from the App is reported and nothing is posted", async () => {
    const c = fake([handoff(10, { step: "build", round: 1 }), agent(11, "Developer", "build", "/need_input", code(10))]);
    expect(await runPass(c, ctx, issue)).toEqual({ outcome: "built_in", result: "need_input", commentId: 11, marked: [], replied: [] });
    expect(c.comments).toHaveLength(2);
    expect(c.labels).toEqual([]);
  });
});
