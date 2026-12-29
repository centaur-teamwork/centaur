const HOUR_MS = 3_600_000;

/** In-memory per-job request counts and the hourly token window across all jobs. */
export class Limits {
  private readonly jobs = new Map<string, number>();
  private readonly spend = new Map<string, number>();
  private events: { at: number; tokens: number }[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  jobRequests(job: string): number {
    return this.jobs.get(job) ?? 0;
  }

  /** Counts a request for the job. Returns false (and does not count) when the job is at its maximum. */
  tryCountRequest(job: string, max: number): boolean {
    const n = this.jobRequests(job);
    if (n >= max) return false;
    this.jobs.set(job, n + 1);
    return true;
  }

  /** The job's spend so far, in US dollars. */
  jobSpend(job: string): number {
    return this.spend.get(job) ?? 0;
  }

  addSpend(job: string, usd: number): void {
    if (usd > 0) this.spend.set(job, this.jobSpend(job) + usd);
  }

  /** True once the job's spend has reached the limit (in US dollars). */
  spendReached(job: string, limitUsd: number): boolean {
    return this.jobSpend(job) >= limitUsd - 1e-9;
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
