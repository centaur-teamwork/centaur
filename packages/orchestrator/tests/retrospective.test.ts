import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { GitHubError, createClosedLabelCleanup, createRetrospectives, parseRole, parseSettings, parseWorkflow, signHandoff, writeHandoff, buildRetrospectivePrompt, RETROSPECTIVE_MARKER } from "../src/index.js";
import type { GitHubComment, GitHubIssueEvent, GitHubClient, HandoffState, JobStatus, RetrospectiveCycle, Settings } from "../src/index.js";
import type { ClosedIssue } from "../src/github.js";

const T = new URL("../../../templates/", import.meta.url);
const workflow = parseWorkflow(readFileSync(new URL("workflow.yaml", T), "utf8"));
const roles = Object.fromEntries(
  readdirSync(new URL("roles/", T)).map((f) => {
    const n = f.replace(/\.md$/, "");
    return [n, parseRole(n, readFileSync(new URL(`roles/${f}`, T), "utf8"))];
  }),
);
const PROMPT = readFileSync(new URL("../../../prompts/retrospective.md", import.meta.url), "utf8");
const key = new Uint8Array(32).fill(7);
const repo = "o/r";
const BOT = "centaur-teamwork-agent[bot]";
const ORCH = "centaur-teamwork-orchestrator[bot]";
const people = { "product-owner": ["alice"], maintainer: ["maya"] };
const learning = (over: Partial<Settings["learning"]> = {}): Settings["learning"] => ({ ...parseSettings("version: 1\n").learning, ...over });
const HOUR = 3_600_000;
const NOW = Date.parse("2026-03-10T12:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const STEP_LABELS = Object.keys(workflow.steps).map((s) => `centaur:${s}`);

const handoffBody = (issue: number, state: HandoffState) => {
  const role = roles[workflow.steps[state.step]!.role]!;
  return signHandoff(key, repo, issue, writeHandoff({ state, workflow, role, people: people[workflow.steps[state.step]!.role as keyof typeof people] ?? [] }));
};
const comment = (id: number, author: string, isApp: boolean, body: string): GitHubComment => ({ id, url: `u${id}`, author, isApp, createdAt: ago(HOUR), body });
const handoff = (issue: number, id = 10, author = ORCH, isApp = true) => comment(id, author, isApp, handoffBody(issue, { step: workflow.start, round: 1 }));

interface FakeIssue { closedAt: string; labels: string[]; comments: GitHubComment[]; events: GitHubIssueEvent[] }

function world() {
  const issues = new Map<number, FakeIssue>();
  const w = {
    issues,
    calls: [] as string[],
    posted: [] as { issue: number; body: string }[],
    nextId: 9000,
    failList: 0,
    failComments: new Set<number>(),
    failPost: 0,
    since: [] as Date[],
    add(n: number, over: Partial<FakeIssue> = {}) {
      issues.set(n, { closedAt: ago(HOUR), labels: ["centaur:build"], comments: [handoff(n)], events: [], ...over });
    },
    client: {
      async listClosedIssuesSince(since: Date): Promise<ClosedIssue[]> {
        w.calls.push("listClosed");
        w.since.push(since);
        if (w.failList > 0) { w.failList--; throw new Error("list boom"); }
        // like GitHub: filters on the update time, which a later comment moves past the close time
        return [...issues].map(([number, i]) => ({ number, closedAt: i.closedAt, labels: [...i.labels] }));
      },
      async listIssueEvents(n: number) { w.calls.push(`events ${n}`); return issues.get(n)!.events; },
      async listComments(n: number) {
        w.calls.push(`comments ${n}`);
        if (w.failComments.has(n)) throw new Error("comments boom");
        return issues.get(n)!.comments.map((c) => ({ ...c }));
      },
      async postComment(n: number, body: string) {
        if (w.failPost > 0) { w.failPost--; throw new Error("post boom"); }
        const id = w.nextId++;
        issues.get(n)!.comments.push(comment(id, ORCH, true, body));
        w.posted.push({ issue: n, body });
        return { id, url: `u${id}` };
      },
      async addLabel() { throw new Error("no labels"); },
    } as unknown as GitHubClient,
  };
  return w;
}

function jobsFake() {
  const j = {
    ensured: [] as Record<string, unknown>[],
    failEnsure: 0,
    running: [] as { issue: number; noteId: number }[],
    status: {} as Record<number, JobStatus>,
    stopped: [] as number[],
    renewed: [] as Record<string, unknown>[],
    failStop: 0,
    async ensureRetrospective(i: Record<string, unknown>) {
      if (j.failEnsure > 0) { j.failEnsure--; throw new Error("kube boom"); }
      j.ensured.push(i);
      return "started" as const;
    },
    async listRetrospectives() { return j.running; },
    async jobStatus(ref: { issue: number }) { return j.status[ref.issue] ?? { state: "missing" as const }; },
    async stopJob(ref: { issue: number }) { if (j.failStop > 0) { j.failStop--; throw new Error("stop boom"); } j.stopped.push(ref.issue); },
    async renewToken(i: Record<string, unknown>) { j.renewed.push(i); return "fresh" as const; },
  };
  return j;
}

function setup(over: { learning?: Settings["learning"]; at?: number } = {}) {
  const w = world();
  const j = jobsFake();
  const logs: Record<string, unknown>[] = [];
  let clock = over.at ?? NOW;
  const make = () => createRetrospectives({ client: async () => w.client, prompt: PROMPT, now: () => new Date(clock), log: (r) => logs.push(r) });
  const r = make();
  const cycle = (l?: Settings["learning"]): RetrospectiveCycle => ({
    context: { key, repository: repo, workflow, roles, people, orchestratorLogin: ORCH, agentLogin: BOT },
    stepLabels: STEP_LABELS,
    learning: l ?? over.learning ?? learning(),
    jobs: j as unknown as RetrospectiveCycle["jobs"],
  });
  return { w, j, logs, r, make, cycle, tick: (ms: number) => { clock += ms; } };
}

describe("AC-1: a closed issue with an accepted handoff gets one retrospective", () => {
  test("note first, then the job, with the prompt filled from the settings", async () => {
    const s = setup({ learning: learning({ model: "m-1", issues_before_fix: 4, limits: { run_time: "30m", spend_usd: 3 } }) });
    s.w.add(5);
    const report = await s.r.runCycle(s.cycle());
    expect(report.started).toEqual([5]);
    expect(s.w.posted).toHaveLength(1);
    expect(s.w.posted[0]!.body).toContain(RETROSPECTIVE_MARKER);
    expect(s.w.posted[0]!.body.startsWith("🧭 Centaur · retrospective")).toBe(true);
    expect(s.j.ensured).toHaveLength(1);
    const e = s.j.ensured[0]!;
    expect(e).toMatchObject({ repository: repo, issue: 5, noteId: 9000, model: "m-1", runTime: "30m", spendUsd: 3 });
    const prompt = String(e["prompt"]);
    expect(prompt).toContain("Issue #5 in o/r");
    expect(prompt).toContain("30m");
    expect(prompt).not.toMatch(/\{\{/);
  });

  test("the real prompt fills all five placeholders, with defaults and with set values", () => {
    for (const l of [learning(), learning({ issues_before_fix: 7, limits: { run_time: "45m", spend_usd: 9 } })]) {
      const p = buildRetrospectivePrompt({ text: PROMPT, repository: "o/r", issue: 12, learning: l });
      expect(p).not.toMatch(/\{\{/);
      expect(p).toContain("#12");
      expect(p).toContain(String(l.issues_before_fix));
      expect(p).toContain(l.limits.run_time);
      expect(p).toContain(String(l.limits.spend_usd));
    }
    expect(() => buildRetrospectivePrompt({ text: "{{nope}}", repository: "o/r", issue: 1, learning: learning() })).toThrow();
  });

  test("a prompt that can't be built leaves no note", async () => {
    const s = setup();
    s.w.add(5);
    const r = createRetrospectives({ client: async () => s.w.client, prompt: "{{unknown}}", now: () => new Date(NOW), log: (x) => s.logs.push(x) });
    await r.runCycle(s.cycle());
    expect(s.w.posted).toEqual([]);
    expect(s.logs.some((l) => l["issue"] === 5 && typeof l["error"] === "string")).toBe(true);
  });
});

describe("AC-2: only an accepted orchestrator handoff counts", () => {
  test("no handoff at all", async () => {
    const s = setup();
    s.w.add(5, { comments: [] });
    await s.r.runCycle(s.cycle());
    expect(s.j.ensured).toEqual([]);
    expect(s.w.posted).toEqual([]);
  });
  test("a handoff from the agent App or a person", async () => {
    const s = setup();
    s.w.add(5, { comments: [handoff(5, 10, BOT, true)] });
    s.w.add(6, { comments: [handoff(6, 10, "alice", false)] });
    await s.r.runCycle(s.cycle());
    expect(s.j.ensured).toEqual([]);
  });
  test("a handoff marked Not accepted", async () => {
    const s = setup();
    const h = handoff(5);
    h.body = `⚠️ **Not accepted by Centaur** — ignored.\n\n${h.body}`;
    s.w.add(5, { comments: [h] });
    await s.r.runCycle(s.cycle());
    expect(s.j.ensured).toEqual([]);
  });
});

test("AC-3: an issue labelled centaur:misses never gets one", async () => {
  const s = setup();
  s.w.add(5, { labels: ["centaur:build", "centaur:misses"] });
  await s.r.runCycle(s.cycle());
  expect(s.j.ensured).toEqual([]);
  expect(s.w.posted).toEqual([]);
});

describe("AC-4 and AC-5: the orchestrator's note keeps it to one", () => {
  test("a note with the marker from a person or the agent App is ignored", async () => {
    const s = setup();
    s.w.add(5, { comments: [handoff(5), comment(11, "alice", false, RETROSPECTIVE_MARKER), comment(12, BOT, true, `x\n${RETROSPECTIVE_MARKER}`)] });
    await s.r.runCycle(s.cycle());
    expect(s.j.ensured).toHaveLength(1);
  });

  test("an orchestrator note means none, after reopening and closing again, and after a restart", async () => {
    const s = setup();
    s.w.add(5);
    await s.r.runCycle(s.cycle());
    expect(s.j.ensured).toHaveLength(1);
    // reopen and close again: a new close time
    s.w.issues.get(5)!.closedAt = ago(1000);
    s.tick(60_000);
    await s.r.runCycle(s.cycle());
    // a restarted orchestrator has no memory but the issue
    await s.make().runCycle(s.cycle());
    expect(s.j.ensured).toHaveLength(1);
    expect(s.w.posted).toHaveLength(1);
  });
});

describe("AC-6: learning.enabled false", () => {
  test("no list call, no note, no job; an issue closed while it was off is not picked up later", async () => {
    const s = setup();
    s.w.add(5);
    await s.r.runCycle(s.cycle(learning({ enabled: false })));
    expect(s.w.calls).toEqual([]);
    expect(s.w.posted).toEqual([]);
    expect(s.j.ensured).toEqual([]);
    s.tick(5 * 60_000);
    s.w.issues.get(5)!.closedAt = ago(5 * 60_000 + HOUR); // closed before the switch
    await s.r.runCycle(s.cycle());
    expect(s.j.ensured).toEqual([]);
  });

  test("running jobs are still cleaned up", async () => {
    const s = setup();
    s.j.running = [{ issue: 5, noteId: 1 }];
    s.j.status[5] = { state: "complete" };
    await s.r.runCycle(s.cycle(learning({ enabled: false })));
    expect(s.j.stopped).toEqual([5]);
  });
});

describe("AC-9 and AC-10: finished retrospectives are stopped and posted about nowhere", () => {
  test("complete and failed jobs are logged and stopped; nothing is posted", async () => {
    const s = setup();
    s.j.running = [{ issue: 5, noteId: 1 }, { issue: 6, noteId: 2 }, { issue: 7, noteId: 3 }, { issue: 8, noteId: 4 }];
    s.j.status = { 5: { state: "complete" }, 6: { state: "failed", reason: "the run time was used up (`DeadlineExceeded`)" }, 7: { state: "running" } };
    const report = await s.r.runCycle(s.cycle());
    expect(report.stopped).toEqual([5, 6]);
    expect(s.j.stopped).toEqual([5, 6]);
    expect(s.logs).toContainEqual(expect.objectContaining({ event: "retrospective_finished", issue: 5 }));
    expect(s.logs).toContainEqual(expect.objectContaining({ event: "retrospective_failed", issue: 6, reason: expect.stringContaining("DeadlineExceeded") }));
    expect(s.w.posted).toEqual([]);
    // running: token renewed with comment access, not stopped; missing: ignored
    expect(s.j.renewed).toEqual([expect.objectContaining({ issue: 7, step: "retrospective", round: 1, handoffId: 3, role: { access: "comment" } })]);
  });

  test("a stop that fails is logged and the others go on", async () => {
    const s = setup();
    s.j.running = [{ issue: 5, noteId: 1 }, { issue: 6, noteId: 2 }];
    s.j.status = { 5: { state: "complete" }, 6: { state: "complete" } };
    s.j.failStop = 1;
    await s.r.runCycle(s.cycle());
    expect(s.j.stopped).toEqual([6]);
    expect(s.logs).toContainEqual(expect.objectContaining({ issue: 5, error: "stop boom" }));
  });
});

describe("AC-11: which closed issues are looked at", () => {
  test("23 hours ago is found on the first cycle, 25 hours ago is not, and a late comment doesn't bring one back", async () => {
    const s = setup();
    s.w.add(5, { closedAt: ago(23 * HOUR) });
    s.w.add(6, { closedAt: ago(25 * HOUR) });
    await s.r.runCycle(s.cycle());
    expect(s.j.ensured.map((e) => e["issue"])).toEqual([5]);
    expect(s.w.since[0]!.getTime()).toBe(NOW - 24 * HOUR);
  });

  test("no step label now and none ever: no comments are read", async () => {
    const s = setup();
    s.w.add(5, { labels: ["bug"], events: [{ id: 1, event: "labeled", label: "bug", actor: "x", createdAt: ago(HOUR) }] });
    await s.r.runCycle(s.cycle());
    expect(s.w.calls).toEqual(["listClosed", "events 5"]);
    expect(s.j.ensured).toEqual([]);
  });

  test("a step label that was removed but shows in the events is found", async () => {
    const s = setup();
    s.w.add(5, { labels: [], events: [{ id: 1, event: "labeled", label: "centaur:build", actor: "x", createdAt: ago(HOUR) }] });
    await s.r.runCycle(s.cycle());
    expect(s.j.ensured.map((e) => e["issue"])).toEqual([5]);
  });

  describe("with the closed-issue label cleanup (#107)", () => {
    /** The retrospective world plus what the cleanup needs, on the same issues. */
    const withCleanup = (s: ReturnType<typeof setup>) => {
      const client = {
        ...s.w.client,
        async listClosedIssuesWithLabel(l: string) { return [...s.w.issues].filter(([, i]) => i.labels.includes(l)).map(([n]) => n); },
        async getIssue(n: number) { return { state: "closed" as const, labels: [...s.w.issues.get(n)!.labels] }; },
        async removeLabel(n: number, l: string) { const i = s.w.issues.get(n)!; i.labels = i.labels.filter((x) => x !== l); },
      } as unknown as GitHubClient;
      return createClosedLabelCleanup({ client: async () => client, now: () => new Date(NOW), log: () => {} });
    };
    const labelled = { events: [{ id: 1, event: "labeled", label: "centaur:build", actor: "x", createdAt: ago(HOUR) }] };

    test("AC-5: the label is removed first, then discovery still finds the issue, once, also after a restart", async () => {
      const s = setup();
      s.w.add(5, labelled);
      await withCleanup(s).runCycle(STEP_LABELS);
      expect(s.w.issues.get(5)!.labels).toEqual([]);
      await s.r.runCycle(s.cycle());
      expect(s.j.ensured.map((e) => e["issue"])).toEqual([5]);
      const restarted = s.make();
      await restarted.runCycle(s.cycle());
      expect(s.j.ensured).toHaveLength(1);
      expect(s.w.posted).toHaveLength(1);
    });

    test("AC-5: no retrospective for a misses issue, or one that never had a step label", async () => {
      const s = setup();
      s.w.add(6, { labels: ["centaur:misses", "centaur:build"], ...labelled });
      s.w.add(7, { labels: ["centaur:paused"] });
      await withCleanup(s).runCycle(STEP_LABELS);
      await s.r.runCycle(s.cycle());
      expect(s.j.ensured).toEqual([]);
    });

    test("AC-7: cleaning an issue closed long ago does not make it look new", async () => {
      const s = setup();
      s.w.add(8, { closedAt: ago(300 * 24 * HOUR), ...labelled });
      await withCleanup(s).runCycle(STEP_LABELS);
      expect(s.w.issues.get(8)!.labels).toEqual([]);
      await s.r.runCycle(s.cycle());
      expect(s.j.ensured).toEqual([]);
    });
  });

  test("a later cycle looks back from the previous cycle, with a minute of overlap", async () => {
    const s = setup();
    await s.r.runCycle(s.cycle());
    s.tick(5 * 60_000);
    await s.r.runCycle(s.cycle());
    expect(s.w.since[1]!.getTime()).toBe(NOW - 60_000);
  });
});

describe("AC-12: failures", () => {
  test("a failed list is retried with the same window next cycle", async () => {
    const s = setup();
    s.w.add(5);
    s.w.failList = 1;
    await s.r.runCycle(s.cycle());
    expect(s.j.ensured).toEqual([]);
    s.tick(60_000);
    await s.r.runCycle(s.cycle());
    expect(s.j.ensured.map((e) => e["issue"])).toEqual([5]);
    expect(s.w.since[1]!.getTime()).toBe(NOW + 60_000 - 24 * HOUR);
  });

  test("a failed read of one issue doesn't stop the next, and the window isn't advanced", async () => {
    const s = setup();
    s.w.add(5);
    s.w.add(6);
    s.w.failComments.add(5);
    await s.r.runCycle(s.cycle());
    expect(s.j.ensured.map((e) => e["issue"])).toEqual([6]);
    expect(s.logs).toContainEqual(expect.objectContaining({ issue: 5, error: "comments boom" }));
    s.tick(60_000);
    s.w.failComments.clear();
    await s.r.runCycle(s.cycle());
    expect(s.j.ensured.map((e) => e["issue"])).toEqual([6, 5]);
    expect(s.w.since[1]!.getTime()).toBe(NOW + 60_000 - 24 * HOUR);
  });

  test("a failed note: no job, tried again next cycle", async () => {
    const s = setup();
    s.w.add(5);
    s.w.failPost = 1;
    await s.r.runCycle(s.cycle());
    expect(s.j.ensured).toEqual([]);
    s.tick(60_000);
    await s.r.runCycle(s.cycle());
    expect(s.w.posted).toHaveLength(1);
    expect(s.j.ensured).toHaveLength(1);
  });

  test("a job that fails to start after the note is retried with the same note, with no second note; given up after an hour", async () => {
    const s = setup();
    s.w.add(5);
    s.j.failEnsure = 2;
    await s.r.runCycle(s.cycle());
    expect(s.w.posted).toHaveLength(1);
    s.tick(60_000);
    await s.r.runCycle(s.cycle());
    expect(s.j.failEnsure).toBe(0);
    s.tick(60_000);
    await s.r.runCycle(s.cycle());
    expect(s.j.ensured).toEqual([expect.objectContaining({ issue: 5, noteId: 9000 })]);
    expect(s.w.posted).toHaveLength(1);

    const g = setup();
    g.w.add(5);
    g.j.failEnsure = 100;
    await g.r.runCycle(g.cycle());
    g.tick(HOUR + 1000);
    await g.r.runCycle(g.cycle());
    expect(g.logs).toContainEqual(expect.objectContaining({ event: "retrospective_gave_up", issue: 5, noteId: 9000 }));
    const before = g.j.failEnsure;
    g.tick(60_000);
    await g.r.runCycle(g.cycle());
    expect(g.j.failEnsure).toBe(before); // not tried again
    expect(g.w.posted).toHaveLength(1);
  });

  test("a rate limit ends the cycle and is thrown for the loop's wait", async () => {
    const s = setup();
    s.w.add(5);
    s.w.add(6);
    s.w.client.listComments = async () => { throw new GitHubError("GitHub GET /x failed with status 403", 403, { remaining: 0, retryAfterSeconds: 30 }); };
    await expect(s.r.runCycle(s.cycle())).rejects.toMatchObject({ rateLimit: { retryAfterSeconds: 30 } });
    expect(s.j.ensured).toEqual([]);
  });
});
