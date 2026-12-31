import { parseSecret } from "./job-key.js";

export type UpstreamAuth = "x-api-key" | "bearer";

export interface ModelPrice {
  /** US dollars per million input tokens. */
  input: number;
  /** US dollars per million output tokens. */
  output: number;
  /** US dollars per million cache read tokens (default 0.1 × input). */
  cacheRead: number;
  /** US dollars per million cache write tokens, 5-minute lifetime (default 1.25 × input). */
  cacheWrite: number;
  /** US dollars per million cache write tokens with a 1-hour lifetime (always 2 × input). */
  cacheWrite1h: number;
}

export interface Config {
  /** The text of JOB_KEY_SECRET (hex or base64), already checked. */
  jobKeySecret: string;
  prices: ReadonlyMap<string, ModelPrice>;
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

/** A product without float noise (0.8 × 0.1 is 0.08, not 0.08000000000000002). */
const times = (a: number, b: number): number => Math.round(a * b * 1e9) / 1e9;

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

  const jobKeySecret = (env.JOB_KEY_SECRET ?? "").trim();
  if (!jobKeySecret) throw new Error("JOB_KEY_SECRET is required");
  parseSecret(jobKeySecret);

  const prices = new Map<string, ModelPrice>();
  for (const pair of list(env.MODEL_PRICES)) {
    const bad = `MODEL_PRICES entry "${pair}" must look like name=input/output or name=input/output/cacheRead/cacheWrite (US dollars per million tokens)`;
    const i = pair.indexOf("=");
    if (i < 1) throw new Error(bad);
    const name = pair.slice(0, i).trim();
    const parts = pair.slice(i + 1).split("/").map((p) => p.trim());
    if (!name || (parts.length !== 2 && parts.length !== 4) || !parts.every((p) => /^[0-9]+(?:\.[0-9]+)?$/.test(p))) throw new Error(bad);
    const [input, output, cacheRead, cacheWrite] = parts.map(Number) as [number, number, number?, number?];
    prices.set(name, { input, output, cacheRead: cacheRead ?? times(input, 0.1), cacheWrite: cacheWrite ?? times(input, 1.25), cacheWrite1h: times(input, 2) });
  }
  for (const model of allowedModels) {
    if (!prices.has(model)) throw new Error(`MODEL_PRICES has no price for allowed model "${model}"`);
  }

  return {
    jobKeySecret,
    prices,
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
