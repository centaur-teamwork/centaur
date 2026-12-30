import { expect, test } from "vitest";
import { postStatusComment } from "../src/status-comment.js";
import type { Exec } from "../src/status-comment.js";

const TOKEN = "ghs_secrettoken1234567890";
const base = { repository: "o/r", issue: 7, body: "🤖 Developer · build · round 1\n\n⏳ **In progress**", readToken: () => `${TOKEN}\n`, env: { PATH: "/bin" } };

test("posts once with gh api; the token is only in the child's environment", async () => {
  const calls: Parameters<Exec>[] = [];
  const logs: string[] = [];
  const ok = await postStatusComment({ ...base, log: (l) => logs.push(l), exec: async (...a) => (calls.push(a), { code: 0, stderr: "" }) });
  expect(ok).toBe(true);
  expect(calls).toHaveLength(1);
  const [command, args, options] = calls[0]!;
  expect(command).toBe("gh");
  expect(args).toEqual(["api", "-X", "POST", "repos/o/r/issues/7/comments", "--input", "-"]);
  expect(JSON.parse(options.input)).toEqual({ body: base.body });
  expect(options.env["GH_TOKEN"]).toBe(TOKEN);
  expect(JSON.stringify(args)).not.toContain(TOKEN);
  expect(options.input).not.toContain(TOKEN);
  expect(logs).toEqual([]);
});

test.each([
  ["a failing gh", async () => ({ code: 1, stderr: `HTTP 403 for ${TOKEN}` })],
  ["a timeout", async () => ({ code: null, stderr: "" })],
  ["a throwing exec", async () => { throw new Error(`boom ${TOKEN}`); }],
])("%s: returns false, logs one redacted line, never throws", async (_name, exec) => {
  const logs: string[] = [];
  const ok = await postStatusComment({ ...base, log: (l) => logs.push(l), exec });
  expect(ok).toBe(false);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toMatch(/^agent-job: status comment not posted: /);
  expect(logs[0]).not.toContain(TOKEN);
  expect(logs[0]!.length).toBeLessThan(300);
});

test("an unreadable or empty token file is a logged failure", async () => {
  const logs: string[] = [];
  let ran = false;
  const exec: Exec = async () => ((ran = true), { code: 0, stderr: "" });
  expect(await postStatusComment({ ...base, readToken: () => { throw new Error("ENOENT"); }, log: (l) => logs.push(l), exec })).toBe(false);
  expect(await postStatusComment({ ...base, readToken: () => " \n", log: (l) => logs.push(l), exec })).toBe(false);
  expect(ran).toBe(false);
  expect(logs).toHaveLength(2);
});
