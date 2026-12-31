import { assertId } from "./checks.js";
import type { IssueComment } from "./assess.js";

const API = "https://api.github.com";
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** A comment as read from GitHub. Same shape as `IssueComment` without `isOrchestrator`; `isApp` is `user.type === "Bot"`. */
export type GitHubComment = Omit<IssueComment, "isOrchestrator">;

/** What a pass needs to know about the issue itself. */
export interface GitHubIssue {
  state: "open" | "closed";
  /** Names of the labels. */
  labels: string[];
}

/** A closed issue, as the list of closed issues gives it. */
export interface ClosedIssue {
  number: number;
  /** When it was closed (ISO 8601). */
  closedAt: string;
  /** Names of the labels it has now. */
  labels: string[];
}

export type Permission = "admin" | "maintain" | "write" | "triage" | "read" | "none";
const PERMISSIONS: readonly string[] = ["admin", "maintain", "write", "triage", "read", "none"];

export interface PullRequestInfo {
  number: number;
  state: "open" | "closed" | "merged";
  /** SHA of the head commit: 40 lowercase hex characters. */
  head: string;
  /** Login of the head commit's author; empty when GitHub doesn't link the commit to an account. */
  headAuthor: string;
}

/** `none`: no check runs and no statuses on the commit. */
export type ChecksResult = "failed" | "pending" | "passed" | "none";

const SHA = /^[0-9a-f]{40}$/;
const BRANCH = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
const FAILED_CONCLUSIONS: readonly string[] = ["failure", "timed_out", "cancelled", "action_required", "startup_failure"];

/** An issue event, with only what a pass needs. `label` and `actor` are empty when the event has none. */
export interface GitHubIssueEvent {
  id: number;
  event: string;
  label: string;
  actor: string;
  createdAt: string;
}

/** A failed GitHub request. The message is `GitHub <method> <path> failed with status N`; no token and no body. */
export class GitHubError extends Error {
  readonly status: number;
  readonly rateLimit: { remaining?: number; retryAfterSeconds?: number; resetAt?: Date } | undefined;
  constructor(message: string, status: number, rateLimit?: { remaining?: number; retryAfterSeconds?: number; resetAt?: Date }) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
    this.rateLimit = rateLimit;
  }
}

/** A primary or secondary rate limit: status 403 or 429 with `x-ratelimit-remaining: 0` or `retry-after`. */
export function isRateLimited(e: unknown): e is GitHubError {
  if (!(e instanceof GitHubError) || (e.status !== 403 && e.status !== 429)) return false;
  return e.rateLimit?.remaining === 0 || e.rateLimit?.retryAfterSeconds !== undefined;
}

/** Every request gets this long. */
export const REQUEST_TIMEOUT_MS = 30_000;

function wholeNumber(text: string | null): number | undefined {
  if (text === null || !/^\s*[0-9]+\s*$/.test(text)) return undefined;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : undefined;
}

export interface GitHubClient {
  getIssue(issue: number): Promise<GitHubIssue>;
  /** All comments of the issue, oldest first. */
  listComments(issue: number): Promise<GitHubComment[]>;
  /** All events of the issue, oldest first. */
  listIssueEvents(issue: number): Promise<GitHubIssueEvent[]>;
  postComment(issue: number, body: string): Promise<{ id: number; url: string }>;
  editComment(commentId: number, body: string): Promise<void>;
  addLabel(issue: number, label: string): Promise<void>;
  /** Removes the label; a label that isn't on the issue is not an error. */
  removeLabel(issue: number, label: string): Promise<void>;
  /** The login's permission on the repository; `"none"` for a login that isn't a collaborator. */
  getPermission(login: string): Promise<Permission>;
  closeIssue(issue: number, reason: "completed" | "not_planned"): Promise<void>;
  /** The most recently created pull request whose head is `branch` in this repository; `undefined` if none. */
  findPullRequest(branch: string): Promise<PullRequestInfo | undefined>;
  /** Whether the pull request merges cleanly into its base, as GitHub reports it now. `unknown`: GitHub is still computing. */
  getMergeable(pr: number): Promise<{ mergeable: "clean" | "conflicting" | "unknown"; head: string }>;
  /** Combines all check runs and commit statuses on the commit (not only required ones). */
  getChecks(sha: string): Promise<ChecksResult>;
  /** Numbers of the open issues with the label, ascending. Pull requests are left out. */
  listOpenIssuesWithLabel(label: string): Promise<number[]>;
  /** Numbers of the closed issues with the label, ascending. Pull requests are left out. */
  listClosedIssuesWithLabel(label: string): Promise<number[]>;
  /**
   * The closed issues updated at or after `since`, oldest close first. GitHub's `since` filters on the last update,
   * not on the close time, so a caller that needs the close time must check `closedAt`. Pull requests are left out.
   */
  listClosedIssuesSince(since: Date): Promise<ClosedIssue[]>;
}

export interface GitHubClientOptions {
  /** An installation token, supplied by the caller. */
  token: string;
  /** `owner/name` */
  repository: string;
  fetch?: typeof fetch;
  /** Milliseconds before a request is given up; default 30 s. */
  timeoutMs?: number;
}

interface RawComment {
  id: number;
  html_url: string;
  user: { login: string; type: string } | null;
  body?: string | null;
  created_at: string;
}

interface RawEvent {
  id: number;
  event: string;
  label?: { name?: string | null } | null;
  actor?: { login?: string | null } | null;
  created_at: string;
}

interface RawIssue {
  state: string;
  labels?: Array<string | { name?: string | null }>;
}

/** One request helper for both clients: same headers, timeout and error (no token, no body). */
function makeRequest(token: string, doFetch: typeof fetch, timeoutMs: number | undefined) {
  return async function request(method: string, url: string, body?: unknown, allow404 = false): Promise<Response> {
    const path = new URL(url).pathname;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "centaur-orchestrator",
    };
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(timeoutMs ?? REQUEST_TIMEOUT_MS) };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await doFetch(url, init);
    if (!response.ok && !(allow404 && response.status === 404)) {
      const remaining = wholeNumber(response.headers.get("x-ratelimit-remaining"));
      const retryAfterSeconds = wholeNumber(response.headers.get("retry-after"));
      const reset = wholeNumber(response.headers.get("x-ratelimit-reset"));
      throw new GitHubError(`GitHub ${method} ${path} failed with status ${response.status}`, response.status, {
        ...(remaining !== undefined ? { remaining } : {}),
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        ...(reset !== undefined ? { resetAt: new Date(reset * 1000) } : {}),
      });
    }
    return response;
  }
}

export function createGitHubClient(options: GitHubClientOptions): GitHubClient {
  const { token, repository } = options;
  const doFetch = options.fetch ?? fetch;
  if (!REPOSITORY.test(repository) || repository.split("/").some((p) => p === "." || p === "..")) {
    throw new Error(`repository must be "owner/name", got ${JSON.stringify(repository)}`);
  }
  const repo = `/repos/${repository}`;

  const request = makeRequest(token, doFetch, options.timeoutMs);

  function nextUrl(link: string | null): string | undefined {
    for (const part of (link ?? "").split(",")) {
      const m = /^\s*<([^>]*)>\s*;(.*)$/.exec(part);
      if (m === null || !/;?\s*rel="?next"?\s*(;|$)/.test(`;${m[2]}`)) continue;
      try {
        const url = new URL(m[1]!);
        return url.origin === API ? url.href : undefined;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  function assertSha(sha: string): void {
    if (typeof sha !== "string" || !SHA.test(sha)) throw new Error(`sha must be 40 lowercase hex characters, got ${JSON.stringify(sha)}`);
  }

  async function listWithLabel(state: "open" | "closed", label: string): Promise<number[]> {
    if (typeof label !== "string" || label === "" || label.length > 100) throw new Error("label must be 1 to 100 characters");
    const out: number[] = [];
    let url: string | undefined = `${API}${repo}/issues?state=${state}&labels=${encodeURIComponent(label)}&per_page=100`;
    while (url !== undefined) {
      const response = await request("GET", url);
      const page = (await response.json()) as Array<{ number: number; pull_request?: unknown }>;
      for (const i of page) if (i.pull_request === undefined && Number.isSafeInteger(i.number) && i.number > 0) out.push(i.number);
      url = nextUrl(response.headers.get("link"));
    }
    return [...new Set(out)].sort((a, b) => a - b);
  }

  return {
    async getIssue(issue) {
      assertId("issue", issue);
      const raw = (await (await request("GET", `${API}${repo}/issues/${issue}`)).json()) as RawIssue;
      const labels = (raw.labels ?? [])
        .map((l) => (typeof l === "string" ? l : (l.name ?? "")))
        .filter((l) => l !== "");
      return { state: raw.state === "closed" ? "closed" : "open", labels };
    },
    async listComments(issue) {
      assertId("issue", issue);
      const out: GitHubComment[] = [];
      let url: string | undefined = `${API}${repo}/issues/${issue}/comments?per_page=100`;
      while (url !== undefined) {
        const response = await request("GET", url);
        const page = (await response.json()) as RawComment[];
        for (const c of page) {
          out.push({
            id: c.id,
            url: c.html_url,
            author: c.user?.login ?? "",
            isApp: c.user?.type === "Bot",
            body: c.body ?? "",
            createdAt: c.created_at,
          });
        }
        url = nextUrl(response.headers.get("link"));
      }
      return out;
    },
    async listIssueEvents(issue) {
      assertId("issue", issue);
      const out: GitHubIssueEvent[] = [];
      let url: string | undefined = `${API}${repo}/issues/${issue}/events?per_page=100`;
      while (url !== undefined) {
        const response = await request("GET", url);
        const page = (await response.json()) as RawEvent[];
        for (const e of page) {
          out.push({ id: e.id, event: e.event, label: e.label?.name ?? "", actor: e.actor?.login ?? "", createdAt: e.created_at });
        }
        url = nextUrl(response.headers.get("link"));
      }
      return out;
    },
    async postComment(issue, body) {
      assertId("issue", issue);
      const response = await request("POST", `${API}${repo}/issues/${issue}/comments`, { body });
      const created = (await response.json()) as RawComment;
      return { id: created.id, url: created.html_url };
    },
    async editComment(commentId, body) {
      assertId("comment id", commentId);
      await request("PATCH", `${API}${repo}/issues/comments/${commentId}`, { body });
    },
    async addLabel(issue, label) {
      assertId("issue", issue);
      await request("POST", `${API}${repo}/issues/${issue}/labels`, { labels: [label] });
    },
    async removeLabel(issue, label) {
      assertId("issue", issue);
      await request("DELETE", `${API}${repo}/issues/${issue}/labels/${encodeURIComponent(label)}`, undefined, true);
    },
    async getPermission(login) {
      if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?$/.test(login)) return "none";
      const response = await request("GET", `${API}${repo}/collaborators/${encodeURIComponent(login)}/permission`, undefined, true);
      if (response.status === 404) return "none";
      const raw = (await response.json()) as { permission?: string; role_name?: string };
      const value = raw.role_name ?? raw.permission ?? "none";
      return PERMISSIONS.includes(value) ? (value as Permission) : "none";
    },
    async closeIssue(issue, reason) {
      assertId("issue", issue);
      if (reason !== "completed" && reason !== "not_planned") {
        throw new Error(`close reason must be "completed" or "not_planned", got ${JSON.stringify(reason)}`);
      }
      await request("PATCH", `${API}${repo}/issues/${issue}`, { state: "closed", state_reason: reason });
    },
    async findPullRequest(branch) {
      if (typeof branch !== "string" || !BRANCH.test(branch) || branch.split("/").some((p) => p === "." || p === ".." || p.endsWith(".lock"))) {
        throw new Error(`branch name is not safe to use, got ${JSON.stringify(branch)}`);
      }
      const owner = repository.split("/")[0]!;
      const head = encodeURIComponent(`${owner}:${branch}`);
      const list = (await (
        await request("GET", `${API}${repo}/pulls?head=${head}&state=all&sort=created&direction=desc&per_page=1`)
      ).json()) as Array<{ number: number; state: string; merged_at?: string | null; head: { sha: string } }>;
      const pr = list[0];
      if (pr === undefined) return undefined;
      assertSha(pr.head.sha);
      const commit = (await (await request("GET", `${API}${repo}/commits/${pr.head.sha}`)).json()) as { author?: { login?: string } | null };
      const state = pr.merged_at ? "merged" : pr.state === "open" ? "open" : "closed";
      return { number: pr.number, state, head: pr.head.sha, headAuthor: commit.author?.login ?? "" };
    },
    async getMergeable(pr) {
      assertId("pull request", pr);
      const body = (await (await request("GET", `${API}${repo}/pulls/${pr}`)).json()) as {
        mergeable?: boolean | null;
        mergeable_state?: string;
        head: { sha: string };
      };
      assertSha(body.head?.sha);
      const mergeable =
        body.mergeable === null || body.mergeable === undefined || body.mergeable_state === "unknown" ? "unknown" : body.mergeable === false ? "conflicting" : "clean";
      return { mergeable, head: body.head.sha };
    },
    listOpenIssuesWithLabel: (label) => listWithLabel("open", label),
    listClosedIssuesWithLabel: (label) => listWithLabel("closed", label),
    async listClosedIssuesSince(since) {
      if (!(since instanceof Date) || Number.isNaN(since.getTime())) throw new Error("since must be a valid date");
      const out: ClosedIssue[] = [];
      let url: string | undefined = `${API}${repo}/issues?state=closed&since=${encodeURIComponent(since.toISOString())}&sort=updated&direction=desc&per_page=100`;
      while (url !== undefined) {
        const response = await request("GET", url);
        const page = (await response.json()) as Array<{ number: number; closed_at?: string | null; pull_request?: unknown; labels?: Array<string | { name?: string | null }> }>;
        for (const i of page) {
          if (i.pull_request !== undefined || !Number.isSafeInteger(i.number) || i.number < 1 || typeof i.closed_at !== "string") continue;
          const labels = (i.labels ?? []).map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter((l) => l !== "");
          out.push({ number: i.number, closedAt: i.closed_at, labels });
        }
        url = nextUrl(response.headers.get("link"));
      }
      return out.sort((a, b) => Date.parse(a.closedAt) - Date.parse(b.closedAt) || a.number - b.number);
    },
    async getChecks(sha) {
      assertSha(sha);
      const runs: Array<{ status?: string | null; conclusion?: string | null }> = [];
      let url: string | undefined = `${API}${repo}/commits/${sha}/check-runs?per_page=100`;
      while (url !== undefined) {
        const response = await request("GET", url);
        const page = (await response.json()) as { check_runs?: typeof runs };
        runs.push(...(page.check_runs ?? []));
        url = nextUrl(response.headers.get("link"));
      }
      const status = (await (await request("GET", `${API}${repo}/commits/${sha}/status`)).json()) as {
        state?: string;
        total_count?: number;
        statuses?: unknown[];
      };
      const statusCount = status.total_count ?? status.statuses?.length ?? 0;
      if (runs.some((r) => r.conclusion != null && FAILED_CONCLUSIONS.includes(r.conclusion)) || status.state === "failure" || status.state === "error") {
        return "failed";
      }
      if (runs.some((r) => r.status !== "completed") || (status.state === "pending" && statusCount > 0)) return "pending";
      if (runs.length > 0 || statusCount > 0) return "passed";
      return "none";
    },
  };
}

/** A file in the repository larger than the limit for configuration files. */
export class RepoFileTooLargeError extends Error {
  readonly path: string;
  readonly size: number;
  constructor(path: string, size: number) {
    super(`${path}: file is larger than 1 MB (${size} bytes)`);
    this.name = "RepoFileTooLargeError";
    this.path = path;
    this.size = size;
  }
}

/** A configuration file may be at most 1 MiB. */
export const MAX_CONFIG_FILE_BYTES = 1_048_576;

export interface RepoEntry {
  name: string;
  size: number;
  type: "file" | "dir" | "other";
}

/** Read-only access to a repository's files at one commit. The only branch it knows is the default branch's head. */
export interface RepoReader {
  /** The default branch and its head commit. */
  getDefaultBranchHead(): Promise<{ branch: string; sha: string }>;
  /** Entries of a directory at the commit; `undefined` when the path is missing or not a directory. */
  listDirectory(path: string, sha: string): Promise<RepoEntry[] | undefined>;
  /** Text of a file at the commit; `undefined` when missing or not a regular file. Throws RepoFileTooLargeError over 1 MiB. */
  readFile(path: string, sha: string): Promise<string | undefined>;
}

export function createRepoReader(options: GitHubClientOptions): RepoReader {
  const { token, repository } = options;
  if (!REPOSITORY.test(repository) || repository.split("/").some((p) => p === "." || p === "..")) {
    throw new Error(`repository must be "owner/name", got ${JSON.stringify(repository)}`);
  }
  const request = makeRequest(token, options.fetch ?? fetch, options.timeoutMs);
  const repo = `${API}/repos/${repository}`;

  const contentsUrl = (path: string, sha: string): string => {
    if (typeof sha !== "string" || !SHA.test(sha)) throw new Error(`sha must be 40 lowercase hex characters, got ${JSON.stringify(sha)}`);
    const parts = path.split("/");
    if (parts.some((p) => p === "" || p === "." || p === "..")) throw new Error(`invalid path ${JSON.stringify(path)}`);
    return `${repo}/contents/${parts.map(encodeURIComponent).join("/")}?ref=${sha}`;
  };

  return {
    async getDefaultBranchHead() {
      const info = (await (await request("GET", repo)).json()) as { default_branch?: unknown };
      const branch = info.default_branch;
      if (typeof branch !== "string" || branch === "") throw new Error("GitHub did not return a default branch");
      const ref = `${repo}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`;
      const raw = (await (await request("GET", ref)).json()) as { object?: { sha?: unknown } };
      const sha = raw.object?.sha;
      if (typeof sha !== "string" || !SHA.test(sha)) throw new Error("GitHub did not return a valid head commit");
      return { branch, sha };
    },
    async listDirectory(path, sha) {
      const response = await request("GET", contentsUrl(path, sha), undefined, true);
      if (response.status === 404) return undefined;
      const raw = (await response.json()) as unknown;
      if (!Array.isArray(raw)) return undefined;
      const out: RepoEntry[] = [];
      for (const e of raw as Array<{ name?: unknown; size?: unknown; type?: unknown }>) {
        if (typeof e?.name !== "string") continue;
        out.push({ name: e.name, size: typeof e.size === "number" ? e.size : 0, type: e.type === "file" ? "file" : e.type === "dir" ? "dir" : "other" });
      }
      return out;
    },
    async readFile(path, sha) {
      const response = await request("GET", contentsUrl(path, sha), undefined, true);
      if (response.status === 404) return undefined;
      const raw = (await response.json()) as { type?: unknown; size?: unknown; content?: unknown; encoding?: unknown };
      if (Array.isArray(raw) || raw.type !== "file") return undefined;
      const size = typeof raw.size === "number" ? raw.size : 0;
      if (size > MAX_CONFIG_FILE_BYTES) throw new RepoFileTooLargeError(path, size);
      if (raw.encoding !== "base64" || typeof raw.content !== "string") throw new Error(`GitHub returned no content for ${path}`);
      const bytes = Buffer.from(raw.content, "base64");
      if (bytes.length > MAX_CONFIG_FILE_BYTES) throw new RepoFileTooLargeError(path, bytes.length);
      return bytes.toString("utf8");
    },
  };
}
