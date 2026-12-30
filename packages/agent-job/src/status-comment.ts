// Posts the "in progress" status comment just before Pi starts. Never throws: a failure is logged and Pi starts anyway.
import { capLine } from "./failure-reason.js";
import { redact } from "./redact.js";

export interface ExecResult {
  /** Exit code; `null` if the process was killed (for example by the timeout). */
  code: number | null;
  stderr: string;
}

/** Runs `command` with `args`, writes `input` to its stdin, and kills it after `timeoutMs`. */
export type Exec = (command: string, args: string[], options: { input: string; env: Record<string, string | undefined>; timeoutMs: number }) => Promise<ExecResult>;

export interface PostStatusOptions {
  repository: string;
  issue: number;
  body: string;
  /** Reads the token file. */
  readToken: () => string;
  exec: Exec;
  /** The environment for `gh`, without the token. */
  env: Record<string, string | undefined>;
  /** Where `gh` is; defaults to `gh` on the PATH. */
  gh?: string;
  timeoutMs?: number;
  log: (line: string) => void;
}

export const STATUS_TIMEOUT_MS = 15_000;

/** Posts `body` as a comment on the issue with `gh api`. The token is in the child's environment only. Returns whether it was posted. */
export async function postStatusComment(opts: PostStatusOptions): Promise<boolean> {
  let token = "";
  const fail = (what: string): false => {
    opts.log(`agent-job: status comment not posted: ${capLine(redact(what, [token]), 200)}`);
    return false;
  };
  try {
    token = opts.readToken().trim();
    if (token === "") return fail("the token file is empty");
    const result = await opts.exec(
      opts.gh ?? "gh",
      ["api", "-X", "POST", `repos/${opts.repository}/issues/${opts.issue}/comments`, "--input", "-"],
      { input: JSON.stringify({ body: opts.body }), env: { ...opts.env, GH_TOKEN: token }, timeoutMs: opts.timeoutMs ?? STATUS_TIMEOUT_MS },
    );
    if (result.code === 0) return true;
    return fail(result.code === null ? "timed out" : `gh exited with code ${result.code}: ${result.stderr}`);
  } catch (e) {
    return fail(e instanceof Error ? e.message : "unknown error");
  }
}
