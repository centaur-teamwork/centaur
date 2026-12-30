import { expect, test } from "vitest";
import { buildAllowlist, isHostAllowed, isValidHostname, parseAllowlistFile } from "../src/hosts.js";

test("parses comments, blanks, wildcards; skips bad lines with line numbers", () => {
  const { entries, warnings } = parseAllowlistFile(
    "# team\nregistry.npmjs.org  # npm\n\n*.Example.com\nbad host\n10.0.0.1\n*\n*.*.x.com\n",
  );
  expect(entries).toEqual(["registry.npmjs.org", "*.example.com"]);
  expect(warnings.map((w) => w.match(/line (\d+)/)?.[1])).toEqual(["5", "6", "7", "8"]);
});

test("matching", () => {
  const l = buildAllowlist(["example.com", "*.foo.org"]);
  expect(isHostAllowed(l, "EXAMPLE.com.")).toBe(true);
  expect(isHostAllowed(l, "sub.example.com")).toBe(false);
  expect(isHostAllowed(l, "foo.org")).toBe(true);
  expect(isHostAllowed(l, "a.b.foo.org")).toBe(true);
  expect(isHostAllowed(l, "evilfoo.org")).toBe(false);
  expect(isHostAllowed(l, "foo.org.evil.com")).toBe(false);
});

test("host validity", () => {
  for (const ok of ["a.com", "A-b.example.co.", "localhost"]) expect(isValidHostname(ok)).toBe(true);
  for (const bad of ["", "1.2.3.4", "127.1", "0x7f.0x1", "[::1]", "-a.com", "a..com", "a_b.com", "a b.com"])
    expect(isValidHostname(bad)).toBe(false);
});
