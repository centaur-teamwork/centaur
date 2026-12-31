import { checkJobCode } from "./job-code.js";
import { readHandoffState } from "./handoff.js";
import type { HandoffState } from "./handoff.js";
import { readSignedHandoff } from "./handoff-signature.js";
import { readResultComment } from "./result-comment.js";
import type { ExpectedResult } from "./result-comment.js";
import type { Role } from "./role.js";
import { show } from "./show.js";
import type { Workflow } from "./workflow.js";

/** One comment of the issue, as the caller fetched it. */
export interface IssueComment {
  id: number;
  url: string;
  /** GitHub login of the author. */
  author: string;
  /** Whether the author is the agent App. */
  isApp: boolean;
  /** Whether the author is the orchestrator App. */
  isOrchestrator: boolean;
  body: string;
  /** When the comment was created: an ISO 8601 string. */
  createdAt: string;
}

export interface AssessContext {
  /** The orchestrator's key: signs handoffs and derives job codes. */
  key: Uint8Array;
  repository: string;
  issue: number;
  workflow: Workflow;
  /** Roles by name, as the workflow's steps refer to them. */
  roles: Readonly<Record<string, Role>>;
  /** Person role name to the GitHub usernames who play it (`people` in centaur.yaml). */
  people: Readonly<Record<string, readonly string[]>>;
}

export type AssessAction =
  /** Edit the comment to carry Centaur's "Not accepted" note; pause the issue if `pause`. */
  | { kind: "mark"; commentId: number; reason: string; pause: boolean }
  /** Reply to the comment; the comment itself stays as it is. */
  | { kind: "reply"; commentId: number; reason: string };

export type Assessment =
  | { kind: "no_handoff"; broken?: number[] }
  | {
      kind: "handoff";
      handoff: { commentId: number; state: HandoffState };
      accepted?: { name: string; url: string; commentId: number };
      actions: AssessAction[];
      /** IDs of orchestrator handoffs that don't fit the chain; empty when the chain is sound. */
      broken: number[];
      /** The sound chain of handoffs, oldest first; the last one is `handoff`. */
      handoffs: { commentId: number; state: HandoffState }[];
    };

/** Marks who wrote each comment: the agent App and the orchestrator App are told apart by login (a bot with any other login is neither). */
export function withAuthors(listed: readonly Omit<IssueComment, "isOrchestrator">[], orchestratorLogin: string, agentLogin: string): IssueComment[] {
  const orchestrator = orchestratorLogin.toLowerCase();
  const agent = agentLogin.toLowerCase();
  return listed.map((c) => ({
    ...c,
    isApp: c.isApp && c.author.toLowerCase() === agent,
    isOrchestrator: c.isApp && c.author.toLowerCase() === orchestrator,
  }));
}

/** Start of the note Centaur puts on a comment it doesn't accept. */
export const NOT_ACCEPTED_PREFIX = "⚠️ **Not accepted by Centaur";

function signedState(c: IssueComment, ctx: AssessContext): HandoffState | undefined {
  const text = readSignedHandoff(ctx.key, ctx.repository, ctx.issue, c.body);
  return text === undefined ? undefined : readHandoffState(text, ctx.workflow);
}

/**
 * Where the issue stands, from its comments in order: the latest signed handoff, the first result that
 * counts after it, and what to do about comments that don't count. Makes no calls to GitHub.
 */
export function assessIssue(comments: readonly IssueComment[], ctx: AssessContext): Assessment {
  const handoffIds: number[] = [];
  const chain: { commentId: number; state: HandoffState }[] = [];
  const broken: number[] = [];
  let latest: { index: number; state: HandoffState } | undefined;
  comments.forEach((c, index) => {
    if (!c.isOrchestrator) return; // a copy by anyone else is just a comment
    const state = signedState(c, ctx);
    if (state === undefined) return;
    const before = latest === undefined ? undefined : comments[(latest as { index: number }).index]!.id;
    if (state.previous !== before) {
      broken.push(c.id);
      return;
    }
    handoffIds.push(c.id);
    chain.push({ commentId: c.id, state });
    latest = { index, state };
  });
  if (latest === undefined) return broken.length > 0 ? { kind: "no_handoff", broken } : { kind: "no_handoff" };
  const { index, state } = latest as { index: number; state: HandoffState };
  const handoffId = comments[index]!.id;
  const earlier = handoffIds.filter((id) => id !== handoffId);

  const step = ctx.workflow.steps[state.step]!;
  if (!Object.hasOwn(ctx.roles, step.role)) {
    throw new Error(`Unknown role ${show(step.role)} for step ${show(state.step)}.`);
  }
  const role = ctx.roles[step.role]!;
  const results = Object.keys(step.results);
  const people = (Object.hasOwn(ctx.people, step.role) ? ctx.people[step.role]! : []).map((p) => p.toLowerCase());
  const roleLower = role.title.toLowerCase();

  const personRead: ExpectedResult = { step: state.step, results, author: { kind: "person" } };
  const agentRead: ExpectedResult | undefined =
    role.kind === "ai"
      ? { step: state.step, results, author: { kind: "agent", title: role.title, icon: role.icon } }
      : undefined;

  const actions: AssessAction[] = [];
  let accepted: { name: string; url: string; commentId: number } | undefined;
  const mark = (c: IssueComment, reason: string, pause: boolean) =>
    actions.push({ kind: "mark", commentId: c.id, reason, pause });
  const reply = (c: IssueComment, reason: string) => actions.push({ kind: "reply", commentId: c.id, reason });

  for (const c of comments.slice(index + 1)) {
    if (c.body.startsWith(NOT_ACCEPTED_PREFIX)) continue;
    if (signedState(c, ctx) !== undefined) continue;

    if (agentRead !== undefined) {
      if (!c.isApp) {
        if (readResultComment(c.body, personRead).kind !== "none") {
          reply(c, `it doesn't count: ${role.title} is played by an agent, and only the agent's result ends this step`);
        }
        continue;
      }
      const read = readResultComment(c.body, agentRead);
      if (read.kind === "none") continue;
      if (read.kind === "invalid") {
        mark(c, read.problems.join(" "), true);
        continue;
      }
      const code = read.jobCode ?? "";
      if (checkJobCode(ctx.key, ctx.repository, ctx.issue, handoffId, code)) {
        if (accepted === undefined) accepted = { name: read.name, url: c.url, commentId: c.id };
        else mark(c, "the step already has a result; only the first counts", false);
      } else if (earlier.some((id) => checkJobCode(ctx.key, ctx.repository, ctx.issue, id, code))) {
        mark(c, "the job has stopped; its result came too late", false);
      } else {
        mark(c, "the job code doesn't match this step's job", true);
      }
      continue;
    }

    // A person's role.
    const read = readResultComment(c.body, personRead);
    if (read.kind === "none") continue;
    if (c.isApp) {
      mark(c, `an agent can't play ${roleLower}, a role for a person`, true);
    } else if (!people.includes(c.author.toLowerCase())) {
      reply(c, `you don't play ${roleLower}`);
    } else if (read.kind === "invalid") {
      reply(c, read.problems.join(" "));
    } else if (accepted === undefined) {
      accepted = { name: read.name, url: c.url, commentId: c.id };
    } else {
      reply(c, "the step already has a result; only the first counts");
    }
  }

  const out: Assessment = { kind: "handoff", handoff: { commentId: handoffId, state }, actions, broken, handoffs: chain };
  if (accepted !== undefined) out.accepted = accepted;
  return out;
}
