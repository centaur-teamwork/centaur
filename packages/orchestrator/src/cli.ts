#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { assertKey } from "./checks.js";
import { loadConfigDir } from "./config-dir.js";
import { parseInterval } from "./duration.js";
import { createGitHubClient, createRepoReader } from "./github.js";
import { createConfigWatcher, loadGitHubConfig } from "./config-source.js";
import { installationToken } from "./app-token.js";
import { runLoop } from "./loop.js";
import { createTokenSource } from "./token-source.js";
import type { ConfigDir } from "./config-dir.js";
import type { GitHubClient, RepoReader } from "./github.js";
import { parseJobTemplate } from "./job-resources.js";
import { createJobStarter } from "./job-starter.js";
import type { JobStarter, JobStarterOptions } from "./job-starter.js";
import { createKubeClient } from "./kube.js";
import type { KubeClient } from "./kube.js";
import { createClosedLabelCleanup } from "./closed-labels.js";
import { createRetrospectives } from "./retrospective.js";
import { runPass } from "./pass.js";
import type { PassContext } from "./pass.js";
import { stepLabel } from "./entry.js";
import { httpUsageSource } from "./run-usage.js";
import type { UsageSource } from "./run-usage.js";

export interface CliIo {
  stdout(line: string): void;
  stderr(line: string): void;
  readFile(path: string): Promise<Uint8Array>;
  createClient(options: { token: string; repository: string }): GitHubClient;
  /** Reads files of the repository at a commit; unset: the real GitHub API. */
  createRepoReader?(options: { token: string; repository: string }): RepoReader;
  createKube(options: { namespace: string; baseUrl?: string }): KubeClient;
  createJobStarter(options: JobStarterOptions): JobStarter;
  /** Makes an installation token (no `permissions`: the App's own). */
  mintToken(options: { appId: string; privateKeyPem: string; repository: string }): Promise<{ token: string; expiresAt: Date }>;
  now(): Date;
  /** Resolves after `ms`, or early when the signal aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** Calls the handler on each SIGTERM or SIGINT; returns a function that stops listening. */
  onSignal(handler: () => void): () => void;
  exit(code: number): never;
}

/** Centaur's own preamble, next to the packages (the same place from `src` and from `dist`). */
const DEFAULT_PREAMBLE = new URL("../../../prompts/preamble.md", import.meta.url);
const RETROSPECTIVE_PROMPT = new URL("../../../prompts/retrospective.md", import.meta.url);

const USAGE = `Usage: centaur-orchestrator pass <issue> --repo <owner/name> [--config <dir>] [--dry-run]
       centaur-orchestrator run --repo <owner/name> [--config <dir>] [--interval <n>s|m|h|d]

--config <dir>: a local folder laid out like .centaur/. Default: read .centaur/ from the default branch of --repo on
      GitHub (run reads it again when the branch has a new commit).

pass: runs one pass over one issue.
run:  runs a pass over every issue with a step label, and every issue with an agent job, every --interval
      (default 1m, at least 15s). When jobs are on, each cycle also starts the retrospective of each issue closed
      since the last one (see learning in centaur.yaml). It also removes the step labels, centaur:paused and
      centaur:need-input from closed issues. Runs until stopped (SIGTERM or SIGINT; a second signal exits at once).
      It makes its own installation tokens and prints one JSON line per event.

Environment:
  CENTAUR_GITHUB_TOKEN  pass only: installation token of the orchestrator App
  CENTAUR_ORCHESTRATOR_APP_ID    run only: ID of the orchestrator App
  CENTAUR_ORCHESTRATOR_KEY_FILE  run only: path of the orchestrator App's private key (PEM)
  CENTAUR_KEY_FILE      path of the orchestrator's key file (raw bytes, at least 32)
  CENTAUR_ORCHESTRATOR_LOGIN  login of the orchestrator App's bot, for example centaur-teamwork-orchestrator[bot]
  CENTAUR_AGENT_LOGIN         login of the agent App's bot, for example centaur-teamwork-agent[bot]

Starting agent jobs (off unless CENTAUR_AGENT_IMAGE is set; then the others below are required, except the last two):
  CENTAUR_AGENT_IMAGE         image of the agent job
  CENTAUR_JOB_TEMPLATE        path of the job template (a batch/v1 Job with placeholders)
  CENTAUR_AGENT_APP_ID        ID of the agent App
  CENTAUR_AGENT_KEY_FILE      path of the agent App's private key (PEM)
  CENTAUR_JOB_KEY_SECRET_FILE path of the AI proxy's job-key secret (hex or base64 text)
  CENTAUR_GIT_NAME            git name of every agent commit, for example centaur-teamwork-agent[bot]
  CENTAUR_GIT_EMAIL           git email of every agent commit: <bot user ID>+<agent bot login>@users.noreply.github.com
  CENTAUR_NAMESPACE           namespace for the jobs (default centaur)
  CENTAUR_KUBE_API            unset: the Kubernetes API in the cluster; otherwise its URL, for example http://127.0.0.1:8001 for kubectl proxy

With --dry-run, "start job <name>" is printed instead; no token is made and nothing is created.`;

class UserError extends Error {}

/** Makes the job starter for a checked config; `undefined` when jobs are off (no CENTAUR_AGENT_IMAGE). */
type JobStarterFactory = (config: ConfigDir) => JobStarter;

/** The environment part of the job starter, read once at startup; used by `pass` and `run`. */
async function buildJobStarter(
  env: Readonly<Record<string, string | undefined>>,
  io: CliIo,
  secrets: string[],
  dry: boolean,
): Promise<JobStarterFactory | undefined> {
  const image = env["CENTAUR_AGENT_IMAGE"];
  if (image === undefined || image === "") return undefined;
  const need = (name: string): string => {
    const v = env[name];
    if (v === undefined || v === "") throw new UserError(`${name} is required when CENTAUR_AGENT_IMAGE is set.`);
    return v;
  };
  const templatePath = need("CENTAUR_JOB_TEMPLATE");
  const appId = need("CENTAUR_AGENT_APP_ID");
  const appKeyFile = need("CENTAUR_AGENT_KEY_FILE");
  const jobKeyFile = need("CENTAUR_JOB_KEY_SECRET_FILE");
  const needText = (name: string): string => {
    const v = env[name]?.trim();
    if (v === undefined || v === "") throw new UserError(`${name} is required when CENTAUR_AGENT_IMAGE is set.`);
    return v;
  };
  const gitIdentity = { name: needText("CENTAUR_GIT_NAME"), email: needText("CENTAUR_GIT_EMAIL") };
  const namespace = env["CENTAUR_NAMESPACE"] || "centaur";
  const kubeApi = env["CENTAUR_KUBE_API"];
  const privateKeyPem = Buffer.from(await io.readFile(appKeyFile)).toString("utf8");
  const jobKeySecret = Buffer.from(await io.readFile(jobKeyFile)).toString("utf8");
  for (const s of [privateKeyPem, privateKeyPem.trim(), jobKeySecret, jobKeySecret.trim()]) if (s.length >= 8) secrets.push(s);
  const template = parseJobTemplate(Buffer.from(await io.readFile(templatePath)).toString("utf8"));
  const defaultPreamble = Buffer.from(await io.readFile(fileURLToPath(DEFAULT_PREAMBLE))).toString("utf8");
  return (config) => io.createJobStarter({
    kube: io.createKube({ namespace, ...(kubeApi !== undefined && kubeApi !== "" ? { baseUrl: kubeApi } : {}) }),
    template,
    image,
    namespace,
    appId,
    privateKeyPem,
    jobKeySecret,
    preamble: config.preamble ?? defaultPreamble,
    gitIdentity,
    defaults: config.settings.defaults.agent,
    ...(dry ? { dryRun: io.stdout } : {}),
  });
}

/** The AI proxy's usage figures for status comments; `undefined` when CENTAUR_AI_PROXY_URL is unset. */
async function buildUsageSource(env: Readonly<Record<string, string | undefined>>, io: CliIo, secrets: string[], log: (line: string) => void): Promise<UsageSource | undefined> {
  const url = env["CENTAUR_AI_PROXY_URL"]?.trim();
  if (url === undefined || url === "") return undefined;
  const file = env["CENTAUR_JOB_KEY_SECRET_FILE"];
  if (file === undefined || file === "") throw new UserError("CENTAUR_JOB_KEY_SECRET_FILE is required when CENTAUR_AI_PROXY_URL is set.");
  const jobKeySecret = Buffer.from(await io.readFile(file)).toString("utf8");
  for (const s of [jobKeySecret, jobKeySecret.trim()]) if (s.length >= 8) secrets.push(s);
  return httpUsageSource({ url, jobKeySecret: jobKeySecret.trim(), now: () => io.now(), log });
}

function addKeySecrets(secrets: string[], key: Uint8Array): void {
  const keyText = Buffer.from(key);
  for (const s of [keyText.toString("utf8"), keyText.toString("latin1"), keyText.toString("base64"), keyText.toString("hex")]) {
    if (s.length >= 8) secrets.push(s);
  }
}

const TOKEN_SHAPE = /gh[a-z]_[A-Za-z0-9]{20,}/g;
const REPO_SHAPE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

type Parsed = { values: { repo?: string; config?: string; "dry-run"?: boolean; interval?: string }; positionals: string[] };

async function runCommand(
  parsed: Parsed,
  env: Readonly<Record<string, string | undefined>>,
  io: CliIo,
  usageError: (message: string | undefined) => number,
): Promise<number> {
  const secrets: string[] = [];
  const clean = (text: string): string => {
    let out = text;
    for (const s of secrets) out = out.split(s).join("***");
    return out.replace(TOKEN_SHAPE, "***");
  };
  // Secrets are removed from each string before it is encoded (a PEM has newlines, which JSON escapes), and again from the line.
  const scrub = (value: unknown): unknown => {
    if (typeof value === "string") return clean(value).replace(/\s*\r?\n\s*/g, " ");
    if (Array.isArray(value)) return value.map(scrub);
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v)]));
    return value;
  };
  const line = (record: Record<string, unknown>): void => {
    io.stdout(clean(JSON.stringify(scrub(record))));
  };

  let intervalMs: number;
  const { repo, config } = parsed.values;
  try {
    if (parsed.positionals.length > 1) throw new UserError("run takes no issue number.");
    if (parsed.values["dry-run"] === true) throw new UserError("--dry-run is only for pass.");
    if (repo === undefined) throw new UserError("--repo is required.");
    if (!REPO_SHAPE.test(repo)) throw new UserError("--repo must be owner/name.");
    try {
      intervalMs = parseInterval(parsed.values.interval ?? "1m");
    } catch (e) {
      throw new UserError((e as Error).message);
    }
    for (const name of ["CENTAUR_ORCHESTRATOR_APP_ID", "CENTAUR_ORCHESTRATOR_KEY_FILE", "CENTAUR_KEY_FILE", "CENTAUR_ORCHESTRATOR_LOGIN", "CENTAUR_AGENT_LOGIN"]) {
      const v = env[name];
      if (v === undefined || v === "") throw new UserError(`${name} is required.`);
    }
  } catch (e) {
    if (e instanceof UserError) return usageError(e.message);
    throw e;
  }

  try {
    const appId = env["CENTAUR_ORCHESTRATOR_APP_ID"]!;
    const key = await io.readFile(env["CENTAUR_KEY_FILE"]!);
    addKeySecrets(secrets, key);
    assertKey("orchestrator", key);
    const privateKeyPem = Buffer.from(await io.readFile(env["CENTAUR_ORCHESTRATOR_KEY_FILE"]!)).toString("utf8");
    for (const s of [privateKeyPem, privateKeyPem.trim()]) if (s.length >= 8) secrets.push(s);
    for (const l of privateKeyPem.split(/\r?\n/)) if (l.length >= 16 && !l.startsWith("-----")) secrets.push(l.trim());
    const token = env["CENTAUR_GITHUB_TOKEN"];
    if (token !== undefined && token !== "") secrets.push(token);

    const local = config !== undefined ? await loadConfigDir(config) : undefined;
    const makeJobs = await buildJobStarter(env, io, secrets, false);
    const usage = await buildUsageSource(env, io, secrets, (l) => line({ msg: l }));
    const kubeApi = env["CENTAUR_KUBE_API"];
    const kube = io.createKube({ namespace: env["CENTAUR_NAMESPACE"] || "centaur", ...(kubeApi !== undefined && kubeApi !== "" ? { baseUrl: kubeApi } : {}) });

    const tokens = createTokenSource({
      mint: () => io.mintToken({ appId, privateKeyPem, repository: repo! }),
      now: () => io.now(),
      onToken: (t) => secrets.push(t),
    });
    let cached: { token: string; client: GitHubClient } | undefined;
    const clientFor = async (): Promise<GitHubClient> => {
      const t = await tokens.get();
      if (cached?.token !== t) cached = { token: t, client: io.createClient({ token: t, repository: repo! }) };
      return cached.client;
    };
    const activate = (c: ConfigDir): { source: ConfigDir; context: PassContext; stepLabels: string[]; jobs: JobStarter | undefined } => {
      const jobs = makeJobs?.(c);
      return {
        source: c,
        jobs,
        context: {
          key,
          repository: repo!,
          workflow: c.workflow,
          roles: c.roles,
          people: c.settings.people,
          orchestratorLogin: env["CENTAUR_ORCHESTRATOR_LOGIN"]!,
          agentLogin: env["CENTAUR_AGENT_LOGIN"]!,
          checks: { maxWait: c.settings.checks.max_wait, maxRounds: c.settings.checks.max_rounds },
          ...(jobs !== undefined ? { jobs } : {}),
          ...(usage !== undefined ? { usage } : {}),
        },
        stepLabels: Object.keys(c.workflow.steps)
          .map((step) => stepLabel(step))
          .filter((l): l is string => l !== undefined),
      };
    };
    // The config in use. It changes only in `prepare`, between cycles, never in the middle of one.
    let active = local !== undefined ? activate(local) : undefined;

    let readerCache: { token: string; reader: RepoReader } | undefined;
    const readerFor = async (): Promise<RepoReader> => {
      const t = await tokens.get();
      if (readerCache?.token !== t) readerCache = { token: t, reader: (io.createRepoReader ?? createRepoReader)({ token: t, repository: repo! }) };
      return readerCache.reader;
    };
    const watcher =
      local === undefined
        ? createConfigWatcher({
            reader: readerFor,
            repository: repo!,
            log: (record) => line({ time: io.now().toISOString(), ...record }),
          })
        : undefined;

    // Retrospectives need jobs: a note without a job could never be followed by one.
    const retros =
      makeJobs !== undefined
        ? createRetrospectives({
            client: clientFor,
            prompt: Buffer.from(await io.readFile(fileURLToPath(RETROSPECTIVE_PROMPT))).toString("utf8"),
            now: () => io.now(),
            log: (record) => line({ time: io.now().toISOString(), ...record }),
          })
        : undefined;

    const cleanup = createClosedLabelCleanup({
      client: clientFor,
      now: () => io.now(),
      log: (record) => line({ time: io.now().toISOString(), ...record }),
    });

    const abort = new AbortController();
    let signals = 0;
    const off = io.onSignal(() => {
      signals++;
      if (signals === 1) abort.abort();
      else io.exit(1);
    });
    try {
      await runLoop({
        stepLabels: () => active?.stepLabels ?? [],
        ...(watcher !== undefined
          ? {
              prepare: async () => {
                await watcher.refresh();
                const loaded = watcher.current();
                if (loaded === undefined) return false;
                if (active?.source !== loaded.config) active = activate(loaded.config);
                return true;
              },
            }
          : {}),
        intervalMs,
        listIssuesWithLabel: async (label) => (await clientFor()).listOpenIssuesWithLabel(label),
        listJobs: () => kube.listJobs("app.kubernetes.io/managed-by=centaur"),
        pass: async (issue) => runPass(await clientFor(), active!.context, issue),
        ...(retros !== undefined
          ? {
              retrospectives: async () => {
                const a = active!;
                if (a.jobs === undefined) return undefined;
                return retros.runCycle({ context: a.context, stepLabels: a.stepLabels, learning: a.source.settings.learning, jobs: a.jobs });
              },
            }
          : {}),
        closedLabels: async () => cleanup.runCycle(active!.stepLabels),
        now: () => io.now(),
        sleep: (ms, signal) => io.sleep(ms, signal),
        signal: abort.signal,
        log: (record) => line(record),
      });
    } finally {
      off();
    }
    return 0;
  } catch (e) {
    // A missing job-starting variable is a usage error (2); anything else, for example an unreadable file, is 1.
    if (e instanceof UserError) return usageError(clean(e.message));
    const message = e instanceof Error ? e.message : String(e);
    io.stderr(`Error: ${clean(message).replace(/\s*\r?\n\s*/g, " ").trim()}`);
    return 1;
  }
}

/** Wraps a client so reads go through and each write is printed instead of made. */
function dryRun(client: GitHubClient, print: (line: string) => void): GitHubClient {
  return {
    getIssue: (issue) => client.getIssue(issue),
    listComments: (issue) => client.listComments(issue),
    listIssueEvents: (issue) => client.listIssueEvents(issue),
    async postComment(issue) {
      print(`post comment on #${issue}`);
      return { id: 0, url: "" };
    },
    async editComment(commentId) {
      print(`edit comment ${commentId}`);
    },
    async addLabel(issue, label) {
      print(`add label ${JSON.stringify(label)} to #${issue}`);
    },
    async removeLabel(issue, label) {
      print(`remove label ${JSON.stringify(label)} from #${issue}`);
    },
    getPermission: (login) => client.getPermission(login),
    findPullRequest: (branch) => client.findPullRequest(branch),
    getChecks: (sha) => client.getChecks(sha),
    getMergeable: (pr) => client.getMergeable(pr),
    listOpenIssuesWithLabel: (label) => client.listOpenIssuesWithLabel(label),
    listClosedIssuesWithLabel: (label) => client.listClosedIssuesWithLabel(label),
    listClosedIssuesSince: (since) => client.listClosedIssuesSince(since),
    async closeIssue(issue, reason) {
      print(`close #${issue} as ${reason}`);
    },
  };
}

/** Runs the command and returns the exit status. */
export async function main(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, io: CliIo): Promise<number> {
  const usageError = (message: string | undefined): number => {
    if (message !== undefined) io.stderr(message);
    io.stderr(USAGE);
    return 2;
  };

  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        repo: { type: "string" },
        config: { type: "string" },
        "dry-run": { type: "boolean" },
        interval: { type: "string" },
      },
    });
  } catch (e) {
    return usageError((e as Error).message.split("\n")[0]);
  }
  const [command, issueText, ...extra] = parsed.positionals;
  if (command === "pass" && parsed.values.interval !== undefined) return usageError("--interval is only for run.");
  if (command === undefined) return usageError(undefined);
  if (command === "run") return runCommand(parsed, env, io, usageError);
  if (command !== "pass") return usageError(`Unknown command ${JSON.stringify(command)}.`);

  const secrets: string[] = [];
  const clean = (text: string): string => {
    let out = text;
    for (const s of secrets) out = out.split(s).join("***");
    return out;
  };

  try {
    if (issueText === undefined || extra.length > 0) throw new UserError("Give exactly one issue number.");
    if (!/^[1-9][0-9]*$/.test(issueText) || !Number.isSafeInteger(Number(issueText))) {
      throw new UserError("The issue must be a whole number above 0.");
    }
    const issue = Number(issueText);
    const { repo, config } = parsed.values;
    if (repo === undefined) throw new UserError("--repo is required.");
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new UserError("--repo must be owner/name.");

    const token = env["CENTAUR_GITHUB_TOKEN"];
    const keyFile = env["CENTAUR_KEY_FILE"];
    const orchestratorLogin = env["CENTAUR_ORCHESTRATOR_LOGIN"];
    const agentLogin = env["CENTAUR_AGENT_LOGIN"];
    for (const [name, value] of [
      ["CENTAUR_GITHUB_TOKEN", token],
      ["CENTAUR_KEY_FILE", keyFile],
      ["CENTAUR_ORCHESTRATOR_LOGIN", orchestratorLogin],
      ["CENTAUR_AGENT_LOGIN", agentLogin],
    ] as const) {
      if (value === undefined || value === "") throw new UserError(`${name} is required.`);
    }
    secrets.push(token!);

    const key = await io.readFile(keyFile!);
    addKeySecrets(secrets, key);
    assertKey("orchestrator", key);

    let loaded: ConfigDir;
    if (config !== undefined) loaded = await loadConfigDir(config);
    else loaded = (await loadGitHubConfig((io.createRepoReader ?? createRepoReader)({ token: token!, repository: repo }), repo)).config;
    const { workflow, roles, settings } = loaded;
    let client = io.createClient({ token: token!, repository: repo });
    const dry = parsed.values["dry-run"] === true;
    if (dry) client = dryRun(client, io.stdout);

    const jobs = (await buildJobStarter(env, io, secrets, dry))?.(loaded);
    const usage = await buildUsageSource(env, io, secrets, (l) => io.stderr(l));
    const report = await runPass(
      client,
      {
        key,
        repository: repo,
        workflow,
        roles,
        people: settings.people,
        orchestratorLogin: orchestratorLogin!,
        agentLogin: agentLogin!,
        checks: { maxWait: settings.checks.max_wait, maxRounds: settings.checks.max_rounds },
        ...(jobs !== undefined ? { jobs } : {}),
        ...(usage !== undefined ? { usage } : {}),
      },
      issue,
    );
    io.stdout(JSON.stringify(report));
    return 0;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    io.stderr(`Error: ${clean(message).replace(/\s*\r?\n\s*/g, " ").trim()}`);
    return 1;
  }
}

const realIo: CliIo = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
  readFile: (path) => readFile(path),
  createClient: (options) => createGitHubClient(options),
  createKube: (options) => createKubeClient(options),
  createJobStarter: (options) => createJobStarter(options),
  mintToken: (options) => installationToken(options),
  now: () => new Date(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done);
    }),
  onSignal: (handler) => {
    process.on("SIGTERM", handler);
    process.on("SIGINT", handler);
    return () => {
      process.off("SIGTERM", handler);
      process.off("SIGINT", handler);
    };
  },
  exit: (code) => process.exit(code),
};

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  process.exitCode = await main(process.argv.slice(2), process.env, realIo);
}
