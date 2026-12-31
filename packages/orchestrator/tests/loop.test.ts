import { describe, expect, test } from "vitest";
import { GitHubError, createTokenSource, isRateLimited, parseInterval, runLoop } from "../src/index.js";
import type { KubeObject, LoopDeps } from "../src/index.js";

const T0 = Date.parse("2026-01-01T00:00:00Z");

function harness(over: Partial<LoopDeps> & { cycles?: number } = {}) {
  const abort = new AbortController();
  let clock = T0;
  const logs: Record<string, unknown>[] = [];
  const sleeps: number[] = [];
  const events: string[] = [];
  const maxCycles = over.cycles ?? 1;
  const deps: LoopDeps = {
    stepLabels: ["centaur:triage", "centaur:build"],
    intervalMs: 60_000,
    listIssuesWithLabel: async () => [],
    listJobs: async () => [],
    pass: async (n) => ({ outcome: "none", n }),
    now: () => new Date(clock),
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
      if (sleeps.length >= maxCycles) abort.abort();
    },
    signal: abort.signal,
    log: (r) => logs.push(r),
    ...over,
  };
  return { deps, abort, logs, sleeps, events, tick: (ms: number) => { clock += ms; }, run: () => runLoop(deps) };
}
const job = (n: unknown, name = "j"): KubeObject => ({ apiVersion: "batch/v1", kind: "Job", metadata: { name, labels: n === undefined ? {} : { "centaur-issue": n } } }) as KubeObject;
const rl = (over: { status?: number; remaining?: number; retryAfterSeconds?: number; resetAt?: Date } = {}) => {
  const { status, ...limit } = over;
  return new GitHubError("GitHub GET /x failed with status 403", status ?? 403, { remaining: 0, ...limit });
};

describe("runLoop cycle", () => {
  test("AC-3: queries each step label, passes issues in ascending order, logs report", async () => {
    const asked: string[] = [];
    const passed: number[] = [];
    const h = harness({
      listIssuesWithLabel: async (l) => { asked.push(l); return l === "centaur:triage" ? [9, 3] : [5]; },
      pass: async (n) => { passed.push(n); return { n }; },
    });
    await h.run();
    expect(asked).toEqual(["centaur:triage", "centaur:build"]);
    expect(passed).toEqual([3, 5, 9]);
    expect(h.logs.filter((l) => "report" in l).map((l) => l["issue"])).toEqual([3, 5, 9]);
    expect(h.logs.find((l) => l["event"] === "cycle_end")).toMatchObject({ issues: 3, ms: 0 });
    expect(h.logs.every((l) => typeof l["time"] === "string")).toBe(true);
  });

  test("AC-4: issues with only a job are passed; bad job labels are logged and skipped", async () => {
    const passed: number[] = [];
    const h = harness({
      listJobs: async (): Promise<KubeObject[]> => [job("7"), job("x", "bad1"), job(undefined, "bad2"), job("0", "bad3"), job("12345678901234567890", "bad4"), job(5 as unknown as string, "bad5")],
      pass: async (n) => { passed.push(n); },
    });
    await h.run();
    expect(passed).toEqual([7]);
    const errors = h.logs.filter((l) => "error" in l).map((l) => String(l["error"]));
    expect(errors).toHaveLength(5);
    expect(errors[0]).toContain("bad1");
  });

  test("AC-5: an issue found by both sources is passed once; passes run one at a time", async () => {
    let active = 0;
    let maxActive = 0;
    const passed: number[] = [];
    const h = harness({
      listIssuesWithLabel: async (l) => (l === "centaur:triage" ? [4, 2] : [2, 4]),
      listJobs: async (): Promise<KubeObject[]> => [job("4"), job("2")],
      pass: async (n) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        passed.push(n);
        active--;
      },
    });
    await h.run();
    expect(passed).toEqual([2, 4]);
    expect(maxActive).toBe(1);
  });

  test("AC-6: a throwing pass is logged (message only) and the cycle goes on", async () => {
    const passed: number[] = [];
    const h = harness({
      listIssuesWithLabel: async () => [1, 2, 3],
      pass: async (n) => { passed.push(n); if (n === 2) throw new Error("boom"); },
    });
    await h.run();
    expect(passed).toEqual([1, 2, 3]);
    expect(h.logs).toContainEqual(expect.objectContaining({ issue: 2, error: "boom" }));
    expect(JSON.stringify(h.logs)).not.toContain("stack");
  });

  test("AC-6: a failing listing is logged, the cycle ends, and the next cycle runs after one interval", async () => {
    let calls = 0;
    const h = harness({
      cycles: 2,
      listIssuesWithLabel: async () => { calls++; throw new Error("list failed"); },
    });
    await h.run();
    expect(calls).toBe(2);
    expect(h.sleeps).toEqual([60_000, 60_000]);
    expect(h.logs.filter((l) => l["event"] === "cycle_end")).toHaveLength(2);
    expect(h.logs.filter((l) => l["error"] === "list failed")).toHaveLength(2);
  });

  test("AC-6: a failing job listing or a throwing non-Error is a cycle error too", async () => {
    const h = harness({ listJobs: async () => { throw "plain"; } });
    await h.run();
    expect(h.logs).toContainEqual(expect.objectContaining({ error: "plain" }));
    expect(h.sleeps).toEqual([60_000]);
  });

  test("a throwing log function and a throwing sleep do not stop the loop", async () => {
    let n = 0;
    const abort = new AbortController();
    const h = harness({
      log: () => { throw new Error("log broke"); },
      sleep: async () => { if (++n === 2) abort.abort(); throw new Error("sleep broke"); },
      signal: abort.signal,
    });
    await h.run();
    expect(n).toBe(2);
  });

  test("the sleep is the interval after a cycle; cycles do not overlap", async () => {
    const order: string[] = [];
    const h = harness({
      cycles: 2,
      intervalMs: 15_000,
      listIssuesWithLabel: async (l) => { if (l === "centaur:triage") order.push("list"); return l === "centaur:triage" ? [1] : []; },
      pass: async () => { order.push("pass"); },
      sleep: async (ms) => { order.push(`sleep ${ms}`); if (order.filter((o) => o.startsWith("sleep")).length === 2) h.abort.abort(); },
    });
    await h.run();
    expect(order).toEqual(["list", "pass", "sleep 15000", "list", "pass", "sleep 15000"]);
  });
});

describe("runLoop rate limits (AC-10)", () => {
  test("stops the cycle at the first rate-limited pass and sleeps until the reset", async () => {
    const passed: number[] = [];
    const h = harness({
      listIssuesWithLabel: async () => [1, 2, 3],
      pass: async (n) => { passed.push(n); if (n === 2) throw rl({ resetAt: new Date(T0 + 5 * 60_000) }); },
    });
    await h.run();
    expect(passed).toEqual([1, 2]);
    expect(h.sleeps).toEqual([5 * 60_000]);
    expect(h.logs).toContainEqual(expect.objectContaining({ event: "rate_limited", waitMs: 300_000 }));
    expect(h.logs.at(-1)).toMatchObject({ event: "stopping" });
  });

  test("takes the later of retry-after and reset, capped at 15 minutes", async () => {
    const run = async (e: GitHubError) => {
      const h = harness({ listIssuesWithLabel: async () => [1], pass: async () => { throw e; } });
      await h.run();
      return h.sleeps[0];
    };
    expect(await run(rl({ retryAfterSeconds: 120, resetAt: new Date(T0 + 30_000) }))).toBe(120_000);
    expect(await run(rl({ retryAfterSeconds: 10, resetAt: new Date(T0 + 200_000) }))).toBe(200_000);
    expect(await run(new GitHubError("m", 429, { retryAfterSeconds: 7200 }))).toBe(900_000);
    expect(await run(rl({ resetAt: new Date(T0 + 7_200_000) }))).toBe(900_000);
  });

  test("a reset in the past, or neither header, gives the plain interval", async () => {
    const run = async (e: GitHubError) => {
      const h = harness({ listIssuesWithLabel: async () => [1], pass: async () => { throw e; } });
      await h.run();
      return h.sleeps[0];
    };
    expect(await run(rl({ resetAt: new Date(T0 - 60_000) }))).toBe(60_000);
    expect(await run(rl({}))).toBe(60_000);
  });

  test("rate limit while listing ends the cycle and waits", async () => {
    const h = harness({ listIssuesWithLabel: async () => { throw rl({ retryAfterSeconds: 200 }); } });
    await h.run();
    expect(h.sleeps).toEqual([200_000]);
    expect(h.logs).toContainEqual(expect.objectContaining({ event: "rate_limited", waitMs: 200_000 }));
  });

  test("403 and 429 without the headers are ordinary errors: the cycle goes on", async () => {
    const passed: number[] = [];
    const h = harness({
      listIssuesWithLabel: async () => [1, 2],
      pass: async (n) => { passed.push(n); throw new GitHubError("GitHub GET /x failed with status 429", n === 1 ? 429 : 403, {}); },
    });
    await h.run();
    expect(passed).toEqual([1, 2]);
    expect(h.sleeps).toEqual([60_000]);
    expect(h.logs.some((l) => l["event"] === "rate_limited")).toBe(false);
  });

  test("a rate wait longer than the interval is used; a shorter one is not", async () => {
    const h = harness({ intervalMs: 20 * 60_000, listIssuesWithLabel: async () => [1], pass: async () => { throw rl({ retryAfterSeconds: 60 }); } });
    await h.run();
    expect(h.sleeps).toEqual([20 * 60_000]);
  });

  test("isRateLimited table", () => {
    const e = (status: number, rateLimit?: GitHubError["rateLimit"]) => new GitHubError("m", status, rateLimit);
    expect(isRateLimited(e(403, { remaining: 0 }))).toBe(true);
    expect(isRateLimited(e(403, { retryAfterSeconds: 5 }))).toBe(true);
    expect(isRateLimited(e(429, { remaining: 0 }))).toBe(true);
    expect(isRateLimited(e(429, { retryAfterSeconds: 0 }))).toBe(true);
    expect(isRateLimited(e(403, { remaining: 3 }))).toBe(false);
    expect(isRateLimited(e(403, {}))).toBe(false);
    expect(isRateLimited(e(403))).toBe(false);
    expect(isRateLimited(e(429))).toBe(false);
    expect(isRateLimited(e(500, { remaining: 0 }))).toBe(false);
    expect(isRateLimited(new Error("x"))).toBe(false);
    expect(isRateLimited("x")).toBe(false);
  });
});

describe("runLoop stopping (AC-11)", () => {
  test("a signal during a pass lets it finish, starts no other pass and runs no other cycle", async () => {
    const started: number[] = [];
    const finished: number[] = [];
    const h = harness({
      listIssuesWithLabel: async () => [1, 2],
      pass: async (n) => {
        started.push(n);
        if (n === 1) h.abort.abort();
        await Promise.resolve();
        finished.push(n);
      },
    });
    await h.run();
    expect(started).toEqual([1]);
    expect(finished).toEqual([1]);
    expect(h.sleeps).toEqual([]);
    expect(h.logs.at(-1)).toMatchObject({ event: "stopping" });
  });

  test("a signal during the sleep returns without another cycle", async () => {
    let lists = 0;
    const h = harness({
      listIssuesWithLabel: async () => { lists++; return []; },
      sleep: async () => { h.abort.abort(); },
    });
    await h.run();
    expect(lists).toBe(2); // the two step labels of one cycle
    expect(h.logs.at(-1)).toMatchObject({ event: "stopping" });
  });

  test("already aborted: no cycle at all", async () => {
    let lists = 0;
    const h = harness({ listIssuesWithLabel: async () => { lists++; return []; } });
    h.abort.abort();
    await h.run();
    expect(lists).toBe(0);
  });
});

describe("createTokenSource (AC-7)", () => {
  const MIN = 60_000;
  function source(ttlMs: number) {
    let now = T0;
    let mints = 0;
    let fail = false;
    const seen: string[] = [];
    const s = createTokenSource({
      mint: async () => {
        if (fail) throw new Error("mint failed");
        mints++;
        return { token: `t${mints}`, expiresAt: new Date(now + ttlMs) };
      },
      now: () => new Date(now),
      onToken: (t) => seen.push(t),
    });
    return { s, advance: (ms: number) => { now += ms; }, mints: () => mints, setFail: (f: boolean) => { fail = f; }, seen };
  }

  test("mints once, reuses while 10 minutes or more remain, renews below that", async () => {
    const t = source(60 * MIN);
    expect(await t.s.get()).toBe("t1");
    t.advance(50 * MIN);
    expect(await t.s.get()).toBe("t1"); // exactly 10 minutes left
    t.advance(1);
    expect(await t.s.get()).toBe("t2");
    expect(t.mints()).toBe(2);
    expect(t.seen).toEqual(["t1", "t2"]);
  });

  test("a token that expires in under 10 minutes is renewed on every call", async () => {
    const t = source(5 * MIN);
    await t.s.get();
    await t.s.get();
    expect(t.mints()).toBe(2);
  });

  test("a failed mint is thrown, nothing is cached, and the next call tries again; a failed renewal keeps nothing stale", async () => {
    const t = source(60 * MIN);
    t.setFail(true);
    await expect(t.s.get()).rejects.toThrow("mint failed");
    t.setFail(false);
    expect(await t.s.get()).toBe("t1");
    t.advance(55 * MIN);
    t.setFail(true);
    await expect(t.s.get()).rejects.toThrow("mint failed");
    t.setFail(false);
    expect(await t.s.get()).toBe("t2");
  });
});

describe("parseInterval (AC-2)", () => {
  test("accepts s, m, h, d from 15s", () => {
    expect(parseInterval("15s")).toBe(15_000);
    expect(parseInterval("1m")).toBe(60_000);
    expect(parseInterval("2h")).toBe(7_200_000);
    expect(parseInterval("1d")).toBe(86_400_000);
    expect(parseInterval("90s")).toBe(90_000);
  });
  test("rejects below 15s and invalid text", () => {
    for (const bad of ["14s", "0s", "0m", "", "1", "m", "1x", "1.5m", "-1m", " 1m", "1m ", "1M", "99999999999999999999d"]) {
      expect(() => parseInterval(bad), bad).toThrow();
    }
  });
});

describe("runLoop prepare (config reload)", () => {
  test("prepare false: no_config is logged, nothing is listed or passed, and the loop still sleeps and ends the cycle", async () => {
    let listed = 0;
    const h = harness({ cycles: 2, prepare: async () => false, listIssuesWithLabel: async () => { listed++; return [1]; }, listJobs: async () => { listed++; return []; } });
    await h.run();
    expect(listed).toBe(0);
    expect(h.logs.filter((l) => l["event"] === "no_config")).toHaveLength(2);
    expect(h.logs.filter((l) => l["event"] === "cycle_end")).toHaveLength(2);
    expect(h.logs.some((l) => "error" in l)).toBe(false);
    expect(h.sleeps).toEqual([60_000, 60_000]);
  });

  test("a throwing prepare is logged as an error and passes nothing", async () => {
    const h = harness({ prepare: async () => { throw new Error("boom"); }, listIssuesWithLabel: async () => [1] });
    await h.run();
    expect(h.logs.find((l) => "error" in l)).toMatchObject({ error: "boom" });
    expect(h.logs.some((l) => "report" in l)).toBe(false);
  });

  test("stepLabels as a function is read each cycle, after prepare", async () => {
    let labels = ["centaur:x"];
    let calls = 0;
    const asked: string[] = [];
    const h = harness({
      cycles: 2,
      stepLabels: () => labels,
      prepare: async () => { labels = [calls++ === 0 ? "centaur:a" : "centaur:b"]; return true; },
      listIssuesWithLabel: async (l) => { asked.push(l); return []; },
    });
    await h.run();
    expect(asked).toEqual(["centaur:a", "centaur:b"]);
  });

  test("AC-11: a prepare that turns true after being false lets the next cycle pass issues", async () => {
    let good = false;
    const passed: number[] = [];
    const h = harness({
      cycles: 2,
      prepare: async () => good,
      listIssuesWithLabel: async (l) => (l === "centaur:build" ? [4] : []),
      pass: async (n) => { passed.push(n); return {}; },
      sleep: async () => { good = true; },
    });
    let n = 0;
    h.deps.sleep = async () => { good = true; if (++n >= 2) h.abort.abort(); };
    await h.run();
    expect(passed).toEqual([4]);
  });
});

describe("runLoop retrospectives", () => {
  const retro = (n: string): KubeObject => ({ apiVersion: "batch/v1", kind: "Job", metadata: { name: "r", labels: { "centaur-issue": n, "centaur-kind": "retrospective" } } }) as KubeObject;

  test("a retrospective job does not make a pass", async () => {
    const passed: number[] = [];
    const h = harness({ listJobs: async () => [retro("7"), job("8")], pass: async (n) => { passed.push(n); } });
    await h.run();
    expect(passed).toEqual([8]);
    expect(h.logs.some((l) => typeof l["error"] === "string")).toBe(false);
  });

  test("retrospectives run once per cycle, after the passes, and the report is logged", async () => {
    const order: string[] = [];
    const h = harness({
      cycles: 2,
      listIssuesWithLabel: async (l) => (l === "centaur:build" ? [3] : []),
      pass: async (n) => { order.push(`pass ${n}`); },
      retrospectives: async () => { order.push("retro"); return { started: [1] }; },
    });
    await h.run();
    expect(order).toEqual(["pass 3", "retro", "pass 3", "retro"]);
    expect(h.logs.find((l) => l["event"] === "retrospectives")).toMatchObject({ report: { started: [1] } });
  });

  test("not on a cycle without a config", async () => {
    let calls = 0;
    const h = harness({ prepare: async () => false, retrospectives: async () => { calls++; } });
    await h.run();
    expect(calls).toBe(0);
  });

  test("an error is logged and the next cycle runs", async () => {
    let calls = 0;
    const h = harness({ cycles: 2, retrospectives: async () => { calls++; throw new Error("boom"); } });
    await h.run();
    expect(calls).toBe(2);
    expect(h.logs.filter((l) => l["error"] === "boom")).toHaveLength(2);
  });

  test("a rate limit sets the wait", async () => {
    const h = harness({ retrospectives: async () => { throw rl({ retryAfterSeconds: 120 }); } });
    await h.run();
    expect(h.sleeps).toEqual([120_000]);
  });
});

describe("runLoop closedLabels", () => {
  test("runs once per cycle, after the retrospectives", async () => {
    const order: string[] = [];
    const h = harness({
      cycles: 2,
      retrospectives: async () => { order.push("retro"); },
      closedLabels: async () => { order.push("closed"); },
    });
    await h.run();
    expect(order).toEqual(["retro", "closed", "retro", "closed"]);
  });

  test("runs without retrospectives; not without a config", async () => {
    let calls = 0;
    await harness({ closedLabels: async () => { calls++; } }).run();
    expect(calls).toBe(1);
    await harness({ prepare: async () => false, closedLabels: async () => { calls++; } }).run();
    expect(calls).toBe(1);
  });

  test("not after a rate limit in a pass", async () => {
    let calls = 0;
    const h = harness({ listIssuesWithLabel: async () => [1], pass: async () => { throw rl({ retryAfterSeconds: 5 }); }, closedLabels: async () => { calls++; } });
    await h.run();
    expect(calls).toBe(0);
  });

  test("not when the signal aborted during the cycle", async () => {
    let calls = 0;
    const h = harness({ closedLabels: async () => { calls++; } });
    h.deps.retrospectives = async () => { h.abort.abort(); };
    await h.run();
    expect(calls).toBe(0);
  });

  test("an error is logged and the cycle ends normally; a rate limit sets the wait", async () => {
    const a = harness({ cycles: 2, closedLabels: async () => { throw new Error("boom"); } });
    await a.run();
    expect(a.logs.filter((l) => l["error"] === "boom")).toHaveLength(2);
    expect(a.logs.filter((l) => l["event"] === "cycle_end")).toHaveLength(2);
    const b = harness({ closedLabels: async () => { throw rl({ retryAfterSeconds: 90 }); } });
    await b.run();
    expect(b.sleeps).toEqual([90_000]);
  });
});
