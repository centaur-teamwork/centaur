import { NEED_INPUT_LABEL, PAUSED_LABEL } from "./entry.js";
import { GitHubError, isRateLimited } from "./github.js";
import type { GitHubClient } from "./github.js";
import { OVERLAP_MS } from "./retrospective.js";

/** The labels taken off a closed issue: the workflow's step labels, `centaur:paused` and `centaur:need-input`. Never `centaur:misses`. */
export function cleanupLabels(stepLabels: readonly string[]): string[] {
  return [...new Set([...stepLabels, PAUSED_LABEL, NEED_INPUT_LABEL])];
}

export interface ClosedLabelCleanupDeps {
  client: () => Promise<GitHubClient>;
  now: () => Date;
  log: (record: Record<string, unknown>) => void;
}

/**
 * Takes Centaur's step labels off closed issues. The first cycle sweeps every closed issue that has one of the labels;
 * later cycles look at the closed issues updated since the last look. Issues that failed are retried next cycle.
 * Its state (watermark, retry set) is in memory only: a restart sweeps again.
 */
export function createClosedLabelCleanup(deps: ClosedLabelCleanupDeps) {
  let watermark: Date | undefined;
  const retry = new Set<number>();

  return {
    async runCycle(stepLabels: readonly string[]): Promise<{ cleaned: number[] }> {
      const labels = cleanupLabels(stepLabels);
      const client = await deps.client();
      const t0 = deps.now();
      const candidates = new Set<number>(retry);
      if (watermark === undefined) {
        for (const label of labels) for (const n of await client.listClosedIssuesWithLabel(label)) candidates.add(n);
      } else {
        for (const issue of await client.listClosedIssuesSince(new Date(watermark.getTime() - OVERLAP_MS))) {
          if (issue.labels.some((l) => labels.includes(l))) candidates.add(issue.number);
        }
      }
      const cleaned: number[] = [];
      for (const n of [...candidates].sort((a, b) => a - b)) {
        try {
          const issue = await client.getIssue(n);
          retry.delete(n);
          if (issue.state !== "closed") continue;
          const present = labels.filter((l) => issue.labels.includes(l));
          if (present.length === 0) continue;
          const removed: string[] = [];
          try {
            for (const label of present) {
              await client.removeLabel(n, label);
              removed.push(label);
            }
          } finally {
            if (removed.length > 0) deps.log({ event: "labels_removed", issue: n, labels: removed });
          }
          cleaned.push(n);
        } catch (e) {
          if (isRateLimited(e)) throw e;
          // Deleted or moved after it was listed: retrying can't help.
          if (!(e instanceof GitHubError && (e.status === 404 || e.status === 410))) retry.add(n);
          deps.log({ issue: n, error: e instanceof Error ? e.message : String(e) });
        }
      }
      watermark = t0;
      return { cleaned };
    },
  };
}
