import { assessIssue } from "./assess.js";
import type { AssessContext, IssueComment } from "./assess.js";
import type { GitHubClient } from "./github.js";
import { signHandoff } from "./handoff-signature.js";
import { writeHandoff } from "./handoff.js";
import type { HandoffState } from "./handoff.js";
import { readResultComment } from "./result-comment.js";
import type { ExpectedResult } from "./result-comment.js";
import type { Role } from "./role.js";
import { show } from "./show.js";
import { nextState } from "./transition.js";
import type { Workflow } from "./workflow.js";

export const PAUSED_LABEL = "centaur:paused";
export const NEED_INPUT_LABEL = "centaur:need-input";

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
}

export type Outcome =
  | { outcome: "nothing"; reason: "closed" | "paused" | "no_handoff" | "no_result" }
  | { outcome: "paused" }
  | { outcome: "built_in"; result: string; commentId: number }
  | { outcome: "handoff"; commentId: number }
  | { outcome: "closed"; reason: "completed" | "not_planned" }
  | { outcome: "limit_reached" }
  | { outcome: "need_input_asked" }
  | { outcome: "need_input_waiting" }
  | { outcome: "need_input_answered"; commentId: number };

export interface PassBase {
  /** Comments edited with the "Not accepted" note. */
  marked: number[];
  /** Comments replied to (a reply already posted earlier is not listed). */
  replied: number[];
}

export type PassReport = PassBase & Outcome;

const WRITE_PERMISSIONS: readonly string[] = ["write", "maintain", "admin"];

const brokenLine = "<!-- centaur-broken-chain -->";
const replyLine = (id: number) => `<!-- centaur-reply: ${id} -->`;

/** The issue's pull request head, and the step to note as `last_push` (the current one if an agent moved the head). */
async function trackHead(client: GitHubClient, context: PassContext, issue: number, state: HandoffState): Promise<{ head?: string; lastPush?: string }> {
  const pr = await client.findPullRequest(`centaur/issue-${issue}`);
  if (pr === undefined) return {};
  const roleName = context.workflow.steps[state.step]!.role;
  const played = Object.hasOwn(context.roles, roleName) ? context.roles[roleName]!.kind : undefined;
  const moved = pr.head !== state.head;
  if (played === "ai" && moved && pr.headAuthor !== "" && pr.headAuthor.toLowerCase() === context.agentLogin.toLowerCase()) {
    return { head: pr.head, lastPush: state.step };
  }
  return { head: pr.head };
}

/** One pass over an issue: reads it, decides where it stands, and acts once. Safe to run again. */
export async function runPass(client: GitHubClient, context: PassContext, issue: number): Promise<PassReport> {
  const marked: number[] = [];
  const replied: number[] = [];
  const done = (r: Outcome): PassReport => ({ marked, replied, ...r });

  const info = await client.getIssue(issue);
  if (info.state === "closed") return done({ outcome: "nothing", reason: "closed" });
  if (info.labels.includes(PAUSED_LABEL)) return done({ outcome: "nothing", reason: "paused" });

  const orchestrator = context.orchestratorLogin.toLowerCase();
  const agent = context.agentLogin.toLowerCase();
  const listed = await client.listComments(issue);
  const botIds = new Set(listed.filter((c) => c.isApp).map((c) => c.id)); // any bot, not only ours
  const comments: IssueComment[] = listed.map((c) => ({
    ...c,
    isApp: c.isApp && c.author.toLowerCase() === agent,
    isOrchestrator: c.isApp && c.author.toLowerCase() === orchestrator,
  }));
  const ctx: AssessContext = {
    key: context.key,
    repository: context.repository,
    issue,
    workflow: context.workflow,
    roles: context.roles,
    people: context.people,
  };
  const assessment = assessIssue(comments, ctx);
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
    return done({ outcome: "paused" });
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
  if (pause) return done({ outcome: "paused" });

  const accepted = assessment.accepted;
  const hasNeedInput = info.labels.includes(NEED_INPUT_LABEL);
  if (accepted === undefined) {
    if (hasNeedInput) await client.removeLabel(issue, NEED_INPUT_LABEL);
    return done({ outcome: "nothing", reason: "no_result" });
  }
  if (accepted.name !== "need_input" && hasNeedInput) await client.removeLabel(issue, NEED_INPUT_LABEL);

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
    const roleName = step.role;
    if (!Object.hasOwn(context.roles, roleName)) throw new Error(`Unknown role ${show(roleName)} for step ${show(state.step)}.`);
    const people = Object.hasOwn(context.people, roleName) ? context.people[roleName]! : [];
    const text = writeHandoff({ state: next, workflow: context.workflow, role: context.roles[roleName]!, people });
    const posted = await client.postComment(issue, signHandoff(context.key, context.repository, issue, text));
    if (hasNeedInput) await client.removeLabel(issue, NEED_INPUT_LABEL);
    return done({ outcome: "need_input_answered", commentId: posted.id });
  }
  if (BUILT_IN_RESULTS.includes(accepted.name)) {
    return done({ outcome: "built_in", result: accepted.name, commentId: accepted.commentId });
  }

  const transition = nextState({
    workflow: context.workflow,
    roles: context.roles,
    state: assessment.handoff.state,
    result: { name: accepted.name, url: accepted.url },
  });

  if (transition.kind === "closed") {
    const reason = transition.outcome === "closed_completed" ? "completed" : "not_planned";
    await client.closeIssue(issue, reason);
    return done({ outcome: "closed", reason });
  }
  if (transition.kind === "limit_reached") {
    await client.addLabel(issue, PAUSED_LABEL);
    await client.postComment(
      issue,
      `🧭 Centaur · paused\n\nResult \`/${accepted.name}\` would repeat the loop more often than \`max_rounds\` allows. The issue is paused; a person decides what happens next.`,
    );
    return done({ outcome: "limit_reached" });
  }

  const tracked = await trackHead(client, context, issue, assessment.handoff.state);
  const state: HandoffState = { ...transition.state, previous: assessment.handoff.commentId };
  if (tracked.lastPush !== undefined) state.last_push = tracked.lastPush;
  if (tracked.head !== undefined) state.head = tracked.head;
  const roleName = context.workflow.steps[state.step]!.role;
  if (!Object.hasOwn(context.roles, roleName)) throw new Error(`Unknown role ${show(roleName)} for step ${show(state.step)}.`);
  const people = Object.hasOwn(context.people, roleName) ? context.people[roleName]! : [];
  const text = writeHandoff({ state, workflow: context.workflow, role: context.roles[roleName]!, people });
  const posted = await client.postComment(issue, signHandoff(context.key, context.repository, issue, text));
  return done({ outcome: "handoff", commentId: posted.id });
}
