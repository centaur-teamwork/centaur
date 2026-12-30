import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const TEMPLATES = new URL("../../../templates/", import.meta.url).pathname;

/** The files of `templates/` as `.centaur/`, with the username filled in. Keys are paths relative to the repository root. */
export function templateFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(TEMPLATES, rel))) {
      const r = rel === "" ? name : `${rel}/${name}`;
      if (statSync(join(TEMPLATES, r)).isDirectory()) walk(r);
      else out[`.centaur/${r}`] = readFileSync(join(TEMPLATES, r), "utf8").replaceAll("<github-username>", "alice");
    }
  };
  walk("");
  return out;
}

export interface FakeRepo {
  fetch: typeof fetch;
  /** Every URL requested, in order. */
  urls: string[];
  /** Makes a new commit on the branch (created if new); returns its SHA. The default branch stays as it is. */
  commit(branch: string, files: Record<string, string>): string;
  head(branch: string): string;
  /** Requests whose URL contains the key answer with this status. */
  failing: Map<string, number>;
  /** Paths (relative to the repository root) reported with this size and no content. */
  sizes: Map<string, number>;
  /** Called before each request. */
  onRequest?: ((url: string) => void) | undefined;
}

/** A fake GitHub: the repository, contents and ref endpoints, over commits that never change. */
export function fakeRepo(defaultBranch = "main", files: Record<string, string> = templateFiles()): FakeRepo {
  const commits = new Map<string, Record<string, string>>();
  const heads = new Map<string, string>();
  let n = 0;
  const f: FakeRepo = {
    urls: [],
    failing: new Map(),
    sizes: new Map(),
    commit(branch, content) {
      const sha = (++n).toString(16).padStart(40, "a");
      commits.set(sha, { ...content });
      heads.set(branch, sha);
      return sha;
    },
    head: (branch) => heads.get(branch)!,
    fetch: async (input) => {
      const url = String(input);
      f.urls.push(url);
      f.onRequest?.(url);
      const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });
      for (const [key, status] of f.failing) if (url.includes(key)) return json(status, { message: "failing" });
      const u = new URL(url);
      const base = "/repos/o/r";
      if (u.pathname === base) return json(200, { default_branch: defaultBranch });
      if (u.pathname.startsWith(`${base}/git/ref/heads/`)) {
        const sha = heads.get(decodeURIComponent(u.pathname.slice(`${base}/git/ref/heads/`.length)));
        return sha === undefined ? json(404, {}) : json(200, { object: { sha } });
      }
      if (u.pathname.startsWith(`${base}/contents/`)) {
        const path = decodeURIComponent(u.pathname.slice(`${base}/contents/`.length));
        const tree = commits.get(u.searchParams.get("ref") ?? "");
        if (tree === undefined) return json(404, {});
        if (path in tree) {
          const size = f.sizes.get(path);
          if (size !== undefined) return json(200, { type: "file", size, content: "", encoding: "none" });
          const text = tree[path]!;
          return json(200, { type: "file", size: Buffer.byteLength(text), encoding: "base64", content: Buffer.from(text).toString("base64") });
        }
        const prefix = `${path}/`;
        const entries = new Map<string, { name: string; size: number; type: string }>();
        for (const [p, text] of Object.entries(tree)) {
          if (!p.startsWith(prefix)) continue;
          const rest = p.slice(prefix.length);
          const name = rest.split("/")[0]!;
          entries.set(name, rest.includes("/") ? { name, size: 0, type: "dir" } : { name, size: f.sizes.get(p) ?? Buffer.byteLength(text), type: "file" });
        }
        return entries.size === 0 ? json(404, {}) : json(200, [...entries.values()]);
      }
      return json(404, {});
    },
  };
  f.commit(defaultBranch, files);
  return f;
}
