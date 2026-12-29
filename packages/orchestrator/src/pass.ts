import { assessIssue } from "./assess.js";
import type { AssessContext, IssueComment } from "./assess.js";
import type { GitHubClient } from "./github.js";
import { signHandoff } from "./handoff-signature.js";
import { writeHandoff } from "./handoff.js";
import type { Role } from "./role.js";
import { show } from "./show.js";
import { nextState } from "./transition.js";
import type { Workflow } from "./workflow.js";

export const PAUSED_LABEL = "centaur:paused";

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
  /** Login of Centaur's App, for example `centaur-teamwork-agent[bot]`. */
  botLogin: string;
}

export type Outcome =
  | { outcome: "nothing"; reason: "closed" | "paused" | "no_handoff" | "no_result" }
  | { outcome: "paused" }
  | { outcome: "built_in"; result: string; commentId: number }
  | { outcome: "handoff"; commentId: number }
  | { outcome: "closed"; reason: "completed" | "not_planned" }
  | { outcome: "limit_reached" };

export interface PassBase {
  /** Comments edited with the "Not accepted" note. */
  marked: number[];
  /** Comments replied to (a reply already posted earlier is not listed). */
  replied: number[];
}

export type PassReport = PassBase & Outcome;

const replyLine = (id: number) => `<!-- centaur-reply: ${id} -->`;

/** One pass over an issue: reads it, decides where it stands, and acts once. Safe to run again. */
export async function runPass(client: GitHubClient, context: PassContext, issue: number): Promise<PassReport> {
  const marked: number[] = [];
  const replied: number[] = [];
  const done = (r: Outcome): PassReport => ({ marked, replied, ...r });

  const info = await client.getIssue(issue);
  if (info.state === "closed") return done({ outcome: "nothing", reason: "closed" });
  if (info.labels.includes(PAUSED_LABEL)) return done({ outcome: "nothing", reason: "paused" });

  const bot = context.botLogin.toLowerCase();
  const comments: IssueComment[] = (await client.listComments(issue)).map((c) => ({
    ...c,
    isApp: c.isApp && c.author.toLowerCase() === bot,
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
      const exists = comments.some((c) => c.isApp && c.body.split(/\r?\n/).some((l) => l.trim() === line));
      if (exists) continue;
      await client.postComment(issue, `@${comment.author} ${action.reason}\n\n${line}`);
      replied.push(comment.id);
    }
  }
  if (pause) return done({ outcome: "paused" });

  const accepted = assessment.accepted;
  if (accepted === undefined) return done({ outcome: "nothing", reason: "no_result" });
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

  const state = transition.state;
  const roleName = context.workflow.steps[state.step]!.role;
  if (!Object.hasOwn(context.roles, roleName)) throw new Error(`Unknown role ${show(roleName)} for step ${show(state.step)}.`);
  const people = Object.hasOwn(context.people, roleName) ? context.people[roleName]! : [];
  const text = writeHandoff({ state, workflow: context.workflow, role: context.roles[roleName]!, people });
  const posted = await client.postComment(issue, signHandoff(context.key, context.repository, issue, text));
  return done({ outcome: "handoff", commentId: posted.id });
}
