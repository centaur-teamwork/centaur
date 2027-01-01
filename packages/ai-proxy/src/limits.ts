const HOUR_MS = 3_600_000;
/** How long a job's record is kept after its key has expired. */
export const RETAIN_MS = 24 * HOUR_MS;
const MAX_FAILED_HASHES = 8;

/** What the proxy knows about one job. */
export interface JobRecord {
  /** Requests counted against the job's request limit (includes `count_tokens` calls). */
  requests: number;
  /** Model requests sent upstream. */
  turns: number;
  /** Requests the proxy answered itself after reading a valid job key. */
  refused: number;
  /** Forwarded requests whose body equals that of an earlier request that failed. */
  retried: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  /** Spend the upstream reported as charged, and spend computed from token counts, in US dollars. */
  chargedUsd: number;
  computedUsd: number;
  chargedRequests: number;
  computedRequests: number;
  firstAt: number;
  lastAt: number;
  limitUsd: number;
  /** Unix milliseconds. */
  keyExpiresAt: number;
  /** Hashes of the bodies of the latest failed requests, oldest first. */
  failedHashes: string[];
}

export interface UsageAdd {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  /** Set when the upstream reported what it charged. */
  chargedUsd?: number | undefined;
  computedUsd: number;
  /** False when the request produced neither usage nor a cost (for example an upstream error), so it counts as neither kind. */
  hasUsage: boolean;
}

/** In-memory per-job records and the hourly token window across all jobs. */
export class Limits {
  private readonly jobs = new Map<string, JobRecord>();
  private events: { at: number; tokens: number }[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  /** Creates the job's record if needed, and notes the request. Drops records whose key expired more than 24 hours ago. */
  touch(job: string, limitUsd: number, keyExpiresAtMs: number): JobRecord {
    this.prune();
    let r = this.jobs.get(job);
    const at = this.now();
    if (r === undefined) {
      r = {
        requests: 0, turns: 0, refused: 0, retried: 0,
        inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
        chargedUsd: 0, computedUsd: 0, chargedRequests: 0, computedRequests: 0,
        firstAt: at, lastAt: at, limitUsd, keyExpiresAt: keyExpiresAtMs, failedHashes: [],
      };
      this.jobs.set(job, r);
    }
    r.lastAt = at;
    r.limitUsd = limitUsd;
    r.keyExpiresAt = Math.max(r.keyExpiresAt, keyExpiresAtMs);
    return r;
  }

  /** The job's record, or undefined when there is none (never seen, dropped, or lost in a restart). */
  record(job: string): JobRecord | undefined {
    this.prune();
    return this.jobs.get(job);
  }

  private prune(): void {
    const cutoff = this.now() - RETAIN_MS;
    for (const [job, r] of this.jobs) if (r.keyExpiresAt <= cutoff) this.jobs.delete(job);
  }

  jobRequests(job: string): number {
    return this.jobs.get(job)?.requests ?? 0;
  }

  /** Counts a request for the job. Returns false (and does not count) when the job is at its maximum. */
  tryCountRequest(job: string, max: number): boolean {
    const r = this.jobs.get(job);
    if (r === undefined) return false;
    if (r.requests >= max) return false;
    r.requests += 1;
    return true;
  }

  /** The job's spend so far, in US dollars: what the upstream charged plus what was computed for the rest. */
  jobSpend(job: string): number {
    const r = this.jobs.get(job);
    return r === undefined ? 0 : r.chargedUsd + r.computedUsd;
  }

  /** True once the job's spend has reached the limit (in US dollars). */
  spendReached(job: string, limitUsd: number): boolean {
    return this.jobSpend(job) >= limitUsd - 1e-9;
  }

  addTurn(job: string): void {
    const r = this.jobs.get(job);
    if (r) r.turns += 1;
  }

  addRefused(job: string): void {
    const r = this.jobs.get(job);
    if (r) r.refused += 1;
  }

  /** Whether a request with this body hash repeats a failed one (and so counts as retried). Removes the hash. */
  takeRetry(job: string, hash: string): boolean {
    const r = this.jobs.get(job);
    if (r === undefined) return false;
    const i = r.failedHashes.indexOf(hash);
    if (i < 0) return false;
    r.failedHashes.splice(i, 1);
    r.retried += 1;
    return true;
  }

  addFailed(job: string, hash: string): void {
    const r = this.jobs.get(job);
    if (r === undefined || r.failedHashes.includes(hash)) return;
    r.failedHashes.push(hash);
    while (r.failedHashes.length > MAX_FAILED_HASHES) r.failedHashes.shift();
  }

  addUsage(job: string, u: UsageAdd): void {
    const r = this.jobs.get(job);
    if (r === undefined) return;
    r.inputTokens += u.inputTokens;
    r.cacheReadTokens += u.cacheReadTokens;
    r.cacheWriteTokens += u.cacheWriteTokens;
    r.outputTokens += u.outputTokens;
    if (u.chargedUsd !== undefined) {
      r.chargedUsd += u.chargedUsd;
      r.chargedRequests += 1;
    } else if (u.hasUsage) {
      r.computedUsd += u.computedUsd;
      r.computedRequests += 1;
    }
  }

  hourlyTokens(): number {
    const cutoff = this.now() - HOUR_MS;
    this.events = this.events.filter((e) => e.at > cutoff);
    return this.events.reduce((sum, e) => sum + e.tokens, 0);
  }

  budgetReached(budget: number): boolean {
    return this.hourlyTokens() >= budget;
  }

  addTokens(tokens: number): void {
    if (tokens > 0) this.events.push({ at: this.now(), tokens });
  }
}
