import { jobKey } from "@centaur/ai-proxy/job-key";
import { accessPermissions, installationToken, revokeToken } from "./app-token.js";
import type { TokenPermissions } from "./app-token.js";
import type { Access } from "./role.js";
import { buildAgentPrompt } from "./agent-prompt.js";
import { durationMs } from "./duration.js";
import { jobCode } from "./job-code.js";
import { KIND_LABEL, RETROSPECTIVE_KIND, createJobControl } from "./job-lifecycle.js";
import type { JobControl } from "./job-lifecycle.js";
import { jobName, jobResources } from "./job-resources.js";
import { proxyJobId } from "./run-usage.js";
import type { JobResources, JobTemplate, KubeObject } from "./job-resources.js";
import type { KubeClient } from "./kube.js";
import type { AgentRole } from "./role.js";
import type { Settings } from "./settings.js";
import type { Workflow } from "./workflow.js";

/** The limits used when neither the role nor `defaults.agent` sets one: the values in `templates/centaur.yaml`. */
export const FALLBACK_LIMITS = { run_time: "1h", spend_usd: 5, questions: 5 } as const;
/** A job key outlives the job's run time by this much. */
const KEY_GRACE_MS = 15 * 60 * 1000;

export interface EnsureJobInput {
  /** The orchestrator's key; the job code comes from it. */
  key: Uint8Array;
  /** `owner/name` */
  repository: string;
  issue: number;
  workflow: Workflow;
  /** The step to start and the agent role that plays it. */
  step: string;
  role: AgentRole;
  round: number;
  /** The handoff comment this job answers. */
  handoffId: number;
  /** The issue's pull request, if there is one. */
  pullRequest?: number | undefined;
  /** The text of the "in progress" status comment the job posts before it starts Pi. */
  statusBody?: string | undefined;
}

/** The annotation on a job's `-git-token` Secret with the token's expiry (ISO 8601). */
export const TOKEN_EXPIRES_ANNOTATION = "centaur-token-expires";
/** A token that expires in less than this is renewed. */
export const RENEW_BEFORE_MS = 20 * 60 * 1000;

export interface RenewTokenInput {
  repository: string;
  issue: number;
  step: string;
  round: number;
  handoffId: number;
  /** The role that plays the step: its `access` sets the new token's permissions. */
  role: { access: Access };
}

/** The step name of a retrospective job. */
export const RETROSPECTIVE_STEP = "retrospective";

export interface EnsureRetrospectiveInput {
  /** `owner/name` */
  repository: string;
  issue: number;
  /** The ID of the "retrospective started" note: the job's name comes from it, so one note means one job. */
  noteId: number;
  /** `retrospective.md` with its placeholders filled. */
  prompt: string;
  model: string;
  runTime: string;
  spendUsd: number;
}

/** Makes sure the job for a handoff exists, and keeps its token fresh. */
export interface JobStarter extends JobControl {
  ensureJob(input: EnsureJobInput): Promise<"started" | "exists">;
  /** Starts the retrospective job for a note (comment access only, no thinking). Idempotent like `ensureJob`. */
  ensureRetrospective(input: EnsureRetrospectiveInput): Promise<"started" | "exists">;
  /** The retrospective jobs that exist, as issue and note ID. Jobs without valid values are logged and left out. */
  listRetrospectives(): Promise<{ issue: number; noteId: number }[]>;
  /**
   * For a job that is running: if its token expires in less than 20 minutes (or the Secret has no expiry),
   * makes a new one, writes it to the Secret, then revokes the old one. Never throws: a failure is logged
   * (naming the job and the stage, never a token) and tried again on the next pass.
   */
  renewToken(input: RenewTokenInput): Promise<"renewed" | "fresh" | "failed">;
}

export interface JobStarterOptions {
  kube: KubeClient;
  template: JobTemplate;
  image: string;
  namespace: string;
  /** ID and private key (PEM) of the agent App. */
  appId: string;
  privateKeyPem: string;
  /** The AI proxy's `JOB_KEY_SECRET` (hex or base64 text). */
  jobKeySecret: string;
  /** The preamble text with its placeholders. */
  preamble: string;
  /** The git name and email of every commit an agent job makes. */
  gitIdentity: { name: string; email: string };
  /** `defaults.agent` from centaur.yaml. */
  defaults: Settings["defaults"]["agent"];
  /** For GitHub; defaults to the real one. For tests. */
  fetch?: typeof fetch;
  /** Defaults to the real clock. For tests. */
  now?: () => Date;
  /** Dry run: say what would start through this function; make no token and create nothing. */
  dryRun?: (line: string) => void;
  /** Where log lines go (they never hold a token); defaults to stderr. */
  log?: (line: string) => void;
}

/** The limits for a role: its own, then `defaults.agent`, then the built-in fallback. */
export function agentLimits(role: AgentRole, defaults: Settings["defaults"]["agent"]): { run_time: string; spend_usd: number; questions: number } {
  return {
    run_time: role.limits.run_time ?? defaults.run_time ?? FALLBACK_LIMITS.run_time,
    spend_usd: role.limits.spend_usd ?? defaults.spend_usd ?? FALLBACK_LIMITS.spend_usd,
    questions: role.limits.questions ?? defaults.questions ?? FALLBACK_LIMITS.questions,
  };
}

/** Which of the objects the job owns, as `[kind, name]`. */
function owned(r: JobResources): ["ConfigMap" | "Secret", string][] {
  return [
    ["ConfigMap", r.promptConfigMap.metadata["name"] as string],
    ["Secret", r.jobKeySecret.metadata["name"] as string],
    ["Secret", r.gitTokenSecret.metadata["name"] as string],
  ];
}

export function createJobStarter(opts: JobStarterOptions): JobStarter {
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const control = createJobControl({ kube: opts.kube, ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}), ...(opts.log !== undefined ? { log: opts.log } : {}), ...(opts.dryRun !== undefined ? { dryRun: opts.dryRun } : {}) });
  /** What a job needs once it is known to be missing: built lazily, so an existing job costs no work. */
  interface JobPlan {
    prompt: string;
    model: string;
    thinking: string;
    runTime: string;
    spendUsd: number;
    access: Access;
    statusBody?: string | undefined;
  }
  async function startJob(input: { repository: string; issue: number; step: string; round: number; handoffId: number; kind?: "retrospective"; plan: () => JobPlan }): Promise<"started" | "exists"> {
    const handoff = String(input.handoffId);
    const name = jobName(input.issue, input.step, input.round, handoff).name;
    const secrets = [opts.privateKeyPem, opts.jobKeySecret];
    let stage = "check for the job";
    /** Names the stage and the job, and removes any secret from the message. */
    const fail = (e: unknown): Error => {
      let message = e instanceof Error ? e.message : String(e);
      for (const s of secrets) if (s.trim() !== "") message = message.split(s).join("[redacted]").split(s.trim()).join("[redacted]");
      return new Error(`Starting job ${name} failed at "${stage}": ${message}`);
    };
    try {
      const existing = await opts.kube.getJob(name);
      if (existing !== undefined) {
        // An earlier start may have stopped before the owner references were set; setting them again is harmless.
        if (opts.dryRun === undefined) {
          for (const [kind, objName] of [["ConfigMap", `${name}-prompt`], ["Secret", `${name}-job-key`], ["Secret", `${name}-git-token`]] as const) {
            stage = `set the Job as owner of ${kind} ${objName}`;
            await opts.kube.setOwner(kind, objName, existing);
          }
        }
        return "exists";
      }

      stage = "build the prompt";
      const plan = input.plan();
      const base = {
        namespace: opts.namespace,
        repository: input.repository,
        issue: input.issue,
        step: input.step,
        round: input.round,
        handoffId: input.handoffId,
        image: opts.image,
        model: plan.model,
        thinking: plan.thinking,
        runTime: plan.runTime,
        prompt: plan.prompt,
        gitName: opts.gitIdentity.name,
        gitEmail: opts.gitIdentity.email,
        ...(plan.statusBody !== undefined ? { statusBody: plan.statusBody } : {}),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
      };
      if (opts.dryRun !== undefined) {
        // Checks the objects can be built; the token and key are placeholders and never leave this function.
        jobResources(opts.template, { ...base, jobKey: "dry-run", gitToken: "dry-run" });
        opts.dryRun(`start ${input.kind === "retrospective" ? "retrospective " : ""}job ${name}`);
        return "started";
      }

      stage = "make the GitHub token";
      const permissions: TokenPermissions = accessPermissions(plan.access);
      const { token, expiresAt: tokenExpires } = await installationToken({
        appId: opts.appId,
        privateKeyPem: opts.privateKeyPem,
        repository: input.repository,
        permissions,
        ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}),
        now: now(),
      });
      secrets.push(token);

      stage = "make the job key";
      const spendCents = Math.round(plan.spendUsd * 100);
      const expiresAt = Math.floor((now().getTime() + durationMs(plan.runTime) + KEY_GRACE_MS) / 1000);
      // The AI proxy's job ID must match `pi-...`; the job name without its `centaur-` prefix keeps it short enough.
      const key = jobKey(opts.jobKeySecret, proxyJobId(input.issue, input.step, input.round, handoff), spendCents, expiresAt);
      secrets.push(key);

      stage = "build the objects";
      const resources = jobResources(opts.template, { ...base, jobKey: key, gitToken: token });

      resources.gitTokenSecret.metadata["annotations"] = {
        ...(resources.gitTokenSecret.metadata["annotations"] as object | undefined),
        [TOKEN_EXPIRES_ANNOTATION]: tokenExpires.toISOString(),
      };

      stage = "create the prompt ConfigMap";
      await opts.kube.createConfigMap(resources.promptConfigMap);
      stage = "create the job key Secret";
      await opts.kube.createSecret(resources.jobKeySecret);
      stage = "create the GitHub token Secret";
      await opts.kube.createSecret(resources.gitTokenSecret);
      stage = "create the Job";
      const job: KubeObject = await opts.kube.createJob(resources.job);
      for (const [kind, objName] of owned(resources)) {
        stage = `set the Job as owner of ${kind} ${objName}`;
        await opts.kube.setOwner(kind, objName, job);
      }
      return "started";
    } catch (e) {
      throw fail(e);
    }
  }

  return {
    ...control,
    async ensureJob(input) {
      if (opts.dryRun !== undefined && input.handoffId === 0) {
        // A dry run posts no handoff, so the new handoff has no ID and the job has no name yet.
        opts.dryRun(`start job for step ${input.step} (its name depends on the handoff that would be posted)`);
        return "started";
      }
      return startJob({
        repository: input.repository,
        issue: input.issue,
        step: input.step,
        round: input.round,
        handoffId: input.handoffId,
        plan: () => {
          const limits = agentLimits(input.role, opts.defaults);
          const prompt = buildAgentPrompt({
            preamble: opts.preamble,
            workflow: input.workflow,
            step: input.step,
            role: input.role,
            repository: input.repository,
            issue: input.issue,
            pullRequest: input.pullRequest,
            jobCode: jobCode(input.key, input.repository, input.issue, input.handoffId),
            limits: { runTime: limits.run_time, spendUsd: limits.spend_usd, questions: limits.questions },
          });
          return { prompt, model: input.role.model.default, thinking: input.role.model.thinking, runTime: limits.run_time, spendUsd: limits.spend_usd, access: input.role.access, statusBody: input.statusBody };
        },
      });
    },

    async ensureRetrospective(input) {
      return startJob({
        repository: input.repository,
        issue: input.issue,
        step: RETROSPECTIVE_STEP,
        round: 1,
        handoffId: input.noteId,
        kind: "retrospective",
        plan: () => ({ prompt: input.prompt, model: input.model, thinking: "", runTime: input.runTime, spendUsd: input.spendUsd, access: "comment" }),
      });
    },

    async listRetrospectives() {
      const jobs = await opts.kube.listJobs(`app.kubernetes.io/managed-by=centaur,${KIND_LABEL}=${RETROSPECTIVE_KIND}`);
      const out: { issue: number; noteId: number }[] = [];
      for (const job of jobs) {
        const meta = job.metadata as { name?: unknown; labels?: Record<string, unknown>; annotations?: Record<string, unknown> };
        const issue = meta.labels?.["centaur-issue"];
        const note = meta.annotations?.["centaur-handoff"];
        const whole = (v: unknown): number | undefined => (typeof v === "string" && /^[1-9][0-9]*$/.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : undefined);
        const i = whole(issue);
        const n = whole(note);
        if (i === undefined || n === undefined) log(`Retrospective job ${typeof meta.name === "string" ? meta.name : "(unnamed)"} has no valid centaur-issue label or centaur-handoff annotation; skipped`);
        else out.push({ issue: i, noteId: n });
      }
      return out;
    },

    async renewToken(input) {
      if (opts.dryRun !== undefined) return "fresh";
      const name = jobName(input.issue, input.step, input.round, String(input.handoffId)).name;
      const secretName = `${name}-git-token`;
      const secrets = [opts.privateKeyPem];
      let stage = "read the token Secret";
      const message = (e: unknown): string => {
        let m = e instanceof Error ? e.message : String(e);
        for (const s of secrets) if (s.trim() !== "") m = m.split(s).join("[redacted]").split(s.trim()).join("[redacted]");
        return m.replace(/\s+/g, " ").trim();
      };
      try {
        const secret = await opts.kube.getSecret(secretName);
        if (secret === undefined) throw new Error(`Secret ${secretName} not found`);
        const meta = secret.metadata as Record<string, unknown> | undefined;
        const annotations = meta?.["annotations"] as Record<string, unknown> | undefined;
        const raw = annotations?.[TOKEN_EXPIRES_ANNOTATION];
        const expires = typeof raw === "string" ? new Date(raw).getTime() : NaN;
        // No (or unreadable) annotation counts as expiring now.
        if (!Number.isNaN(expires) && expires - now().getTime() >= RENEW_BEFORE_MS) return "fresh";
        const data = secret["data"] as Record<string, unknown> | undefined;
        const oldToken = Buffer.from(typeof data?.["git-token"] === "string" ? data["git-token"] : "", "base64").toString("utf8").trim();
        if (oldToken !== "") secrets.push(oldToken);

        stage = "make the new GitHub token";
        const { token, expiresAt } = await installationToken({
          appId: opts.appId,
          privateKeyPem: opts.privateKeyPem,
          repository: input.repository,
          permissions: accessPermissions(input.role.access),
          ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}),
          now: now(),
        });
        secrets.push(token);

        stage = "write the new token to the Secret";
        await opts.kube.replaceSecretData(secretName, { "git-token": token }, { [TOKEN_EXPIRES_ANNOTATION]: expiresAt.toISOString() });

        if (oldToken !== "") {
          stage = "revoke the old token";
          try {
            await revokeToken(oldToken, opts.fetch);
          } catch (e) {
            // The new token is already in place; the old one expires on its own.
            log(`Renewing the token of job ${name}: revoking the old token failed: ${message(e)}`);
          }
        }
        return "renewed";
      } catch (e) {
        log(`Renewing the token of job ${name} failed at "${stage}": ${message(e)}`);
        return "failed";
      }
    },
  };
}
