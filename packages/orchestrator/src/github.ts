import { assertId } from "./checks.js";
import type { IssueComment } from "./assess.js";

const API = "https://api.github.com";
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** A comment as read from GitHub. Same shape as `IssueComment`; `isApp` is `user.type === "Bot"`. */
export type GitHubComment = IssueComment;

/** What a pass needs to know about the issue itself. */
export interface GitHubIssue {
  state: "open" | "closed";
  /** Names of the labels. */
  labels: string[];
}

export interface GitHubClient {
  getIssue(issue: number): Promise<GitHubIssue>;
  /** All comments of the issue, oldest first. */
  listComments(issue: number): Promise<GitHubComment[]>;
  postComment(issue: number, body: string): Promise<{ id: number; url: string }>;
  editComment(commentId: number, body: string): Promise<void>;
  addLabel(issue: number, label: string): Promise<void>;
  closeIssue(issue: number, reason: "completed" | "not_planned"): Promise<void>;
}

export interface GitHubClientOptions {
  /** An installation token, supplied by the caller. */
  token: string;
  /** `owner/name` */
  repository: string;
  fetch?: typeof fetch;
}

interface RawComment {
  id: number;
  html_url: string;
  user: { login: string; type: string } | null;
  body?: string | null;
}

interface RawIssue {
  state: string;
  labels?: Array<string | { name?: string | null }>;
}

export function createGitHubClient(options: GitHubClientOptions): GitHubClient {
  const { token, repository } = options;
  const doFetch = options.fetch ?? fetch;
  if (!REPOSITORY.test(repository) || repository.split("/").some((p) => p === "." || p === "..")) {
    throw new Error(`repository must be "owner/name", got ${JSON.stringify(repository)}`);
  }
  const repo = `/repos/${repository}`;

  async function request(method: string, url: string, body?: unknown): Promise<Response> {
    const path = new URL(url).pathname;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "centaur-orchestrator",
    };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await doFetch(url, init);
    if (!response.ok) throw new Error(`GitHub ${method} ${path} failed with status ${response.status}`);
    return response;
  }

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
          });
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
    async closeIssue(issue, reason) {
      assertId("issue", issue);
      if (reason !== "completed" && reason !== "not_planned") {
        throw new Error(`close reason must be "completed" or "not_planned", got ${JSON.stringify(reason)}`);
      }
      await request("PATCH", `${API}${repo}/issues/${issue}`, { state: "closed", state_reason: reason });
    },
  };
}
