import { describe, expect, test } from "vitest";
import { checkJobCode, jobCode } from "../src/index.js";

const KEY = new TextEncoder().encode("k".repeat(32));
const REPO = "centaur/acme/shop";

describe("jobCode", () => {
  test("is 32 lowercase hex characters and repeatable", () => {
    const code = jobCode(KEY, REPO, 12, 3);
    expect(code).toMatch(/^[0-9a-f]{32}$/);
    expect(jobCode(KEY, REPO, 12, 3)).toBe(code);
  });

  test("known answer (HMAC-SHA256 of '[\"centaur/acme/shop\",12,3]', first 32 hex)", () => {
    expect(jobCode(KEY, REPO, 12, 3)).toBe("bc6da906ca98822acfb17fb9bb7dfe2f");
  });

  test("changing any input changes the code", () => {
    const base = jobCode(KEY, REPO, 12, 3);
    expect(jobCode(new TextEncoder().encode("j".repeat(32)), REPO, 12, 3)).not.toBe(base);
    expect(jobCode(KEY, "centaur/acme/shop2", 12, 3)).not.toBe(base);
    expect(jobCode(KEY, REPO, 13, 3)).not.toBe(base);
    expect(jobCode(KEY, REPO, 12, 4)).not.toBe(base);
  });

  test("ambiguous splits give different codes", () => {
    expect(jobCode(KEY, "centaur/acme/shop", 12, 3)).not.toBe(jobCode(KEY, "centaur/acme/sho", 12, 3));
    expect(jobCode(KEY, "centaur/acme/shop", 12, 3)).not.toBe(jobCode(KEY, "centaur/acme/sho", 112, 3));
    expect(jobCode(KEY, REPO, 1, 23)).not.toBe(jobCode(KEY, REPO, 12, 3));
  });

  test("invalid issue or comment IDs throw", () => {
    for (const bad of [NaN, Infinity, -Infinity, 1.5, 0, -0, -1, 2 ** 53]) {
      expect(() => jobCode(KEY, REPO, bad, 3)).toThrow();
      expect(() => jobCode(KEY, REPO, 12, bad)).toThrow();
      expect(() => checkJobCode(KEY, REPO, bad, 3, "0".repeat(32))).toThrow();
    }
  });

  test("a 31-byte key throws; 32 bytes is fine", () => {
    expect(() => jobCode(new Uint8Array(31), REPO, 12, 3)).toThrow();
    expect(() => jobCode(new Uint8Array(32), REPO, 12, 3)).not.toThrow();
  });
});

describe("checkJobCode", () => {
  const code = jobCode(KEY, REPO, 12, 3);

  test("true for the right code", () => {
    expect(checkJobCode(KEY, REPO, 12, 3, code)).toBe(true);
  });

  test("false for other issue, comment or repository", () => {
    expect(checkJobCode(KEY, REPO, 13, 3, code)).toBe(false);
    expect(checkJobCode(KEY, REPO, 12, 4, code)).toBe(false);
    expect(checkJobCode(KEY, "centaur/acme/sho", 12, 3, code)).toBe(false);
  });

  test("false for a wrong, changed, upper-case, wrong-length or empty code", () => {
    expect(checkJobCode(KEY, REPO, 12, 3, "0".repeat(32))).toBe(false);
    const changed = (code[0] === "a" ? "b" : "a") + code.slice(1);
    expect(checkJobCode(KEY, REPO, 12, 3, changed)).toBe(false);
    expect(checkJobCode(KEY, REPO, 12, 3, code.toUpperCase())).toBe(false);
    expect(checkJobCode(KEY, REPO, 12, 3, code.slice(0, 31))).toBe(false);
    expect(checkJobCode(KEY, REPO, 12, 3, code + "0")).toBe(false);
    expect(checkJobCode(KEY, REPO, 12, 3, "")).toBe(false);
    expect(checkJobCode(KEY, REPO, 12, 3, "é".repeat(32))).toBe(false);
  });

  test("a short key throws", () => {
    expect(() => checkJobCode(new Uint8Array(31), REPO, 12, 3, code)).toThrow();
  });
});
