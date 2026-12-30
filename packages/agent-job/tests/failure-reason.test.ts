import { describe, expect, test } from "vitest";
import { capLine, failureReason } from "../src/failure-reason.js";

const base = { exitCode: 1, signal: null, secrets: ["topsecretvalue"] };

describe("failureReason", () => {
  test("a clean exit has no reason", () => {
    expect(failureReason({ ...base, exitCode: 0 })).toBeUndefined();
  });
  test.each([
    [{ outcome: { kind: "refused", status: 429, message: "[ai-proxy] this job has reached its spend limit" } }, "AI proxy refused the request (429: [ai-proxy] this job has reached its spend limit)"],
    [{ outcome: { kind: "refused", status: 401, message: "bad key" } }, "AI proxy refused the request (401: bad key)"],
    [{ outcome: { kind: "refused", status: 502, message: "upstream request failed" } }, "model unreachable through the AI proxy (502: upstream request failed)"],
    [{ outcome: { kind: "refused", status: 500 } }, "AI proxy error (500)"],
    [{ outcome: { kind: "unreachable", code: "ECONNREFUSED" } }, "AI proxy unreachable (ECONNREFUSED)"],
    [{ outcome: { kind: "unreachable" } }, "AI proxy unreachable"],
    [{ spawnFailed: true, exitCode: null }, "cannot start pi"],
    [{ exitCode: null, signal: "SIGTERM" }, "stopped by SIGTERM: the run time ran out or the job was stopped"],
    [{ exitCode: 143, signal: null, receivedSignal: "SIGTERM" }, "stopped by SIGTERM: the run time ran out or the job was stopped"],
    [{ exitCode: null, signal: "SIGKILL" }, "pi was ended by signal SIGKILL"],
    [{}, "pi exited with code 1"],
    [{ exitCode: 3, outcome: { kind: "ok" } }, "pi exited with code 3"],
  ] as const)("%j", (extra, want) => {
    expect(failureReason({ ...base, ...(extra as object) })).toBe(want);
  });
  test("redacts secrets and caps at 200 on one line", () => {
    const r = failureReason({
      ...base,
      outcome: { kind: "refused", status: 400, message: `topsecretvalue ghs_${"a".repeat(30)} sk-abc\n${"x ".repeat(300)}` },
    })!;
    expect(r.length).toBeLessThanOrEqual(200);
    expect(r).not.toMatch(/topsecretvalue|ghs_|sk-abc|\n/);
  });
  test("capLine", () => {
    expect(capLine("a\n\tb")).toBe("a b");
    expect(capLine("x".repeat(500)).length).toBe(200);
  });
});
