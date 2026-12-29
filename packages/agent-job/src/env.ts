// Reads and checks the environment the start program needs. Errors never contain the job key.

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface JobEnv {
  promptFile: string;
  model: string;
  aiProxyUrl: string;
  /** The signed job key. Only ever read from the environment by Pi; never write it anywhere. */
  jobKey: string;
  thinking: ThinkingLevel | undefined;
  gitName: string | undefined;
  gitEmail: string | undefined;
  egressProbe: string | undefined;
}

export class EnvError extends Error {}

const REQUIRED = ["CENTAUR_PROMPT_FILE", "CENTAUR_MODEL", "CENTAUR_AI_PROXY_URL", "CENTAUR_JOB_KEY"] as const;

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

export function readEnv(env: Record<string, string | undefined>): JobEnv {
  const missing = REQUIRED.filter((name) => nonEmpty(env[name]) === undefined);
  if (missing.length > 0) {
    throw new EnvError(`missing environment variable${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`);
  }
  const thinking = nonEmpty(env["CENTAUR_THINKING"]);
  if (thinking !== undefined && !(THINKING_LEVELS as readonly string[]).includes(thinking)) {
    throw new EnvError(`CENTAUR_THINKING must be one of: ${THINKING_LEVELS.join(", ")}`);
  }
  return {
    promptFile: env["CENTAUR_PROMPT_FILE"]!,
    model: env["CENTAUR_MODEL"]!,
    aiProxyUrl: env["CENTAUR_AI_PROXY_URL"]!,
    jobKey: env["CENTAUR_JOB_KEY"]!,
    thinking: thinking as ThinkingLevel | undefined,
    gitName: nonEmpty(env["CENTAUR_GIT_NAME"]),
    gitEmail: nonEmpty(env["CENTAUR_GIT_EMAIL"]),
    egressProbe: nonEmpty(env["CENTAUR_EGRESS_PROBE"]),
  };
}
