import { revokeToken } from "./app-token.js";
import { jobName } from "./job-resources.js";
import type { KubeObject } from "./job-resources.js";
import type { KubeClient } from "./kube.js";

/** The handoff a job answers: its name comes from these. */
export interface JobRef {
  issue: number;
  step: string;
  round: number;
  handoffId: number;
}

export type JobStatus =
  /** No Job of that name. */
  | { state: "missing" }
  | { state: "running" }
  /** `finishedAt` is when the Job completed; absent if the Job doesn't say. */
  | { state: "complete"; finishedAt?: Date }
  /** `reason` is one line of text for a person: no pod logs. */
  | { state: "failed"; reason: string };

/** Looks at jobs and stops them. */
export interface JobControl {
  /** The state of the Job for a handoff. */
  jobStatus(ref: JobRef): Promise<JobStatus>;
  /**
   * Stops every Job of the issue (found by label) except the one for `except`: revokes its GitHub token, then deletes it
   * (its ConfigMap and Secrets go with it). A revoke error is logged and doesn't block the delete.
   * Returns the names of the jobs stopped.
   */
  stopJobs(issue: number, except?: JobRef): Promise<string[]>;
  /** Stops the one Job for a handoff the same way. A Job that is already gone is not an error. */
  stopJob(ref: JobRef): Promise<void>;
}

/** The label that marks a retrospective job; `stopJobs` and the loop leave these alone. */
export const KIND_LABEL = "centaur-kind";
export const RETROSPECTIVE_KIND = "retrospective";

export interface JobControlOptions {
  kube: KubeClient;
  /** For GitHub; defaults to the real one. For tests. */
  fetch?: typeof fetch;
  /** Where log lines go; defaults to stderr. They never hold a token. */
  log?: (line: string) => void;
  /** Dry run: say what would stop through this function; change nothing. */
  dryRun?: (line: string) => void;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** One short line: whitespace collapsed, no comment markers. */
function oneLine(s: string, cap = 300): string {
  const flat = s.replace(/\s+/g, " ").replace(/<!--|-->/g, "").trim();
  return flat.length > cap ? `${flat.slice(0, cap)}…` : flat;
}

/** Shapes of secrets. A container message holding one is dropped, in case the job image failed to redact it. */
const SECRET_SHAPES = [/gh[pousr]_/, /github_pat_/, /cj1\./, /\bsk-/, /Bearer/i, /[A-Za-z0-9_-]{32,}/];

/** The job's own one-line reason (its termination message), safe to show; "" when there is none or it looks unsafe. */
function jobReason(message: string): string {
  if (SECRET_SHAPES.some((re) => re.test(message))) return "";
  return oneLine(message.replace(/`/g, ""), 199);
}

/** Why a failed Job ended, from the Job and its pods. Never reads logs. */
function failureReason(condition: Obj, pods: Obj[]): string {
  if (text(condition["reason"]) === "DeadlineExceeded") return "the run time was used up (`DeadlineExceeded`)";
  for (const pod of pods) {
    const status = isObj(pod["status"]) ? pod["status"] : {};
    if (text(status["reason"]) === "Evicted") {
      const message = oneLine(text(status["message"]));
      return `the pod was evicted${message !== "" ? `: ${message}` : ""}`;
    }
  }
  for (const pod of pods) {
    const status = isObj(pod["status"]) ? pod["status"] : {};
    for (const cs of list(status["containerStatuses"])) {
      const state = isObj(cs["state"]) ? cs["state"] : {};
      const t = isObj(state["terminated"]) ? state["terminated"] : undefined;
      if (t === undefined) continue;
      const code = typeof t["exitCode"] === "number" ? t["exitCode"] : undefined;
      const reason = oneLine(text(t["reason"]));
      const note = jobReason(text(t["message"]));
      return `the container \`${oneLine(text(cs["name"])) || "agent"}\` exited with code ${code ?? "unknown"}${reason !== "" ? ` (${reason})` : ""}${note !== "" ? `: \`${note}\`` : ""}`;
    }
  }
  const why = oneLine([text(condition["reason"]), text(condition["message"])].filter((x) => x !== "").join(": "));
  return `the job failed${why !== "" ? ` (${why})` : ""}, and its pod has no more detail`;
}

export function createJobControl(opts: JobControlOptions): JobControl {
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  /** Revokes the job's token (a failure is logged), then deletes the Job. */
  const stopByName = async (name: string): Promise<void> => {
    let token = "";
    try {
      const secret = await opts.kube.getSecret(`${name}-git-token`);
      const data = isObj(secret?.["data"]) ? secret["data"] : {};
      token = Buffer.from(text(data["git-token"]), "base64").toString("utf8").trim();
    } catch (e) {
      log(`Reading the token of job ${name} failed: ${oneLine((e as Error).message)}`);
    }
    if (token !== "") {
      try {
        await revokeToken(token, opts.fetch);
      } catch (e) {
        log(`Revoking the token of job ${name} failed: ${oneLine((e as Error).message).split(token).join("[redacted]")}`);
      }
    }
    await opts.kube.deleteJob(name);
  };
  return {
    async stopJob(ref) {
      const name = jobName(ref.issue, ref.step, ref.round, String(ref.handoffId)).name;
      if (opts.dryRun !== undefined) opts.dryRun(`stop job ${name}`);
      else await stopByName(name);
    },

    async jobStatus(ref) {
      if (opts.dryRun !== undefined && ref.handoffId === 0) return { state: "missing" };
      const name = jobName(ref.issue, ref.step, ref.round, String(ref.handoffId)).name;
      const job = await opts.kube.getJob(name);
      if (job === undefined) return { state: "missing" };
      const status = isObj(job["status"]) ? job["status"] : {};
      const conditions = list(status["conditions"]).filter((c) => text(c["status"]) === "True");
      const failed = conditions.find((c) => text(c["type"]) === "Failed");
      if (failed !== undefined) {
        const pods = await opts.kube.listPods(`job-name=${name}`);
        return { state: "failed", reason: failureReason(failed, pods) };
      }
      const complete = conditions.find((c) => text(c["type"]) === "Complete");
      if (complete !== undefined) {
        const at = new Date(text(status["completionTime"]) || text(complete["lastTransitionTime"]));
        return Number.isNaN(at.getTime()) ? { state: "complete" } : { state: "complete", finishedAt: at };
      }
      return { state: "running" };
    },

    async stopJobs(issue, except) {
      const keep = except === undefined || (opts.dryRun !== undefined && except.handoffId === 0) ? undefined : jobName(except.issue, except.step, except.round, String(except.handoffId)).name;
      const jobs = await opts.kube.listJobs(`app.kubernetes.io/managed-by=centaur,centaur-issue=${issue}`);
      const stopped: string[] = [];
      let failure: unknown;
      for (const job of jobs) {
        const meta = (job as KubeObject).metadata;
        const name = text(meta?.["name"]);
        if (name === "" || name === keep) continue;
        if (isObj(meta?.["labels"]) && meta["labels"][KIND_LABEL] === RETROSPECTIVE_KIND) continue;
        if (opts.dryRun !== undefined) {
          opts.dryRun(`stop job ${name}`);
          stopped.push(name);
          continue;
        }
        try {
          await stopByName(name);
          stopped.push(name);
        } catch (e) {
          failure ??= e;
        }
      }
      if (failure !== undefined) throw failure;
      return stopped;
    },
  };
}
