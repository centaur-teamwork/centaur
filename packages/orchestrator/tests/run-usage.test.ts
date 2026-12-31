import { describe, expect, test } from "vitest";
import { checkUsageKey } from "@centaur/ai-proxy/job-key";
import { httpUsageSource, jobName, parseJobUsage, proxyJobId } from "../src/index.js";

const SECRET = "0123456789abcdef".repeat(4);
const record = {
  job: "pi-x", turns: 3, refused: 1, retried: 0,
  tokens: { input: 1, cacheRead: 2, cacheWrite: 3, output: 4 },
  spend: { usd: 0.5, chargedUsd: 0.5, computedUsd: 0, chargedRequests: 3, computedRequests: 0 },
  limitUsd: 5, firstAt: "2026-01-01T00:00:00.000Z", lastAt: "2026-01-01T00:01:00.000Z",
};
const NOW = new Date("2026-01-01T00:05:00Z");
const reply = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

function source(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const logs: string[] = [];
  const calls: { url: string; init: RequestInit }[] = [];
  const s = httpUsageSource({
    url: "http://proxy:8080/", jobKeySecret: SECRET, now: () => NOW, log: (l) => logs.push(l),
    fetch: (async (url: string, init: RequestInit) => (calls.push({ url, init }), respond(url, init))) as unknown as typeof fetch,
  });
  return { s, logs, calls };
}

describe("proxyJobId", () => {
  test("is the job name without its prefix behind pi-, the ID the job starter gives its key", () => {
    const name = jobName(111, "build", 2, "42").name;
    expect(proxyJobId(111, "build", 2, 42)).toBe(`pi-${name.replace(/^centaur-/, "")}`);
    expect(proxyJobId(111, "build", 2, "42")).toMatch(/^pi-111-build-r2-[0-9a-f]{6}$/);
  });
});

describe("httpUsageSource", () => {
  test("reads a record with a usage key valid for the job for five minutes", async () => {
    const { s, calls } = source(() => reply(200, record));
    const u = await s.read("pi-x");
    expect(u).toMatchObject({ turns: 3, refused: 1, retried: 0, limitUsd: 5, firstAt: Date.parse("2026-01-01T00:00:00Z"), tokens: { cacheRead: 2, cacheWrite: 3 } });
    expect(calls[0]!.url).toBe("http://proxy:8080/usage/pi-x");
    const key = String((calls[0]!.init.headers as Record<string, string>)["authorization"]).replace("Bearer ", "");
    expect(checkUsageKey(SECRET, key, NOW.getTime() / 1000 + 299)).toBe("pi-x");
    expect(checkUsageKey(SECRET, key, NOW.getTime() / 1000 + 301)).toBeUndefined();
  });

  test("never throws: 404 (no log), other statuses, network errors, bad bodies all give undefined", async () => {
    const cases: [string, () => Response | Promise<Response>, boolean][] = [
      ["404", () => reply(404, "no"), false],
      ["401", () => reply(401, "no"), true],
      ["500", () => reply(500, "no"), true],
      ["not JSON", () => reply(200, "<html>"), true],
      ["negative number", () => reply(200, { ...record, turns: -1 }), true],
      ["missing field", () => reply(200, { ...record, tokens: { input: 1 } }), true],
      ["string number", () => reply(200, { ...record, refused: "1" }), true],
      ["network error", () => { throw new Error("connect ECONNREFUSED"); }, true],
    ];
    for (const [name, respond, logged] of cases) {
      const { s, logs } = source(respond);
      expect(await s.read("pi-x"), name).toBeUndefined();
      expect(logs.length, name).toBe(logged ? 1 : 0);
      expect(logs.join(), name).not.toContain("cu1.");
    }
  });

  test("gives up after the timeout", async () => {
    const logs: string[] = [];
    const s = httpUsageSource({
      url: "http://proxy:8080", jobKeySecret: SECRET, timeoutMs: 20, log: (l) => logs.push(l),
      fetch: ((_u: string, init: RequestInit) => new Promise((_r, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch,
    });
    expect(await s.read("pi-x")).toBeUndefined();
    expect(logs).toHaveLength(1);
  });
});

describe("parseJobUsage", () => {
  test("rejects non-finite numbers and wrong shapes", () => {
    expect(parseJobUsage(record)).toBeDefined();
    expect(parseJobUsage({ ...record, limitUsd: null })).toBeUndefined();
    expect(parseJobUsage(null)).toBeUndefined();
    expect(parseJobUsage([])).toBeUndefined();
  });
});
