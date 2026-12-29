import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { loadConfigDir, signHandoff, writeHandoff, jobCode } from "../src/index.js";
import type { ChecksResult, GitHubClient, GitHubComment, HandoffState, PullRequestInfo } from "../src/index.js";
import { main } from "../src/cli.js";
import type { CliIo } from "../src/cli.js";

const TOKEN = "ghs_secrettoken123";
const BOT = "centaur-app[bot]";
const ORCH = "centaur-teamwork-orchestrator[bot]";
const repo = "o/r";
const issue = 12;
const key = new Uint8Array(32).fill(9);
let dir: string;
let cfg: Awaited<ReturnType<typeof loadConfigDir>>;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "centaur-cli-"));
  await cp(new URL("../../../templates/", import.meta.url).pathname, dir, { recursive: true });
  const f = join(dir, "centaur.yaml");
  await writeFile(f, (await readFile(f, "utf8")).replaceAll("<github-username>", "alice"));
  cfg = await loadConfigDir(dir);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

function fake(comments: GitHubComment[]) {
  const f = {
    comments: [...comments], labels: [] as string[], closed: undefined as string | undefined, writes: 0,
    async getIssue() { return { state: "open" as const, labels: [...f.labels] }; },
    async listComments() { return f.comments.map((c) => ({ ...c })); },
    async postComment(_i: number, body: string) {
      f.writes++;
      const id = 1000 + f.comments.length;
      f.comments.push({ id, url: `u${id}`, author: ORCH, isApp: true, createdAt: "2026-01-01T00:00:00Z", body });
      return { id, url: `u${id}` };
    },
    async editComment() { f.writes++; },
    async addLabel(_i: number, l: string) { f.writes++; f.labels.push(l); },
    async removeLabel(_i: number, l: string) { f.writes++; f.labels = f.labels.filter((x) => x !== l); },
    async getPermission() { return "none" as const; },
    async closeIssue(_i: number, r: string) { f.writes++; f.closed = r; },
    async findPullRequest(): Promise<PullRequestInfo | undefined> { return undefined; },
    async getChecks(): Promise<ChecksResult> { return "none"; },
  };
  return f satisfies GitHubClient & object;
}

function handoffComments(): GitHubComment[] {
  const state: HandoffState = { step: "build", round: 1 };
  const role = cfg.roles[cfg.workflow.steps["build"]!.role]!;
  const body = signHandoff(key, repo, issue, writeHandoff({ state, workflow: cfg.workflow, role, people: [] }));
  return [
    { id: 10, url: "u10", author: ORCH, isApp: true, createdAt: "2026-01-01T00:00:00Z", body },
    {
      id: 11, url: "u11", author: BOT, isApp: true, createdAt: "2026-01-01T00:00:00Z",
      body: `🤖 Developer · build\n\n/pr_ready\n\nDone.\n\n<!-- centaur-job: ${jobCode(key, repo, issue, 10)} -->`,
    },
  ];
}

function run(argv: string[], client: GitHubClient, env: Record<string, string | undefined> = {}, keyBytes: Uint8Array = key) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    readFile: async () => keyBytes,
    createClient: () => client,
  };
  const e = { CENTAUR_GITHUB_TOKEN: TOKEN, CENTAUR_KEY_FILE: "/k", CENTAUR_ORCHESTRATOR_LOGIN: ORCH, CENTAUR_AGENT_LOGIN: BOT, ...env };
  return main(argv, e, io).then((code) => ({ code, out, err }));
}

const args = () => ["pass", String(issue), "--repo", repo, "--config", dir];

describe("cli", () => {
  test("pass posts the next handoff and prints a one-line report", async () => {
    const c = fake(handoffComments());
    const r = await run(args(), c);
    expect(r.code).toBe(0);
    expect(r.out).toHaveLength(1);
    expect(JSON.parse(r.out[0]!)).toMatchObject({ outcome: "handoff" });
    expect(c.comments).toHaveLength(3);
  });

  test("pass passes the settings' checks limits: old pending checks time out, a 4th failure stops", async () => {
    const head = "a".repeat(40);
    const pr = { number: 3, state: "open" as const, head, headAuthor: BOT };
    const pending = fake(handoffComments());
    pending.findPullRequest = async () => pr;
    pending.getChecks = async () => "pending" as const;
    const r = await run(args(), pending);
    expect(JSON.parse(r.out[0]!)).toMatchObject({ outcome: "checks_timeout" });
    expect(pending.labels).toEqual(["centaur:paused"]);

    const state: HandoffState = { step: "build", round: 1, result_url: "u1", result: "checks_failed", last_push: "build", head, checks_failures: 3 };
    const role = cfg.roles[cfg.workflow.steps["build"]!.role]!;
    const body = signHandoff(key, repo, issue, writeHandoff({ state, workflow: cfg.workflow, role, people: [] }));
    const comments = handoffComments();
    comments[0] = { ...comments[0]!, body };
    comments[1] = { ...comments[1]!, body: comments[1]!.body.replace(/centaur-job: \w+/, `centaur-job: ${jobCode(key, repo, issue, 10)}`) };
    const failed = fake(comments);
    failed.findPullRequest = async () => pr;
    failed.getChecks = async () => "failed" as const;
    const r2 = await run(args(), failed);
    expect(JSON.parse(r2.out[0]!)).toMatchObject({ outcome: "checks_limit" });
  });

  test("--dry-run prints the write and changes nothing", async () => {
    const c = fake(handoffComments());
    const r = await run([...args(), "--dry-run"], c);
    expect(r.code).toBe(0);
    expect(r.out[0]).toBe(`post comment on #${issue}`);
    expect(JSON.parse(r.out[1]!)).toMatchObject({ outcome: "handoff", commentId: 0 });
    expect(c.writes).toBe(0);
    expect(c.comments).toHaveLength(2);
  });

  test("a missing token gives status 1", async () => {
    const r = await run(args(), fake([]), { CENTAUR_GITHUB_TOKEN: undefined });
    expect(r.code).toBe(1);
    expect(r.err.join("\n")).toContain("CENTAUR_GITHUB_TOKEN");
  });

  test("missing key file variable, missing orchestrator or agent login and short key give status 1", async () => {
    expect((await run(args(), fake([]), { CENTAUR_KEY_FILE: undefined })).code).toBe(1);
    expect((await run(args(), fake([]), { CENTAUR_ORCHESTRATOR_LOGIN: "" })).code).toBe(1);
    expect((await run(args(), fake([]), { CENTAUR_AGENT_LOGIN: undefined })).code).toBe(1);
    expect((await run(args(), fake([]), {}, new Uint8Array(31))).code).toBe(1);
  });

  test("bad arguments give status 1", async () => {
    expect((await run(["pass", "abc", "--repo", repo, "--config", dir], fake([]))).code).toBe(1);
    expect((await run(["pass", "1", "--repo", "bad", "--config", dir], fake([]))).code).toBe(1);
    expect((await run(["pass", "1", "--repo", repo], fake([]))).code).toBe(1);
  });

  test("a broken config gives status 1", async () => {
    const r = await run(["pass", "1", "--repo", repo, "--config", join(dir, "nope")], fake([]));
    expect(r.code).toBe(1);
  });

  test("an error that contains the token or the key is printed without them", async () => {
    const c = fake([]);
    c.getIssue = async () => { throw new Error(`boom ${TOKEN} and ${Buffer.from(key).toString("utf8")}`); };
    const r = await run(args(), c);
    expect(r.code).toBe(1);
    const text = r.err.join("\n");
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(Buffer.from(key).toString("utf8"));
    expect(text).toContain("boom");
    expect(r.err).toHaveLength(1);
  });

  test("an unknown option or command gives status 2 with usage", async () => {
    for (const argv of [[...args(), "--nope"], ["frobnicate"], []]) {
      const r = await run(argv, fake([]));
      expect(r.code).toBe(2);
      expect(r.err.join("\n")).toContain("Usage:");
    }
  });
});
