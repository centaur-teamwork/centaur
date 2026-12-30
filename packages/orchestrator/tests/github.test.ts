import { describe, expect, test } from "vitest";
import { createGitHubClient } from "../src/index.js";

const TOKEN = "ghs_secret_token_123";
const BASE = "https://api.github.com/repos/o/r";

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function fake(responses: Array<{ status?: number; body?: unknown; link?: string }>) {
  const calls: Recorded[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      method: init.method!,
      headers: init.headers as Record<string, string>,
      body: init.body as string | undefined,
    });
    const r = responses[calls.length - 1] ?? {};
    const headers = new Headers();
    if (r.link) headers.set("link", r.link);
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers });
  }) as unknown as typeof fetch;
  return { calls, client: createGitHubClient({ token: TOKEN, repository: "o/r", fetch: f }) };
}

const raw = (id: number, login: string, type: string, body: string) => ({
  id,
  created_at: `2026-01-0${id}T10:00:00Z`,
  html_url: `https://github.com/o/r/issues/5#issuecomment-${id}`,
  user: { login, type },
  body,
});

describe("listComments", () => {
  test("follows pages in order, maps fields, sends headers", async () => {
    const next = `${BASE}/issues/5/comments?per_page=100&page=2`;
    const { calls, client } = fake([
      { body: [raw(1, "ann", "User", "a")], link: `<${next}>; rel="next", <${BASE}/x>; rel="last"` },
      { body: [raw(2, "centaur[bot]", "Bot", "b")] },
    ]);
    expect(await client.listComments(5)).toEqual([
      { id: 1, url: "https://github.com/o/r/issues/5#issuecomment-1", author: "ann", isApp: false, body: "a", createdAt: "2026-01-01T10:00:00Z" },
      { id: 2, url: "https://github.com/o/r/issues/5#issuecomment-2", author: "centaur[bot]", isApp: true, body: "b", createdAt: "2026-01-02T10:00:00Z" },
    ]);
    expect(calls.map((c) => c.url)).toEqual([`${BASE}/issues/5/comments?per_page=100`, next]);
    for (const c of calls) {
      expect(c.method).toBe("GET");
      expect(c.headers).toMatchObject({
        Authorization: `Bearer ${TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "centaur-orchestrator",
      });
    }
  });

  test("does not follow a next URL on another host", async () => {
    const { calls, client } = fake([
      { body: [raw(1, "ann", "User", "a")], link: `<https://evil.example/repos/o/r/issues/5/comments>; rel="next"` },
    ]);
    expect(await client.listComments(5)).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });
});

describe("listIssueEvents", () => {
  test("follows pages and keeps only id, event, label, actor and time", async () => {
    const next = `${BASE}/issues/5/events?per_page=100&page=2`;
    const { calls, client } = fake([
      { body: [{ id: 11, event: "labeled", label: { name: "centaur:triage", color: "fff" }, actor: { login: "ann", type: "User" }, created_at: "2026-01-01T10:00:00Z", extra: 1 }], link: `<${next}>; rel="next"` },
      { body: [{ id: 12, event: "closed", actor: null, created_at: "2026-01-02T10:00:00Z" }] },
    ]);
    expect(await client.listIssueEvents(5)).toEqual([
      { id: 11, event: "labeled", label: "centaur:triage", actor: "ann", createdAt: "2026-01-01T10:00:00Z" },
      { id: 12, event: "closed", label: "", actor: "", createdAt: "2026-01-02T10:00:00Z" },
    ]);
    expect(calls.map((c) => c.url)).toEqual([`${BASE}/issues/5/events?per_page=100`, next]);
    await expect(client.listIssueEvents(0)).rejects.toThrow();
  });
});

const SHA = "c".repeat(40);
const run = (conclusion: string | null, status = "completed") => ({ status, conclusion });
const checks = (runs: unknown[], state: string, total: number) => [{ body: { check_runs: runs } }, { body: { state, total_count: total } }];

describe("getChecks", () => {
  test.each([
    ["failure run", [run("failure"), run("success")], "success", 1, "failed"],
    ["timed_out", [run("timed_out")], "success", 0, "failed"],
    ["cancelled", [run("cancelled")], "pending", 0, "failed"],
    ["action_required", [run("action_required")], "pending", 0, "failed"],
    ["startup_failure", [run("startup_failure")], "pending", 0, "failed"],
    ["status failure", [run("success")], "failure", 1, "failed"],
    ["status error", [], "error", 1, "failed"],
    ["run in progress", [run(null, "in_progress"), run("success")], "pending", 0, "pending"],
    ["run queued", [run(null, "queued")], "pending", 0, "pending"],
    ["pending status", [run("success")], "pending", 1, "pending"],
    ["runs passed", [run("success"), run("skipped"), run("neutral")], "pending", 0, "passed"],
    ["status only", [], "success", 2, "passed"],
    ["nothing", [], "pending", 0, "none"],
  ])("%s", async (_n, runs, state, total, expected) => {
    const { calls, client } = fake(checks(runs, state, total));
    expect(await client.getChecks(SHA)).toBe(expected);
    expect(calls.map((c) => c.url)).toEqual([`${BASE}/commits/${SHA}/check-runs?per_page=100`, `${BASE}/commits/${SHA}/status`]);
  });

  test("reads every page of check runs", async () => {
    const next = `${BASE}/commits/${SHA}/check-runs?per_page=100&page=2`;
    const { calls, client } = fake([
      { body: { check_runs: [run("success")] }, link: `<${next}>; rel="next"` },
      { body: { check_runs: [run("failure")] } },
      { body: { state: "pending", total_count: 0 } },
    ]);
    expect(await client.getChecks(SHA)).toBe("failed");
    expect(calls).toHaveLength(3);
  });

  test("rejects a bad SHA", async () => {
    const { calls, client } = fake([]);
    for (const bad of ["abc", "A".repeat(40), `${"a".repeat(39)}/`, ""]) await expect(client.getChecks(bad)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe("findPullRequest", () => {
  const pull = (o: object) => ({ number: 7, state: "open", merged_at: null, head: { sha: SHA }, ...o });

  test("maps the pull request and the head author", async () => {
    const { calls, client } = fake([{ body: [pull({})] }, { body: { author: { login: "bot[bot]" } } }]);
    expect(await client.findPullRequest("centaur/issue-5")).toEqual({ number: 7, state: "open", head: SHA, headAuthor: "bot[bot]" });
    expect(calls.map((c) => c.url)).toEqual([
      `${BASE}/pulls?head=o%3Acentaur%2Fissue-5&state=all&sort=created&direction=desc&per_page=1`,
      `${BASE}/commits/${SHA}`,
    ]);
  });

  test("merged_at makes it merged; closed stays closed; no linked author is empty", async () => {
    const a = fake([{ body: [pull({ state: "closed", merged_at: "2024-01-01T00:00:00Z" })] }, { body: { author: null } }]);
    expect(await a.client.findPullRequest("b")).toMatchObject({ state: "merged", headAuthor: "" });
    const b = fake([{ body: [pull({ state: "closed" })] }, { body: {} }]);
    expect(await b.client.findPullRequest("b")).toMatchObject({ state: "closed", headAuthor: "" });
  });

  test("returns nothing without a match, and refuses unsafe branches", async () => {
    const { calls, client } = fake([{ body: [] }]);
    expect(await client.findPullRequest("centaur/issue-5")).toBeUndefined();
    expect(calls).toHaveLength(1);
    for (const bad of ["", "a&b", "a b", "../x", "a#b", "a?b=1"]) await expect(client.findPullRequest(bad)).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});

describe("getIssue", () => {
  test("maps state and label names", async () => {
    const { calls, client } = fake([
      { body: { state: "closed", labels: [{ name: "a" }, "b", { name: null }] } },
      { body: { state: "open" } },
    ]);
    expect(await client.getIssue(5)).toEqual({ state: "closed", labels: ["a", "b"] });
    expect(await client.getIssue(5)).toEqual({ state: "open", labels: [] });
    expect(calls[0]).toMatchObject({ method: "GET", url: `${BASE}/issues/5` });
    await expect(client.getIssue(0)).rejects.toThrow();
  });
});

describe("writes", () => {
  test("post comment", async () => {
    const { calls, client } = fake([{ body: raw(9, "centaur[bot]", "Bot", "hi") }]);
    expect(await client.postComment(5, "hi")).toEqual({ id: 9, url: "https://github.com/o/r/issues/5#issuecomment-9" });
    expect(calls[0]).toMatchObject({ method: "POST", url: `${BASE}/issues/5/comments`, body: '{"body":"hi"}' });
  });

  test("edit comment", async () => {
    const { calls, client } = fake([{}]);
    await client.editComment(9, "new");
    expect(calls[0]).toMatchObject({ method: "PATCH", url: `${BASE}/issues/comments/9`, body: '{"body":"new"}' });
  });

  test("add label", async () => {
    const { calls, client } = fake([{}]);
    await client.addLabel(5, "bug");
    expect(calls[0]).toMatchObject({ method: "POST", url: `${BASE}/issues/5/labels`, body: '{"labels":["bug"]}' });
  });

  test("remove label: encodes the name, treats 404 as success, fails otherwise", async () => {
    const { calls, client } = fake([{}, { status: 404 }, { status: 500 }]);
    await client.removeLabel(5, "centaur:need-input");
    await client.removeLabel(5, "x");
    expect(calls[0]).toMatchObject({ method: "DELETE", url: `${BASE}/issues/5/labels/centaur%3Aneed-input` });
    await expect(client.removeLabel(5, "x")).rejects.toThrow("500");
    await expect(client.removeLabel(0, "x")).rejects.toThrow();
  });

  test("get permission: reads role, maps 404 to none, fails otherwise", async () => {
    const { calls, client } = fake([
      { body: { permission: "write", role_name: "write" } },
      { body: { permission: "write", role_name: "maintain" } },
      { status: 404 },
      { body: { permission: "weird" } },
      { status: 500 },
    ]);
    expect(await client.getPermission("maya")).toBe("write");
    expect(await client.getPermission("mo")).toBe("maintain");
    expect(await client.getPermission("ghost")).toBe("none");
    expect(await client.getPermission("odd")).toBe("none");
    await expect(client.getPermission("boom")).rejects.toThrow("500");
    expect(await client.getPermission("../x")).toBe("none");
    expect(calls[0]).toMatchObject({ method: "GET", url: `${BASE}/collaborators/maya/permission` });
    expect(calls).toHaveLength(5);
  });

  test("close issue", async () => {
    const { calls, client } = fake([{}, {}]);
    await client.closeIssue(5, "not_planned");
    await client.closeIssue(5, "completed");
    expect(calls[0]).toMatchObject({
      method: "PATCH",
      url: `${BASE}/issues/5`,
      body: '{"state":"closed","state_reason":"not_planned"}',
    });
    expect(calls[1]!.body).toBe('{"state":"closed","state_reason":"completed"}');
  });
});

describe("errors", () => {
  test("404 names method, path and status, not the token", async () => {
    const { client } = fake([{ status: 404 }]);
    const error = await client.postComment(5, "x").catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("POST");
    expect(message).toContain("/repos/o/r/issues/5/comments");
    expect(message).toContain("404");
    expect(message).not.toContain(TOKEN);
  });

  test("bad repository or id throws", async () => {
    const f = (async () => new Response("{}")) as unknown as typeof fetch;
    for (const repository of ["", "o", "o/r/x", "o/..", "../r", "o r/x"]) {
      expect(() => createGitHubClient({ token: TOKEN, repository, fetch: f })).toThrow();
    }
    const client = createGitHubClient({ token: TOKEN, repository: "o/r", fetch: f });
    await expect(client.listComments(0)).rejects.toThrow();
    await expect(client.postComment(1.5, "x")).rejects.toThrow();
    await expect(client.editComment(-1, "x")).rejects.toThrow();
    await expect(client.addLabel(Number.NaN, "x")).rejects.toThrow();
    await expect(client.closeIssue(0, "completed")).rejects.toThrow();
  });
});
