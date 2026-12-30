import { assessIssue, withAuthors } from "./assess.js";
import type { AssessContext } from "./assess.js";
import { MISSES_LABEL } from "./entry.js";
import { isRateLimited } from "./github.js";
import type { ClosedIssue, GitHubClient } from "./github.js";
import type { JobStarter } from "./job-starter.js";
import { RETROSPECTIVE_STEP } from "./job-starter.js";
import type { PassContext } from "./pass.js";
import { buildRetrospectivePrompt } from "./retrospective-prompt.js";
import type { Settings } from "./settings.js";

/** The line in the orchestrator's note that says a retrospective was started: the record that keeps it to one. */
export const RETROSPECTIVE_MARKER = "<!-- centaur-retrospective: started -->";
/** On start, issues closed up to this long ago are looked at. */
export const LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** Each cycle looks back this far before the last one, for the difference between our clock and GitHub's. */
export const OVERLAP_MS = 60 * 1000;
/** A retrospective whose job could not be started is retried for this long, then given up. */
export const GIVE_UP_MS = 60 * 60 * 1000;

export type RetrospectiveJobs = Pick<JobStarter, "ensureRetrospective" | "listRetrospectives" | "jobStatus" | "stopJob" | "renewToken">;

export interface RetrospectiveDeps {
  client: () => Promise<GitHubClient>;
  /** The text of `prompts/retrospective.md`. */
  prompt: string;
  now: () => Date;
  log: (record: Record<string, unknown>) => void;
}

export interface RetrospectiveCycle {
  context: Pick<PassContext, "key" | "repository" | "workflow" | "roles" | "people" | "orchestratorLogin" | "agentLogin">;
  stepLabels: readonly string[];
  learning: Settings["learning"];
  jobs: RetrospectiveJobs;
}

export interface RetrospectiveReport {
  /** Issues whose retrospective was started (or found running) this cycle. */
  started: number[];
  /** Jobs stopped because they finished or failed. */
  stopped: number[];
}

export interface Retrospectives {
  runCycle(cycle: RetrospectiveCycle): Promise<RetrospectiveReport>;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Starts a retrospective for each issue that closed since the last cycle, once per issue, and stops retrospective jobs
 * that have ended. The only memory is in this object (the last time it looked, and starts that failed); the record
 * that an issue has had its retrospective is the orchestrator's note on the issue.
 */
export function createRetrospectives(deps: RetrospectiveDeps): Retrospectives {
  let watermark: Date | undefined;
  /** Notes posted whose job did not start yet. */
  const pending = new Map<number, { noteId: number; since: number }>();

  const noteText = [
    "🧭 Centaur · retrospective",
    "",
    "This issue is closed. A retrospective of it starts now: it looks for what the agents missed and records it in the `Misses:` issues.",
    "",
    RETROSPECTIVE_MARKER,
  ].join("\n");

  async function discover(cycle: RetrospectiveCycle, t0: Date, report: RetrospectiveReport): Promise<void> {
    const { context, learning, jobs } = cycle;
    const repository = context.repository;
    const client = await deps.client();
    const from = new Date(Math.max(watermark === undefined ? 0 : watermark.getTime() - OVERLAP_MS, t0.getTime() - LOOKBACK_MS));
    let clean = true;
    let rateLimited: unknown;

    const start = async (issue: number, noteId: number): Promise<void> => {
      const prompt = buildRetrospectivePrompt({ text: deps.prompt, repository, issue, learning });
      await jobs.ensureRetrospective({
        repository,
        issue,
        noteId,
        prompt,
        model: learning.model,
        runTime: learning.limits.run_time,
        spendUsd: learning.limits.spend_usd,
      });
    };

    // Starts that failed after their note was posted: the same note ID gives the same job name.
    for (const [issue, p] of [...pending]) {
      if (t0.getTime() - p.since > GIVE_UP_MS) {
        pending.delete(issue);
        deps.log({ event: "retrospective_gave_up", issue, noteId: p.noteId });
        continue;
      }
      try {
        await start(issue, p.noteId);
        pending.delete(issue);
        report.started.push(issue);
        deps.log({ event: "retrospective_started", issue, noteId: p.noteId, retried: true });
      } catch (e) {
        deps.log({ issue, error: message(e) });
        if (isRateLimited(e)) rateLimited = e;
      }
    }

    let closed: ClosedIssue[];
    try {
      closed = await client.listClosedIssuesSince(from);
    } catch (e) {
      deps.log({ error: message(e) });
      throw e;
    }

    const assessBase = { key: context.key, repository, workflow: context.workflow, roles: context.roles, people: context.people };
    for (const issue of closed) {
      if (rateLimited !== undefined) break;
      if (Date.parse(issue.closedAt) < from.getTime()) continue; // `since` is about updates, not the close
      if (issue.labels.includes(MISSES_LABEL)) continue;
      if (pending.has(issue.number)) continue;
      try {
        if (!issue.labels.some((l) => cycle.stepLabels.includes(l))) {
          const events = await client.listIssueEvents(issue.number);
          if (!events.some((e) => e.event === "labeled" && cycle.stepLabels.includes(e.label))) continue;
        }
        const comments = withAuthors(await client.listComments(issue.number), context.orchestratorLogin, context.agentLogin);
        if (comments.some((c) => c.isOrchestrator && c.body.split(/\r?\n/).some((l) => l.trim() === RETROSPECTIVE_MARKER))) continue;
        const ctx: AssessContext = { ...assessBase, issue: issue.number };
        if (assessIssue(comments, ctx).kind !== "handoff") continue;

        // Build the prompt before the note: a prompt that can't be built must not leave a note without a job.
        buildRetrospectivePrompt({ text: deps.prompt, repository, issue: issue.number, learning });
        // The note first, then the job: a crash between them loses one retrospective and never makes two.
        const note = await client.postComment(issue.number, noteText);
        pending.set(issue.number, { noteId: note.id, since: t0.getTime() });
        await start(issue.number, note.id);
        pending.delete(issue.number);
        report.started.push(issue.number);
        deps.log({ event: "retrospective_started", issue: issue.number, noteId: note.id });
      } catch (e) {
        clean = false;
        deps.log({ issue: issue.number, error: message(e) });
        if (isRateLimited(e)) {
          rateLimited = e;
          break;
        }
      }
    }
    if (rateLimited !== undefined) throw rateLimited;
    if (clean) watermark = t0;
  }

  async function sweep(cycle: RetrospectiveCycle, report: RetrospectiveReport): Promise<void> {
    const { jobs, context } = cycle;
    let rateLimited: unknown;
    for (const { issue, noteId } of await jobs.listRetrospectives()) {
      const ref = { issue, step: RETROSPECTIVE_STEP, round: 1, handoffId: noteId };
      try {
        const status = await jobs.jobStatus(ref);
        if (status.state === "running") {
          await jobs.renewToken({ repository: context.repository, issue, step: RETROSPECTIVE_STEP, round: 1, handoffId: noteId, role: { access: "comment" } });
        } else if (status.state === "complete" || status.state === "failed") {
          // Read the reason first: stopping deletes the Job and its pods.
          if (status.state === "complete") deps.log({ event: "retrospective_finished", issue });
          else deps.log({ event: "retrospective_failed", issue, reason: status.reason });
          await jobs.stopJob(ref);
          report.stopped.push(issue);
        }
      } catch (e) {
        deps.log({ issue, error: message(e) });
        if (isRateLimited(e)) rateLimited = e;
      }
    }
    if (rateLimited !== undefined) throw rateLimited;
  }

  return {
    async runCycle(cycle) {
      const t0 = deps.now();
      const report: RetrospectiveReport = { started: [], stopped: [] };
      let failure: unknown;
      if (!cycle.learning.enabled) watermark = t0;
      else {
        try {
          await discover(cycle, t0, report);
        } catch (e) {
          failure ??= e;
        }
      }
      try {
        await sweep(cycle, report);
      } catch (e) {
        failure ??= e;
      }
      if (failure !== undefined && isRateLimited(failure)) throw failure;
      return report;
    },
  };
}
