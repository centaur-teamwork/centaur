import { describe, expect, test } from "vitest";
import { GitHubError, cleanupLabels, createClosedLabelCleanup } from "../src/index.js";
import type { GitHubClient } from "../src/index.js";
import type { ClosedIssue } from "../src/github.js";

const STEPS = ["centaur:triage", "centaur:build", "centaur:review"];
const T0 = Date.parse("2026-03-10T12:00:00Z");
const DAY = 86_400_000;

interface FakeIssue { state: "open" | "closed"; labels: string[]; closedAt: string }

function setup() {
  const issues = new Map<number, FakeIssue>();
  let clock = T0;
  const w = {
    issues,
    calls: [] as string[],
    removes: [] as string[],
    failList: 0,
    failRemove: new Map<number, number>(),
    rateLimitRemove: false,
    gone: new Map<number, number>(),
    since: [] as Date[],
    add(n: number, labels: string[], over: Partial<FakeIssue> = {}) {
      issues.set(n, { state: "closed", labels, closedAt: new Date(T0 - 300 * DAY).toISOString(), ...over });
    },
    client: {
      async listClosedIssuesWithLabel(label: string) {
        w.calls.push(`withLabel ${label}`);
        if (w.failList > 0) { w.failList--; throw new Error("list boom"); }
        return [...issues].filter(([, i]) => i.state === "closed" && i.labels.includes(label)).map(([n]) => n);
      },
      async listClosedIssuesSince(since: Date): Promise<ClosedIssue[]> {
        w.calls.push("since");
        w.since.push(since);
        if (w.failList > 0) { w.failList--; throw new Error("list boom"); }
        return [...issues].filter(([, i]) => i.state === "closed").map(([number, i]) => ({ number, closedAt: i.closedAt, labels: [...i.labels] }));
      },
      async getIssue(n: number) {
        w.calls.push(`get ${n}`);
        const status = w.gone.get(n);
        if (status !== undefined) throw new GitHubError("gone", status);
        const i = issues.get(n)!;
        return { state: i.state, labels: [...i.labels] };
      },
      async removeLabel(n: number, label: string) {
        if (w.rateLimitRemove) throw new GitHubError("limit", 403, { remaining: 0 });
        const left = w.failRemove.get(n) ?? 0;
        if (left > 0) { w.failRemove.set(n, left - 1); throw new Error("remove boom"); }
        w.removes.push(`${n} ${label}`);
        const i = issues.get(n)!;
        i.labels = i.labels.filter((l) => l !== label);
      },
    } as unknown as GitHubClient,
  };
  const logs: Record<string, unknown>[] = [];
  const cleanup = createClosedLabelCleanup({ client: async () => w.client, now: () => new Date(clock), log: (r) => logs.push(r) });
  return { w, logs, cleanup, run: () => cleanup.runCycle(STEPS), tick: (ms: number) => { clock += ms; } };
}

describe("cleanupLabels", () => {
  test("step labels, paused and need-input; never misses; no duplicates", () => {
    expect(cleanupLabels(["centaur:build", "centaur:build", "centaur:paused"])).toEqual(["centaur:build", "centaur:paused", "centaur:need-input"]);
    expect(cleanupLabels(STEPS)).not.toContain("centaur:misses");
  });
});

describe("closed issues lose Centaur's labels", () => {
  test("AC-1/AC-7: the first cycle sweeps old closed issues, including the start step's label", async () => {
    const s = setup();
    s.w.add(1, ["centaur:review"]);
    s.w.add(2, ["centaur:triage"]);
    expect((await s.run()).cleaned).toEqual([1, 2]);
    expect(s.w.issues.get(1)!.labels).toEqual([]);
    expect(s.w.issues.get(2)!.labels).toEqual([]);
    expect(s.logs).toContainEqual({ event: "labels_removed", issue: 1, labels: ["centaur:review"] });
  });

  test("AC-1: an issue closed after the sweep is cleaned by the next cycle, whatever closed it", async () => {
    const s = setup();
    await s.run();
    s.tick(60_000);
    s.w.add(3, ["centaur:review"], { closedAt: new Date(T0 + 30_000).toISOString() }); // merged
    s.w.add(4, ["centaur:build"], { closedAt: new Date(T0 + 40_000).toISOString() }); // closed by a person
    expect((await s.run()).cleaned).toEqual([3, 4]);
    expect(s.w.calls.filter((c) => c === "since")).toHaveLength(1);
    expect(s.w.since[0]!.getTime()).toBe(T0 - 60_000);
  });

  test("AC-2/AC-3: paused and need-input go; misses and other labels stay", async () => {
    const s = setup();
    s.w.add(5, ["bug", "centaur:paused", "centaur:need-input", "centaur:build", "centaur:misses", "centaur:overdue"]);
    await s.run();
    expect(s.w.issues.get(5)!.labels).toEqual(["bug", "centaur:misses", "centaur:overdue"]);
    expect(s.logs.filter((l) => l["event"] === "labels_removed")).toHaveLength(1);
  });

  test("an old issue that is labelled again later is cleaned too (closedAt is not checked)", async () => {
    const s = setup();
    await s.run();
    s.w.add(6, ["centaur:build"]);
    expect((await s.run()).cleaned).toEqual([6]);
  });

  test("AC-4: an issue reopened after it was listed keeps its labels, and a reopened issue is not touched later", async () => {
    const s = setup();
    s.w.add(7, ["centaur:build"]);
    const list = s.w.client.listClosedIssuesWithLabel.bind(s.w.client);
    s.w.client.listClosedIssuesWithLabel = async (l) => { const r = await list(l); s.w.issues.get(7)!.state = "open"; return r; };
    expect((await s.run()).cleaned).toEqual([]);
    expect(s.w.removes).toEqual([]);
    expect(s.w.issues.get(7)!.labels).toEqual(["centaur:build"]);
    s.tick(60_000);
    expect((await s.run()).cleaned).toEqual([]);
    expect(s.w.issues.get(7)!.labels).toEqual(["centaur:build"]);
  });

  test("AC-6: a closed issue without these labels is no candidate: no write, no log; a second run is idempotent", async () => {
    const s = setup();
    s.w.add(8, ["bug", "centaur:misses"]);
    s.w.add(9, ["centaur:build"]);
    await s.run();
    s.logs.length = 0;
    s.w.removes.length = 0;
    s.tick(60_000);
    expect((await s.run()).cleaned).toEqual([]);
    expect(s.w.removes).toEqual([]);
    expect(s.logs).toEqual([]);
  });

  test("AC-6: a failed removal is logged, others are cleaned, and the next cycle retries it", async () => {
    const s = setup();
    await s.run();
    s.w.add(10, ["centaur:build"]);
    s.w.add(11, ["centaur:build"]);
    s.w.failRemove.set(10, 1);
    s.tick(60_000);
    expect((await s.run()).cleaned).toEqual([11]);
    expect(s.logs).toContainEqual({ issue: 10, error: "remove boom" });
    expect(s.w.issues.get(10)!.labels).toEqual(["centaur:build"]);
    s.tick(60_000);
    expect((await s.run()).cleaned).toEqual([10]);
    expect(s.w.issues.get(10)!.labels).toEqual([]);
  });

  test("AC-6: an issue that is gone (404/410) is logged once and not retried", async () => {
    for (const status of [404, 410]) {
      const s = setup();
      s.w.add(20, ["centaur:build"]);
      s.w.gone.set(20, status);
      expect((await s.run()).cleaned).toEqual([]);
      expect(s.logs).toEqual([{ issue: 20, error: "gone" }]);
      s.w.issues.delete(20); // really gone: no listing returns it, only a retry could
      s.tick(60_000);
      await s.run();
      expect(s.w.calls.filter((c) => c === "get 20")).toHaveLength(1);
      expect(s.logs).toHaveLength(1);
    }
  });

  test("AC-6: a failure on the second of two labels still logs the one removed, and retries", async () => {
    const s = setup();
    s.w.add(12, ["centaur:build", "centaur:paused"]);
    s.w.client.removeLabel = (async (n: number, l: string) => { if (l === "centaur:paused") throw new Error("boom2"); s.w.issues.get(n)!.labels = s.w.issues.get(n)!.labels.filter((x) => x !== l); }) as GitHubClient["removeLabel"];
    await s.run();
    expect(s.logs).toContainEqual({ event: "labels_removed", issue: 12, labels: ["centaur:build"] });
    expect(s.logs).toContainEqual({ issue: 12, error: "boom2" });
  });

  test("AC-6: a rate limit is rethrown and leaves the rest to the next cycle's sweep", async () => {
    const s = setup();
    s.w.add(13, ["centaur:build"]);
    s.w.add(14, ["centaur:build"]);
    s.w.rateLimitRemove = true;
    await expect(s.run()).rejects.toBeInstanceOf(GitHubError);
    s.w.rateLimitRemove = false;
    expect((await s.run()).cleaned).toEqual([13, 14]);
    expect(s.w.calls.filter((c) => c === "since")).toHaveLength(0);
  });

  test("AC-6: a failing listing is thrown; the sweep runs again next time", async () => {
    const s = setup();
    s.w.add(15, ["centaur:build"]);
    s.w.failList = 1;
    await expect(s.run()).rejects.toThrow("list boom");
    expect((await s.run()).cleaned).toEqual([15]);
  });

  test("a restart (new cleanup object) sweeps again", async () => {
    const s = setup();
    await s.run();
    s.w.add(16, ["centaur:build"], { closedAt: new Date(T0 - 5 * DAY).toISOString() });
    // not seen by the window of the same object only if it is not in the since listing; the fake lists all, so use a new object
    const again = createClosedLabelCleanup({ client: async () => s.w.client, now: () => new Date(T0), log: () => {} });
    const before = s.w.calls.length;
    expect((await again.runCycle(STEPS)).cleaned).toEqual([16]);
    expect(s.w.calls.slice(before).some((c) => c.startsWith("withLabel"))).toBe(true);
  });
});
