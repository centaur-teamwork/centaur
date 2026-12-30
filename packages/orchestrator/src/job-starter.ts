import { jobKey } from "@centaur/ai-proxy/job-key";
import { accessPermissions, installationToken } from "./app-token.js";
import type { TokenPermissions } from "./app-token.js";
import { buildAgentPrompt } from "./agent-prompt.js";
import { durationMs } from "./duration.js";
import { jobCode } from "./job-code.js";
import { createJobControl } from "./job-lifecycle.js";
import type { JobControl } from "./job-lifecycle.js";
import { jobName, jobResources } from "./job-resources.js";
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
}

/** Makes sure the job for a handoff exists. */
export interface JobStarter extends JobControl {
  ensureJob(input: EnsureJobInput): Promise<"started" | "exists">;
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
  const control = createJobControl({ kube: opts.kube, ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}), ...(opts.log !== undefined ? { log: opts.log } : {}), ...(opts.dryRun !== undefined ? { dryRun: opts.dryRun } : {}) });
  return {
    ...control,
    async ensureJob(input) {
      if (opts.dryRun !== undefined && input.handoffId === 0) {
        // A dry run posts no handoff, so the new handoff has no ID and the job has no name yet.
        opts.dryRun(`start job for step ${input.step} (its name depends on the handoff that would be posted)`);
        return "started";
      }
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

        const limits = agentLimits(input.role, opts.defaults);
        stage = "build the prompt";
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
        const base = {
          namespace: opts.namespace,
          repository: input.repository,
          issue: input.issue,
          step: input.step,
          round: input.round,
          handoffId: input.handoffId,
          image: opts.image,
          model: input.role.model.default,
          thinking: input.role.model.thinking,
          runTime: limits.run_time,
          prompt,
        };
        if (opts.dryRun !== undefined) {
          // Checks the objects can be built; the token and key are placeholders and never leave this function.
          jobResources(opts.template, { ...base, jobKey: "dry-run", gitToken: "dry-run" });
          opts.dryRun(`start job ${name}`);
          return "started";
        }

        stage = "make the GitHub token";
        const permissions: TokenPermissions = accessPermissions(input.role.access);
        const { token } = await installationToken({
          appId: opts.appId,
          privateKeyPem: opts.privateKeyPem,
          repository: input.repository,
          permissions,
          ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}),
          now: now(),
        });
        secrets.push(token);

        stage = "make the job key";
        const spendCents = Math.round(limits.spend_usd * 100);
        const expiresAt = Math.floor((now().getTime() + durationMs(limits.run_time) + KEY_GRACE_MS) / 1000);
        // The AI proxy's job ID must match `pi-...`; the job name without its `centaur-` prefix keeps it short enough.
        const key = jobKey(opts.jobKeySecret, `pi-${name.slice("centaur-".length)}`, spendCents, expiresAt);
        secrets.push(key);

        stage = "build the objects";
        const resources = jobResources(opts.template, { ...base, jobKey: key, gitToken: token });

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
    },
  };
}
