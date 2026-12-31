import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { assessIssue, NOT_ACCEPTED_PREFIX, jobCode, parseRole, parseWorkflow, readResultComment, readRunFigures, readSignedHandoff, readHandoffState, runPass, signHandoff, statusBody, writeHandoff, GitHubError } from "../src/index.js";
import type { AgentRole, GitHubComment, HandoffState, JobStatus, JobUsage, PassContext, RunFigures, StatusState, UsageSource } from "../src/index.js";
import { withAuthors } from "../src/assess.js";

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
const T0 = "2026-01-01T00:00:00Z";
const people = { "product-owner": ["alice"], maintainer: ["maya"] };

const handoffBody = (state: HandoffState) => {
  const role = roles[workflow.steps[state.step]!.role]!;
  return signHandoff(key, repo, issue, writeHandoff({ state, workflow, role, people: people[workflow.steps[state.step]!.role as keyof typeof people] ?? [] }));
};
const handoff = (id: number, state: HandoffState): GitHubComment => ({ id, url: `u${id}`, author: ORCH, isApp: true, createdAt: T0, body: handoffBody(state) });
const result = (id: number, step: string, name: string, forHandoff: number): GitHubComment => ({
  id, url: `u${id}`, author: BOT, isApp: true, createdAt: T0,
  body: `🤖 ${roles[workflow.steps[step]!.role]!.title} · ${step}\n\n/${name}\n\nDone.\n\n<!-- centaur-job: ${jobCode(key, repo, issue, forHandoff)} -->`,
});
const human = (id: number, author: string, body: string): GitHubComment => ({ id, url: `u${id}`, author, isApp: false, createdAt: T0, body });
const note = (id: number, handoffId: number): GitHubComment => ({
  id, url: `u${id}`, author: ORCH, isApp: true, createdAt: T0, body: `🧭 Centaur · paused\n\nnote\n\n<!-- centaur-job-ended: ${handoffId} -->`,
});
/** The status comment as Centaur writes it: the role's current model and effort, and any figures given. */
const statusOf = (step: string, round: number, handoffId: number, state: StatusState = { kind: "running" }, figures: RunFigures = {}) => {
  const role = roles[workflow.steps[step]!.role]! as AgentRole;
  return statusBody({ role, step, round, handoffId, state, run: { model: role.model.default, effort: role.model.thinking, ...figures }, sign: { key, repository: repo, issue } });
};
const status = (id: number, step: string, round: number, handoffId: number, author = BOT, state?: StatusState): GitHubComment => ({
  id, url: `u${id}`, author, isApp: true, createdAt: T0, body: statusOf(step, round, handoffId, state),
});

function fake(initial: GitHubComment[], state: "open" | "closed" = "open", extraLabels: string[] = []) {
  const comments = [...initial];
  const latest = comments.map((c) => readSignedHandoff(key, repo, issue, c.body)).filter((t) => t !== undefined).map((t) => readHandoffState(t!, workflow)).at(-1);
  const f = {
    state, labels: [...extraLabels, ...(latest === undefined ? [] : [`centaur:${latest.step}`])], comments, nextId: 1000,
    editFails: undefined as unknown, edits: [] as number[], listCalls: 0,
    async getIssue() { return { state: f.state, labels: [...f.labels] }; },
    async listComments() { f.listCalls++; return f.comments.map((c) => ({ ...c })); },
    async postComment(_i: number, body: string) { const id = f.nextId++; f.comments.push({ id, url: `u${id}`, author: ORCH, isApp: true, createdAt: T0, body }); return { id, url: `u${id}` }; },
    async editComment(id: number, body: string) { if (f.editFails !== undefined) throw f.editFails; f.edits.push(id); f.comments.find((c) => c.id === id)!.body = body; },
    async addLabel(_i: number, l: string) { if (!f.labels.includes(l)) f.labels.push(l); },
    async removeLabel(_i: number, l: string) { f.labels = f.labels.filter((x) => x !== l); },
    async getPermission() { return "write" as const; },
    async closeIssue() { f.state = "closed"; },
    async findPullRequest() { return undefined; },
    async getChecks() { return "none" as const; },
    async getMergeable() { return { mergeable: "clean" as const, head: "a".repeat(40) }; },
    async listOpenIssuesWithLabel(): Promise<number[]> { return []; },
    async listClosedIssuesSince() { return []; },
    async listClosedIssuesWithLabel() { return []; },
    async listIssueEvents() { return []; },
  };
  return f;
}

function jobs(status: JobStatus = { state: "running" }) {
  const f = {
    status, bodies: [] as (string | undefined)[],
    ensureJob: async (i: { statusBody?: string | undefined }) => { f.bodies.push(i.statusBody); return "started" as const; },
    jobStatus: async () => f.status,
    stopJobs: async () => ["centaur-job"],
    renewToken: async () => "fresh" as const,
  };
  return f;
}
const context = (j: ReturnType<typeof jobs>, log: (l: string) => void = () => undefined): PassContext => ({
  key, repository: repo, workflow, roles, people, orchestratorLogin: ORCH, agentLogin: BOT, checks: { maxWait: "6h", maxRounds: 3 },
  jobs: j, log, now: () => new Date("2026-01-01T00:10:00Z"),
});
const statusComments = (c: { comments: GitHubComment[] }) => c.comments.filter((x) => x.body.includes("centaur-status:"));

const build = { step: "build", round: 2 };

describe("the status comment", () => {
  test("a job is started with the running text for its handoff", async () => {
    const j = jobs();
    const c = fake([handoff(10, { step: "build", round: 1 }), result(11, "build", "pr_ready", 10)]);
    await runPass(c, context(j), issue);
    expect(j.bodies).toEqual([statusOf("agent_review", 1, 1000)]);
    expect(j.bodies[0]).toMatch(/^🤖 Reviewer · agent_review · round 1\n\n⏳ \*\*In progress\*\*\n\nModel `[^`]+` · effort `[a-z]+`\n\n<!-- centaur-run: \{[^\n]*\} -->\n<!-- centaur-status: 1000 running -->$/);
  });

  test("the header counts how often the step has started, like its handoff", async () => {
    const j = jobs();
    const c = fake([handoff(10, { step: "build", round: 1 }), result(11, "build", "pr_ready", 10), handoff(12, { step: "build", round: 1, previous: 10 })]);
    await runPass(c, context(j), issue);
    expect(j.bodies).toEqual([statusOf("build", 2, 12)]);
  });

  test("AC-2: an accepted result edits the same comment, once, and no second one appears", async () => {
    const j = jobs();
    const c = fake([handoff(10, build), status(11, "build", 2, 10), result(12, "build", "pr_ready", 10)]);
    await runPass(c, context(j), issue);
    expect(c.edits).toEqual([11]);
    expect(c.comments.find((x) => x.id === 11)!.body).toBe(statusOf("build", 1, 10, { kind: "accepted", name: "pr_ready", url: "u12" }, { durationMs: 0 }));
    expect(c.comments.find((x) => x.id === 11)!.body).toContain("**Result accepted:** [`/pr_ready`](u12)");
    expect(statusComments(c)).toHaveLength(1);
    await runPass(c, context(j), issue);
    expect(c.edits).toEqual([11]);
  });

  test("AC-3: need_input waits, then reads as asked once a person answered", async () => {
    const j = jobs();
    const c = fake([handoff(10, build), status(11, "build", 2, 10), result(12, "build", "need_input", 10)]);
    await runPass(c, context(j), issue);
    expect(c.comments.find((x) => x.id === 11)!.body).toContain("❓ **Waiting for input:** [`/need_input`](u12)");
    expect(c.comments.find((x) => x.id === 11)!.body).toContain("centaur-status: 10 waiting");
    expect(c.labels).toContain("centaur:need-input");
    c.comments.push(human(13, "maya", "Use 2."));
    await runPass(c, context(j), issue);
    expect(c.comments.find((x) => x.id === 11)!.body).toContain("💬 **Asked for input");
    expect(c.comments.find((x) => x.id === 11)!.body).toContain("centaur-status: 10 done");
    expect(statusComments(c).filter((x) => x.id === 11)).toHaveLength(1);
  });

  test("AC-4: a job that ended shows the reason, capped and in a code span; a later pass without the reason keeps the link", async () => {
    const reason = `the run time was used up (\`DeadlineExceeded\`) ${"x ".repeat(300)}`;
    const j = jobs({ state: "failed", reason });
    const c = fake([handoff(10, build), status(11, "build", 2, 10)]);
    const r = await runPass(c, context(j), issue);
    expect(r.outcome).toBe("job_ended");
    const body = c.comments.find((x) => x.id === 11)!.body;
    const line = body.split("\n")[2]!;
    expect(line).toMatch(/^⛔ \*\*Ended without a result\*\*: `[^`\n]{1,200}` \(\[note\]\(u1000\)\)$/);
    expect(body).toContain("centaur-status: 10 done");
    // Restart with only the note on the issue: the status is still "running", the reason is not parsed back.
    const d = fake([handoff(10, build), status(11, "build", 2, 10), note(12, 10)], "open", ["centaur:paused"]);
    await runPass(d, context(jobs()), issue);
    expect(d.comments.find((x) => x.id === 11)!.body.split("\n")[2]).toBe("⛔ **Ended without a result** ([note](u12))");
  });

  test.each([
    ["paused", "open", ["centaur:paused"], "the issue is paused"],
    ["closed", "closed", [], "the issue is closed"],
  ] as const)("AC-5: %s while running", async (_n, state, labels, text) => {
    const c = fake([handoff(10, build), status(11, "build", 2, 10)], state, [...labels]);
    await runPass(c, context(jobs()), issue);
    expect(c.comments.find((x) => x.id === 11)!.body).toContain(`🛑 **Stopped:** ${text}`);
  });

  test("AC-5: parked while running", async () => {
    const c = fake([handoff(10, build), status(11, "build", 2, 10)]);
    c.labels = [];
    await runPass(c, context(jobs()), issue);
    expect(c.comments.find((x) => x.id === 11)!.body).toContain("🛑 **Stopped:** the issue is parked");
  });

  test("AC-6: limit_reached", async () => {
    const c = fake([handoff(10, { step: "agent_review", round: 4 }), status(11, "agent_review", 4, 10), result(12, "agent_review", "changes_requested", 10)]);
    expect((await runPass(c, context(jobs()), issue)).outcome).toBe("limit_reached");
    expect(c.comments.find((x) => x.id === 11)!.body).toContain("⏸️ **Paused: max rounds reached** after [`/changes_requested`](u12)");
  });

  test("AC-6: a result that is not accepted is never shown as a success", async () => {
    const c = fake([handoff(10, build), status(11, "build", 2, 10), result(12, "build", "nope", 10)]);
    expect((await runPass(c, context(jobs()), issue)).marked).toEqual([12]);
    const body = c.comments.find((x) => x.id === 11)!.body;
    expect(body).toContain("⚠️ **Result not accepted:** [comment](u12)");
    expect(body).not.toContain("Result accepted");
  });

  test("a late result of an earlier job does not end the running one", async () => {
    const c = fake([handoff(9, { step: "build", round: 1 }), handoff(10, { ...build, previous: 9 }), status(11, "build", 2, 10), result(12, "build", "pr_ready", 9)]);
    await runPass(c, context(jobs()), issue);
    expect(c.edits).toEqual([12]);
    expect(c.comments.find((x) => x.id === 11)!.body).toBe(statusOf("build", 2, 10));
  });

  test("AC-7: a new run of the same handoff leaves the finished comment as history", async () => {
    const c = fake([handoff(10, build), status(11, "build", 2, 10, BOT, { kind: "stopped", why: "paused" }), status(12, "build", 2, 10)]);
    await runPass(c, context(jobs()), issue);
    expect(c.edits).toEqual([]);
    expect(c.comments.find((x) => x.id === 11)!.body).toContain("the issue is paused");
    expect(c.comments.find((x) => x.id === 12)!.body).toBe(statusOf("build", 2, 10));
  });

  test("AC-7: a Not accepted mark from an earlier run does not end the new run's comment", async () => {
    const marked = { ...result(12, "build", "nope", 10), body: `${NOT_ACCEPTED_PREFIX}:** x\n\n---\n\n${result(12, "build", "nope", 10).body}` };
    const c = fake([handoff(10, build), status(11, "build", 2, 10, BOT, { kind: "not_accepted", url: "u12" }), marked, status(13, "build", 2, 10)]);
    await runPass(c, context(jobs()), issue);
    expect(c.edits).toEqual([]);
    expect(c.comments.find((x) => x.id === 13)!.body).toBe(statusOf("build", 2, 10));
  });

  test("two running comments for one handoff: the older is replaced", async () => {
    const c = fake([handoff(10, build), status(11, "build", 2, 10), status(12, "build", 2, 10)]);
    await runPass(c, context(jobs()), issue);
    expect(c.edits).toEqual([11]);
    expect(c.comments.find((x) => x.id === 11)!.body).toContain("replaced by a newer run");
  });

  test("AC-8/9: no status comment (deleted, or the job couldn't post it): one is posted in its final state, once", async () => {
    const c = fake([handoff(10, build), result(11, "build", "pr_ready", 10)]);
    await runPass(c, context(jobs()), issue);
    const posted = statusComments(c);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.author).toBe(ORCH);
    expect(posted[0]!.body).toBe(statusOf("build", 1, 10, { kind: "accepted", name: "pr_ready", url: "u11" }));
    await runPass(c, context(jobs()), issue);
    expect(statusComments(c)).toHaveLength(1);
  });

  test("a running job with no status comment gets none yet", async () => {
    const c = fake([handoff(10, build)]);
    await runPass(c, context(jobs()), issue);
    expect(statusComments(c)).toHaveLength(0);
  });

  test("AC-8: a failed edit never fails the pass, and the next pass tries again; a rate limit is thrown", async () => {
    const logs: string[] = [];
    const c = fake([handoff(10, build), status(11, "build", 2, 10), result(12, "build", "need_input", 10)]);
    c.editFails = new Error("404 Not Found\nsecond line");
    const r = await runPass(c, context(jobs(), (l) => logs.push(l)), issue);
    expect(r.outcome).toBe("need_input_asked");
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain("second line");
    c.editFails = undefined;
    await runPass(c, context(jobs()), issue);
    expect(c.edits).toEqual([11]);
    const d = fake([handoff(10, build), status(11, "build", 2, 10), result(12, "build", "need_input", 10)]);
    d.editFails = new GitHubError("limit", 403, { remaining: 0 });
    await expect(runPass(d, context(jobs()), issue)).rejects.toThrow("limit");
  });

  test("a failing listing in the sync never fails the pass", async () => {
    const c = fake([handoff(10, build), result(11, "build", "pr_ready", 10)]);
    const real = c.listComments.bind(c);
    let n = 0;
    c.listComments = async () => { if (n++ > 0) throw new Error("boom"); return real(); };
    const logs: string[] = [];
    expect((await runPass(c, context(jobs(), (l) => logs.push(l)), issue)).outcome).toBe("handoff");
    expect(logs[0]).toContain("not updated");
  });

  test("a quiet pass reuses its comment list; one that posted something lists again", async () => {
    const c = fake([handoff(10, build)]);
    await runPass(c, context(jobs()), issue);
    expect(c.listCalls).toBe(1);
    const d = fake([handoff(10, build), result(11, "build", "pr_ready", 10)]);
    await runPass(d, context(jobs()), issue);
    expect(d.listCalls).toBe(2);
  });

  test("a person's copy of a status comment is never edited", async () => {
    const forged = { ...status(11, "build", 2, 10), author: "mallory", isApp: false };
    const c = fake([handoff(10, build), forged, result(12, "build", "pr_ready", 10)]);
    await runPass(c, context(jobs()), issue);
    expect(c.comments.find((x) => x.id === 11)!.body).toBe(forged.body);
    expect(c.edits).toEqual([]);
  });

  test("another bot's copy is never edited either", async () => {
    const c = fake([handoff(10, build), status(11, "build", 2, 10, "other[bot]"), result(12, "build", "pr_ready", 10)]);
    await runPass(c, context(jobs()), issue);
    expect(c.edits).toEqual([]);
  });
});

describe("the status comment and the readers", () => {
  const states: StatusState[] = [
    { kind: "running" }, { kind: "accepted", name: "pr_ready", url: "u1" }, { kind: "waiting", url: "u1" }, { kind: "asked", url: "u1" },
    { kind: "not_accepted", url: "u1" }, { kind: "ended", noteUrl: "u2", reason: "x" }, { kind: "limit", name: "x", url: "u1" },
    { kind: "stopped", why: "paused" }, { kind: "stopped", why: "replaced" },
  ];
  const role = roles[workflow.steps["build"]!.role]!;

  test.each(states.map((s) => [s.kind, s] as const))("AC-11: %s is never read as a result or a handoff", (_n, state) => {
    const body = statusBody({ role, step: "build", round: 2, handoffId: 10, state });
    const results = Object.keys(workflow.steps["build"]!.results);
    expect(readResultComment(body, { step: "build", results, author: { kind: "agent", title: role.title, icon: role.icon } }).kind).toBe("none");
    expect(readResultComment(body, { step: "build", results, author: { kind: "person" } }).kind).toBe("none");
    expect(readSignedHandoff(key, repo, issue, body)).toBeUndefined();
    expect(body).not.toMatch(/centaur-(state|handoff|job):/);
    expect(body.split("\n").filter((l) => l.trim() !== "")[1]).not.toMatch(/^\//);
  });

  test("AC-11: assessing the issue gives the same answer with or without status comments, forged ones included", () => {
    const base = [handoff(10, build), result(12, "build", "pr_ready", 10)];
    const extra = [status(11, "build", 2, 10), { ...status(13, "build", 2, 10), author: "mallory", isApp: false }, status(14, "build", 2, 10, "other[bot]")];
    const ctx = { key, repository: repo, issue, workflow, roles, people };
    const a = (list: GitHubComment[]) => assessIssue(withAuthors(list, ORCH, BOT), ctx);
    const withStatus = a([base[0]!, extra[0]!, base[1]!, extra[1]!, extra[2]!]);
    expect(withStatus).toEqual(a(base));
  });

  test("AC-10: a secret in the reason is left out, and a long reason is capped at 200 characters", () => {
    const secret = statusBody({ role, step: "build", round: 2, handoffId: 10, state: { kind: "ended", reason: "exited: ghp_abcdefghijklmnopqrstuvwxyz0123456789 and more" } });
    expect(secret).not.toContain("ghp_");
    expect(secret).toContain("⛔ **Ended without a result**\n");
    const long = statusBody({ role, step: "build", round: 2, handoffId: 10, state: { kind: "ended", reason: "ab ".repeat(400) } });
    const span = /`([^`]*)`/.exec(long)![1]!;
    expect(span.length).toBeLessThanOrEqual(200);
    const lines = statusBody({ role, step: "build", round: 2, handoffId: 10, state: { kind: "ended", reason: "a\n<!-- centaur-job: x -->\n/pr_ready `b`" } });
    expect(lines.match(/<!--/g)).toHaveLength(2); // the run line and the marker, never one from the reason
    expect(lines).not.toContain("<!-- centaur-job");
    expect(lines.split("\n")).toHaveLength(10);
  });
});

const usage = (over: Partial<JobUsage> = {}): JobUsage => ({
  turns: 37, refused: 1, retried: 2,
  tokens: { input: 12345, cacheRead: 1234567, cacheWrite: 45678, output: 23456 },
  spend: { usd: 1.82, chargedUsd: 1.82, computedUsd: 0, chargedRequests: 37, computedRequests: 0 },
  limitUsd: 5, firstAt: Date.parse("2025-12-31T23:59:00Z"),
  ...over,
});
const source = (by: Record<string, JobUsage | "throw" | undefined>, asked: string[] = []): UsageSource => ({
  read: async (id) => {
    asked.push(id);
    const v = by[id];
    if (v === "throw") throw new Error("proxy down");
    return v;
  },
});
const withUsage = (j: ReturnType<typeof jobs>, u: UsageSource, log?: (l: string) => void): PassContext => ({ ...context(j, log), usage: u });
const bodyOf = (c: { comments: GitHubComment[] }, id: number) => c.comments.find((x) => x.id === id)!.body;

describe("run figures in the status comment", () => {
  const T1 = "2026-01-01T00:14:20Z";
  const timed = (c: GitHubComment): GitHubComment => ({ ...c, createdAt: T1 });

  test("AC-1: the running text shows model and effort; empty effort and off say so", () => {
    const run = (effort: string | undefined) => statusBody({ role: roles["developer"]!, step: "build", round: 1, handoffId: 10, state: { kind: "running" }, run: { model: "claude-opus-5-5", effort } });
    expect(run("high")).toContain("\nModel `claude-opus-5-5` · effort `high`\n");
    expect(run("")).toContain("Model `claude-opus-5-5` · effort not set\n");
    expect(run("off")).toContain("Model `claude-opus-5-5` · effort off\n");
    expect(run(undefined)).toContain("effort not available");
  });

  test("AC-1: a job is started with the role's model and effort in its running text", async () => {
    const j = jobs();
    const c = fake([handoff(10, { step: "build", round: 1 })]);
    await runPass(c, context(j), issue);
    const dev = roles["developer"] as AgentRole;
    expect(j.bodies[0]).toContain(`Model \`${dev.model.default}\` · effort \`${dev.model.thinking}\``);
  });

  test("AC-2, AC-5: an outcome shows model, effort, duration, turns, spend, four token figures, refused and retried", async () => {
    const c = fake([handoff(10, build), status(11, "build", 2, 10), timed(result(12, "build", "pr_ready", 10))]);
    const asked: string[] = [];
    const u = usage();
    await runPass(c, withUsage(jobs(), { read: async (id) => (asked.push(id), u) }), issue);
    const body = bodyOf(c, 11);
    const dev = roles["developer"] as AgentRole;
    expect(body).toContain(`Model \`${dev.model.default}\` · effort \`${dev.model.thinking}\` · 14m 20s · 37 turns · $1.82 charged (limit $5.00)\n`);
    expect(body).toContain("\nTokens: 12,345 input · 1,234,567 cache read · 45,678 cache written · 23,456 output · Requests: 1 refused · 2 retried\n");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/^pi-37-build-r2-[0-9a-f]{6}$/);
  });

  test("AC-2: every outcome shows the figures (accepted, asked, not accepted, ended, limit, stopped)", async () => {
    const cases: { name: string; comments: GitHubComment[]; j?: JobStatus; label: RegExp }[] = [
      { name: "accepted", comments: [handoff(10, build), status(11, "build", 2, 10), timed(result(12, "build", "pr_ready", 10))], label: /Result accepted/ },
      { name: "need_input answered", comments: [handoff(10, build), status(11, "build", 2, 10), result(12, "build", "need_input", 10), human(13, "maya", "Use 2.")], label: /Asked for input/ },
      { name: "ended", comments: [handoff(10, build), status(11, "build", 2, 10), timed(note(12, 10))], label: /Ended without a result/ },
    ];
    for (const k of cases) {
      const c = fake(k.comments);
      await runPass(c, withUsage(jobs(k.j), source({}, [])), issue);
      const body = bodyOf(c, 11);
      expect(body, k.name).toMatch(k.label);
      expect(body, k.name).toContain("Tokens:");
      expect(body, k.name).toContain("Requests:");
    }
  });

  test("AC-2: stopped (paused) shows the figures and a duration up to now", async () => {
    const c = fake([handoff(10, build), status(11, "build", 2, 10)], "open", ["centaur:paused"]);
    const asked: string[] = [];
    await runPass(c, { ...withUsage(jobs(), { read: async (id) => (asked.push(id), usage()) }) }, issue);
    const body = bodyOf(c, 11);
    expect(body).toContain("🛑 **Stopped:** the issue is paused");
    expect(body).toContain("· 10m 0s · 37 turns · $1.82 charged"); // from the status comment (T0) to the pass's clock (T0 + 10 min)
  });

  test("AC-3, AC-4, AC-7: the spend label is charged, computed or mixed", () => {
    const line = (spend: JobUsage["spend"]) => statusBody({ role: roles["developer"]!, step: "build", round: 1, handoffId: 10, state: { kind: "ended" }, run: { model: "m", effort: "", usage: usage({ spend }) } });
    expect(line({ usd: 0.5, chargedUsd: 0.5, computedUsd: 0, chargedRequests: 2, computedRequests: 0 })).toContain("$0.50 charged (limit");
    expect(line({ usd: 0.5, chargedUsd: 0, computedUsd: 0.5, chargedRequests: 0, computedRequests: 2 })).toContain("$0.50 computed (limit");
    expect(line({ usd: 0.5, chargedUsd: 0.2, computedUsd: 0.3, chargedRequests: 1, computedRequests: 1 })).toContain("$0.50 charged, partly computed (limit");
    expect(line({ usd: 0, chargedUsd: 0, computedUsd: 0, chargedRequests: 0, computedRequests: 0 })).toContain("$0.00 computed");
    expect(line({ usd: 0.0042, chargedUsd: 0.0042, computedUsd: 0, chargedRequests: 1, computedRequests: 0 })).toContain("$0.0042 charged");
  });

  test("AC-10, AC-11: figures that can't be had show as not available, never 0, and the edit still happens", async () => {
    for (const u of [source({}), source({ x: undefined }), { read: async () => { throw new Error("proxy down"); } }, undefined]) {
      const c = fake([handoff(10, build), status(11, "build", 2, 10), result(12, "build", "pr_ready", 10)]);
      const logs: string[] = [];
      const r = await runPass(c, { ...context(jobs(), (l) => logs.push(l)), ...(u !== undefined ? { usage: u } : {}) }, issue);
      expect(r.outcome).toBe("handoff");
      const body = bodyOf(c, 11);
      expect(body).toContain("**Result accepted:**");
      expect(body).toContain("turns not available · spend not available");
      expect(body).toContain("Tokens: not available · Requests: not available");
      expect(body).not.toMatch(/\b0 turns|\$0\.00/);
    }
  });

  test("AC-11: a figures failure changes no result decision", async () => {
    const withIt = fake([handoff(10, build), status(11, "build", 2, 10), result(12, "build", "pr_ready", 10)]);
    const without = fake([handoff(10, build), status(11, "build", 2, 10), result(12, "build", "pr_ready", 10)]);
    const a = await runPass(withIt, { ...context(jobs()), usage: { read: async () => { throw new Error("x"); } } }, issue);
    const b = await runPass(without, context(jobs()), issue);
    expect(a).toEqual(b);
    expect(withIt.comments.filter((x) => !x.body.includes("centaur-status")).map((x) => x.body)).toEqual(without.comments.filter((x) => !x.body.includes("centaur-status")).map((x) => x.body));
  });

  test("AC-12: an ended job shows duration and turns as far as known", async () => {
    const c = fake([handoff(10, build), status(11, "build", 2, 10), timed(note(12, 10))]);
    await runPass(c, withUsage(jobs(), source({}, []) ), issue);
    expect(bodyOf(c, 11)).toContain("· 14m 20s · turns not available");
    const c2 = fake([handoff(10, build), status(11, "build", 2, 10), timed(note(12, 10))]);
    await runPass(c2, { ...context(jobs()), usage: { read: async () => usage({ turns: 3 }) } }, issue);
    expect(bodyOf(c2, 11)).toContain("· 14m 20s · 3 turns ·");
  });

  test("a waiting comment keeps its figures: the proxy is not asked again when the answer comes", async () => {
    const c = fake([handoff(10, build), status(11, "build", 2, 10), timed(result(12, "build", "need_input", 10))]);
    const asked: string[] = [];
    const ctx = withUsage(jobs(), { read: async (id) => (asked.push(id), usage({ turns: 9 })) });
    await runPass(c, ctx, issue);
    expect(bodyOf(c, 11)).toContain("Waiting for input");
    expect(bodyOf(c, 11)).toContain("9 turns");
    expect(asked).toHaveLength(1);
    await runPass(c, ctx, issue);
    expect(asked).toHaveLength(1);
    c.comments.push(human(13, "maya", "Use 2."));
    await runPass(c, { ...ctx, usage: { read: async () => usage({ turns: 99 }) } }, issue);
    expect(bodyOf(c, 11)).toContain("Asked for input");
    expect(bodyOf(c, 11)).toContain("· 14m 20s · 9 turns ·");
    expect(bodyOf(c, 11)).not.toContain("99 turns");
  });

  test("a hidden line the orchestrator did not sign (the agent edited the comment) is not trusted: the proxy is asked", async () => {
    const forged = statusBody({ role: roles["developer"] as AgentRole, step: "build", round: 2, handoffId: 10, state: { kind: "waiting", url: "u12" }, run: { model: "forged-model", effort: "low", durationMs: 1000, usage: usage({ turns: 1 }) } });
    expect(forged).not.toContain('"sig"');
    const c = fake([handoff(10, build), { ...status(11, "build", 2, 10), body: forged }, timed(result(12, "build", "pr_ready", 10))]);
    const asked: string[] = [];
    await runPass(c, withUsage(jobs(), { read: async (id) => (asked.push(id), usage({ turns: 37 })) }), issue);
    expect(asked).toHaveLength(1);
    expect(bodyOf(c, 11)).toContain("37 turns");
    expect(bodyOf(c, 11)).not.toContain("forged-model");
    expect(bodyOf(c, 11)).not.toMatch(/ 1 turn /);
    // a signed line with a changed figure fails too
    const signed = statusOf("build", 2, 10, { kind: "waiting", url: "u12" }, { usage: usage({ turns: 9 }) });
    const tampered = signed.replace('"turns":9', '"turns":1');
    expect(tampered).not.toBe(signed);
    const sg = { signer: { key, repository: repo, issue }, handoffId: 10 };
    expect(readRunFigures(signed, sg)?.usage?.turns).toBe(9);
    expect(readRunFigures(tampered, sg)).toBeUndefined();
    expect(readRunFigures(signed, { ...sg, handoffId: 11 })).toBeUndefined();
  });

  test("a signed running line re-marked as waiting is not final: the proxy is asked", async () => {
    const replay = statusOf("build", 2, 10).replace("centaur-status: 10 running", "centaur-status: 10 waiting");
    expect(replay).toContain("10 waiting");
    const c = fake([handoff(10, build), { ...status(11, "build", 2, 10), body: replay }, timed(result(12, "build", "pr_ready", 10))]);
    const asked: string[] = [];
    await runPass(c, withUsage(jobs(), { read: async (id) => (asked.push(id), usage({ turns: 37 })) }), issue);
    expect(asked).toHaveLength(1);
    expect(bodyOf(c, 11)).toContain("37 turns");
  });

  test("a done comment the agent wrote is rewritten when this pass stopped the job, but a signed final one is left alone", async () => {
    const forged = statusOf("build", 2, 10).replace("⏳ **In progress**", "✅ **Result accepted:** 1 turn · $0.01 charged").replace("centaur-status: 10 running", "centaur-status: 10 done");
    const c = fake([handoff(10, build), { ...status(11, "build", 2, 10), body: forged }, timed(result(12, "build", "pr_ready", 10))]);
    const asked: string[] = [];
    await runPass(c, withUsage(jobs(), { read: async (id) => (asked.push(id), usage({ turns: 37 })) }), issue);
    expect(asked).toHaveLength(1);
    expect(bodyOf(c, 11)).toContain("37 turns");
    expect(bodyOf(c, 11)).not.toContain("$0.01 charged");
    // the rewritten comment is signed and final: a later pass leaves it
    const before = bodyOf(c, 11);
    await runPass(c, withUsage(jobs(), { read: async (id) => (asked.push(id), usage({ turns: 99 })) }), issue);
    expect(bodyOf(c, 11)).toBe(before);
    // an unsigned done comment of a pass that stopped no job is left as it is (old comments stay untouched)
    const old = fake([handoff(10, build), { ...status(11, "build", 2, 10), body: forged }, timed(result(12, "build", "pr_ready", 10))]);
    const j = jobs();
    j.stopJobs = async () => [];
    await runPass(old, withUsage(j, { read: async () => usage({ turns: 37 }) }), issue);
    expect(bodyOf(old, 11)).toBe(forged);
  });

  test("model and effort come from the comment's hidden line, not from today's role settings", async () => {
    const dev = roles["developer"] as AgentRole;
    const old = statusBody({ role: dev, step: "build", round: 2, handoffId: 10, state: { kind: "running" }, run: { model: "older-model", effort: "low" }, sign: { key, repository: repo, issue } });
    const c = fake([handoff(10, build), { ...status(11, "build", 2, 10), body: old }, result(12, "build", "pr_ready", 10)]);
    await runPass(c, context(jobs()), issue);
    expect(bodyOf(c, 11)).toContain("Model `older-model` · effort `low`");
  });

  test("AC-14: model and effort that aren't well formed are not written; hidden line holds only checked values", () => {
    const body = statusBody({ role: roles["developer"]!, step: "build", round: 1, handoffId: 10, state: { kind: "ended" }, run: { model: "bad `model` <!-- x -->\nsecret", effort: "ghp_abc", durationMs: 5, usage: usage() } });
    expect(body).toContain("model not available · effort not available");
    expect(body).not.toContain("secret");
    expect(body.match(/<!--/g)).toHaveLength(2);
    const hidden = body.split("\n").find((l) => l.startsWith("<!-- centaur-run:"))!;
    expect(Object.keys(JSON.parse(hidden.slice(17, -4)))).toEqual(["final", "durationMs", "usage"]);
  });

  test("a replaced comment gets no proxy figures (the newer run owns the job's record)", async () => {
    const c = fake([handoff(10, build), status(11, "build", 2, 10), status(12, "build", 2, 10)]);
    const asked: string[] = [];
    await runPass(c, withUsage(jobs(), { read: async (id) => (asked.push(id), usage()) }), issue);
    expect(bodyOf(c, 11)).toContain("replaced by a newer run");
    expect(bodyOf(c, 11)).toContain("Tokens: not available");
  });

  test("a comment posted for a run that has none takes its start from the proxy", async () => {
    const c = fake([handoff(10, build), timed(result(11, "build", "pr_ready", 10))]);
    await runPass(c, withUsage(jobs(), { read: async () => usage() }), issue);
    const posted = statusComments(c);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.body).toContain("· 15m 20s · 37 turns · $1.82 charged"); // 23:59:00 to 00:14:20
  });

  test("readRunFigures ignores a hidden line that is not valid", () => {
    expect(readRunFigures("x\n<!-- centaur-run: {nope} -->")).toBeUndefined();
    expect(readRunFigures("x")).toBeUndefined();
    expect(readRunFigures('<!-- centaur-run: {"model":"a b","effort":"ultra","durationMs":-1,"usage":{"turns":-1}} -->')).toEqual({});
    expect(readRunFigures('<!-- centaur-run: {"model":"m","effort":"","durationMs":7} -->')).toEqual({ model: "m", effort: "", durationMs: 7 });
  });
});
