import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { parseJobTemplate, jobResources, withOwner, JobResourcesError } from "../src/index.js";
import type { JobInput } from "../src/index.js";

const TEXT = readFileSync(new URL("../../../deploy/agent-job/job.yaml", import.meta.url), "utf8");
const template = parseJobTemplate(TEXT);

const input: JobInput = {
  namespace: "centaur",
  repository: "centaur-teamwork/centaur",
  issue: 65,
  step: "build",
  round: 2,
  handoffId: 4400123456,
  image: "centaur-agent-job:dev",
  model: "claude-sonnet-5-5",
  thinking: "high",
  runTime: "1h",
  prompt: "SECRET-PROMPT-TEXT",
  jobKey: "SECRET-JOB-KEY",
  gitToken: "SECRET-GIT-TOKEN",
  gitName: "bot[bot]",
  gitEmail: "1+bot[bot]@users.noreply.github.com",
};

const get = (o: unknown, ...path: (string | number)[]): any => path.reduce((a: any, k) => a?.[k], o);

describe("parseJobTemplate", () => {
  test("accepts the real template", () => {
    expect(template.job["kind"]).toBe("Job");
  });
  test("rejects non-Jobs and several documents", () => {
    expect(() => parseJobTemplate("apiVersion: v1\nkind: Pod\n")).toThrow(JobResourcesError);
    expect(() => parseJobTemplate(TEXT + "\n---\n" + TEXT)).toThrow(/exactly one/);
    expect(() => parseJobTemplate(": : :\n  - [")).toThrow(/not valid YAML/);
  });
  test("names a missing placeholder", () => {
    expect(() => parseJobTemplate(TEXT.replace('"${GITHUB_TOKEN_SECRET}"', "fixed"))).toThrow(/GITHUB_TOKEN_SECRET/);
    expect(() => parseJobTemplate(TEXT.replaceAll('"${MODEL}"', "m"))).toThrow(/MODEL/);
  });
  test("names a missing git placeholder", () => {
    expect(() => parseJobTemplate(TEXT.replace('"${GIT_EMAIL}"', "fixed"))).toThrow(/Job template is missing placeholders: \$\{GIT_EMAIL\}\./);
    expect(() => parseJobTemplate(TEXT.replace('"${GIT_NAME}"', "fixed"))).toThrow(/GIT_NAME/);
  });
  test("a job gets the same git identity whatever the issue, step or kind", () => {
    const envOf = (i: JobInput) => get(jobResources(template, i).job, "spec", "template", "spec", "containers", 0, "env").filter((e: any) => e.name.startsWith("CENTAUR_GIT_"));
    const expected = [{ name: "CENTAUR_GIT_NAME", value: "bot[bot]" }, { name: "CENTAUR_GIT_EMAIL", value: "1+bot[bot]@users.noreply.github.com" }];
    expect(envOf(input)).toEqual(expected);
    expect(envOf({ ...input, issue: 999, step: "review", round: 3 })).toEqual(expected);
    expect(envOf({ ...input, step: "retrospective", kind: "retrospective" })).toEqual(expected);
  });
  test("an empty git name or email is refused, naming the field", () => {
    expect(() => jobResources(template, { ...input, gitName: "" })).toThrow(/gitName/);
    expect(() => jobResources(template, { ...input, gitEmail: "  " })).toThrow(/gitEmail/);
  });
  test("THINKING is optional", () => {
    expect(() => parseJobTemplate(TEXT.replace('"${THINKING}"', '""'))).not.toThrow();
  });
});

describe("jobResources", () => {
  const r = jobResources(template, input);
  const name = r.job.metadata["name"] as string;

  test("names", () => {
    expect(name).toMatch(/^centaur-65-build-r2-[0-9a-f]{6}$/);
    expect(r.promptConfigMap.metadata["name"]).toBe(`${name}-prompt`);
    expect(r.jobKeySecret.metadata["name"]).toBe(`${name}-job-key`);
    expect(r.gitTokenSecret.metadata["name"]).toBe(`${name}-git-token`);
    expect(jobResources(template, input).job.metadata["name"]).toBe(name);
    expect(jobResources(template, { ...input, handoffId: "4400123457" }).job.metadata["name"]).not.toBe(name);
  });

  test("placeholders are filled and refer to the new objects", () => {
    const pod = get(r.job, "spec", "template", "spec");
    const env = Object.fromEntries(pod.containers[0].env.map((e: any) => [e.name, e]));
    expect(pod.containers[0].image).toBe("centaur-agent-job:dev");
    expect(env["CENTAUR_MODEL"].value).toBe("claude-sonnet-5-5");
    expect(env["CENTAUR_THINKING"].value).toBe("high");
    expect(env["CENTAUR_JOB_KEY"].valueFrom.secretKeyRef.name).toBe(`${name}-job-key`);
    expect(pod.volumes.find((v: any) => v.name === "prompt").configMap.name).toBe(`${name}-prompt`);
    expect(pod.volumes.find((v: any) => v.name === "github-token").secret.secretName).toBe(`${name}-git-token`);
    expect(JSON.stringify(r.job)).not.toContain("${");
  });

  test("labels and annotations", () => {
    const own = { "app.kubernetes.io/managed-by": "centaur", "centaur-issue": "65", "centaur-step": "build", "centaur-round": "2" };
    for (const o of [r.job, r.promptConfigMap, r.jobKeySecret, r.gitTokenSecret]) {
      expect(o.metadata["labels"]).toMatchObject({ "app.kubernetes.io/name": "centaur-agent-job", ...own });
      expect(o.metadata["namespace"]).toBe("centaur");
    }
    expect(get(r.job, "spec", "template", "metadata", "labels")).toMatchObject({ "app.kubernetes.io/name": "centaur-agent-job", ...own });
    expect(r.job.metadata["annotations"]).toEqual({ "centaur-repository": "centaur-teamwork/centaur", "centaur-handoff": "4400123456" });
  });

  test("step with underscore", () => {
    const x = jobResources(template, { ...input, step: "tech_review" });
    expect(x.job.metadata["name"]).toMatch(/^centaur-65-tech-review-r2-/);
    expect(get(x.job.metadata, "labels", "centaur-step")).toBe("tech_review");
  });

  test("step that isn't a valid label value uses its job-name form", () => {
    const x = jobResources(template, { ...input, step: "Bad Step!" });
    expect(x.job.metadata["name"]).toMatch(/^centaur-65-bad-step-r2-/);
    expect(get(x.job.metadata, "labels", "centaur-step")).toBe("bad-step");
  });

  test("63 character limit with a long step", () => {
    const x = jobResources(template, { ...input, issue: 123456, round: 12, step: "a_very_long_step_name_".repeat(6) });
    const n = x.job.metadata["name"] as string;
    expect(n.length).toBeLessThanOrEqual(63);
    expect(n).toMatch(/^centaur-123456-[a-z0-9-]+-r12-[0-9a-f]{6}$/);
    expect(n).toMatch(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);
    const label = get(x.job.metadata, "labels", "centaur-step") as string;
    expect(label.length).toBeLessThanOrEqual(63);
    expect(label).toMatch(/^[A-Za-z0-9]([-_.A-Za-z0-9]*[A-Za-z0-9])?$/);
  });

  test("contents", () => {
    expect(r.promptConfigMap).toMatchObject({ apiVersion: "v1", kind: "ConfigMap", data: { prompt: "SECRET-PROMPT-TEXT" } });
    expect(r.jobKeySecret).toMatchObject({ kind: "Secret", type: "Opaque", stringData: { "job-key": "SECRET-JOB-KEY" } });
    expect(r.gitTokenSecret).toMatchObject({ kind: "Secret", type: "Opaque", stringData: { "git-token": "SECRET-GIT-TOKEN" } });
  });

  test("no secret value appears in the Job", () => {
    const s = JSON.stringify(r.job);
    for (const v of ["SECRET-PROMPT-TEXT", "SECRET-JOB-KEY", "SECRET-GIT-TOKEN"]) expect(s).not.toContain(v);
  });

  test("input can't change the structure", () => {
    const evil = "x\n  injected: true";
    const x = jobResources(template, { ...input, model: evil, image: "${MODEL}" });
    const env = get(x.job, "spec", "template", "spec", "containers", 0, "env");
    expect(env.find((e: any) => e.name === "CENTAUR_MODEL").value).toBe(evil);
    expect(get(x.job, "spec", "template", "spec", "containers", 0, "image")).toBe("${MODEL}");
    expect(x.job).not.toHaveProperty("injected");
  });

  test("deadline", () => {
    expect(get(r.job, "spec", "activeDeadlineSeconds")).toBe(3600);
    expect(get(jobResources(template, { ...input, runTime: "45m" }).job, "spec", "activeDeadlineSeconds")).toBe(2700);
    expect(get(jobResources(template, { ...input, runTime: "2d" }).job, "spec", "activeDeadlineSeconds")).toBe(172800);
  });

  test("everything else in the template is kept", () => {
    const orig = (template.job as any).spec.template.spec;
    const pod = get(r.job, "spec", "template", "spec");
    expect(pod.securityContext).toEqual(orig.securityContext);
    expect(pod.containers[0].securityContext).toEqual(orig.containers[0].securityContext);
    expect(pod.containers[0].resources).toEqual(orig.containers[0].resources);
    expect(pod.containers[0].volumeMounts).toEqual(orig.containers[0].volumeMounts);
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(pod.volumes.map((v: any) => v.name)).toEqual(orig.volumes.map((v: any) => v.name));
    expect(pod.volumes.filter((v: any) => v.emptyDir)).toEqual(orig.volumes.filter((v: any) => v.emptyDir));
    expect(get(r.job, "spec", "backoffLimit")).toBe(0);
    expect(get(r.job, "spec", "ttlSecondsAfterFinished")).toBeUndefined();
  });

  test("the template is not changed", () => {
    expect(JSON.stringify(template.job)).toContain("${JOB_NAME}");
  });

  test("an unknown leftover placeholder is an error naming it", () => {
    const t = parseJobTemplate(TEXT.replace("value: /etc/centaur/prompt/prompt", 'value: "${OTHER}"'));
    expect(() => jobResources(t, input)).toThrow(/\$\{OTHER\}/);
  });

  test.each([
    ["issue", { issue: 0 }],
    ["issue", { issue: 1.5 }],
    ["round", { round: -1 }],
    ["image", { image: "" }],
    ["model", { model: " " }],
    ["runTime", { runTime: "1w" }],
    ["runTime", { runTime: "0m" }],
    ["handoffId", { handoffId: "abc" }],
    ["handoffId", { handoffId: "" }],
    ["repository", { repository: "nope" }],
    ["namespace", { namespace: "Bad_NS" }],
    ["step", { step: "" }],
  ])("bad %s", (field, bad) => {
    expect(() => jobResources(template, { ...input, ...bad })).toThrow(new RegExp(`^${field}:`));
  });
});

describe("withOwner", () => {
  const r = jobResources(template, input);
  const created = { metadata: { name: "n", uid: "u-1" } };
  test("adds the owner reference to a copy", () => {
    const o = withOwner(r.jobKeySecret, created);
    expect(o.metadata["ownerReferences"]).toEqual([
      { apiVersion: "batch/v1", kind: "Job", name: "n", uid: "u-1", controller: false, blockOwnerDeletion: false },
    ]);
    expect(r.jobKeySecret.metadata).not.toHaveProperty("ownerReferences");
  });
  test("needs a uid", () => {
    expect(() => withOwner(r.promptConfigMap, { metadata: { name: "n" } })).toThrow(/uid/);
    expect(() => withOwner(r.promptConfigMap, {})).toThrow(JobResourcesError);
  });
});

describe("status comment placeholders", () => {
  const env = (r: ReturnType<typeof jobResources>) =>
    Object.fromEntries(get(r.job, "spec", "template", "spec").containers[0].env.map((e: any) => [e.name, e.value]));
  test("filled when the input has a status body, empty otherwise", () => {
    const withBody = env(jobResources(template, { ...input, statusBody: "hello\n<!-- x -->" }));
    expect(withBody["CENTAUR_STATUS_REPOSITORY"]).toBe(input.repository);
    expect(withBody["CENTAUR_STATUS_ISSUE"]).toBe(String(input.issue));
    expect(withBody["CENTAUR_STATUS_BODY"]).toBe("hello\n<!-- x -->");
    const without = env(jobResources(template, input));
    expect([without["CENTAUR_STATUS_REPOSITORY"], without["CENTAUR_STATUS_ISSUE"], without["CENTAUR_STATUS_BODY"]]).toEqual(["", "", ""]);
  });
  test("a template without them still parses and builds", () => {
    const old = TEXT.replace(/ *- name: CENTAUR_STATUS_\w+\n *value: "\$\{STATUS_\w+\}"\n/g, "");
    expect(old).not.toContain("STATUS_BODY}\"");
    expect(() => jobResources(parseJobTemplate(old), { ...input, statusBody: "x" })).not.toThrow();
  });
});
