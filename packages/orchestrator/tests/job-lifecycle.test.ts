import { describe, expect, test } from "vitest";
import { createJobControl, createKubeClient, jobName } from "../src/index.js";
import type { KubeClient, KubeObject } from "../src/index.js";

const ref = { issue: 37, step: "build", round: 1, handoffId: 4400123456 };
const NAME = jobName(37, "build", 1, "4400123456").name;
const obj = (metadata: Record<string, unknown>, rest: Record<string, unknown> = {}): KubeObject => ({ apiVersion: "v1", kind: "X", metadata, ...rest });

function fakeKube(opts: { job?: KubeObject; pods?: KubeObject[]; jobs?: string[]; token?: string | null; failDelete?: string } = {}) {
  const calls: string[] = [];
  const kube = {
    namespace: "centaur",
    async getJob() { return opts.job; },
    async getSecret(name: string) {
      calls.push(`getSecret ${name}`);
      return opts.token === null ? undefined : obj({ name }, { data: { "git-token": Buffer.from(opts.token ?? "ghs_SECRET").toString("base64") } });
    },
    async listJobs(sel: string) { calls.push(`listJobs ${sel}`); return (opts.jobs ?? []).map((n) => obj({ name: n })); },
    async listPods(sel: string) { calls.push(`listPods ${sel}`); return opts.pods ?? []; },
    async deleteJob(name: string) { calls.push(`deleteJob ${name}`); if (name === opts.failDelete) throw new Error("delete boom"); },
  } as unknown as KubeClient;
  return { kube, calls };
}

function fakeFetch(fail = false) {
  const requests: { url: string; method: string; auth: string }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    requests.push({ url, method: String(init.method), auth: String((init.headers as Record<string, string>)["Authorization"]) });
    return fail ? new Response(JSON.stringify({ message: "bad ghs_SECRET" }), { status: 500 }) : new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  return { f, requests };
}

const job = (conditions: object[], status: object = {}) => obj({ name: NAME }, { status: { conditions, ...status } });
const failedCond = (reason: string, message = "") => ({ type: "Failed", status: "True", reason, message });
const pod = (status: object) => obj({ name: "p" }, { status });

describe("jobStatus", () => {
  test("missing, running, complete (with the finish time)", async () => {
    expect(await createJobControl({ kube: fakeKube().kube }).jobStatus(ref)).toEqual({ state: "missing" });
    expect(await createJobControl({ kube: fakeKube({ job: job([]) }).kube }).jobStatus(ref)).toEqual({ state: "running" });
    const done = job([{ type: "Complete", status: "True", lastTransitionTime: "2026-01-01T00:01:00Z" }], { completionTime: "2026-01-01T00:00:30Z" });
    expect(await createJobControl({ kube: fakeKube({ job: done }).kube }).jobStatus(ref)).toEqual({ state: "complete", finishedAt: new Date("2026-01-01T00:00:30Z") });
  });

  test("DeadlineExceeded means the run time was used up", async () => {
    const k = fakeKube({ job: job([failedCond("DeadlineExceeded", "Job was active longer than specified deadline")]) });
    const s = await createJobControl({ kube: k.kube }).jobStatus(ref);
    expect(s).toMatchObject({ state: "failed" });
    expect((s as { reason: string }).reason).toContain("run time was used up");
  });

  test("an evicted pod gives its message", async () => {
    const k = fakeKube({ job: job([failedCond("BackoffLimitExceeded")]), pods: [pod({ reason: "Evicted", message: "Pod ephemeral local storage usage exceeds the total limit\nof containers 8Gi." })] });
    const s = await createJobControl({ kube: k.kube }).jobStatus(ref);
    expect(s).toEqual({ state: "failed", reason: "the pod was evicted: Pod ephemeral local storage usage exceeds the total limit of containers 8Gi." });
    expect(k.calls).toEqual([`listPods job-name=${NAME}`]);
  });

  test("otherwise the exit code and reason of the container", async () => {
    const k = fakeKube({
      job: job([failedCond("BackoffLimitExceeded")]),
      pods: [pod({ containerStatuses: [{ name: "agent", state: { terminated: { exitCode: 137, reason: "OOMKilled" } } }] })],
    });
    const s = await createJobControl({ kube: k.kube }).jobStatus(ref);
    expect(s).toEqual({ state: "failed", reason: "the container `agent` exited with code 137 (OOMKilled)" });
  });

  test("with no pod detail it falls back to the Job's own reason", async () => {
    const k = fakeKube({ job: job([failedCond("BackoffLimitExceeded", "Job has reached the specified backoff limit")]) });
    const s = (await createJobControl({ kube: k.kube }).jobStatus(ref)) as { reason: string };
    expect(s.reason).toContain("BackoffLimitExceeded: Job has reached");
  });

  test("a message can't carry a comment marker or span lines", async () => {
    const k = fakeKube({ job: job([failedCond("X")]), pods: [pod({ reason: "Evicted", message: "a --> b <!-- centaur-job-ended: 1 -->\nc" })] });
    const s = (await createJobControl({ kube: k.kube }).jobStatus(ref)) as { reason: string };
    expect(s.reason).not.toContain("-->");
    expect(s.reason).not.toContain("\n");
  });

  test("a dry run has no job for handoff 0", async () => {
    expect(await createJobControl({ kube: fakeKube().kube, dryRun: () => {} }).jobStatus({ ...ref, handoffId: 0 })).toEqual({ state: "missing" });
  });
});

describe("stopJobs", () => {
  test("revokes the token, then deletes the job", async () => {
    const k = fakeKube({ jobs: ["j1"] });
    const g = fakeFetch();
    expect(await createJobControl({ kube: k.kube, fetch: g.f }).stopJobs(37)).toEqual(["j1"]);
    expect(k.calls).toEqual(["listJobs app.kubernetes.io/managed-by=centaur,centaur-issue=37", "getSecret j1-git-token", "deleteJob j1"]);
    expect(g.requests).toEqual([{ url: "https://api.github.com/installation/token", method: "DELETE", auth: "Bearer ghs_SECRET" }]);
  });

  test("the revoke happens before the delete", async () => {
    const order: string[] = [];
    const k = fakeKube({ jobs: ["j1"] });
    const kube = { ...k.kube, deleteJob: async () => { order.push("delete"); } } as KubeClient;
    const f = (async () => { order.push("revoke"); return new Response(null, { status: 204 }); }) as unknown as typeof fetch;
    await createJobControl({ kube, fetch: f }).stopJobs(37);
    expect(order).toEqual(["revoke", "delete"]);
  });

  test("a revoke failure is logged without the token and the job is still deleted", async () => {
    const k = fakeKube({ jobs: ["j1"] });
    const log: string[] = [];
    await createJobControl({ kube: k.kube, fetch: fakeFetch(true).f, log: (l) => log.push(l) }).stopJobs(37);
    expect(k.calls).toContain("deleteJob j1");
    expect(log).toHaveLength(1);
    expect(log[0]).toContain("j1");
    expect(log[0]).not.toContain("ghs_SECRET");
  });

  test("an expired token (401) counts as revoked; a missing Secret just deletes", async () => {
    const k = fakeKube({ jobs: ["j1"] });
    const f401 = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
    const log: string[] = [];
    await createJobControl({ kube: k.kube, fetch: f401, log: (l) => log.push(l) }).stopJobs(37);
    expect(log).toEqual([]);
    const k2 = fakeKube({ jobs: ["j2"], token: null });
    const g = fakeFetch();
    await createJobControl({ kube: k2.kube, fetch: g.f }).stopJobs(37);
    expect(g.requests).toEqual([]);
    expect(k2.calls).toContain("deleteJob j2");
  });

  test("the job for `except` is kept, the others stop", async () => {
    const k = fakeKube({ jobs: [NAME, "old1", "old2"] });
    const stopped = await createJobControl({ kube: k.kube, fetch: fakeFetch().f }).stopJobs(37, ref);
    expect(stopped).toEqual(["old1", "old2"]);
    expect(k.calls).not.toContain(`deleteJob ${NAME}`);
  });

  test("a failed delete is reported after the other jobs were handled", async () => {
    const k = fakeKube({ jobs: ["j1", "j2"], failDelete: "j1" });
    await expect(createJobControl({ kube: k.kube, fetch: fakeFetch().f }).stopJobs(37)).rejects.toThrow("delete boom");
    expect(k.calls).toContain("deleteJob j2");
  });

  test("a dry run says what it would stop and changes nothing", async () => {
    const k = fakeKube({ jobs: ["j1"] });
    const lines: string[] = [];
    const g = fakeFetch();
    await createJobControl({ kube: k.kube, fetch: g.f, dryRun: (l) => lines.push(l) }).stopJobs(37);
    expect(lines).toEqual(["stop job j1"]);
    expect(g.requests).toEqual([]);
    expect(k.calls.filter((c) => c.startsWith("delete") || c.startsWith("getSecret"))).toEqual([]);
  });
});

describe("kube getSecret", () => {
  test("returns the object, or undefined on 404", async () => {
    const mk = (status: number, json?: unknown) => createKubeClient({ namespace: "centaur", transport: async () => ({ status, json }) });
    expect(await mk(200, { metadata: { name: "s" } }).getSecret("s")).toMatchObject({ metadata: { name: "s" } });
    expect(await mk(404).getSecret("s")).toBeUndefined();
    await expect(mk(500, { message: "boom" }).getSecret("s")).rejects.toThrow("getSecret s: status 500: boom");
  });
});

describe("retrospective jobs and stopJob", () => {
  test("stopJobs leaves a job labelled centaur-kind=retrospective alone and still stops the others", async () => {
    const k = fakeKube({ jobs: ["j1"] });
    const kube = {
      ...k.kube,
      listJobs: async () => [obj({ name: "j1", labels: {} }), obj({ name: "retro", labels: { "centaur-kind": "retrospective" } })],
    } as unknown as KubeClient;
    expect(await createJobControl({ kube, fetch: fakeFetch().f }).stopJobs(37)).toEqual(["j1"]);
    expect(k.calls).not.toContain("deleteJob retro");
    expect(k.calls).toContain("deleteJob j1");
  });

  test("stopJob revokes the token, then deletes the one job", async () => {
    const k = fakeKube();
    const g = fakeFetch();
    await createJobControl({ kube: k.kube, fetch: g.f }).stopJob(ref);
    expect(k.calls).toEqual([`getSecret ${NAME}-git-token`, `deleteJob ${NAME}`]);
    expect(g.requests).toEqual([{ url: "https://api.github.com/installation/token", method: "DELETE", auth: "Bearer ghs_SECRET" }]);
  });

  test("stopJob throws when the delete fails; a dry run only says so", async () => {
    await expect(createJobControl({ kube: fakeKube({ failDelete: NAME }).kube, fetch: fakeFetch().f }).stopJob(ref)).rejects.toThrow("delete boom");
    const k = fakeKube();
    const lines: string[] = [];
    await createJobControl({ kube: k.kube, dryRun: (l) => lines.push(l) }).stopJob(ref);
    expect(lines).toEqual([`stop job ${NAME}`]);
    expect(k.calls).toEqual([]);
  });
});

describe("the job's own reason in a failed job's note", () => {
  const withMessage = (message: unknown, extra: Record<string, unknown> = {}) =>
    fakeKube({
      job: job([failedCond("BackoffLimitExceeded")]),
      pods: [pod({ ...extra, containerStatuses: [{ name: "agent", state: { terminated: { exitCode: 1, reason: "Error", message } } }] })],
    });
  const reasonOf = async (k: ReturnType<typeof fakeKube>) =>
    ((await createJobControl({ kube: k.kube }).jobStatus(ref)) as { reason: string }).reason;

  test("is appended in a code span", async () => {
    expect(await reasonOf(withMessage("AI proxy refused the request (429: [ai-proxy] this job has reached its spend limit)"))).toBe(
      "the container `agent` exited with code 1 (Error): `AI proxy refused the request (429: [ai-proxy] this job has reached its spend limit)`",
    );
  });

  test.each([undefined, "", "  \n ", 5])("a missing or empty message (%j) leaves the note as before", async (m) => {
    expect(await reasonOf(withMessage(m))).toBe("the container `agent` exited with code 1 (Error)");
  });

  test("is cut to 200 characters, on one line, without back-ticks or comment markers", async () => {
    const r = await reasonOf(withMessage(`a\`b <!-- x --> \n${"word ".repeat(100)}`));
    const note = r.slice(r.indexOf(": `") + 3, -1);
    expect(note.length).toBeLessThanOrEqual(201);
    expect(note).not.toMatch(/[\n`]|<!--|-->/);
  });

  test.each([
    "refused ghs_abcdef123456",
    "x github_pat_11AAAA",
    "key cj1.abc.def",
    "key sk-ant-abc",
    "Authorization: Bearer abc",
    `long ${"A1b2_".repeat(8)}`,
  ])("a message with a secret shape (%s) is dropped", async (m) => {
    expect(await reasonOf(withMessage(m))).toBe("the container `agent` exited with code 1 (Error)");
  });

  test("never replaces an eviction or an exceeded deadline", async () => {
    const evicted = fakeKube({
      job: job([failedCond("X")]),
      pods: [pod({ reason: "Evicted", message: "out of disk", containerStatuses: [{ name: "agent", state: { terminated: { exitCode: 1, message: "boom" } } }] })],
    });
    expect(await reasonOf(evicted)).toBe("the pod was evicted: out of disk");
    const late = fakeKube({
      job: job([failedCond("DeadlineExceeded")]),
      pods: [pod({ containerStatuses: [{ name: "agent", state: { terminated: { exitCode: 143, message: "boom" } } }] })],
    });
    expect(await reasonOf(late)).toBe("the run time was used up (`DeadlineExceeded`)");
  });

  test("with no pod the note still posts", async () => {
    expect(await reasonOf(fakeKube({ job: job([failedCond("X")]) }))).toContain("its pod has no more detail");
  });
});
