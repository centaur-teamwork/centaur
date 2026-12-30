import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { writeTerminationMessage } from "../src/termination.js";

test("writes the line, and a bad path does not throw", () => {
  const f = path.join(mkdtempSync(path.join(tmpdir(), "term-")), "log");
  writeTerminationMessage("hello", f);
  expect(readFileSync(f, "utf8")).toBe("hello");
  expect(() => writeTerminationMessage("x", "/nonexistent-dir/log")).not.toThrow();
});
