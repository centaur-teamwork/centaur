import { isRateLimited } from "./github.js";
import { KIND_LABEL, RETROSPECTIVE_KIND } from "./job-lifecycle.js";
import type { KubeObject } from "./job-resources.js";

export const MAX_RATE_LIMIT_WAIT_MS = 15 * 60_000;

export interface LoopDeps {
  /** Labels of the workflow's steps (built-in labels already left out). */
  stepLabels: readonly string[] | (() => readonly string[]);
  /** Called at the start of each cycle. `false` (or a throw): there is no good config, so the cycle passes no issue. */
  prepare?(): Promise<boolean>;
  intervalMs: number;
  listIssuesWithLabel(label: string): Promise<number[]>;
  /** Agent jobs: `app.kubernetes.io/managed-by=centaur`. */
  listJobs(): Promise<KubeObject[]>;
  pass(issue: number): Promise<unknown>;
  now(): Date;
  /** Resolves early when the signal aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  signal: AbortSignal;
  /** Runs once at the end of each cycle that had a config, after the passes (see retrospective.ts). */
  retrospectives?: () => Promise<unknown>;
  /** Runs after the retrospectives: takes Centaur's labels off closed issues (see closed-labels.ts). */
  closedLabels?: () => Promise<unknown>;
  log(record: Record<string, unknown>): void;
}

class NoConfig extends Error {}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** How long to wait after a rate limit: the later of retry-after and the reset, at most 15 minutes. */
function rateLimitWaitMs(e: unknown, now: Date): number {
  if (!isRateLimited(e)) return 0;
  const r = e.rateLimit;
  const retry = r?.retryAfterSeconds !== undefined ? r.retryAfterSeconds * 1000 : 0;
  const reset = r?.resetAt !== undefined ? r.resetAt.getTime() - now.getTime() : 0;
  return Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.max(retry, reset, 0));
}

function issueOfJob(job: KubeObject): number | undefined {
  const meta = job["metadata"] as { labels?: Record<string, unknown> } | undefined;
  const value = meta?.labels?.["centaur-issue"];
  if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) return undefined;
  return Number(value);
}

function isRetrospective(job: KubeObject): boolean {
  const meta = job["metadata"] as { labels?: Record<string, unknown> } | undefined;
  return meta?.labels?.[KIND_LABEL] === RETROSPECTIVE_KIND;
}

function jobNameOf(job: KubeObject): string {
  const name = (job["metadata"] as { name?: unknown } | undefined)?.name;
  return typeof name === "string" ? name : "(unnamed)";
}

/** Runs cycles until the signal aborts. Never rejects. The pass in progress always finishes. */
export async function runLoop(deps: LoopDeps): Promise<void> {
  const log = (record: Record<string, unknown>): void => {
    try {
      deps.log({ time: deps.now().toISOString(), ...record });
    } catch {
      // logging must not stop the loop
    }
  };
  const stopping = (): boolean => {
    if (!deps.signal.aborted) return false;
    log({ event: "stopping" });
    return true;
  };

  while (!stopping()) {
    const started = deps.now().getTime();
    log({ event: "cycle_start" });
    let waitMs = 0;
    let count = 0;
    try {
      if (deps.prepare !== undefined && !(await deps.prepare())) {
        log({ event: "no_config" });
        throw new NoConfig();
      }
      const labels = typeof deps.stepLabels === "function" ? deps.stepLabels() : deps.stepLabels;
      const issues = new Set<number>();
      for (const label of labels) for (const n of await deps.listIssuesWithLabel(label)) issues.add(n);
      for (const job of await deps.listJobs()) {
        if (isRetrospective(job)) continue;
        const n = issueOfJob(job);
        if (n === undefined) log({ error: `job ${jobNameOf(job)} has no valid centaur-issue label; skipped` });
        else issues.add(n);
      }
      const sorted = [...issues].sort((a, b) => a - b);
      count = sorted.length;
      for (const issue of sorted) {
        if (deps.signal.aborted) break;
        try {
          log({ issue, report: await deps.pass(issue) });
        } catch (e) {
          log({ issue, error: message(e) });
          if (isRateLimited(e)) {
            waitMs = rateLimitWaitMs(e, deps.now());
            break;
          }
        }
      }
      if (waitMs > 0) log({ event: "rate_limited", waitMs });
      if (deps.retrospectives !== undefined && waitMs === 0 && !deps.signal.aborted) {
        try {
          log({ event: "retrospectives", report: await deps.retrospectives() });
        } catch (e) {
          log({ error: message(e) });
          if (isRateLimited(e)) {
            waitMs = Math.max(waitMs, rateLimitWaitMs(e, deps.now()));
            log({ event: "rate_limited", waitMs });
          }
        }
      }
      if (deps.closedLabels !== undefined && waitMs === 0 && !deps.signal.aborted) {
        try {
          await deps.closedLabels();
        } catch (e) {
          log({ error: message(e) });
          if (isRateLimited(e)) {
            waitMs = Math.max(waitMs, rateLimitWaitMs(e, deps.now()));
            log({ event: "rate_limited", waitMs });
          }
        }
      }
    } catch (e) {
      if (e instanceof NoConfig) {
        // already logged
      } else log({ error: message(e) });
      if (isRateLimited(e)) {
        waitMs = rateLimitWaitMs(e, deps.now());
        log({ event: "rate_limited", waitMs });
      }
    }
    log({ event: "cycle_end", issues: count, ms: deps.now().getTime() - started });
    if (stopping()) return;
    try {
      await deps.sleep(Math.max(deps.intervalMs, waitMs), deps.signal);
    } catch (e) {
      log({ error: message(e) });
    }
  }
}
