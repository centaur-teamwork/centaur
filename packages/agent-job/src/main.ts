// Start program of an agent job: checks the environment and network, sets up access, runs Pi once.
import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DEFAULT_PROBE, networkIsClosed, realProbeDeps } from "./egress-probe.js";
import { EnvError, readEnv } from "./env.js";
import { TOKEN_FILE, gitConfigEnv, ghWrapperText } from "./git-access.js";
import { modelsJsonText, piArgs } from "./pi-config.js";

function fail(message: string): never {
  console.error(`agent-job: ${message}`);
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
  writeFileSync(path.join(agentDir, "models.json"), modelsJsonText(env.aiProxyUrl));

  let prompt: string;
  try {
    prompt = readFileSync(env.promptFile, "utf8");
  } catch {
    fail("cannot read the prompt file");
  }

  const child = spawn("pi", piArgs({ model: env.model, thinking: env.thinking, prompt }), {
    stdio: "inherit",
    env: childEnv,
  });
  child.on("error", () => fail("cannot start pi"));
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 128 : 1)));
}

void main();
