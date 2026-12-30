import { describe, expect, test } from "vitest";
import { redact } from "../src/redact.js";

describe("redact", () => {
  test.each([
    "ghs_" + "a".repeat(36),
    "github_pat_11ABCDEF_xyz",
    "sk-ant-api03-abc",
    "cj1.job.500.1700000000." + "0f".repeat(16),
    "Bearer abc.def",
    "A".repeat(40),
  ])("hides %s", (secret) => {
    const out = redact(`failed with ${secret} here`);
    expect(out).not.toContain(secret);
    expect(out).toContain("[redacted]");
  });
  test("hides a literal secret and keeps plain text", () => {
    expect(redact("the key hunter2x was refused", ["hunter2x"])).toBe("the key [redacted] was refused");
    expect(redact("[ai-proxy] this job has reached its spend limit")).toBe("[ai-proxy] this job has reached its spend limit");
  });
});
