import { readFileSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { loadConfigDir, signHandoff, writeHandoff, jobCode } from "../src/index.js";
import type { ChecksResult, GitHubClient, GitHubComment, HandoffState, PullRequestInfo } from "../src/index.js";
import { main } from "../src/cli.js";
import type { CliIo } from "../src/cli.js";
import type { JobStarterOptions, KubeClient } from "../src/index.js";
import { createRepoReader } from "../src/index.js";
import { fakeRepo, templateFiles } from "./fake-repo.js";
import type { FakeRepo } from "./fake-repo.js";

const without = (files: Record<string, string>, ...paths: string[]) => Object.fromEntries(Object.entries(files).filter(([k]) => !paths.includes(k)));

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

const builtIn = (labels: string[]) => labels.filter((l) => l === "centaur:paused" || l === "centaur:need-input");

function fake(comments: GitHubComment[]) {
  const f = {
    comments: [...comments], labels: ["centaur:build"], closed: undefined as string | undefined, writes: 0,
    async listIssueEvents() { return []; },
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
    async getMergeable() { return { mergeable: "clean" as const, head: "a".repeat(40) }; },
    async listOpenIssuesWithLabel(): Promise<number[]> { return []; },
    async listClosedIssuesSince() { return []; },
    async listClosedIssuesWithLabel() { return []; },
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

function run(argv: string[], client: GitHubClient, env: Record<string, string | undefined> = {}, keyBytes: Uint8Array = key, extra: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    readFile: async () => keyBytes,
    createClient: () => client,
    createKube: () => { throw new Error("no kube in this test"); },
    createJobStarter: () => { throw new Error("no job starter in this test"); },
    mintToken: async () => { throw new Error("no mint in this test"); },
    now: () => new Date("2026-01-01T00:00:00Z"),
    sleep: async () => {},
    onSignal: () => () => {},
    exit: (code) => { throw new Error(`exit ${code}`); },
    ...extra,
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
    expect(builtIn(pending.labels)).toEqual(["centaur:paused"]);

    const state: HandoffState = { step: "build", round: 1, result_url: "u1", result: "checks_failed", last_push: "build", head, send_backs: 3 };
    const role = cfg.roles[cfg.workflow.steps["build"]!.role]!;
    const body = signHandoff(key, repo, issue, writeHandoff({ state, workflow: cfg.workflow, role, people: [] }));
    const comments = handoffComments();
    comments[0] = { ...comments[0]!, body };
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
    expect(r.out).toContain(`post comment on #${issue}`);
    expect(JSON.parse(r.out.at(-1)!)).toMatchObject({ outcome: "handoff", commentId: 0 });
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
    expect((await run(["pass", "1", "--config", dir], fake([]))).code).toBe(1);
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

describe("cli: starting jobs", () => {
  const jobEnv = {
    CENTAUR_AGENT_IMAGE: "img:1",
    CENTAUR_JOB_TEMPLATE: "/tpl",
    CENTAUR_AGENT_APP_ID: "123",
    CENTAUR_AGENT_KEY_FILE: "/appkey",
    CENTAUR_JOB_KEY_SECRET_FILE: "/jks",
    CENTAUR_GIT_NAME: "bot[bot]",
    CENTAUR_GIT_EMAIL: "1+bot[bot]@users.noreply.github.com",
  };
  const APP_KEY = "-----BEGIN PRIVATE KEY-----\nSECRETAPPKEYBYTES\n-----END PRIVATE KEY-----\n";
  const JOB_SECRET = "cd".repeat(32);
  const tpl = readFileSync(new URL("../../../deploy/agent-job/job.yaml", import.meta.url), "utf8");
  const files: Record<string, string> = { "/appkey": APP_KEY, "/jks": JOB_SECRET + "\n", "/tpl": tpl };
  const readAny = async (p: string): Promise<Uint8Array> => (p === "/k" ? key : p in files ? Buffer.from(files[p]!) : readFile(p));

  function harness() {
    const seen: { options?: JobStarterOptions; kubeOptions?: unknown } = {};
    const ensured: unknown[] = [];
    const extra: Partial<CliIo> = {
      readFile: readAny,
      createKube: (o) => { seen.kubeOptions = o; return {} as KubeClient; },
      createJobStarter: (o) => {
        seen.options = o;
        return { ensureJob: async (i) => { ensured.push(i); return "started" as const; }, jobStatus: async () => ({ state: "missing" as const }), stopJobs: async () => [], stopJob: async () => {}, ensureRetrospective: async () => "started" as const, listRetrospectives: async () => [], renewToken: async () => "fresh" as const };
      },
    };
    return { seen, ensured, extra };
  }
  const go = (c: ReturnType<typeof fake>, env: Record<string, string | undefined>, h: ReturnType<typeof harness>, more: string[] = []) =>
    run([...args(), ...more], c, env, key, h.extra);

  test("without CENTAUR_AGENT_IMAGE no job is started and no job variable is needed", async () => {
    const h = harness();
    const r = await go(fake(handoffComments()), {}, h);
    expect(r.code).toBe(0);
    expect(h.seen.options).toBeUndefined();
  });

  test("with the image set, the starter gets the settings and the files; the namespace defaults to centaur", async () => {
    const h = harness();
    const c = fake(handoffComments());
    const r = await go(c, jobEnv, h);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out[0]!)).toMatchObject({ outcome: "handoff", job: "started" });
    expect(h.seen.options).toMatchObject({ image: "img:1", namespace: "centaur", appId: "123", privateKeyPem: APP_KEY });
    expect(h.seen.options!.jobKeySecret.trim()).toBe(JOB_SECRET);
    expect(h.seen.options!.preamble).toContain("{{job_code}}");
    expect(h.seen.options!.defaults).toEqual(cfg.settings.defaults.agent);
    expect(h.seen.kubeOptions).toEqual({ namespace: "centaur" });
    expect(h.ensured).toHaveLength(1);
  });

  test("CENTAUR_AI_PROXY_URL needs the job key secret file, and says so", async () => {
    const h = harness();
    const c = fake(handoffComments());
    const r = await go(c, { CENTAUR_AI_PROXY_URL: "http://centaur-ai-proxy:8080" }, h);
    expect(r.code).toBe(1);
    expect(r.err.join("\n")).toContain("CENTAUR_JOB_KEY_SECRET_FILE is required when CENTAUR_AI_PROXY_URL is set.");
    expect(c.writes).toBe(0);
  });

  test("with CENTAUR_AI_PROXY_URL and the secret file the pass runs, and the secret is never printed", async () => {
    const h = harness();
    const r = await go(fake(handoffComments()), { CENTAUR_AI_PROXY_URL: "http://centaur-ai-proxy:8080", CENTAUR_JOB_KEY_SECRET_FILE: "/jks" }, h);
    expect(r.code).toBe(0);
    expect(r.out.join("\n") + r.err.join("\n")).not.toContain(JOB_SECRET);
  });

  test("CENTAUR_NAMESPACE and CENTAUR_KUBE_API are passed on", async () => {
    const h = harness();
    await go(fake(handoffComments()), { ...jobEnv, CENTAUR_NAMESPACE: "team", CENTAUR_KUBE_API: "http://127.0.0.1:8001" }, h);
    expect(h.seen.kubeOptions).toEqual({ namespace: "team", baseUrl: "http://127.0.0.1:8001" });
    expect(h.seen.options!.namespace).toBe("team");
  });

  test.each(["CENTAUR_JOB_TEMPLATE", "CENTAUR_AGENT_APP_ID", "CENTAUR_AGENT_KEY_FILE", "CENTAUR_JOB_KEY_SECRET_FILE", "CENTAUR_GIT_NAME", "CENTAUR_GIT_EMAIL"])("a missing %s is an error naming it", async (name) => {
    const h = harness();
    const c = fake(handoffComments());
    const r = await go(c, { ...jobEnv, [name]: undefined }, h);
    expect(r.code).toBe(1);
    expect(r.err.join("\n")).toContain(`${name} is required`);
    expect(c.writes).toBe(0);
  });

  test.each(["CENTAUR_GIT_NAME", "CENTAUR_GIT_EMAIL"])("an empty or blank %s is an error naming it, and no starter is made", async (name) => {
    for (const value of ["", "   "]) {
      const h = harness();
      const c = fake(handoffComments());
      const r = await go(c, { ...jobEnv, [name]: value }, h);
      expect(r.code).toBe(1);
      expect(r.err.join("\n")).toContain(`${name} is required when CENTAUR_AGENT_IMAGE is set.`);
      expect(h.seen.options).toBeUndefined();
      expect(c.writes).toBe(0);
    }
  });

  test("the git identity comes from the settings, trimmed; other values give other identities", async () => {
    const h = harness();
    await go(fake(handoffComments()), jobEnv, h);
    expect(h.seen.options!.gitIdentity).toEqual({ name: "bot[bot]", email: "1+bot[bot]@users.noreply.github.com" });
    const h2 = harness();
    await go(fake(handoffComments()), { ...jobEnv, CENTAUR_GIT_NAME: " other[bot] ", CENTAUR_GIT_EMAIL: " 2+other[bot]@users.noreply.github.com\n" }, h2);
    expect(h2.seen.options!.gitIdentity).toEqual({ name: "other[bot]", email: "2+other[bot]@users.noreply.github.com" });
  });

  test("jobs off: the git variables are not needed", async () => {
    const h = harness();
    const r = await go(fake(handoffComments()), { CENTAUR_GIT_NAME: "" }, h);
    expect(r.code).toBe(0);
  });

  test("the usage text lists the job variables", async () => {
    const r = await run(["bogus"], fake([]));
    for (const n of ["CENTAUR_AGENT_IMAGE", "CENTAUR_JOB_TEMPLATE", "CENTAUR_AGENT_APP_ID", "CENTAUR_AGENT_KEY_FILE", "CENTAUR_JOB_KEY_SECRET_FILE", "CENTAUR_GIT_NAME", "CENTAUR_GIT_EMAIL", "CENTAUR_NAMESPACE", "CENTAUR_KUBE_API"]) {
      expect(r.err.join("\n")).toContain(n);
    }
  });

  test("--dry-run gives the starter a printer", async () => {
    const h = harness();
    const r = await go(fake(handoffComments()), jobEnv, h, ["--dry-run"]);
    expect(r.code).toBe(0);
    expect(h.seen.options!.dryRun).toBeTypeOf("function");
  });

  test("an error holding the App key or the job-key secret is printed without them", async () => {
    const h = harness();
    h.extra.createJobStarter = () => ({ jobStatus: async () => ({ state: "missing" as const }), stopJobs: async () => [], stopJob: async () => {}, ensureRetrospective: async () => "started" as const, listRetrospectives: async () => [], renewToken: async () => "fresh" as const, ensureJob: async () => { throw new Error(`failed ${APP_KEY.trim()} and ${JOB_SECRET}`); } });
    const r = await go(fake(handoffComments()), jobEnv, h);
    expect(r.code).toBe(1);
    const text = r.err.join("\n");
    expect(text).not.toContain("SECRETAPPKEYBYTES");
    expect(text).not.toContain(JOB_SECRET);
  });
});

describe("cli run", () => {
  const RUN_ENV = { CENTAUR_ORCHESTRATOR_APP_ID: "77", CENTAUR_ORCHESTRATOR_KEY_FILE: "/orch.pem", CENTAUR_GITHUB_TOKEN: undefined };
  const runArgs = (...more: string[]) => ["run", "--repo", repo, "--config", dir, ...more];
  const orchKey = "-----BEGIN PRIVATE KEY-----\nSECRETPEMBODY\n-----END PRIVATE KEY-----\n";

  /** Runs `main(["run", ...])`; the loop stops after `cycles` sleeps, or the test sends signals through `signals`. */
  async function runCmd(opts: { argv?: string[]; env?: Record<string, string | undefined>; client?: GitHubClient & object; cycles?: number; jobs?: unknown[]; extra?: Partial<CliIo> } = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const sleeps: number[] = [];
    const minted: unknown[] = [];
    const exits: number[] = [];
    let handler: (() => void) | undefined;
    let listening = 0;
    let n = 0;
    const kubeOptions: unknown[] = [];
    const selectors: string[] = [];
    const client = opts.client ?? fake(handoffComments());
    const io: CliIo = {
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
      readFile: async (p) => (p === "/orch.pem" ? Buffer.from(orchKey) : key),
      createClient: () => client,
      createKube: (o) => {
        kubeOptions.push(o);
        return { listJobs: async (sel: string) => { selectors.push(sel); return opts.jobs ?? []; } } as unknown as KubeClient;
      },
      createJobStarter: () => { throw new Error("no job starter in this test"); },
      mintToken: async (o) => { minted.push(o); return { token: "ghs_" + "a".repeat(30), expiresAt: new Date("2026-01-01T01:00:00Z") }; },
      now: () => new Date("2026-01-01T00:00:00Z"),
      sleep: async (ms) => { sleeps.push(ms); if (++n >= (opts.cycles ?? 1)) handler?.(); },
      onSignal: (h) => { handler = h; listening++; return () => { listening--; }; },
      exit: (code) => { exits.push(code); throw new Error("exit " + code); },
      ...opts.extra,
    };
    const env = { CENTAUR_KEY_FILE: "/k", CENTAUR_ORCHESTRATOR_LOGIN: ORCH, CENTAUR_AGENT_LOGIN: BOT, ...RUN_ENV, ...opts.env };
    const code = await main(opts.argv ?? runArgs(), env, io);
    return { code, out, err, sleeps, minted, exits, kubeOptions, selectors, client, signal: () => handler?.(), listening: () => listening };
  }
  const lines = (r: { out: string[] }) => r.out.map((l) => JSON.parse(l) as Record<string, unknown>);

  test("a closed issue with a step label loses it in the first cycle, and the removal is logged (#107)", async () => {
    const c = fake(handoffComments());
    c.labels = ["centaur:build", "bug"];
    (c as GitHubClient).getIssue = async () => ({ state: "closed", labels: [...c.labels] });
    (c as GitHubClient).listClosedIssuesWithLabel = async (l) => (l === "centaur:build" ? [issue] : []);
    const r = await runCmd({ client: c });
    expect(r.code).toBe(0);
    expect(c.labels).toEqual(["bug"]);
    expect(lines(r)).toContainEqual(expect.objectContaining({ event: "labels_removed", issue, labels: ["centaur:build"] }));
  });

  test("AC-1: runs cycles with the default interval of 1m until a signal, then exits 0", async () => {
    const c = fake(handoffComments());
    (c as GitHubClient).listOpenIssuesWithLabel = async (l) => (l === "centaur:build" ? [issue] : []);
    const r = await runCmd({ client: c, cycles: 2 });
    expect(r.code).toBe(0);
    expect(r.sleeps).toEqual([60_000, 60_000]);
    const recs = lines(r);
    expect(recs.filter((l) => l["event"] === "cycle_start")).toHaveLength(2);
    expect(recs.find((l) => l["issue"] === issue)).toMatchObject({ report: { outcome: "handoff" } });
    expect(recs.at(-1)).toMatchObject({ event: "stopping" });
    expect(r.listening()).toBe(0);
  });

  test("AC-3/AC-4: only step labels are queried; jobs with a centaur-issue label add issues; the job selector is managed-by=centaur", async () => {
    const asked: string[] = [];
    const c = fake(handoffComments());
    (c as GitHubClient).listOpenIssuesWithLabel = async (l) => { asked.push(l); return []; };
    const r = await runCmd({ client: c, jobs: [{ metadata: { name: "j", labels: { "centaur-issue": String(issue) } } }] });
    expect(asked).toEqual(Object.keys(cfg.workflow.steps).map((s) => "centaur:" + s).filter((l) => !["centaur:paused", "centaur:need-input", "centaur:misses"].includes(l)));
    expect(asked).not.toContain("centaur:paused");
    expect(r.selectors).toEqual(["app.kubernetes.io/managed-by=centaur"]);
    expect(lines(r).find((l) => l["issue"] === issue)).toBeDefined();
  });

  describe("retrospectives", () => {
    const jobEnv = { CENTAUR_AGENT_IMAGE: "img:1", CENTAUR_JOB_TEMPLATE: "/tpl", CENTAUR_AGENT_APP_ID: "123", CENTAUR_AGENT_KEY_FILE: "/ak", CENTAUR_JOB_KEY_SECRET_FILE: "/jk", CENTAUR_GIT_NAME: "bot[bot]", CENTAUR_GIT_EMAIL: "1+bot[bot]@users.noreply.github.com" };
    const texts: Record<string, string> = {
      "/orch.pem": orchKey,
      "/ak": "-----BEGIN PRIVATE KEY-----\nAAAAAAAAAAAA\n-----END PRIVATE KEY-----\n",
      "/jk": "cd".repeat(32),
      "/tpl": readFileSync(new URL("../../../deploy/agent-job/job.yaml", import.meta.url), "utf8"),
    };
    const readAny = async (p: string): Promise<Uint8Array> => (p === "/k" ? key : p in texts ? Buffer.from(texts[p]!) : readFile(p));
    const closedClient = () => {
      const c = fake(handoffComments());
      const asked: Date[] = [];
      (c as GitHubClient).listClosedIssuesSince = async (since) => { asked.push(since); return [{ number: issue, closedAt: "2025-12-31T20:00:00Z", labels: ["centaur:build"] }]; };
      return { c, asked };
    };

    test("with jobs on, a cycle starts the retrospective of a closed issue, once", async () => {
      const { c, asked } = closedClient();
      const ensured: Record<string, unknown>[] = [];
      const r = await runCmd({
        client: c,
        cycles: 2,
        env: jobEnv,
        extra: {
          readFile: readAny,
          createJobStarter: () => ({
            ensureJob: async () => "started" as const, jobStatus: async () => ({ state: "missing" as const }), stopJobs: async () => [], stopJob: async () => {},
            ensureRetrospective: async (i) => { ensured.push(i as unknown as Record<string, unknown>); return "started" as const; },
            listRetrospectives: async () => [], renewToken: async () => "fresh" as const,
          }),
        },
      });
      expect(r.code).toBe(0);
      expect(asked).toHaveLength(3); // two for the retrospectives, one for the label cleanup (the first cycle sweeps instead)
      expect(ensured).toHaveLength(1);
      expect(ensured[0]).toMatchObject({ repository: repo, issue, model: cfg.settings.learning.model });
      expect(String(ensured[0]!["prompt"])).toContain(`Issue #${issue} in ${repo}`);
      expect(c.comments.filter((x) => x.body.includes("centaur-retrospective: started"))).toHaveLength(1);
      expect(lines(r).filter((l) => l["event"] === "retrospective_started")).toHaveLength(1);
    });

    test("with jobs off, closed issues are not even listed and no note is posted", async () => {
      const { c, asked } = closedClient();
      const r = await runCmd({ client: c });
      expect(r.code).toBe(0);
      expect(asked).toEqual([]);
      expect(c.comments.some((x) => x.body.includes("centaur-retrospective"))).toBe(false);
    });
  });

  test("AC-2: --interval is used; bad or low values, missing options and --dry-run give status 2 and run no cycle", async () => {
    expect((await runCmd({ argv: runArgs("--interval", "15s") })).sleeps).toEqual([15_000]);
    for (const argv of [
      runArgs("--interval", "14s"), runArgs("--interval", "0m"), runArgs("--interval", "1x"),
      ["run", "--config", dir], ["run", "--repo", "bad", "--config", dir],
      [...runArgs(), "--dry-run"], [...runArgs(), "7"],
    ]) {
      const r = await runCmd({ argv });
      expect(r.code, argv.join(" ")).toBe(2);
      expect(r.out).toEqual([]);
      expect(r.minted).toEqual([]);
      expect(r.sleeps).toEqual([]);
      expect(r.err.join("\n")).toContain("Usage:");
    }
    const p = await run([...args(), "--interval", "1m"], fake([]));
    expect(p.code).toBe(2);
  });

  test("AC-7: a missing variable gives status 2; the token is made with no permissions; pass still uses CENTAUR_GITHUB_TOKEN", async () => {
    for (const name of ["CENTAUR_ORCHESTRATOR_APP_ID", "CENTAUR_ORCHESTRATOR_KEY_FILE", "CENTAUR_KEY_FILE", "CENTAUR_ORCHESTRATOR_LOGIN", "CENTAUR_AGENT_LOGIN"]) {
      const r = await runCmd({ env: { [name]: undefined } });
      expect(r.code, name).toBe(2);
      expect(r.err.join("\n")).toContain(name);
      expect(r.sleeps).toEqual([]);
    }
    const r = await runCmd();
    expect(r.minted).toEqual([{ appId: "77", privateKeyPem: orchKey, repository: repo }]);
    expect(Object.keys(r.minted[0] as object)).not.toContain("permissions");
    expect((await run(args(), fake(handoffComments()))).code).toBe(0);
  });

  test("AC-7: a failed token creation is a cycle error: logged, the next cycle retries", async () => {
    let tries = 0;
    const r = await runCmd({
      cycles: 2,
      extra: { mintToken: async () => { tries++; throw new Error("mint down"); } },
    });
    expect(r.code).toBe(0);
    expect(tries).toBe(2); // one failed mint ends each cycle at its first listing
    expect(lines(r).filter((l) => l["error"] === "mint down")).toHaveLength(2);
    expect(r.sleeps).toEqual([60_000, 60_000]);
  });

  test("AC-8: the job starter is made only when CENTAUR_AGENT_IMAGE is set; its variables are required", async () => {
    const r = await runCmd({ env: { CENTAUR_AGENT_IMAGE: "img" } });
    expect(r.code).toBe(2);
    expect(r.err.join("\n")).toContain("CENTAUR_JOB_TEMPLATE");
    expect((await runCmd()).code).toBe(0);
  });

  test("AC-9: every stdout line is JSON; tokens, keys and the pem never appear, even in error messages", async () => {
    const token = "ghs_" + "a".repeat(30);
    const c = fake(handoffComments());
    (c as GitHubClient).listOpenIssuesWithLabel = async (l) => (l === "centaur:build" ? [issue] : []);
    c.getIssue = async () => { throw new Error("boom " + token + " " + orchKey.trim() + " ghp_" + "b".repeat(25) + "\nsecond line"); };
    const r = await runCmd({ client: c });
    for (const l of r.out) expect(() => JSON.parse(l)).not.toThrow();
    const all = r.out.join("\n");
    expect(all).toContain("boom");
    expect(all).not.toContain(token);
    expect(all).not.toContain("SECRETPEMBODY");
    expect(all).not.toMatch(/gh[a-z]_[A-Za-z0-9]{20,}/);
    expect(lines(r).find((l) => l["issue"] === issue)).toMatchObject({ error: expect.stringContaining("***") });
    expect(lines(r).find((l) => l["event"] === "cycle_end")).toMatchObject({ issues: 1 });
  });

  test("AC-11: the first signal ends the loop with status 0; a second signal calls exit(1)", async () => {
    const r = await runCmd({ cycles: 99, extra: {} });
    expect(r.code).toBe(0);
    // second signal: drive the handler twice from inside a pass
    const c = fake(handoffComments());
    (c as GitHubClient).listOpenIssuesWithLabel = async (l) => (l === "centaur:build" ? [issue] : []);
    let fire: (() => void) | undefined;
    c.getIssue = async () => { fire?.(); fire?.(); return { state: "open" as const, labels: ["centaur:build"] }; };
    const exits: number[] = [];
    const r2 = await runCmd({
      client: c, cycles: 99,
      extra: { onSignal: (h) => { fire = h; return () => {}; }, exit: (code) => { exits.push(code); throw new Error("exit"); } },
    });
    expect(exits).toEqual([1]); // the real exit never returns; the fake throws and the loop logs it as a pass error
    expect(r2.exits).toBeDefined();
  });

  test("AC-12: the usage text lists run, --interval and the new variables", async () => {
    const r = await run([], fake([]));
    expect(r.code).toBe(2);
    const text = r.err.join("\n");
    for (const w of ["centaur-orchestrator run", "--interval", "CENTAUR_ORCHESTRATOR_APP_ID", "CENTAUR_ORCHESTRATOR_KEY_FILE"]) expect(text).toContain(w);
  });

  test("an unreadable or short key is status 1 and runs no cycle", async () => {
    const r = await runCmd({ extra: { readFile: async () => new Uint8Array(3) } });
    expect(r.code).toBe(1);
    expect(r.sleeps).toEqual([]);
  });
});

describe("cli: config from GitHub (no --config)", () => {
  const SECRET_TOKEN = "ghs_" + "a".repeat(30);
  const RUN_ENV = { CENTAUR_ORCHESTRATOR_APP_ID: "77", CENTAUR_ORCHESTRATOR_KEY_FILE: "/orch.pem", CENTAUR_GITHUB_TOKEN: undefined };
  const orchKey = "-----BEGIN PRIVATE KEY-----\nSECRETPEMBODY\n-----END PRIVATE KEY-----\n";
  const readerIo = (r: FakeRepo, tokens: string[] = []): Partial<CliIo> => ({
    createRepoReader: (o) => { tokens.push(o.token); return createRepoReader({ ...o, fetch: r.fetch }); },
  });
  const passArgs = (...more: string[]) => ["pass", String(issue), "--repo", repo, ...more];
  const bad = { ".centaur/workflow.yaml": "not: [valid" };

  test("AC-1: pass reads the config from the default branch with the token, and runs", async () => {
    const r = fakeRepo();
    const tokens: string[] = [];
    const res = await run(passArgs(), fake(handoffComments()), {}, key, readerIo(r, tokens));
    expect(res.code).toBe(0);
    expect(JSON.parse(res.out[0]!)).toMatchObject({ outcome: "handoff" });
    expect(tokens).toEqual([TOKEN]);
    expect(r.urls.some((u) => u.includes("/contents/.centaur/workflow.yaml"))).toBe(true);
  });

  test("AC-1: --dry-run still works and writes nothing", async () => {
    const c = fake(handoffComments());
    const res = await run(passArgs("--dry-run"), c, {}, key, readerIo(fakeRepo()));
    expect(res.code).toBe(0);
    expect(c.writes).toBe(0);
  });

  test("AC-4: there is no option to name a branch", async () => {
    const r = fakeRepo();
    const res = await run(passArgs("--branch", "feature"), fake([]), {}, key, readerIo(r));
    expect(res.code).toBe(2);
    expect(r.urls).toEqual([]);
    expect((await run(["run", "--repo", repo, "--ref", "x"], fake([]), {}, key, readerIo(r))).code).toBe(2);
  });

  test("AC-4: a different .centaur/ on another branch has no effect", async () => {
    const r = fakeRepo();
    r.commit("feature", { ".centaur/workflow.yaml": "not: [valid" });
    expect((await run(passArgs(), fake(handoffComments()), {}, key, readerIo(r))).code).toBe(0);
  });

  test("AC-5: no .centaur/ gives status 1 and the error names the branch", async () => {
    const res = await run(passArgs(), fake([]), {}, key, readerIo(fakeRepo("trunk", { "README.md": "x" })));
    expect(res.code).toBe(1);
    expect(res.err.join("\n")).toContain(".centaur/ not found on trunk");
  });

  test("AC-12: an invalid config gives status 1 and every problem", async () => {
    const files = { ...without(templateFiles(), ".centaur/roles/reviewer.md"), ".centaur/centaur.yaml": "version: 2\n" };
    const res = await run(passArgs(), fake([]), {}, key, readerIo(fakeRepo("main", files)));
    expect(res.code).toBe(1);
    const text = res.err.join("\n");
    expect(text).toContain("centaur.yaml:");
    expect(text).toContain("roles/reviewer.md");
  });

  test("AC-13/14: a GitHub error or a network error gives status 1 without the token", async () => {
    const r = fakeRepo();
    r.failing.set("/contents/", 500);
    const a = await run(passArgs(), fake([]), {}, key, readerIo(r));
    expect(a.code).toBe(1);
    expect(a.err.join("\n")).toContain("500");
    const r2 = fakeRepo();
    r2.onRequest = () => { throw new TypeError(`fetch failed for ${TOKEN}`); };
    const b = await run(passArgs(), fake([]), {}, key, readerIo(r2));
    expect(b.code).toBe(1);
    expect(b.err.join("\n")).not.toContain(TOKEN);
  });

  test("AC-7: a custom preamble from the repository reaches the job starter", async () => {
    const files = { ...templateFiles(), ".centaur/centaur.yaml": templateFiles()[".centaur/centaur.yaml"]! + "\npreamble:\n  custom: true\n  file: docs/own.md\n", "docs/own.md": "OWN PREAMBLE" };
    let preamble: string | undefined;
    const env = { CENTAUR_AGENT_IMAGE: "img:1", CENTAUR_JOB_TEMPLATE: "/tpl", CENTAUR_AGENT_APP_ID: "1", CENTAUR_AGENT_KEY_FILE: "/ak", CENTAUR_JOB_KEY_SECRET_FILE: "/jk", CENTAUR_GIT_NAME: "bot[bot]", CENTAUR_GIT_EMAIL: "1+bot[bot]@users.noreply.github.com" };
    const tpl = readFileSync(new URL("../../../deploy/agent-job/job.yaml", import.meta.url), "utf8");
    const texts: Record<string, string> = { "/ak": "-----BEGIN PRIVATE KEY-----\nAAAAAAAAAAAA\n-----END PRIVATE KEY-----\n", "/jk": "cd".repeat(32), "/tpl": tpl };
    const res = await run(passArgs(), fake(handoffComments()), env, key, {
      ...readerIo(fakeRepo("main", files)),
      readFile: async (p) => (p === "/k" ? key : Buffer.from(texts[p] ?? "")),
      createKube: () => ({}) as KubeClient,
      createJobStarter: (o) => {
        preamble = o.preamble;
        return { ensureJob: async () => "started" as const, jobStatus: async () => ({ state: "missing" as const }), stopJobs: async () => [], stopJob: async () => {}, ensureRetrospective: async () => "started" as const, listRetrospectives: async () => [], renewToken: async () => "fresh" as const };
      },
    });
    expect(res.code).toBe(0);
    expect(preamble).toBe("OWN PREAMBLE");
  });

  describe("run", () => {
    /** `onSleep(n)` runs after cycle n, before the next. */
    async function runGh(opts: { repoFake: FakeRepo; cycles: number; onSleep?: (n: number) => void; client?: ReturnType<typeof fake>; tokens?: string[] }) {
      const out: string[] = [];
      const err: string[] = [];
      let handler: (() => void) | undefined;
      let n = 0;
      const client = opts.client ?? fake(handoffComments());
      const io: CliIo = {
        stdout: (l) => out.push(l),
        stderr: (l) => err.push(l),
        readFile: async (p) => (p === "/orch.pem" ? Buffer.from(orchKey) : key),
        createClient: () => client,
        createKube: () => ({ listJobs: async () => [] }) as unknown as KubeClient,
        createJobStarter: () => { throw new Error("no job starter in this test"); },
        mintToken: async () => ({ token: SECRET_TOKEN, expiresAt: new Date("2026-01-01T01:00:00Z") }),
        now: () => new Date("2026-01-01T00:00:00Z"),
        sleep: async () => { n++; opts.onSleep?.(n); if (n >= opts.cycles) handler?.(); },
        onSignal: (h) => { handler = h; return () => {}; },
        exit: (code) => { throw new Error("exit " + code); },
        ...readerIo(opts.repoFake, opts.tokens),
      };
      const env = { CENTAUR_KEY_FILE: "/k", CENTAUR_ORCHESTRATOR_LOGIN: ORCH, CENTAUR_AGENT_LOGIN: BOT, ...RUN_ENV };
      const code = await main(["run", "--repo", repo], env, io);
      return { code, out, err, client, logs: out.map((l) => JSON.parse(l) as Record<string, unknown>) };
    }
    const reads = (r: FakeRepo) => r.urls.filter((u) => u.includes("/contents/")).length;
    const withIssue = () => {
      const c = fake(handoffComments());
      const asked: string[] = [];
      (c as GitHubClient).listOpenIssuesWithLabel = async (l) => { asked.push(l); return l === "centaur:build" ? [issue] : []; };
      return { c, asked };
    };

    test("AC-9: reads on the first cycle, again only after a new commit; logs one line per load; the reader uses the minted token", async () => {
      const r = fakeRepo();
      const { c } = withIssue();
      const tokens: string[] = [];
      let afterFirst = 0;
      let sha2 = "";
      const res = await runGh({ repoFake: r, cycles: 3, client: c, tokens, onSleep: (n) => {
        if (n === 1) afterFirst = reads(r);
        if (n === 2) { expect(reads(r)).toBe(afterFirst); sha2 = r.commit("main", templateFiles()); }
      } });
      expect(res.code).toBe(0);
      expect(reads(r)).toBe(2 * afterFirst);
      const loaded = res.logs.filter((l) => l["event"] === "config_loaded");
      expect(loaded.map((l) => l["sha"])).toEqual(["a".repeat(39) + "1", sha2]);
      expect(tokens.every((t) => t === SECRET_TOKEN)).toBe(true);
      expect(res.logs.filter((l) => l["issue"] === issue)).toHaveLength(3);
    });

    test("AC-10: a bad commit keeps the last good config, is logged once, and a fix is picked up", async () => {
      const r = fakeRepo();
      const { c, asked } = withIssue();
      const res = await runGh({ repoFake: r, cycles: 5, client: c, onSleep: (n) => {
        if (n === 1) r.commit("main", { ...templateFiles(), ...bad });
        if (n === 4) r.commit("main", templateFiles());
      } });
      expect(res.logs.filter((l) => l["event"] === "config_invalid")).toHaveLength(1);
      expect(res.logs.filter((l) => l["event"] === "config_loaded")).toHaveLength(2);
      expect(res.logs.filter((l) => l["event"] === "no_config")).toEqual([]);
      expect(res.logs.filter((l) => l["issue"] === issue)).toHaveLength(5);
      expect(asked.length).toBeGreaterThan(0);
    });

    test("AC-11: starting with a bad config passes nothing until a commit fixes it", async () => {
      const r = fakeRepo("main", { ...templateFiles(), ...bad });
      const { c, asked } = withIssue();
      let askedBeforeFix = -1;
      const res = await runGh({ repoFake: r, cycles: 3, client: c, onSleep: (n) => {
        if (n === 2) { askedBeforeFix = asked.length; r.commit("main", templateFiles()); }
      } });
      expect(res.code).toBe(0);
      expect(askedBeforeFix).toBe(0);
      expect(res.logs.filter((l) => l["event"] === "no_config")).toHaveLength(2);
      expect(res.logs.filter((l) => l["event"] === "config_invalid")).toHaveLength(1);
      expect(res.logs.filter((l) => l["issue"] === issue)).toHaveLength(1);
    });

    test("AC-5: no .centaur/ in the repository is logged and nothing is passed", async () => {
      const r = fakeRepo("trunk", { "README.md": "x" });
      const res = await runGh({ repoFake: r, cycles: 1 });
      expect(res.code).toBe(0);
      expect(JSON.stringify(res.logs)).toContain(".centaur/ not found on trunk");
    });

    test("AC-13/14: GitHub and network errors don't stop run, and no log line holds the token", async () => {
      const r = fakeRepo();
      const { c, asked } = withIssue();
      r.onRequest = (u) => { if (u.includes("/contents/")) throw new TypeError(`fetch failed ${SECRET_TOKEN}`); };
      const res = await runGh({ repoFake: r, cycles: 2, client: c, onSleep: (n) => { if (n === 1) r.onRequest = undefined; } });
      expect(res.code).toBe(0);
      const failed = res.logs.filter((l) => l["event"] === "config_read_failed");
      expect(failed).toHaveLength(1);
      expect(res.out.join("\n") + res.err.join("\n")).not.toContain(SECRET_TOKEN);
      expect(res.out.join("\n")).toContain("***");
      // The same commit is read again on the next cycle, and then used.
      expect(asked.length).toBeGreaterThan(0);
      expect(res.logs.filter((l) => l["event"] === "config_loaded")).toHaveLength(1);
    });

    test("AC-13: a 403 on the head check at startup is logged; the loop goes on", async () => {
      const r = fakeRepo();
      r.failing.set("/git/ref/", 403);
      const res = await runGh({ repoFake: r, cycles: 2 });
      expect(res.code).toBe(0);
      expect(res.logs.filter((l) => l["event"] === "config_read_failed")).toHaveLength(2);
      expect(res.logs.filter((l) => l["event"] === "no_config")).toHaveLength(2);
    });
  });
});
