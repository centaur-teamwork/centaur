// The status comment: one per run of an agent step. The job's start program posts it ("in progress"); Centaur edits it to
// the outcome on every pass, working the outcome out again from the issue's comments, so no state is kept anywhere else.
// It is not a handoff and not a result: it carries none of their markers, and its second line never starts with `/`.
import { assessIssue, NOT_ACCEPTED_PREFIX, withAuthors } from "./assess.js";
import type { AssessContext, IssueComment } from "./assess.js";
import { isRateLimited } from "./github.js";
import type { GitHubClient } from "./github.js";
import { startNumber } from "./handoff.js";
import type { HandoffState } from "./handoff.js";
import { createHmac, timingSafeEqual } from "node:crypto";

import { checkJobCode } from "./job-code.js";
import type { PassContext, PassReport } from "./pass.js";
import { parseJobUsage, proxyJobId } from "./run-usage.js";
import type { JobUsage } from "./run-usage.js";
import { readResultComment } from "./result-comment.js";
import type { ExpectedResult } from "./result-comment.js";

/** The line a pass puts in the note it posts when a job ended without a result. */
export const jobEndedLine = (id: number): string => `<!-- centaur-job-ended: ${id} -->`;

/** How far the step has got, as the status comment says it. */
export type StatusState =
  | { kind: "running" }
  | { kind: "accepted"; name: string; url: string }
  | { kind: "waiting"; url: string }
  | { kind: "asked"; url: string }
  | { kind: "not_accepted"; url: string }
  | { kind: "ended"; noteUrl?: string | undefined; reason?: string | undefined }
  | { kind: "limit"; name: string; url: string }
  | { kind: "stopped"; why: "paused" | "parked" | "closed" | "replaced" | "no_result" };

/**
 * What a status comment says about how the run went. Each part is optional: one that is missing shows as "not available",
 * never as 0. Nothing here comes from a job's own text: the model and effort are checked, the rest are numbers.
 */
export interface RunFigures {
  model?: string | undefined;
  /** `""` is "not set". */
  effort?: string | undefined;
  durationMs?: number | undefined;
  usage?: JobUsage | undefined;
  /** Read only: the line says its comment is final or waiting (inside the signature, so a replayed running line can't claim it). */
  final?: boolean | undefined;
}

export interface StatusInput {
  role: { icon: string; title: string };
  step: string;
  round: number;
  /** The handoff comment the run answers. */
  handoffId: number;
  state: StatusState;
  run?: RunFigures | undefined;
  /** When given, the hidden figures line is signed with the orchestrator's key, so only the orchestrator's own lines are trusted later. */
  sign?: RunSigner | undefined;
}

/** What signs (and checks) a status comment's hidden figures line. */
export interface RunSigner {
  key: Uint8Array;
  repository: string;
  issue: number;
}

const MAX_REASON = 200;
const SECRET_SHAPES = [/gh[pousr]_/, /github_pat_/, /cj1\./, /\bsk-/, /Bearer/i, /[A-Za-z0-9_-]{32,}/];

/** Text taken from a job, made safe for a code span: one line, no backticks or comment markers, no secret shapes, at most 200 characters. */
function codeSpan(text: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f\s]+/g, " ").replace(/`|<!--|-->/g, "").trim();
  if (flat === "" || SECRET_SHAPES.some((re) => re.test(flat))) return "";
  const capped = flat.length > MAX_REASON ? `${flat.slice(0, MAX_REASON - 1)}…` : flat;
  return `\`${capped}\``;
}

function sentence(s: StatusState): string {
  switch (s.kind) {
    case "running":
      return "⏳ **In progress**";
    case "accepted":
      return `✅ **Result accepted:** [\`/${s.name}\`](${s.url})`;
    case "waiting":
      return `❓ **Waiting for input:** [\`/need_input\`](${s.url})`;
    case "asked":
      return `💬 **Asked for input, and answered or closed:** [\`/need_input\`](${s.url})`;
    case "not_accepted":
      return `⚠️ **Result not accepted:** [comment](${s.url})`;
    case "ended": {
      const reason = s.reason === undefined ? "" : codeSpan(s.reason);
      return `⛔ **Ended without a result**${reason !== "" ? `: ${reason}` : ""}${s.noteUrl !== undefined ? ` ([note](${s.noteUrl}))` : ""}`;
    }
    case "limit":
      return `⏸️ **Paused: max rounds reached** after [\`/${s.name}\`](${s.url})`;
    case "stopped": {
      const why = { paused: "the issue is paused", parked: "the issue is parked", closed: "the issue is closed", replaced: "replaced by a newer run", no_result: "stopped without a result" }[s.why];
      return `🛑 **Stopped:** ${why}`;
    }
  }
}

const MODEL = /^[A-Za-z0-9._:/-]{1,100}$/;
/** The effort levels Pi accepts (the same list as the agent job's). */
const EFFORTS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const validModel = (m: string | undefined): m is string => m !== undefined && MODEL.test(m);
const validEffort = (e: string | undefined): e is string => e !== undefined && (e === "" || EFFORTS.includes(e));

const NA = "not available";
const num = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const whole = (n: number): string => num.format(Math.round(n));

function dollars(n: number): string {
  return n >= 0.01 || n === 0 ? `$${n.toFixed(2)}` : `$${n.toFixed(4)}`;
}

function duration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return [h > 0 ? `${h}h` : "", h > 0 || m > 0 ? `${m}m` : "", `${s % 60}s`].filter(Boolean).join(" ");
}

function modelEffort(run: RunFigures | undefined): string {
  const model = validModel(run?.model) ? `Model \`${run!.model}\`` : `model ${NA}`;
  const e = run?.effort;
  const effort = !validEffort(e) ? `effort ${NA}` : e === "" ? "effort not set" : e === "off" ? "effort off" : `effort \`${e}\``;
  return `${model} · ${effort}`;
}

/** "charged" when the upstream reported every request's cost, "computed" when none, and a mix says so. */
function spendLabel(u: JobUsage): string {
  const { chargedRequests, computedRequests } = u.spend;
  if (chargedRequests === 0) return "computed";
  return computedRequests === 0 ? "charged" : "charged, partly computed";
}

/** The two lines of figures an outcome comment shows (one line, model and effort only, while the run is in progress). */
function figureLines(state: StatusState, run: RunFigures | undefined): string {
  if (state.kind === "running") return modelEffort(run);
  const u = run?.usage;
  const first = [
    modelEffort(run),
    run?.durationMs !== undefined ? duration(run.durationMs) : `duration ${NA}`,
    u !== undefined ? `${whole(u.turns)} ${u.turns === 1 ? "turn" : "turns"}` : `turns ${NA}`,
    u !== undefined ? `${dollars(u.spend.usd)} ${spendLabel(u)}${u.limitUsd > 0 ? ` (limit ${dollars(u.limitUsd)})` : ""}` : `spend ${NA}`,
  ].join(" · ");
  const second = u !== undefined
    ? `Tokens: ${whole(u.tokens.input)} input · ${whole(u.tokens.cacheRead)} cache read · ${whole(u.tokens.cacheWrite)} cache written · ${whole(u.tokens.output)} output · Requests: ${whole(u.refused)} refused · ${whole(u.retried)} retried`
    : `Tokens: ${NA} · Requests: ${NA}`;
  return `${first}\n\n${second}`;
}

const RUN_LINE = /^<!-- centaur-run: (\{.*\}) -->$/;

/** The figures kept in a comment's hidden line: only the checked model and effort and numbers. */
function runLine(run: RunFigures | undefined, handoffId: number, sign: RunSigner | undefined, final: boolean): string {
  const out: Record<string, unknown> = {};
  if (final) out["final"] = true;
  if (validModel(run?.model)) out["model"] = run.model;
  if (validEffort(run?.effort)) out["effort"] = run.effort;
  if (run?.durationMs !== undefined && Number.isFinite(run.durationMs) && run.durationMs >= 0) out["durationMs"] = Math.round(run.durationMs);
  if (run?.usage !== undefined) {
    const { firstAt: _firstAt, ...usage } = run.usage;
    out["usage"] = usage;
  }
  if (sign !== undefined) out["sig"] = runSig(sign, handoffId, JSON.stringify(out));
  return `<!-- centaur-run: ${JSON.stringify(out)} -->`;
}

/** The first 128 bits of HMAC-SHA256 over the repository, issue, handoff and the line's figures (without the signature). */
function runSig(s: RunSigner, handoffId: number, payload: string): string {
  return createHmac("sha256", s.key).update(JSON.stringify(["centaur-run", s.repository, s.issue, handoffId, payload]), "utf8").digest("hex").slice(0, 32);
}

function sigOk(s: RunSigner, handoffId: number, o: Record<string, unknown>): boolean {
  const { sig, ...rest } = o;
  if (typeof sig !== "string" || !/^[0-9a-f]{32}$/.test(sig)) return false;
  return timingSafeEqual(Buffer.from(runSig(s, handoffId, JSON.stringify(rest)), "ascii"), Buffer.from(sig, "ascii"));
}

/** The figures in a status comment's hidden line; whatever is missing or not valid is left out. `undefined` if there is no such line. */
export function readRunFigures(body: string, verify?: { signer: RunSigner; handoffId: number }): RunFigures | undefined {
  for (const l of body.split(/\r?\n/)) {
    const m = RUN_LINE.exec(l.trim());
    if (m === null) continue;
    try {
      const v: unknown = JSON.parse(m[1]!);
      if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
      const o = v as Record<string, unknown>;
      // The agent can edit its status comment, so a line the orchestrator did not sign proves nothing.
      if (verify !== undefined && !sigOk(verify.signer, verify.handoffId, o)) return undefined;
      const usage = parseJobUsage(o["usage"]);
      const ms = o["durationMs"];
      return {
        ...(typeof o["model"] === "string" && validModel(o["model"]) ? { model: o["model"] } : {}),
        ...(typeof o["effort"] === "string" && validEffort(o["effort"]) ? { effort: o["effort"] } : {}),
        ...(typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? { durationMs: ms } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(o["final"] === true ? { final: true } : {}),
      };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

const markerLine = (handoffId: number, state: StatusState): string =>
  `<!-- centaur-status: ${handoffId} ${state.kind === "running" ? "running" : state.kind === "waiting" ? "waiting" : "done"} -->`;

/** The text of a status comment. The first line is the header, the second the status (never starting with `/`), the last the marker. */
export function statusBody(input: StatusInput): string {
  return `${input.role.icon} ${input.role.title} · ${input.step} · round ${input.round}\n\n${sentence(input.state)}\n\n${figureLines(input.state, input.run)}\n\n${runLine(input.run, input.handoffId, input.sign, input.state.kind !== "running")}\n${markerLine(input.handoffId, input.state)}`;
}

const MARKER = /^<!-- centaur-status: ([1-9][0-9]{0,18}) (running|waiting|done) -->$/;

/** The marker of a status comment, or `undefined` if the comment isn't one. Only the agent App's and the orchestrator App's comments count. */
export function readStatusMarker(c: IssueComment): { handoffId: number; state: "running" | "waiting" | "done" } | undefined {
  if (!c.isApp && !c.isOrchestrator) return undefined;
  for (const line of c.body.split(/\r?\n/)) {
    const m = MARKER.exec(line.trim());
    if (m) return { handoffId: Number(m[1]), state: m[2] as "running" | "waiting" | "done" };
  }
  return undefined;
}

/** What the pass that just ran knows and the comments alone don't. */
export type StatusHint =
  | { kind: "job_ended"; handoffId: number; reason: string }
  | { kind: "limit_reached"; handoffId: number; name: string; url: string };

export interface SyncInput {
  /** The issue as the pass read it. */
  info: { state: "open" | "closed"; labels: readonly string[] };
  report: PassReport;
  hint?: StatusHint | undefined;
  /** The issue's comments, if the pass posted nothing since it listed them. */
  comments?: IssueComment[] | undefined;
  /** The handoff the pass acted on. */
  acted?: number | undefined;
}

const LAST_LINE = /^<!-- centaur-job: (\S+) -->$/;

/** Whether a "Not accepted" comment holds a result for the job of handoff `handoffId`. */
function markedFor(c: IssueComment, handoffId: number, ctx: AssessContext): boolean {
  const at = c.body.indexOf("\n\n---\n\n");
  if (at < 0) return false;
  const lines = c.body.slice(at + 7).split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
  const m = LAST_LINE.exec(lines[lines.length - 1] ?? "");
  return m !== null && checkJobCode(ctx.key, ctx.repository, ctx.issue, handoffId, m[1]!);
}

function stoppedWhy(report: PassReport): "paused" | "parked" | "closed" | undefined {
  if (report.outcome === "nothing" && (report.reason === "closed" || report.reason === "paused" || report.reason === "parked")) return report.reason;
  if (report.outcome === "paused") return "paused";
  return undefined;
}

/**
 * Brings the status comments of the issue up to date: edits each one that is still "in progress" or "waiting" to where its step
 * stands, and posts one (already in its final state) for a run that has none. A failure is logged and the pass goes on, except a
 * rate limit, which is thrown.
 */
export async function syncStatus(client: GitHubClient, context: PassContext, issue: number, input: SyncInput): Promise<void> {
  const log = context.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const comments = input.comments ?? withAuthors(await client.listComments(issue), context.orchestratorLogin, context.agentLogin);
  const ctx: AssessContext = { key: context.key, repository: context.repository, issue, workflow: context.workflow, roles: context.roles, people: context.people };
  const assessment = assessIssue(comments, ctx);
  if (assessment.kind !== "handoff") return;
  const chain = assessment.handoffs;
  const latest = assessment.handoff.commentId;
  const idOf = (id: number) => comments.findIndex((c) => c.id === id);

  const roleOf = (state: HandoffState) => {
    const role = Object.hasOwn(context.roles, context.workflow.steps[state.step]!.role) ? context.roles[context.workflow.steps[state.step]!.role]! : undefined;
    return role?.kind === "ai" ? role : undefined;
  };

  /** Where the run for handoff `id` stands, worked out from the comments. */
  const derive = (id: number, after?: number): StatusState => {
    const at = chain.findIndex((h) => h.commentId === id);
    const entry = chain[at]!;
    const role = roleOf(entry.state)!;
    const step = context.workflow.steps[entry.state.step]!;
    // Only what came after the status comment itself counts: an earlier run of the same handoff left its own evidence.
    const from = Math.max(idOf(id), after === undefined ? -1 : idOf(after)) + 1;
    const next = chain[at + 1];
    const window = comments.slice(from, next === undefined ? undefined : idOf(next.commentId));
    const expected: ExpectedResult = { step: entry.state.step, results: Object.keys(step.results), author: { kind: "agent", title: role.title, icon: role.icon } };
    let result: { name: string; url: string } | undefined;
    let marked: IssueComment | undefined;
    for (const c of window) {
      if (!c.isApp) continue;
      if (c.body.startsWith(NOT_ACCEPTED_PREFIX)) {
        if (marked === undefined && markedFor(c, id, ctx)) marked = c;
        continue;
      }
      if (result !== undefined) continue;
      const read = readResultComment(c.body, expected);
      if (read.kind === "result" && read.jobCode !== undefined && checkJobCode(ctx.key, ctx.repository, issue, id, read.jobCode)) result = { name: read.name, url: c.url };
    }
    if (result !== undefined) {
      if (result.name === "need_input") return id === latest && input.info.state === "open" ? { kind: "waiting", url: result.url } : { kind: "asked", url: result.url };
      if (input.hint?.kind === "limit_reached" && input.hint.handoffId === id) return { kind: "limit", name: result.name, url: result.url };
      return { kind: "accepted", name: result.name, url: result.url };
    }
    if (marked !== undefined) return { kind: "not_accepted", url: marked.url };
    const note = window.find((c) => c.isOrchestrator && c.body.split(/\r?\n/).some((l) => l.trim() === jobEndedLine(id)));
    if (note !== undefined) return { kind: "ended", noteUrl: note.url, reason: input.hint?.kind === "job_ended" && input.hint.handoffId === id ? input.hint.reason : undefined };
    if (id === latest) {
      const why = stoppedWhy(input.report);
      if (why !== undefined) return { kind: "stopped", why };
      if (input.report.outcome === "nothing" && input.report.reason === "no_result") return { kind: "running" };
    }
    return { kind: "stopped", why: "no_result" };
  };

  const now = (): number => (context.now ?? (() => new Date()))().getTime();
  const timeOf = (url: string | undefined): number | undefined => {
    const at = url === undefined ? undefined : comments.find((c) => c.url === url)?.createdAt;
    const t = at === undefined ? NaN : Date.parse(at);
    return Number.isFinite(t) ? t : undefined;
  };
  /** When the run ended, as far as the comments say; a stopped run ends when the status is written. */
  const endOf = (state: StatusState): number | undefined => {
    switch (state.kind) {
      case "running":
        return undefined;
      case "ended":
        return timeOf(state.noteUrl);
      case "stopped":
        return now();
      default:
        return timeOf(state.url);
    }
  };

  /**
   * The figures for the status comment of handoff `id` in `state`. `existing` is the comment being edited, if any. Reading the figures
   * never throws and never blocks the edit: what can't be had shows as "not available".
   */
  const figuresFor = async (id: number, state: StatusState, existing: { comment: IssueComment; marker: "running" | "waiting" | "done" } | undefined): Promise<RunFigures | undefined> => {
    const entry = chain.find((h) => h.commentId === id);
    const role = entry === undefined ? undefined : roleOf(entry.state);
    if (entry === undefined || role === undefined) return undefined;
    // The model and effort the run started with are in the comment the orchestrator wrote for it; the role's settings are the fallback.
    const kept = existing === undefined ? undefined : readRunFigures(existing.comment.body, { signer: { key: context.key, repository: context.repository, issue }, handoffId: id });
    const model = kept?.model ?? role.model.default;
    const effort = kept?.effort ?? role.model.thinking;
    if (state.kind === "running") return { model, effort };
    // A waiting comment's figures were written after its job stopped, so they are final: keep them and ask nobody again.
    if (existing?.marker === "waiting" && kept?.final === true) return { model, effort, durationMs: kept.durationMs, usage: kept.usage };
    let usage: JobUsage | undefined;
    if (context.usage !== undefined && !(state.kind === "stopped" && state.why === "replaced")) {
      try {
        usage = await context.usage.read(proxyJobId(issue, entry.state.step, entry.state.round, id));
      } catch (e) {
        log(`Status comment: usage of handoff ${id} not read: ${((e instanceof Error ? e.message : String(e)).split(/\r?\n/)[0] ?? "").slice(0, 200)}`);
      }
    }
    const start = existing !== undefined ? timeOf(existing.comment.url) : usage?.firstAt;
    const end = endOf(state);
    const durationMs = start !== undefined && end !== undefined && end >= start ? end - start : undefined;
    return { model, effort, durationMs, usage };
  };

  const bodyFor = (id: number, state: StatusState, run?: RunFigures): string | undefined => {
    const entry = chain.find((h) => h.commentId === id);
    const role = entry === undefined ? undefined : roleOf(entry.state);
    if (entry === undefined || role === undefined) return undefined;
    return statusBody({ role, step: entry.state.step, round: startNumber(chain.slice(0, chain.indexOf(entry)), entry.state.step), handoffId: id, state, run, sign: { key: context.key, repository: context.repository, issue } });
  };

  /** Runs one GitHub write; a failure is logged, a rate limit is thrown. */
  const attempt = async (what: string, write: () => Promise<unknown>): Promise<void> => {
    try {
      await write();
    } catch (e) {
      if (isRateLimited(e)) throw e;
      log(`Status comment: ${what} failed: ${((e instanceof Error ? e.message : String(e)).split(/\r?\n/)[0] ?? "").slice(0, 200)}`);
    }
  };

  const all = comments.flatMap((c) => {
    const m = readStatusMarker(c);
    return m === undefined ? [] : [{ c, ...m }];
  });

  // The agent can edit its status comment while it runs, so a `waiting` or `done` marker proves nothing by itself: only a comment whose
  // signed figures line says it is final is left alone. An unproven `done` one is rewritten, but only for a handoff whose job this
  // pass stopped (the evidence the missing-comment post needs too), so old comments stay as they are.
  const stoppedNow = context.jobs !== undefined && (input.report.stopped ?? []).length > 0;
  const wanted = [...new Set([...(input.acted !== undefined ? [input.acted] : []), latest])];
  const verify = (id: number) => ({ signer: { key: context.key, repository: context.repository, issue }, handoffId: id });
  const doneButUnproven = (s: { c: IssueComment; handoffId: number; state: string }): boolean =>
    s.state === "done" && stoppedNow && wanted.includes(s.handoffId) && all.filter((o) => o.handoffId === s.handoffId).at(-1)!.c.id === s.c.id && readRunFigures(s.c.body, verify(s.handoffId))?.final !== true;

  // Edit each status comment that isn't final.
  const open = all.filter((s) => (s.state !== "done" || doneButUnproven(s)) && chain.some((h) => h.commentId === s.handoffId));
  for (const s of open) {
    const newest = open.filter((o) => o.handoffId === s.handoffId).at(-1)!.c.id === s.c.id;
    let target = derive(s.handoffId, s.c.id);
    if (target.kind === "running" && !newest) target = { kind: "stopped", why: "replaced" };
    if (target.kind === "running") continue;
    const body = bodyFor(s.handoffId, target, await figuresFor(s.handoffId, target, { comment: s.c, marker: s.state }));
    if (body === undefined || body === s.c.body) continue;
    await attempt(`editing comment ${s.c.id}`, () => client.editComment(s.c.id, body));
  }

  // A run that has no status comment (the job couldn't post it, it was deleted, or the run began before status comments): post it in its final state.
  // Only when this pass stopped a job: that is the evidence a run took place, and it keeps old, quiet issues free of new comments.
  if (!stoppedNow) return;
  for (const id of wanted) {
    const entry = chain.find((h) => h.commentId === id);
    if (entry === undefined || roleOf(entry.state) === undefined) continue;
    if (all.some((s) => s.handoffId === id)) continue;
    const target = derive(id);
    const final = target.kind === "stopped" ? target.why !== "no_result" && target.why !== "replaced" : target.kind !== "running";
    if (!final) continue;
    const body = bodyFor(id, target, await figuresFor(id, target, undefined));
    if (body !== undefined) await attempt("posting a comment", () => client.postComment(issue, body));
  }
}
