import { assessIssue, withAuthors } from "./assess.js";
import type { AssessContext, IssueComment } from "./assess.js";
import { durationMs } from "./duration.js";
import { isRateLimited } from "./github.js";
import type { GitHubClient, PullRequestInfo } from "./github.js";
import { signHandoff } from "./handoff-signature.js";
import { completedStep, startNumber, writeHandoff } from "./handoff.js";
import type { HandoffState } from "./handoff.js";
import { readResultComment } from "./result-comment.js";
import type { ExpectedResult } from "./result-comment.js";
import { NEED_INPUT_LABEL, PAUSED_LABEL, checkStart, isParked, stepLabel } from "./entry.js";
import type { JobRef } from "./job-lifecycle.js";
import type { JobStarter } from "./job-starter.js";
import type { Role } from "./role.js";
import { show } from "./show.js";
import { jobEndedLine, statusBody, syncStatus } from "./status.js";
import type { StatusHint } from "./status.js";
import type { UsageSource } from "./run-usage.js";
import { nextState } from "./transition.js";
import type { Workflow } from "./workflow.js";

export { PAUSED_LABEL, NEED_INPUT_LABEL };

/** Results every agent may give; the orchestrator handles them, not the workflow. */
export const BUILT_IN_RESULTS: readonly string[] = ["need_input", "limit_reached", "merge_conflict", "checks_failed"];

export interface PassContext {
  /** The orchestrator's key: signs handoffs and derives job codes. */
  key: Uint8Array;
  repository: string;
  workflow: Workflow;
  /** Roles by name, as the workflow's steps refer to them. */
  roles: Readonly<Record<string, Role>>;
  /** Person role name to the GitHub usernames who play it (`people` in centaur.yaml). */
  people: Readonly<Record<string, readonly string[]>>;
  /** Login of the orchestrator App, for example `centaur-teamwork-orchestrator[bot]`. */
  orchestratorLogin: string;
  /** Login of the agent App, for example `centaur-teamwork-agent[bot]`. */
  agentLogin: string;
  /** From `checks` in centaur.yaml: how long to wait for checks, and how many failures in a row to send back. */
  checks: { maxWait: string; maxRounds: number };
  /** Starts the agent job for the latest handoff when it is for an agent step. Leave it out to start nothing. */
  jobs?: Pick<JobStarter, "ensureJob" | "jobStatus" | "stopJobs" | "renewToken">;
  /** Where the figures of a job's requests come from (the AI proxy). Leave it out and they show as "not available". */
  usage?: UsageSource;
  /** Where log lines go (they never hold a token); defaults to stderr. */
  log?: (line: string) => void;
  /** The clock; defaults to the real one. For tests. */
  now?: () => Date;
}

export type Outcome =
  | { outcome: "nothing"; reason: "closed" | "paused" | "parked" | "no_handoff" | "no_result" }
  | { outcome: "paused" }
  | { outcome: "job_ended"; commentId: number }
  | { outcome: "built_in"; result: string; commentId: number }
  | { outcome: "handoff"; commentId: number }
  | { outcome: "closed"; reason: "completed" | "not_planned" }
  | { outcome: "limit_reached" }
  | { outcome: "checks_pending" }
  | { outcome: "checks_timeout" }
  | { outcome: "checks_limit" }
  | { outcome: "checks_failed"; commentId: number }
  | { outcome: "merge_pending" }
  | { outcome: "merge_timeout" }
  | { outcome: "merge_limit" }
  | { outcome: "merge_conflict"; commentId: number }
  | { outcome: "need_input_asked" }
  | { outcome: "need_input_waiting" }
  | { outcome: "need_input_answered"; commentId: number };

export interface PassBase {
  /** Comments edited with the "Not accepted" note. */
  marked: number[];
  /** Comments replied to (a reply already posted earlier is not listed). */
  replied: number[];
  /** Whether the pass started the agent job for the latest handoff, or found it. Left out when no job is due or `jobs` isn't given. */
  job?: "started" | "exists";
  /** Names of the jobs this pass stopped. Left out when it stopped none, so a waiting issue adds no noise. */
  stopped?: string[];
  /** Why stopping the finished job failed (the pass went on; the next pass tries again). Left out when it didn't fail. */
  stopError?: string;
}

export type PassReport = PassBase & Outcome;

const WRITE_PERMISSIONS: readonly string[] = ["write", "maintain", "admin"];

const brokenLine = "<!-- centaur-broken-chain -->";
/** How long after a result "no checks" is read as "not registered yet" rather than "no CI". */
const CHECKS_GRACE_MS = 5 * 60 * 1000;
const checksStopLine = (id: number) => `<!-- centaur-checks-stop: ${id} -->`;
const mergeStopLine = (id: number) => `<!-- centaur-merge-stop: ${id} -->`;
/** The pauses after too many send-backs in a row (merge conflicts, failed checks): only these two start the count again when a person resumes. */
const mergeLimitLine = (id: number) => `<!-- centaur-merge-limit: ${id} -->`;
const checksLimitLine = (id: number) => `<!-- centaur-checks-limit: ${id} -->`;
/** How long after a job completes without a result the result may still show up in GitHub's lists. */
const RESULT_GRACE_MS = 2 * 60 * 1000;
const hasLine = (c: IssueComment, line: string) => c.isOrchestrator && c.body.split(/\r?\n/).some((l) => l.trim() === line);
const replyLine = (id: number) => `<!-- centaur-reply: ${id} -->`;

/** The issue's pull request head, and the step to note as `last_push` (the current one if an agent moved the head). */
async function trackHead(client: GitHubClient, context: PassContext, issue: number, state: HandoffState): Promise<{ head?: string; lastPush?: string; pr?: PullRequestInfo }> {
  const pr = await client.findPullRequest(`centaur/issue-${issue}`);
  if (pr === undefined) return {};
  const roleName = context.workflow.steps[state.step]!.role;
  const played = Object.hasOwn(context.roles, roleName) ? context.roles[roleName]!.kind : undefined;
  const moved = pr.head !== state.head;
  if (played === "ai" && moved && pr.headAuthor !== "" && pr.headAuthor.toLowerCase() === context.agentLogin.toLowerCase()) {
    return { head: pr.head, lastPush: state.step, pr };
  }
  return { head: pr.head, pr };
}

/** What a pass learned that its status comment sync can use. */
interface Trace {
  info?: { state: "open" | "closed"; labels: string[] };
  /** The comments as listed; stale once the pass posted anything. */
  comments?: IssueComment[];
  /** The handoff the pass assessed. */
  acted?: number;
  hint?: StatusHint;
}

/**
 * One pass over an issue: reads it, decides where it stands, and acts once; then brings the status comments of the issue up
 * to date (see status.ts). Safe to run again.
 */
export async function runPass(client: GitHubClient, context: PassContext, issue: number): Promise<PassReport> {
  const trace: Trace = {};
  const report = await runPassInner(client, context, issue, trace);
  if (trace.info === undefined) return report;
  const quiet = report.outcome === "nothing" && report.reason === "no_result" && report.marked.length === 0 && report.replied.length === 0;
  try {
    await syncStatus(client, context, issue, {
      info: trace.info,
      report,
      hint: trace.hint,
      comments: quiet ? trace.comments : undefined,
      acted: trace.acted,
    });
  } catch (e) {
    if (isRateLimited(e)) throw e;
    // A failed status comment never fails the pass; the next one works it out again.
    (context.log ?? ((line: string) => process.stderr.write(`${line}\n`)))(`Status comment of issue #${issue} not updated: ${((e instanceof Error ? e.message : String(e)).split(/\r?\n/)[0] ?? "").slice(0, 200)}`);
  }
  return report;
}

async function runPassInner(client: GitHubClient, context: PassContext, issue: number, trace: Trace): Promise<PassReport> {
  const marked: number[] = [];
  const replied: number[] = [];
  let job: "started" | "exists" | undefined;
  const stopped: string[] = [];
  let stopError: string | undefined;
  const done = (r: Outcome): PassReport => ({
    marked,
    replied,
    ...(job !== undefined ? { job } : {}),
    ...(stopped.length > 0 ? { stopped } : {}),
    ...(stopError !== undefined ? { stopError } : {}),
    ...r,
  });

  /** The sound chain's handoffs before handoff `id` (all of them if it isn't in the chain yet). */
  const earlierThan = (id: number): { state: HandoffState }[] => {
    if (assessment.kind !== "handoff") return [];
    const at = assessment.handoffs.findIndex((h) => h.commentId === id);
    return at < 0 ? assessment.handoffs : assessment.handoffs.slice(0, at);
  };

  /** If `state`'s step is an agent's, makes sure the job for handoff `handoffId` exists. */
  const ensureJob = async (handoffId: number, state: HandoffState): Promise<void> => {
    if (context.jobs === undefined) return;
    const step = context.workflow.steps[state.step];
    if (step === undefined || !Object.hasOwn(context.roles, step.role)) return;
    const role = context.roles[step.role]!;
    if (role.kind !== "ai") return;
    const pr = await client.findPullRequest(`centaur/issue-${issue}`);
    job = await context.jobs.ensureJob({
      key: context.key,
      repository: context.repository,
      issue,
      workflow: context.workflow,
      step: state.step,
      role,
      round: state.round,
      handoffId,
      pullRequest: pr?.number,
      statusBody: statusBody({ role, step: state.step, round: startNumber(earlierThan(handoffId), state.step), handoffId, state: { kind: "running" }, run: { model: role.model.default, effort: role.model.thinking }, sign: { key: context.key, repository: context.repository, issue } }),
    });
  };

  /** Stops jobs (all of the issue's, or all but `except`). A stop that succeeds supersedes an earlier failed one, so `stopError` is cleared. */
  const stopJobs = async (except?: JobRef): Promise<void> => {
    if (context.jobs === undefined) return;
    stopped.push(...(await context.jobs.stopJobs(issue, except)));
    stopError = undefined;
  };

  /** Stops every job of the issue: it is paused or closed. */
  const stopAll = (): Promise<void> => stopJobs();

  /**
   * An accepted result exists, so the job of the latest handoff has nothing left to do: stops it now, whatever the result
   * leads to (a person is asked, checks are awaited, the work moves on). A failure is reported, not thrown, so the result's
   * own handling still runs; the next pass stops again, since the result is still the latest one. The error is dropped if a later
   * stop in this pass succeeds.
   */
  const stopFinished = async (): Promise<void> => {
    try {
      await stopAll();
    } catch (error) {
      stopError = (error instanceof Error ? error.message : String(error)).split(/\r?\n/)[0]!;
    }
  };
  /** The work moved on to handoff `handoffId`: stops the earlier jobs, then starts the new job if an agent plays the step. */
  const moveOn = async (handoffId: number, state: HandoffState): Promise<void> => {
    await stopJobs({ issue, step: state.step, round: state.round, handoffId });
    await ensureJob(handoffId, state);
  };

  const info = await client.getIssue(issue);
  trace.info = info;

  /**
   * The one place that posts a handoff. Adds the label of the new step before posting (a failure then leaves the old
   * label in place, so the issue isn't taken for parked) and removes the label of the step `from` after.
   */
  const postHandoff = async (state: HandoffState, from: string | undefined, extra: { checks?: { pr: number; head: string }; conflict?: { pr: number; head: string }; restarted?: boolean } = {}): Promise<{ id: number; url: string }> => {
    const roleName = context.workflow.steps[state.step]!.role;
    if (!Object.hasOwn(context.roles, roleName)) throw new Error(`Unknown role ${show(roleName)} for step ${show(state.step)}.`);
    const people = Object.hasOwn(context.people, roleName) ? context.people[roleName]! : [];
    const completed = completedStep(earlierThan(0), state);
    const text = writeHandoff({ state, workflow: context.workflow, role: context.roles[roleName]!, people, startNumber: startNumber(earlierThan(0), state.step), ...(completed !== undefined ? { completed } : {}), ...extra });
    const label = stepLabel(state.step);
    if (label !== undefined && !info.labels.includes(label)) await client.addLabel(issue, label);
    const posted = await client.postComment(issue, signHandoff(context.key, context.repository, issue, text));
    const old = from !== undefined && from !== state.step ? stepLabel(from) : undefined;
    if (old !== undefined && old !== label) await client.removeLabel(issue, old);
    return posted;
  };

  if (info.state === "closed") {
    await stopAll();
    return done({ outcome: "nothing", reason: "closed" });
  }
  if (info.labels.includes(PAUSED_LABEL)) {
    await stopAll();
    return done({ outcome: "nothing", reason: "paused" });
  }

  const listed = await client.listComments(issue);
  const botIds = new Set(listed.filter((c) => c.isApp).map((c) => c.id)); // any bot, not only ours
  const comments: IssueComment[] = withAuthors(listed, context.orchestratorLogin, context.agentLogin);
  const ctx: AssessContext = {
    key: context.key,
    repository: context.repository,
    issue,
    workflow: context.workflow,
    roles: context.roles,
    people: context.people,
  };
  const assessment = assessIssue(comments, ctx);
  trace.comments = comments;
  if (assessment.kind === "handoff") trace.acted = assessment.handoff.commentId;
  const broken = assessment.broken ?? [];
  if (broken.length > 0) {
    await client.addLabel(issue, PAUSED_LABEL);
    if (!comments.some((c) => c.isOrchestrator && c.body.split(/\r?\n/).some((l) => l.trim() === brokenLine))) {
      const ids = broken.map((id) => `#issuecomment-${id}`).join(", ");
      await client.postComment(
        issue,
        `🧭 Centaur · paused\n\nThe handoff record is out of order: the handoff comments ${ids} don't fit the chain. The issue is paused; a person must check it.\n\n${brokenLine}`,
      );
    }
    await stopAll();
    return done({ outcome: "paused" });
  }

  // Starting, restarting and parking (see entry.ts).
  const parked = assessment.kind === "handoff" && isParked(assessment.handoff.state.step, info.labels);
  if (assessment.kind === "no_handoff" || parked) {
    const start = await checkStart(client, context.workflow, issue, info.labels, comments);
    if (start.kind === "allowed") {
      const state: HandoffState = { step: context.workflow.start, round: 1 };
      let from: string | undefined;
      if (assessment.kind === "handoff") {
        state.previous = assessment.handoff.commentId;
        from = assessment.handoff.state.step;
      }
      const posted = await postHandoff(state, from);
      if (info.labels.includes(NEED_INPUT_LABEL)) await client.removeLabel(issue, NEED_INPUT_LABEL);
      await moveOn(posted.id, state);
      return done({ outcome: "handoff", commentId: posted.id });
    }
  }
  if (parked) {
    await stopAll();
    return done({ outcome: "nothing", reason: "parked" });
  }
  if (assessment.kind === "no_handoff") return done({ outcome: "nothing", reason: "no_handoff" });

  const pause = assessment.actions.some((a) => a.kind === "mark" && a.pause);
  // Pause first: if the pass stops half way, the next one must not carry on as if nothing happened.
  if (pause) await client.addLabel(issue, PAUSED_LABEL);

  for (const action of assessment.actions) {
    const comment = comments.find((c) => c.id === action.commentId)!;
    if (action.kind === "mark") {
      const body = `⚠️ **Not accepted by Centaur:** ${action.reason}\n\n---\n\n${comment.body}`;
      await client.editComment(comment.id, body);
      marked.push(comment.id);
    } else {
      const line = replyLine(comment.id);
      const exists = comments.some((c) => c.isOrchestrator && c.body.split(/\r?\n/).some((l) => l.trim() === line));
      if (exists) continue;
      await client.postComment(issue, `@${comment.author} ${action.reason}\n\n${line}`);
      replied.push(comment.id);
    }
  }
  if (pause) {
    await stopAll();
    return done({ outcome: "paused" });
  }

  const accepted = assessment.accepted;
  const hasNeedInput = info.labels.includes(NEED_INPUT_LABEL);
  if (accepted === undefined) {
    if (hasNeedInput) await client.removeLabel(issue, NEED_INPUT_LABEL);
    const latest = assessment.handoff;
    const step = context.workflow.steps[latest.state.step]!;
    const role = Object.hasOwn(context.roles, step.role) ? context.roles[step.role]! : undefined;
    let running = false;
    if (context.jobs !== undefined && role?.kind === "ai") {
      const at = comments.findIndex((c) => c.id === latest.commentId);
      const endedLine = jobEndedLine(latest.commentId);
      if (comments.slice(at + 1).some((c) => hasLine(c, endedLine))) {
        // The job ended, a person removed the pause: the same step starts again with fresh limits.
        const state: HandoffState = { ...latest.state, previous: latest.commentId };
        const sentBack = (state.result === "checks_failed" || state.result === "merge_conflict") && state.head !== undefined ? await client.findPullRequest(`centaur/issue-${issue}`) : undefined;
        const line = sentBack !== undefined ? { pr: sentBack.number, head: state.head! } : undefined;
        const posted = await postHandoff(state, latest.state.step, {
          restarted: true,
          ...(line !== undefined ? (state.result === "checks_failed" ? { checks: line } : { conflict: line }) : {}),
        });
        await moveOn(posted.id, state);
        return done({ outcome: "handoff", commentId: posted.id });
      }
      const status = await context.jobs.jobStatus({ issue, step: latest.state.step, round: latest.state.round, handoffId: latest.commentId });
      let reason: string | undefined;
      if (status.state === "failed") reason = status.reason;
      else if (status.state === "complete" && status.finishedAt !== undefined && (context.now ?? (() => new Date()))().getTime() - status.finishedAt.getTime() >= RESULT_GRACE_MS) {
        reason = "the job finished without posting a result";
      }
      running = status.state === "running";
      if (reason !== undefined) {
        await client.addLabel(issue, PAUSED_LABEL);
        trace.hint = { kind: "job_ended", handoffId: latest.commentId, reason };
        await client.postComment(
          issue,
          `🧭 Centaur · paused\n\nThe job for step \`${latest.state.step}\` ended without a result: ${reason}. The issue is paused; a person decides what happens next. Removing \`${PAUSED_LABEL}\` starts the step again with fresh limits.\n\n${endedLine}`,
        );
        await stopAll();
        return done({ outcome: "job_ended", commentId: latest.commentId });
      }
    }
    // Also retries a stop that failed when the work moved on.
    await moveOn(latest.commentId, latest.state);
    // Only a running job (not one that ended or is stopped) gets a new token; a failure is logged and tried again next pass.
    if (running && context.jobs !== undefined && role?.kind === "ai") {
      await context.jobs.renewToken({ repository: context.repository, issue, step: latest.state.step, round: latest.state.round, handoffId: latest.commentId, role });
    }
    return done({ outcome: "nothing", reason: "no_result" });
  }
  if (accepted.name !== "need_input" && hasNeedInput) await client.removeLabel(issue, NEED_INPUT_LABEL);
  await stopFinished();

  if (accepted.name === "need_input") {
    const state = assessment.handoff.state;
    const step = context.workflow.steps[state.step]!;
    const expected: ExpectedResult = { step: state.step, results: Object.keys(step.results), author: { kind: "person" } };
    const after = comments.findIndex((c) => c.id === accepted.commentId) + 1;
    let answer: IssueComment | undefined;
    for (const c of comments.slice(after)) {
      if (botIds.has(c.id) || c.isApp || c.author === "") continue;
      if (readResultComment(c.body, expected).kind !== "none") continue;
      if (!WRITE_PERMISSIONS.includes(await client.getPermission(c.author))) continue;
      answer = c;
      break;
    }
    if (answer === undefined) {
      if (hasNeedInput) return done({ outcome: "need_input_waiting" });
      await client.addLabel(issue, NEED_INPUT_LABEL);
      return done({ outcome: "need_input_asked" });
    }
    const next: HandoffState = { step: state.step, round: state.round, result: "need_input", result_url: accepted.url, answer_url: answer.url };
    const tracked = await trackHead(client, context, issue, state);
    const lastPush = tracked.lastPush ?? state.last_push;
    if (lastPush !== undefined) next.last_push = lastPush;
    if (tracked.head !== undefined) next.head = tracked.head;
    next.previous = assessment.handoff.commentId;
    const posted = await postHandoff(next, state.step);
    if (hasNeedInput) await client.removeLabel(issue, NEED_INPUT_LABEL);
    await moveOn(posted.id, next);
    return done({ outcome: "need_input_answered", commentId: posted.id });
  }
  if (BUILT_IN_RESULTS.includes(accepted.name)) {
    return done({ outcome: "built_in", result: accepted.name, commentId: accepted.commentId });
  }

  /** Pauses the issue and posts \`text\` once for this accepted result. */
  const stop = async (text: string, line = checksStopLine(accepted.commentId)): Promise<void> => {
    await client.addLabel(issue, PAUSED_LABEL);
    await stopAll();
    if (comments.some((c) => c.isOrchestrator && c.body.split(/\r?\n/).some((l) => l.trim() === line))) return;
    await client.postComment(issue, `🧭 Centaur · paused\n\n${text}\n\n${line}`);
  };

  // A person removed the pause after a send-back limit pause for this result: the count starts again.
  const resumedAfterLimit = comments.some(
    (c) => hasLine(c, checksLimitLine(accepted.commentId)) || hasLine(c, mergeLimitLine(accepted.commentId)),
  );

  const transition = nextState({
    workflow: context.workflow,
    roles: context.roles,
    state: assessment.handoff.state,
    result: { name: accepted.name, url: accepted.url },
  });

  if (transition.kind === "limit_reached") {
    trace.hint = { kind: "limit_reached", handoffId: assessment.handoff.commentId, name: accepted.name, url: accepted.url };
    await client.addLabel(issue, PAUSED_LABEL);
    await stopAll();
    await client.postComment(
      issue,
      `🧭 Centaur · paused\n\nResult \`/${accepted.name}\` would repeat the loop more often than \`max_rounds\` allows. The issue is paused; a person decides what happens next.`,
    );
    return done({ outcome: "limit_reached" });
  }

  const current = assessment.handoff.state;
  const tracked = await trackHead(client, context, issue, current);
  const currentRole = Object.hasOwn(context.roles, context.workflow.steps[current.step]!.role)
    ? context.roles[context.workflow.steps[current.step]!.role]!
    : undefined;
  const pr = currentRole?.kind === "ai" ? tracked.pr : undefined;
  if (pr !== undefined && pr.state === "open") {
    const created = comments.find((c) => c.id === accepted.commentId)!.createdAt;
    const now = (context.now ?? (() => new Date()))().getTime();
    const age = now - new Date(created).getTime();
    // The merge state comes first: CI doesn't run on a conflicting pull request, and resolving it runs the checks again.
    const merge = await client.getMergeable(pr.number);
    const mergeStop = mergeStopLine(accepted.commentId);
    if (merge.mergeable === "unknown" || merge.head !== pr.head) {
      if (age <= durationMs(context.checks.maxWait)) return done({ outcome: "merge_pending" });
      await stop(
        `GitHub didn't report whether #${pr.number} merges cleanly within \`checks.max_wait\` (${context.checks.maxWait}) after \`/${accepted.name}\`. The issue is paused; a person decides what happens next.`,
        mergeStop,
      );
      return done({ outcome: "merge_timeout" });
    }
    if (merge.mergeable === "conflicting") {
      const sendBacks = (resumedAfterLimit ? 0 : (current.send_backs ?? 0)) + 1;
      const lastPush = tracked.lastPush ?? current.last_push;
      if (sendBacks > context.checks.maxRounds) {
        await stop(
          `#${pr.number} still doesn't merge cleanly after the work was sent back ${context.checks.maxRounds} times in a row (failed checks or merge conflicts). The issue is paused; a person decides what happens next.`,
          mergeLimitLine(accepted.commentId),
        );
        return done({ outcome: "merge_limit" });
      }
      if (lastPush === undefined) {
        await stop(
          `#${pr.number} no longer merges cleanly, but no agent step has pushed to it, so there is no step to send it back to. The issue is paused; a person must look at it.`,
          mergeStop,
        );
        return done({ outcome: "paused" });
      }
      const state: HandoffState = {
        step: lastPush,
        round: current.round,
        result_url: accepted.url,
        result: "merge_conflict",
        last_push: lastPush,
        head: pr.head,
        previous: assessment.handoff.commentId,
        send_backs: sendBacks,
      };
      const posted = await postHandoff(state, current.step, { conflict: { pr: pr.number, head: pr.head } });
      await moveOn(posted.id, state);
      return done({ outcome: "merge_conflict", commentId: posted.id });
    }
    const result = await client.getChecks(pr.head);
    // Right after a push CI may not have registered its runs yet: "none" counts as pending during the grace period.
    if (result === "pending" || (result === "none" && age <= CHECKS_GRACE_MS)) {
      if (age <= durationMs(context.checks.maxWait)) return done({ outcome: "checks_pending" });
      await stop(`The checks didn't finish within \`checks.max_wait\` (${context.checks.maxWait}) after \`/${accepted.name}\`. The issue is paused; a person decides what happens next.`);
      return done({ outcome: "checks_timeout" });
    }
    if (result === "failed") {
      const failures = (resumedAfterLimit ? 0 : (current.send_backs ?? 0)) + 1;
      const lastPush = tracked.lastPush ?? current.last_push;
      if (failures > context.checks.maxRounds) {
        await stop(
          `The checks on #${pr.number} still fail after the work was sent back ${context.checks.maxRounds} times in a row (failed checks or merge conflicts). The issue is paused; a person decides what happens next.`,
          checksLimitLine(accepted.commentId),
        );
        return done({ outcome: "checks_limit" });
      }
      if (lastPush === undefined) {
        await stop(`The checks failed on #${pr.number}, but no agent step has pushed to the pull request, so there is no step to send it back to. The issue is paused; a person must look at it.`);
        return done({ outcome: "paused" });
      }
      const state: HandoffState = {
        step: lastPush,
        round: current.round,
        result_url: accepted.url,
        result: "checks_failed",
        last_push: lastPush,
        head: pr.head,
        previous: assessment.handoff.commentId,
        send_backs: failures,
      };
      const failedChecks = { pr: pr.number, head: pr.head };
      const posted = await postHandoff(state, current.step, { checks: failedChecks });
      await moveOn(posted.id, state);
      return done({ outcome: "checks_failed", commentId: posted.id });
    }
  }

  if (transition.kind === "closed") {
    const reason = transition.outcome === "closed_completed" ? "completed" : "not_planned";
    await client.closeIssue(issue, reason);
    await stopAll();
    return done({ outcome: "closed", reason });
  }

  const state: HandoffState = { ...transition.state, previous: assessment.handoff.commentId };
  if (tracked.lastPush !== undefined) state.last_push = tracked.lastPush;
  if (tracked.head !== undefined) state.head = tracked.head;
  const posted = await postHandoff(state, current.step);
  await moveOn(posted.id, state);
  return done({ outcome: "handoff", commentId: posted.id });
}
