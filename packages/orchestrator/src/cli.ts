#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { assertKey } from "./checks.js";
import { loadConfigDir } from "./config-dir.js";
import { createGitHubClient } from "./github.js";
import type { GitHubClient } from "./github.js";
import { parseJobTemplate } from "./job-resources.js";
import { createJobStarter } from "./job-starter.js";
import type { JobStarter, JobStarterOptions } from "./job-starter.js";
import { createKubeClient } from "./kube.js";
import type { KubeClient } from "./kube.js";
import { runPass } from "./pass.js";

export interface CliIo {
  stdout(line: string): void;
  stderr(line: string): void;
  readFile(path: string): Promise<Uint8Array>;
  createClient(options: { token: string; repository: string }): GitHubClient;
  createKube(options: { namespace: string; baseUrl?: string }): KubeClient;
  createJobStarter(options: JobStarterOptions): JobStarter;
}

/** Centaur's own preamble, next to the packages (the same place from `src` and from `dist`). */
const DEFAULT_PREAMBLE = new URL("../../../prompts/preamble.md", import.meta.url);

const USAGE = `Usage: centaur-orchestrator pass <issue> --repo <owner/name> --config <dir> [--dry-run]

Runs one pass over one issue.

Environment:
  CENTAUR_GITHUB_TOKEN  installation token of the orchestrator App
  CENTAUR_KEY_FILE      path of the orchestrator's key file (raw bytes, at least 32)
  CENTAUR_ORCHESTRATOR_LOGIN  login of the orchestrator App's bot, for example centaur-teamwork-orchestrator[bot]
  CENTAUR_AGENT_LOGIN         login of the agent App's bot, for example centaur-teamwork-agent[bot]

Starting agent jobs (off unless CENTAUR_AGENT_IMAGE is set; then the others below are required, except the last two):
  CENTAUR_AGENT_IMAGE         image of the agent job
  CENTAUR_JOB_TEMPLATE        path of the job template (a batch/v1 Job with placeholders)
  CENTAUR_AGENT_APP_ID        ID of the agent App
  CENTAUR_AGENT_KEY_FILE      path of the agent App's private key (PEM)
  CENTAUR_JOB_KEY_SECRET_FILE path of the AI proxy's job-key secret (hex or base64 text)
  CENTAUR_NAMESPACE           namespace for the jobs (default centaur)
  CENTAUR_KUBE_API            unset: the Kubernetes API in the cluster; otherwise its URL, for example http://127.0.0.1:8001 for kubectl proxy

With --dry-run, "start job <name>" is printed instead; no token is made and nothing is created.`;

class UserError extends Error {}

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
      },
    });
  } catch (e) {
    return usageError((e as Error).message.split("\n")[0]);
  }
  const [command, issueText, ...extra] = parsed.positionals;
  if (command === undefined) return usageError(undefined);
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
    if (repo === undefined || config === undefined) throw new UserError("--repo and --config are required.");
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
    const keyText = Buffer.from(key);
    for (const s of [keyText.toString("utf8"), keyText.toString("latin1"), keyText.toString("base64"), keyText.toString("hex")]) {
      if (s.length >= 8) secrets.push(s);
    }
    assertKey("orchestrator", key);

    const { workflow, roles, settings } = await loadConfigDir(config);
    let client = io.createClient({ token: token!, repository: repo });
    const dry = parsed.values["dry-run"] === true;
    if (dry) client = dryRun(client, io.stdout);

    let jobs: JobStarter | undefined;
    const image = env["CENTAUR_AGENT_IMAGE"];
    if (image !== undefined && image !== "") {
      const need = (name: string): string => {
        const v = env[name];
        if (v === undefined || v === "") throw new UserError(`${name} is required when CENTAUR_AGENT_IMAGE is set.`);
        return v;
      };
      const templatePath = need("CENTAUR_JOB_TEMPLATE");
      const appId = need("CENTAUR_AGENT_APP_ID");
      const appKeyFile = need("CENTAUR_AGENT_KEY_FILE");
      const jobKeyFile = need("CENTAUR_JOB_KEY_SECRET_FILE");
      const namespace = env["CENTAUR_NAMESPACE"] || "centaur";
      const kubeApi = env["CENTAUR_KUBE_API"];
      const privateKeyPem = Buffer.from(await io.readFile(appKeyFile)).toString("utf8");
      const jobKeySecret = Buffer.from(await io.readFile(jobKeyFile)).toString("utf8");
      for (const s of [privateKeyPem, privateKeyPem.trim(), jobKeySecret, jobKeySecret.trim()]) if (s.length >= 8) secrets.push(s);
      const template = parseJobTemplate(Buffer.from(await io.readFile(templatePath)).toString("utf8"));
      const preambleUrl = settings.preamble.custom && settings.preamble.file !== undefined ? join(config, "..", settings.preamble.file) : DEFAULT_PREAMBLE;
      const preamble = Buffer.from(await io.readFile(typeof preambleUrl === "string" ? preambleUrl : fileURLToPath(preambleUrl))).toString("utf8");
      jobs = io.createJobStarter({
        kube: io.createKube({ namespace, ...(kubeApi !== undefined && kubeApi !== "" ? { baseUrl: kubeApi } : {}) }),
        template,
        image,
        namespace,
        appId,
        privateKeyPem,
        jobKeySecret,
        preamble,
        defaults: settings.defaults.agent,
        ...(dry ? { dryRun: io.stdout } : {}),
      });
    }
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
};

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  process.exitCode = await main(process.argv.slice(2), process.env, realIo);
}
