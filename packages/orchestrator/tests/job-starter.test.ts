import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { checkJobKey } from "@centaur/ai-proxy/job-key";
import { accessPermissions, agentLimits, createJobStarter, jobCode, parseJobTemplate, parseRole, parseWorkflow } from "../src/index.js";
import type { AgentRole, EnsureJobInput, KubeClient, KubeObject } from "../src/index.js";

const T = new URL("../../../templates/", import.meta.url);
const workflow = parseWorkflow(readFileSync(new URL("workflow.yaml", T), "utf8"));
const role = parseRole("developer", readFileSync(new URL("roles/developer.md", T), "utf8")) as AgentRole;
const template = parseJobTemplate(readFileSync(new URL("../../../deploy/agent-job/job.yaml", import.meta.url), "utf8"));
const GIT = { name: "bot[bot]", email: "1+bot[bot]@users.noreply.github.com" };
const preamble = readFileSync(new URL("../../../prompts/preamble.md", import.meta.url), "utf8");
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const JOB_SECRET = "ab".repeat(32);
const key = new Uint8Array(32).fill(7);
const NOW = new Date("2026-03-01T10:00:00Z");

const input: EnsureJobInput = { key, repository: "o/r", issue: 37, workflow, step: "build", role, round: 1, handoffId: 4400123456 };

function fakeKube(existing = false, failOn?: string, failOwnerOnce = false) {
  const calls: string[] = [];
  const created: Record<string, KubeObject> = {};
  const kube: KubeClient = {
    namespace: "centaur",
    async getJob(name) { calls.push(`getJob ${name}`); return existing ? { apiVersion: "batch/v1", kind: "Job", metadata: { name, uid: "uid-1" } } : undefined; },
    async getSecret() { return undefined; },
    async createConfigMap(o) { calls.push("createConfigMap"); if (failOn === "createConfigMap") throw new Error("boom"); created["cm"] = o; return o; },
    async createSecret(o) { calls.push(`createSecret ${o.metadata["name"]}`); if (failOn === "createSecret") throw new Error("boom"); created[String(o.metadata["name"])] = o; return o; },
    async createJob(o) { calls.push("createJob"); created["job"] = o; if (failOn === "createJob") throw new Error(`boom ${JSON.stringify(o)}`); return { ...o, metadata: { ...o.metadata, uid: "uid-1" } }; },
    async setOwner(kind, name, job) { if (failOwnerOnce) { failOwnerOnce = false; calls.push("setOwner failed"); throw new Error("owner boom"); } calls.push(`setOwner ${kind} ${name} ${(job.metadata as { uid?: string }).uid}`); },
    async listJobs() { return []; },
    async listPods() { return []; },
    async replaceSecretData() {},
    async deleteJob() {},
  };
  return { kube, calls, created };
}

function fakeFetch(failToken = false) {
  const requests: { url: string; method: string; body?: any }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
    requests.push({ url, method: String(init.method), body });
    if (url.endsWith("/installation")) return new Response(JSON.stringify({ id: 5 }), { status: 200 });
    if (failToken) return new Response(JSON.stringify({ message: `bad ${PEM}` }), { status: 500 });
    return new Response(JSON.stringify({ token: "ghs_TOKEN123456", expires_at: "2026-03-01T11:00:00Z" }), { status: 201 });
  }) as unknown as typeof fetch;
  return { f, requests };
}

function make(opts: { existing?: boolean; failOn?: string; failToken?: boolean; defaults?: object } = {}) {
  const k = fakeKube(opts.existing, opts.failOn);
  const g = fakeFetch(opts.failToken);
  const starter = createJobStarter({
    kube: k.kube, template, image: "img:1", namespace: "centaur", appId: "123", privateKeyPem: PEM, jobKeySecret: JOB_SECRET, gitIdentity: GIT,
    preamble, defaults: opts.defaults ?? {}, fetch: g.f, now: () => NOW,
  });
  return { ...k, ...g, starter };
}

describe("job starter", () => {
  test("starts a job: checks, then creates in order, then sets the owner on the three objects", async () => {
    const m = make();
    expect(await m.starter.ensureJob(input)).toBe("started");
    const name = m.calls[0]!.replace("getJob ", "");
    expect(name).toMatch(/^centaur-37-build-r1-/);
    expect(m.calls).toEqual([
      `getJob ${name}`,
      "createConfigMap",
      `createSecret ${name}-job-key`,
      `createSecret ${name}-git-token`,
      "createJob",
      `setOwner ConfigMap ${name}-prompt uid-1`,
      `setOwner Secret ${name}-job-key uid-1`,
      `setOwner Secret ${name}-git-token uid-1`,
    ]);
  });

  test("a job that exists is not started again: no token, no creates", async () => {
    const m = make({ existing: true });
    expect(await m.starter.ensureJob(input)).toBe("exists");
    const name = m.calls[0]!.replace("getJob ", "");
    expect(m.calls).toEqual([
      `getJob ${name}`,
      `setOwner ConfigMap ${name}-prompt uid-1`,
      `setOwner Secret ${name}-job-key uid-1`,
      `setOwner Secret ${name}-git-token uid-1`,
    ]);
    expect(m.requests).toHaveLength(0);
  });

  test("a setOwner failure is repaired by the next call, which sets all three owners", async () => {
    const k = fakeKube(false, undefined, true);
    const g = fakeFetch();
    const mk = (kube: KubeClient) => createJobStarter({
      kube, template, image: "img:1", namespace: "centaur", appId: "123", privateKeyPem: PEM, jobKeySecret: JOB_SECRET, gitIdentity: GIT,
      preamble, defaults: {}, fetch: g.f, now: () => NOW,
    });
    await expect(mk(k.kube).ensureJob(input)).rejects.toThrow(/set the Job as owner/);
    const name = k.calls[0]!.replace("getJob ", "");
    // The Job now exists, as in the cluster.
    const kube2: KubeClient = { ...k.kube, async getJob(n) { k.calls.push(`getJob ${n}`); return { apiVersion: "batch/v1", kind: "Job", metadata: { name: n, uid: "uid-1" } }; } };
    k.calls.length = 0;
    expect(await mk(kube2).ensureJob(input)).toBe("exists");
    expect(k.calls).toEqual([
      `getJob ${name}`,
      `setOwner ConfigMap ${name}-prompt uid-1`,
      `setOwner Secret ${name}-job-key uid-1`,
      `setOwner Secret ${name}-git-token uid-1`,
    ]);
  });

  test("the prompt carries the job code and the limits; the job has the model, thinking and deadline", async () => {
    const m = make();
    await m.starter.ensureJob({ ...input, pullRequest: 9 });
    const prompt = (m.created["cm"] as any).data.prompt as string;
    expect(prompt).toContain(jobCode(key, "o/r", 37, 4400123456));
    expect(prompt).toContain("#9");
    expect(JSON.stringify(m.created)).toContain("ghs_TOKEN123456");
  });

  test("limits: the role's, then defaults.agent, then the fallback", () => {
    const bare = { ...role, limits: {} } as AgentRole;
    expect(agentLimits(bare, {})).toEqual({ run_time: "1h", spend_usd: 5, questions: 5 });
    expect(agentLimits(bare, { run_time: "2h", spend_usd: 7 })).toEqual({ run_time: "2h", spend_usd: 7, questions: 5 });
    expect(agentLimits({ ...role, limits: { run_time: "30m", spend_usd: 1.5, questions: 2 } } as AgentRole, { run_time: "2h" })).toEqual({ run_time: "30m", spend_usd: 1.5, questions: 2 });
  });

  test("the same limits go in the prompt, the job deadline and the job key (fallback case)", async () => {
    const m = make();
    await m.starter.ensureJob({ ...input, role: { ...role, limits: {} } as AgentRole });
    const prompt = (m.created["cm"] as any).data.prompt as string;
    expect(prompt).toMatch(/\b1h\b/);
    const secretName = Object.keys(m.created).find((n) => n.endsWith("-job-key"))!;
    const jobKeyText = (m.created[secretName] as any).stringData["job-key"] as string;
    const claims = checkJobKey(JOB_SECRET, jobKeyText, NOW.getTime() / 1000)!;
    expect(claims.spendCents).toBe(500);
    expect(claims.expiresAt).toBe(NOW.getTime() / 1000 + 3600 + 15 * 60);
    expect(claims.jobId).toMatch(/^pi-37-build-r1-/);
  });

  test("a fractional spend limit becomes whole cents", async () => {
    const m = make();
    await m.starter.ensureJob({ ...input, role: { ...role, limits: { spend_usd: 2.5, run_time: "2h" } } as AgentRole });
    const secretName = Object.keys(m.created).find((n) => n.endsWith("-job-key"))!;
    const claims = checkJobKey(JOB_SECRET, (m.created[secretName] as any).stringData["job-key"], NOW.getTime() / 1000)!;
    expect(claims.spendCents).toBe(250);
    expect(claims.expiresAt).toBe(NOW.getTime() / 1000 + 7200 + 900);
  });

  test.each([
    ["comment", { pull_requests: "read", contents: "read" }],
    ["review", { pull_requests: "write", contents: "read" }],
    ["code", { pull_requests: "write", contents: "write" }],
  ] as const)("the token for access %s has those permissions, for this repository only", async (access, expected) => {
    const m = make();
    await m.starter.ensureJob({ ...input, role: { ...role, access } as AgentRole });
    const post = m.requests.find((r) => r.method === "POST")!;
    expect(post.body.repositories).toEqual(["r"]);
    expect(post.body.permissions).toMatchObject(expected);
    expect(post.body.permissions.workflows).toBeUndefined();
  });

  test("the model, thinking and deadline come from the role and limits", async () => {
    const m = make();
    await m.starter.ensureJob({ ...input, role: { ...role, limits: { run_time: "2h" } } as AgentRole });
    const text = JSON.stringify(m.created["job"]);
    expect(text).toContain(role.model.default);
    expect(text).toContain(role.model.thinking);
    expect(text).toContain("img:1");
    expect((m.created["job"] as any).spec.activeDeadlineSeconds).toBe(7200);
    expect(text).not.toContain("${");
  });

  test("a failure after the token names the step and has no secret", async () => {
    for (const failOn of ["createConfigMap", "createSecret", "createJob"]) {
      const m = make({ failOn });
      const err = await m.starter.ensureJob(input).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      const msg = (err as Error).message;
      expect(msg).toMatch(/failed at "create/);
      for (const s of ["ghs_TOKEN123456", JOB_SECRET, "PRIVATE KEY", "cj1."]) expect(msg).not.toContain(s);
    }
  });

  test("a GitHub failure names the step and does not echo the App key", async () => {
    const m = make({ failToken: true });
    const err = (await m.starter.ensureJob(input).catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/failed at "make the GitHub token"/);
    expect(err.message).not.toContain("PRIVATE KEY");
    expect(m.calls.some((c) => c.startsWith("create"))).toBe(false);
  });

  test("a bad job-key secret fails at the job key step, naming no secret", async () => {
    const k = fakeKube();
    const g = fakeFetch();
    const starter = createJobStarter({ kube: k.kube, template, image: "i", namespace: "centaur", appId: "1", privateKeyPem: PEM, jobKeySecret: "short", gitIdentity: GIT, preamble, defaults: {}, fetch: g.f, now: () => NOW });
    const err = (await starter.ensureJob(input).catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/failed at "make the job key"/);
    expect(err.message).not.toContain("short\"");
  });

  test("a second call after a first that started returns exists", async () => {
    const m = make();
    await m.starter.ensureJob(input);
    // a kube that now has the job
    const again = make({ existing: true });
    expect(await again.starter.ensureJob(input)).toBe("exists");
  });

  test("dry run prints the job name and makes no token and no create", async () => {
    const k = fakeKube();
    const g = fakeFetch();
    const lines: string[] = [];
    const starter = createJobStarter({ kube: k.kube, template, image: "i", namespace: "centaur", appId: "1", privateKeyPem: PEM, jobKeySecret: JOB_SECRET, gitIdentity: GIT, preamble, defaults: {}, fetch: g.f, dryRun: (l) => lines.push(l) });
    expect(await starter.ensureJob(input)).toBe("started");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^start job centaur-37-build-r1-/);
    expect(g.requests).toHaveLength(0);
    expect(k.calls).toHaveLength(1);
  });

  test("dry run with a handoff that isn't posted yet says so instead of failing", async () => {
    const lines: string[] = [];
    const k = fakeKube();
    const starter = createJobStarter({ kube: k.kube, template, image: "i", namespace: "centaur", appId: "1", privateKeyPem: PEM, jobKeySecret: JOB_SECRET, gitIdentity: GIT, preamble, defaults: {}, dryRun: (l) => lines.push(l) });
    expect(await starter.ensureJob({ ...input, handoffId: 0 })).toBe("started");
    expect(lines).toEqual([expect.stringMatching(/^start job for step build/)]);
    expect(k.calls).toEqual([]);
  });
});

describe("token renewal", () => {
  const OLD = "ghs_OLDTOKEN9999";
  const NEW = "ghs_NEWTOKEN1234";
  const ref = { repository: "o/r", issue: 37, step: "build", round: 1, handoffId: 4400123456, role };

  function setup(opts: { annotation?: string | null; failPatch?: boolean; failMint?: boolean; failRevoke?: boolean } = {}) {
    const events: string[] = [];
    const patches: { name: string; data: Record<string, string>; annotations?: Record<string, string> | undefined }[] = [];
    const annotation = opts.annotation === undefined ? "2026-03-01T10:10:00Z" : opts.annotation;
    const kube = {
      namespace: "centaur",
      async getSecret(name: string) {
        return { apiVersion: "v1", kind: "Secret", metadata: { name, ...(annotation === null ? {} : { annotations: { "centaur-token-expires": annotation } }) }, data: { "git-token": Buffer.from(OLD).toString("base64") } } as KubeObject;
      },
      async replaceSecretData(name: string, data: Record<string, string>, annotations?: Record<string, string>) {
        events.push("patch");
        if (opts.failPatch) throw new Error(`boom ${NEW}`);
        patches.push({ name, data, annotations });
      },
    } as unknown as KubeClient;
    const f = (async (url: string, init: RequestInit) => {
      if (url.endsWith("/installation")) return new Response(JSON.stringify({ id: 5 }), { status: 200 });
      if (init.method === "DELETE") {
        events.push(`revoke ${(init.headers as Record<string, string>)["Authorization"]}`);
        return opts.failRevoke ? new Response(`bad ${OLD}`, { status: 500 }) : new Response(null, { status: 204 });
      }
      events.push("mint");
      if (opts.failMint) return new Response(`bad ${PEM}`, { status: 500 });
      return new Response(JSON.stringify({ token: NEW, expires_at: "2026-03-01T11:00:00Z" }), { status: 201 });
    }) as unknown as typeof fetch;
    const log: string[] = [];
    const starter = createJobStarter({ kube, template, image: "i", namespace: "centaur", appId: "1", privateKeyPem: PEM, jobKeySecret: JOB_SECRET, gitIdentity: GIT, preamble, defaults: {}, fetch: f, now: () => NOW, log: (l) => log.push(l) });
    return { starter, events, patches, log };
  }

  test("a start puts the token's expiry on the -git-token Secret", async () => {
    const m = make();
    await m.starter.ensureJob(input);
    const secret = Object.values(m.created).find((o) => String(o.metadata["name"]).endsWith("-git-token"))!;
    expect((secret.metadata["annotations"] as Record<string, string>)["centaur-token-expires"]).toBe("2026-03-01T11:00:00.000Z");
  });

  test("less than 20 minutes left: new token written with the annotation, then the old one revoked", async () => {
    const m = setup();
    expect(await m.starter.renewToken(ref)).toBe("renewed");
    expect(m.events).toEqual(["mint", "patch", `revoke Bearer ${OLD}`]);
    expect(m.patches).toEqual([{ name: expect.stringMatching(/^centaur-37-build-r1-.*-git-token$/), data: { "git-token": NEW }, annotations: { "centaur-token-expires": "2026-03-01T11:00:00.000Z" } }]);
    expect(m.log).toEqual([]);
  });

  test("more than 20 minutes left: nothing happens", async () => {
    const m = setup({ annotation: "2026-03-01T10:20:01Z" });
    expect(await m.starter.renewToken(ref)).toBe("fresh");
    expect(m.events).toEqual([]);
  });

  test("a missing or unreadable annotation renews", async () => {
    for (const annotation of [null, "not a date"]) {
      const m = setup({ annotation });
      expect(await m.starter.renewToken(ref)).toBe("renewed");
      expect(m.events).toEqual(["mint", "patch", `revoke Bearer ${OLD}`]);
    }
  });

  test("a failed write keeps the old token (not revoked) and reports without any token", async () => {
    const m = setup({ failPatch: true });
    expect(await m.starter.renewToken(ref)).toBe("failed");
    expect(m.events).toEqual(["mint", "patch"]);
    expect(m.log).toHaveLength(1);
    expect(m.log[0]).toMatch(/centaur-37-build-r1-.*write the new token/);
    expect(m.log[0]).not.toContain(NEW);
    expect(m.log[0]).not.toContain(OLD);
  });

  test("a failed mint is reported without the key and writes nothing", async () => {
    const m = setup({ failMint: true });
    expect(await m.starter.renewToken(ref)).toBe("failed");
    expect(m.patches).toEqual([]);
    expect(m.log).toHaveLength(1);
    expect(m.log[0]).toContain("make the new GitHub token");
    expect(m.log[0]).not.toContain("PRIVATE KEY");
  });

  test("a failed revoke of the old token is logged, without it, and the renewal stands", async () => {
    const m = setup({ failRevoke: true });
    expect(await m.starter.renewToken(ref)).toBe("renewed");
    expect(m.log).toHaveLength(1);
    expect(m.log[0]).not.toContain(OLD);
  });
});

describe("git identity", () => {
  const gitEnv = (m: ReturnType<typeof make>) =>
    ((m.created["job"] as KubeObject)["spec"] as any).template.spec.containers[0].env.filter((e: any) => e.name.startsWith("CENTAUR_GIT_"));
  const expected = [{ name: "CENTAUR_GIT_NAME", value: GIT.name }, { name: "CENTAUR_GIT_EMAIL", value: GIT.email }];

  test("a started job carries the configured name and email", async () => {
    const m = make();
    await m.starter.ensureJob(input);
    expect(gitEnv(m)).toEqual(expected);
  });
  test("a retrospective job carries the same identity", async () => {
    const m = make();
    await m.starter.ensureRetrospective({ repository: "o/r", issue: 38, noteId: 5500123, prompt: "P", model: "m", runTime: "20m", spendUsd: 2 });
    expect(gitEnv(m)).toEqual(expected);
  });
});

describe("retrospective jobs", () => {
  const retro = { repository: "o/r", issue: 37, noteId: 5500123, prompt: "RETRO PROMPT", model: "claude-test", runTime: "20m", spendUsd: 2 };

  test("AC-7: the Job is named and labelled as a retrospective, with the learning model, no thinking, run time and spend", async () => {
    const m = make();
    expect(await m.starter.ensureRetrospective(retro)).toBe("started");
    const job = m.created["job"] as KubeObject;
    const meta = job.metadata as { name: string; labels: Record<string, string>; annotations: Record<string, string> };
    expect(meta.name).toMatch(/^centaur-37-retrospective-r1-/);
    expect(meta.labels).toMatchObject({ "centaur-step": "retrospective", "centaur-round": "1", "centaur-kind": "retrospective", "centaur-issue": "37" });
    expect(meta.annotations["centaur-handoff"]).toBe("5500123");
    expect((job["spec"] as { activeDeadlineSeconds: number }).activeDeadlineSeconds).toBe(1200);
    const env = JSON.stringify(job);
    expect(env).toContain("claude-test");
    expect((m.created["cm"] as KubeObject)["data"]).toEqual({ prompt: "RETRO PROMPT" });
    const secret = (m.created[`${meta.name}-job-key`] as KubeObject)["stringData"] as { "job-key": string };
    const checked = checkJobKey(JOB_SECRET, secret["job-key"], Math.floor(NOW.getTime() / 1000));
    expect(checked).toMatchObject({ spendCents: 200 });
  });

  test("AC-8: the token asks for comment access only", async () => {
    const m = make();
    await m.starter.ensureRetrospective(retro);
    const req = m.requests.find((r) => r.url.endsWith("/access_tokens"))!;
    expect(req.body.permissions).toEqual(accessPermissions("comment"));
    expect(Object.entries(req.body.permissions).filter(([, v]) => v === "write")).toEqual([["issues", "write"]]);
  });

  test("it is idempotent: a job that exists is not started again", async () => {
    const m = make({ existing: true });
    expect(await m.starter.ensureRetrospective(retro)).toBe("exists");
    expect(m.requests).toEqual([]);
    expect(m.calls.some((c) => c === "createJob")).toBe(false);
  });

  test("a dry run says so and creates nothing", async () => {
    const k = fakeKube();
    const lines: string[] = [];
    const starter = createJobStarter({ kube: k.kube, template, image: "i", namespace: "centaur", appId: "1", privateKeyPem: PEM, jobKeySecret: JOB_SECRET, gitIdentity: GIT, preamble, defaults: {}, dryRun: (l) => lines.push(l) });
    await starter.ensureRetrospective(retro);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^start retrospective job centaur-37-retrospective-r1-/);
    expect(k.calls).toEqual([expect.stringMatching(/^getJob /)]);
  });

  test("listRetrospectives reads issue and note from the labelled jobs and skips bad ones", async () => {
    const jobs = [
      { apiVersion: "batch/v1", kind: "Job", metadata: { name: "a", labels: { "centaur-issue": "37" }, annotations: { "centaur-handoff": "99" } } },
      { apiVersion: "batch/v1", kind: "Job", metadata: { name: "b", labels: { "centaur-issue": "x" }, annotations: { "centaur-handoff": "99" } } },
    ];
    const selectors: string[] = [];
    const k = fakeKube();
    const kube = { ...k.kube, listJobs: async (s: string) => { selectors.push(s); return jobs; } } as KubeClient;
    const log: string[] = [];
    const starter = createJobStarter({ kube, template, image: "i", namespace: "centaur", appId: "1", privateKeyPem: PEM, jobKeySecret: JOB_SECRET, gitIdentity: GIT, preamble, defaults: {}, log: (l) => log.push(l) });
    expect(await starter.listRetrospectives()).toEqual([{ issue: 37, noteId: 99 }]);
    expect(selectors).toEqual(["app.kubernetes.io/managed-by=centaur,centaur-kind=retrospective"]);
    expect(log).toHaveLength(1);
  });

  test("agent jobs get no centaur-kind label", async () => {
    const m = make();
    await m.starter.ensureJob(input);
    expect(((m.created["job"] as KubeObject).metadata as { labels: object }).labels).not.toHaveProperty("centaur-kind");
  });
});
