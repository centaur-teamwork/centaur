export type UpstreamAuth = "x-api-key" | "bearer";

export interface Config {
  port: number;
  upstreamUrl: string;
  upstreamApiKey: string;
  upstreamAuth: UpstreamAuth;
  upstreamTimeoutMs: number;
  upstreamIdleTimeoutMs: number;
  allowedModels: ReadonlySet<string>;
  modelMap: ReadonlyMap<string, string>;
  maxRequestsPerJob: number;
  hourlyTokenBudget: number;
  maxTokensCap: number;
  maxBodyBytes: number;
  logBodies: boolean;
}

type Env = Record<string, string | undefined>;

function int(env: Env, name: string, def: number, min = 1): number {
  const raw = env[name]?.trim();
  if (!raw) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`${name} must be a whole number of ${min} or more, got "${raw}"`);
  }
  return n;
}

function list(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Parses and checks the environment. Throws when the configuration is unusable. */
export function loadConfig(env: Env): Config {
  const allowedModels = new Set(list(env.ALLOWED_MODELS));
  if (allowedModels.size === 0) throw new Error("ALLOWED_MODELS must list at least one model");

  const auth = (env.UPSTREAM_AUTH?.trim() || "x-api-key") as string;
  if (auth !== "x-api-key" && auth !== "bearer") {
    throw new Error(`UPSTREAM_AUTH must be "x-api-key" or "bearer", got "${auth}"`);
  }

  const modelMap = new Map<string, string>();
  for (const pair of list(env.MODEL_MAP)) {
    const i = pair.indexOf("=");
    const from = pair.slice(0, i).trim();
    const to = pair.slice(i + 1).trim();
    if (i < 1 || !to) throw new Error(`MODEL_MAP entry "${pair}" must look like name=upstream-name`);
    modelMap.set(from, to);
  }

  return {
    port: int(env, "PORT", 8080, 0),
    upstreamUrl: (env.UPSTREAM_URL?.trim() || "https://api.anthropic.com").replace(/\/+$/, ""),
    upstreamApiKey: env.UPSTREAM_API_KEY ?? "",
    upstreamAuth: auth,
    upstreamTimeoutMs: int(env, "UPSTREAM_TIMEOUT_MS", 600_000),
    upstreamIdleTimeoutMs: int(env, "UPSTREAM_IDLE_TIMEOUT_MS", 120_000),
    allowedModels,
    modelMap,
    maxRequestsPerJob: int(env, "MAX_REQUESTS_PER_JOB", 500),
    hourlyTokenBudget: int(env, "HOURLY_TOKEN_BUDGET", 5_000_000),
    maxTokensCap: int(env, "MAX_TOKENS_CAP", 32_000),
    maxBodyBytes: int(env, "MAX_BODY_BYTES", 10 * 1024 * 1024),
    logBodies: env.LOG_BODIES === "true",
  };
}
