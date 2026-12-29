import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { fillPlaceholders, PlaceholderError } from "../src/index.js";

function fail(text: string, values: Record<string, string>): PlaceholderError {
  try {
    fillPlaceholders(text, values);
  } catch (e) {
    expect(e).toBeInstanceOf(PlaceholderError);
    return e as PlaceholderError;
  }
  throw new Error("expected PlaceholderError");
}

test("fills several placeholders, one used twice", () => {
  expect(fillPlaceholders("{{a}} and {{b_2}} and {{a}}", { a: "x", b_2: "y" })).toBe("x and y and x");
});

test("lists all missing names", () => {
  const e = fail("{{a}} {{b}} {{c}} {{a}}", { c: "1" });
  expect(e.missing).toEqual(["a", "b"]);
  expect(e.message).toContain("a, b");
});

test("lists all unknown names", () => {
  const e = fail("{{a}}", { a: "1", typo: "2", other: "3" });
  expect(e.unknown).toEqual(["typo", "other"]);
  expect(e.message).toContain('"typo", "other"');
});

test("reports malformed placeholders", () => {
  const e = fail("{{ issue }} {{Issue}} {{1a}} {{}}", {});
  expect(e.malformed).toEqual(["{{ issue }}", "{{Issue}}", "{{1a}}", "{{}}"]);
  expect(e.message).toContain("{{ issue }}");
});

test("reports missing, unknown and malformed in one error", () => {
  const e = fail("{{a}} {{ b }}", { z: "1" });
  expect(e.missing).toEqual(["a"]);
  expect(e.unknown).toEqual(["z"]);
  expect(e.malformed).toEqual(["{{ b }}"]);
});

test("keeps {{x}} inside a value as it is", () => {
  expect(fillPlaceholders("{{a}} {{x}}", { a: "{{x}}", x: "no" })).toBe("{{x}} no");
});

test("fills the real preamble", () => {
  const text = readFileSync(new URL("../../../prompts/preamble.md", import.meta.url), "utf8");
  const names = new Set([...text.matchAll(/\{\{([a-z][a-z0-9_]*)\}\}/g)].map((m) => m[1] as string));
  const values = Object.fromEntries([...names].map((n) => [n, `<${n}>`]));
  expect(fillPlaceholders(text, values)).not.toContain("{{");
});

test("flags unused non-enumerable values", () => {
  const values: Record<string, string> = { issue: "1" };
  Object.defineProperty(values, "typo", { value: "2", enumerable: false });
  expect(fail("Issue #{{issue}}", values).unknown).toEqual(["typo"]);
});

test("quotes unknown names so odd keys are visible", () => {
  const e = fail("x", { "a, b": "1", "": "2" });
  expect(e.message).toContain('"a, b", ""');
});
