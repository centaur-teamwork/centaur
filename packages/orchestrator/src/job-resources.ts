import { createHash } from "node:crypto";
import { parseAllDocuments } from "yaml";
import { checkDuration, durationMs } from "./duration.js";
import { show } from "./show.js";

/** Thrown for a bad job template or bad input. The message names the field or placeholder. */
export class JobResourcesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobResourcesError";
  }
}

type Obj = Record<string, unknown>;

export const REQUIRED_PLACEHOLDERS = ["JOB_NAME", "IMAGE", "PROMPT_CONFIGMAP", "MODEL", "JOB_KEY_SECRET", "GITHUB_TOKEN_SECRET", "GIT_NAME", "GIT_EMAIL"] as const;
const OPTIONAL_PLACEHOLDERS = ["THINKING", "STATUS_REPOSITORY", "STATUS_ISSUE", "STATUS_BODY"] as const;
const KNOWN = new Set<string>([...REQUIRED_PLACEHOLDERS, ...OPTIONAL_PLACEHOLDERS]);
const EXACT = /^\$\{([A-Z_]+)\}$/;
const ANY = /\$\{[^}]*\}/;

/** A parsed job template (a single batch/v1 Job). */
export interface JobTemplate {
  readonly job: Readonly<Obj>;
}

export interface JobInput {
  namespace: string;
  /** `owner/name` */
  repository: string;
  issue: number;
  step: string;
  round: number;
  /** The handoff comment's ID. */
  handoffId: string | number;
  image: string;
  model: string;
  /** May be empty. */
  thinking: string;
  /** A duration as written in the settings, like `1h`. */
  runTime: string;
  prompt: string;
  jobKey: string;
  gitToken: string;
  /** The git name and email of every commit the job makes (`CENTAUR_GIT_NAME`, `CENTAUR_GIT_EMAIL`). */
  gitName: string;
  gitEmail: string;
  /** The text of the "in progress" status comment the job posts before it starts Pi. Left out: the job posts none. */
  statusBody?: string;
  /** Marks the job as a retrospective: it gets the label `centaur-kind: retrospective`, which the issue passes leave alone. */
  kind?: "retrospective";
}

export interface KubeObject extends Obj {
  apiVersion: string;
  kind: string;
  metadata: Obj;
}

export interface JobResources {
  job: KubeObject;
  promptConfigMap: KubeObject;
  jobKeySecret: KubeObject;
  gitTokenSecret: KubeObject;
}

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function walkStrings(value: unknown, visit: (s: string) => void): void {
  if (typeof value === "string") visit(value);
  else if (Array.isArray(value)) value.forEach((v) => walkStrings(v, visit));
  else if (isObj(value)) {
    for (const [k, v] of Object.entries(value)) {
      visit(k);
      walkStrings(v, visit);
    }
  }
}

/** Parses the template text. Throws JobResourcesError if it isn't a single batch/v1 Job with the required placeholders. */
export function parseJobTemplate(text: string): JobTemplate {
  let docs: unknown[];
  try {
    docs = parseAllDocuments(text).map((d) => {
      if (d.errors.length > 0) throw d.errors[0];
      return d.toJS();
    });
  } catch (e) {
    throw new JobResourcesError(`Job template is not valid YAML: ${(e as Error).message}`);
  }
  docs = docs.filter((d) => d !== null && d !== undefined);
  if (docs.length !== 1) throw new JobResourcesError(`Job template must hold exactly one object (found ${docs.length}).`);
  const job = docs[0];
  if (!isObj(job) || job["apiVersion"] !== "batch/v1" || job["kind"] !== "Job") {
    throw new JobResourcesError("Job template must be a single batch/v1 Job.");
  }
  if (!isObj(job["metadata"]) || !isObj(job["spec"])) throw new JobResourcesError("Job template needs metadata and spec.");
  const found = new Set<string>();
  walkStrings(job, (s) => {
    const m = EXACT.exec(s);
    if (m) found.add(m[1]!);
  });
  const missing = REQUIRED_PLACEHOLDERS.filter((p) => !found.has(p));
  if (missing.length > 0) throw new JobResourcesError(`Job template is missing placeholders: ${missing.map((m) => "${" + m + "}").join(", ")}.`);
  return { job };
}

const LABEL_VALUE = /^([A-Za-z0-9]([-_.A-Za-z0-9]*[A-Za-z0-9])?)?$/;
const MAX_NAME = 63;

function positiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new JobResourcesError(`${field}: must be a positive integer (got ${show(value)})`);
  }
  return value;
}

function nonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new JobResourcesError(`${field}: must be a non-empty string (got ${show(value)})`);
  return value;
}

/** The step in a form valid inside a Kubernetes name: lower case letters, digits and `-`. */
function stepSlug(step: string): string {
  const s = step.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  return s === "" ? "step" : s;
}

function trimDashes(s: string): string {
  return s.replace(/-+$/, "");
}

/** The deterministic job name; see requirement 5. */
export function jobName(issue: number, step: string, round: number, handoffId: string): { name: string; stepSlug: string } {
  const hex = createHash("sha256").update(handoffId).digest("hex").slice(0, 6);
  const head = `centaur-${issue}-`;
  const tail = `-r${round}-${hex}`;
  const room = MAX_NAME - head.length - tail.length;
  if (room < 1) throw new JobResourcesError(`issue/round: too large to make a name of at most ${MAX_NAME} characters`);
  const slug = stepSlug(step);
  const shortSlug = trimDashes(slug.slice(0, room)) || "s";
  return { name: head + shortSlug + tail, stepSlug: slug };
}

function check(input: JobInput): { handoffId: string } {
  nonEmpty(input.namespace, "namespace");
  if (!/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(input.namespace)) throw new JobResourcesError(`namespace: not a valid Kubernetes namespace (got ${show(input.namespace)})`);
  if (typeof input.repository !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repository)) {
    throw new JobResourcesError(`repository: must look like owner/name (got ${show(input.repository)})`);
  }
  positiveInt(input.issue, "issue");
  positiveInt(input.round, "round");
  nonEmpty(input.step, "step");
  nonEmpty(input.image, "image");
  nonEmpty(input.model, "model");
  if (typeof input.thinking !== "string") throw new JobResourcesError(`thinking: must be a string (got ${show(input.thinking)})`);
  const problems: string[] = [];
  const rt = checkDuration(input.runTime, "runTime", problems);
  if (rt === undefined || durationMs(rt) <= 0) throw new JobResourcesError(problems[0] ?? `runTime: must be longer than zero (got ${show(input.runTime)})`);
  nonEmpty(input.prompt, "prompt");
  nonEmpty(input.jobKey, "jobKey");
  nonEmpty(input.gitToken, "gitToken");
  nonEmpty(input.gitName, "gitName");
  nonEmpty(input.gitEmail, "gitEmail");
  const h = typeof input.handoffId === "number" ? String(input.handoffId) : input.handoffId;
  if (typeof h !== "string" || !/^[1-9][0-9]{0,18}$/.test(h)) throw new JobResourcesError(`handoffId: must be a positive whole number (got ${show(input.handoffId)})`);
  return { handoffId: h };
}

function substitute(value: unknown, values: Readonly<Record<string, string>>): unknown {
  if (typeof value === "string") {
    const m = EXACT.exec(value);
    if (m && KNOWN.has(m[1]!)) return values[m[1]!];
    const left = ANY.exec(value);
    if (left) throw new JobResourcesError(`Job template has an unfilled placeholder: ${left[0]}`);
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, values));
  if (isObj(value)) {
    const out: Obj = {};
    for (const [k, v] of Object.entries(value)) {
      const left = ANY.exec(k);
      if (left) throw new JobResourcesError(`Job template has an unfilled placeholder in a key: ${left[0]}`);
      out[k] = substitute(v, values);
    }
    return out;
  }
  return value;
}

/** Builds the Job, prompt ConfigMap and two Secrets for one agent job. Pure; the template is not changed. */
export function jobResources(template: JobTemplate, input: JobInput): JobResources {
  const { handoffId } = check(input);
  const { name, stepSlug: slug } = jobName(input.issue, input.step, input.round, handoffId);
  const promptName = `${name}-prompt`;
  const keyName = `${name}-job-key`;
  const tokenName = `${name}-git-token`;

  const stepLabel = LABEL_VALUE.test(input.step) && input.step.length <= MAX_NAME ? input.step : trimDashes(slug.slice(0, MAX_NAME)) || "step";
  const ownLabels = {
    "app.kubernetes.io/managed-by": "centaur",
    "centaur-issue": String(input.issue),
    "centaur-step": stepLabel,
    "centaur-round": String(input.round),
    ...(input.kind !== undefined ? { "centaur-kind": input.kind } : {}),
  };

  const job = substitute(structuredClone(template.job), {
    JOB_NAME: name,
    IMAGE: input.image,
    PROMPT_CONFIGMAP: promptName,
    MODEL: input.model,
    THINKING: input.thinking,
    STATUS_REPOSITORY: input.statusBody !== undefined ? input.repository : "",
    STATUS_ISSUE: input.statusBody !== undefined ? String(input.issue) : "",
    STATUS_BODY: input.statusBody ?? "",
    JOB_KEY_SECRET: keyName,
    GITHUB_TOKEN_SECRET: tokenName,
    GIT_NAME: input.gitName,
    GIT_EMAIL: input.gitEmail,
  }) as KubeObject;

  const meta = job.metadata;
  meta["name"] = name;
  meta["namespace"] = input.namespace;
  meta["labels"] = { ...(isObj(meta["labels"]) ? meta["labels"] : {}), ...ownLabels };
  meta["annotations"] = {
    ...(isObj(meta["annotations"]) ? meta["annotations"] : {}),
    "centaur-repository": input.repository,
    "centaur-handoff": handoffId,
  };
  const spec = job["spec"] as Obj;
  spec["activeDeadlineSeconds"] = durationMs(input.runTime) / 1000;
  const podSpec = spec["template"] as Obj;
  const podMeta = (isObj(podSpec["metadata"]) ? podSpec["metadata"] : (podSpec["metadata"] = {})) as Obj;
  podMeta["labels"] = { ...(isObj(podMeta["labels"]) ? podMeta["labels"] : {}), ...ownLabels };

  const objectMeta = (n: string): Obj => ({
    name: n,
    namespace: input.namespace,
    labels: { "app.kubernetes.io/name": "centaur-agent-job", ...ownLabels },
  });

  return {
    job,
    promptConfigMap: { apiVersion: "v1", kind: "ConfigMap", metadata: objectMeta(promptName), data: { prompt: input.prompt } },
    jobKeySecret: { apiVersion: "v1", kind: "Secret", metadata: objectMeta(keyName), type: "Opaque", stringData: { "job-key": input.jobKey } },
    gitTokenSecret: { apiVersion: "v1", kind: "Secret", metadata: objectMeta(tokenName), type: "Opaque", stringData: { "git-token": input.gitToken } },
  };
}

/** A copy of a ConfigMap or Secret owned by a created Job, so Kubernetes deletes it with the Job. */
export function withOwner<T extends KubeObject>(obj: T, job: { metadata?: { name?: unknown; uid?: unknown } }): T {
  const name = job.metadata?.name;
  const uid = job.metadata?.uid;
  if (typeof name !== "string" || name === "") throw new JobResourcesError("withOwner: the job has no metadata.name");
  if (typeof uid !== "string" || uid === "") throw new JobResourcesError("withOwner: the job has no metadata.uid");
  const copy = structuredClone(obj);
  copy.metadata["ownerReferences"] = [{ apiVersion: "batch/v1", kind: "Job", name, uid, controller: false, blockOwnerDeletion: false }];
  return copy;
}
