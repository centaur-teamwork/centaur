// Start program of an agent job: checks the environment and network, sets up access, runs Pi once.
import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DEFAULT_PROBE, networkIsClosed, realProbeDeps } from "./egress-probe.js";
import { EnvError, readEnv } from "./env.js";
import { GH_PATH, TOKEN_FILE, gitConfigEnv, ghWrapperText } from "./git-access.js";
import { capLine, failureReason } from "./failure-reason.js";
import { modelsJsonText, piArgs } from "./pi-config.js";
import { startRelay, type Relay } from "./proxy-relay.js";
import { redact } from "./redact.js";
import { postStatusComment, type Exec } from "./status-comment.js";
import { writeTerminationMessage } from "./termination.js";

/** Runs a command with a time limit; the real `Exec`. */
const realExec: Exec = (command, args, { input, env, timeoutMs }) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < 2000) stderr += d.toString();
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: 127, stderr: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? null : code, stderr });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });

function fail(message: string): never {
  console.error(`agent-job: ${message}`);
  writeTerminationMessage(capLine(redact(message, [process.env["CENTAUR_JOB_KEY"] ?? ""])));
  process.exit(1);
}

async function main(): Promise<void> {
  let env;
  try {
    env = readEnv(process.env);
  } catch (e) {
    fail(e instanceof EnvError ? e.message : "invalid environment");
  }

  try {
    if (!(await networkIsClosed(env.egressProbe ?? DEFAULT_PROBE, realProbeDeps))) {
      fail("the network is open: a direct connection to the internet succeeded");
    }
  } catch (e) {
    fail(e instanceof Error ? e.message : "network check failed");
  }

  const childEnv: Record<string, string | undefined> = { ...process.env };
  // The prompt file path and probe are for this program only.
  delete childEnv["CENTAUR_PROMPT_FILE"];
  for (const name of ["CENTAUR_STATUS_REPOSITORY", "CENTAUR_STATUS_ISSUE", "CENTAUR_STATUS_BODY"]) delete childEnv[name];

  let tokenReadable = true;
  try {
    accessSync(TOKEN_FILE, constants.R_OK);
  } catch {
    tokenReadable = false;
  }
  const home = process.env["HOME"] ?? homedir();
  if (tokenReadable) {
    Object.assign(childEnv, gitConfigEnv({ name: env.gitName, email: env.gitEmail }));
    const bin = path.join(home, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "gh"), ghWrapperText(), { mode: 0o755 });
    childEnv["PATH"] = `${bin}:${process.env["PATH"] ?? ""}`;
  }

  const agentDir = path.join(home, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  let relay: Relay;
  try {
    relay = await startRelay({ target: env.aiProxyUrl });
  } catch {
    fail("cannot start the local relay");
  }
  writeFileSync(path.join(agentDir, "models.json"), modelsJsonText(relay.url));

  let prompt: string;
  try {
    prompt = readFileSync(env.promptFile, "utf8");
  } catch {
    fail("cannot read the prompt file");
  }

  // Centaur's "in progress" comment, just before Pi starts. A failure never stops the job.
  if (env.statusIncomplete) console.error("agent-job: status comment not posted: the status variables are incomplete");
  if (env.status !== undefined) {
    const ghEnv = { ...process.env };
    delete ghEnv["CENTAUR_JOB_KEY"];
    await postStatusComment({
      ...env.status,
      readToken: () => readFileSync(TOKEN_FILE, "utf8"),
      exec: realExec,
      env: ghEnv,
      gh: GH_PATH,
      log: (line) => console.error(line),
    });
  }

  const child = spawn("pi", piArgs({ model: env.model, thinking: env.thinking, prompt }), {
    stdio: "inherit",
    env: childEnv,
  });
  let spawnFailed = false;
  child.on("error", () => {
    spawnFailed = true;
    fail("cannot start pi");
  });
  let receivedSignal: string | undefined;
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.on(sig, () => {
      receivedSignal = sig;
      const reason = failureReason({ exitCode: null, signal: sig, outcome: relay.lastOutcome(), secrets: [env.jobKey] });
      if (reason !== undefined) writeTerminationMessage(reason);
      child.kill(sig);
    });
  }
  child.on("exit", (code, signal) => {
    const reason = failureReason({ exitCode: code, signal, spawnFailed, receivedSignal, outcome: relay.lastOutcome(), secrets: [env.jobKey] });
    if (reason !== undefined) writeTerminationMessage(reason);
    process.exit(code ?? (signal ? 128 : 1));
  });
}

void main();
