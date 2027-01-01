// What the AI proxy knows about one job's requests: the source of the figures in a status comment. The proxy is also where the
// job's spend limit is checked, so these are the numbers the limit uses.
import { usageKey } from "@centaur/ai-proxy/job-key";
import { jobName } from "./job-resources.js";

/** One job's usage record, as the AI proxy serves it at `GET /usage/<job id>`, checked. */
export interface JobUsage {
  turns: number;
  refused: number;
  retried: number;
  tokens: { input: number; cacheRead: number; cacheWrite: number; output: number };
  spend: { usd: number; chargedUsd: number; computedUsd: number; chargedRequests: number; computedRequests: number };
  limitUsd: number;
  /** When the proxy first saw the job, in Unix milliseconds. */
  firstAt?: number | undefined;
}

export interface UsageSource {
  /** The job's usage record, or `undefined` when it can't be had for any reason. Never throws. */
  read(jobId: string): Promise<JobUsage | undefined>;
}

/** The job ID the AI proxy knows a job by: the job name without its `centaur-` prefix, behind `pi-`. */
export function proxyJobId(issue: number, step: string, round: number, handoffId: number | string): string {
  return `pi-${jobName(issue, step, round, String(handoffId)).name.slice("centaur-".length)}`;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const count = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

/** Checks the numbers of a usage record (the shape the proxy serves, or the one kept in a status comment). Every number must be finite and 0 or more. */
export function parseJobUsage(v: unknown): JobUsage | undefined {
  if (!isObject(v) || !isObject(v["tokens"]) || !isObject(v["spend"])) return undefined;
  const t = v["tokens"];
  const s = v["spend"];
  const turns = count(v["turns"]);
  const refused = count(v["refused"]);
  const retried = count(v["retried"]);
  const limitUsd = count(v["limitUsd"]);
  const input = count(t["input"]);
  const cacheRead = count(t["cacheRead"]);
  const cacheWrite = count(t["cacheWrite"]);
  const output = count(t["output"]);
  const usd = count(s["usd"]);
  const chargedUsd = count(s["chargedUsd"]);
  const computedUsd = count(s["computedUsd"]);
  const chargedRequests = count(s["chargedRequests"]);
  const computedRequests = count(s["computedRequests"]);
  if ([turns, refused, retried, limitUsd, input, cacheRead, cacheWrite, output, usd, chargedUsd, computedUsd, chargedRequests, computedRequests].some((n) => n === undefined)) return undefined;
  const first = typeof v["firstAt"] === "string" ? Date.parse(v["firstAt"]) : typeof v["firstAt"] === "number" ? v["firstAt"] : undefined;
  return {
    turns: turns!,
    refused: refused!,
    retried: retried!,
    tokens: { input: input!, cacheRead: cacheRead!, cacheWrite: cacheWrite!, output: output! },
    spend: { usd: usd!, chargedUsd: chargedUsd!, computedUsd: computedUsd!, chargedRequests: chargedRequests!, computedRequests: computedRequests! },
    limitUsd: limitUsd!,
    ...(first !== undefined && Number.isFinite(first) ? { firstAt: first } : {}),
  };
}

export interface HttpUsageSourceOptions {
  /** Base URL of the AI proxy, for example `http://centaur-ai-proxy:8080`. */
  url: string;
  /** The text of the AI proxy's job-key secret. */
  jobKeySecret: string;
  fetch?: typeof fetch;
  now?: () => Date;
  log?: (line: string) => void;
  timeoutMs?: number;
}

const KEY_SECONDS = 300;

/** Reads usage records from the AI proxy. Any failure (network, timeout, non-200, bad body) gives `undefined`; only a 404 is not logged. */
export function httpUsageSource(opts: HttpUsageSourceOptions): UsageSource {
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const base = opts.url.replace(/\/+$/, "");
  return {
    async read(jobId) {
      const say = (why: string): void => log(`AI proxy usage of ${jobId} not read: ${why.split(/\r?\n/)[0]!.slice(0, 200)}`);
      try {
        const key = usageKey(opts.jobKeySecret, jobId, Math.floor(now().getTime() / 1000) + KEY_SECONDS);
        const res = await doFetch(`${base}/usage/${jobId}`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(opts.timeoutMs ?? 5000) });
        if (res.status === 404) return undefined;
        if (res.status !== 200) {
          say(`status ${res.status}`);
          return undefined;
        }
        const usage = parseJobUsage(await res.json());
        if (usage === undefined) say("unexpected response");
        return usage;
      } catch (e) {
        // Never log the key: the message of a fetch error holds the URL at most.
        say(e instanceof Error ? e.message : String(e));
        return undefined;
      }
    },
  };
}
