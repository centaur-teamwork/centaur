import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parseRole, RoleFileError } from "../src/index.js";

const AGENT = `---
name: coder
kind: ai
model:
  default: m1
  allowed: [m1, m2]
  thinking: high
limits:
  run_time: 45m
  spend_usd: 2.5
  questions: 0
access: code
---

# Coder

Do things.

## More
`;

const PERSON = `---
name: boss
kind: human
deadline: 3d
reminder: 2d
---


# Boss

Decide.
`;

function problems(name: string, text: string): readonly string[] {
  try {
    parseRole(name, text);
  } catch (e) {
    expect(e).toBeInstanceOf(RoleFileError);
    return (e as RoleFileError).problems;
  }
  throw new Error("expected RoleFileError");
}

function has(ps: readonly string[], field: string): void {
  expect(ps.some((p) => p.startsWith(field + ":"))).toBe(true);
}

const agentWith = (from: string, to: string) => {
  expect(AGENT).toContain(from);
  return AGENT.replace(from, to);
};

test("every template role parses with title and icon", () => {
  const dir = new URL("../../../templates/roles/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".md"));
  expect(files.length).toBe(7);
  const titles: Record<string, string> = {
    architect: "Architect",
    developer: "Developer",
    maintainer: "Maintainer",
    "product-analyst": "Product analyst",
    "product-owner": "Product owner",
    reviewer: "Reviewer",
    "tech-lead": "Tech lead",
  };
  const icons: Record<string, string> = {
    architect: "🤖",
    developer: "🤖",
    maintainer: "👤",
    "product-analyst": "🤖",
    "product-owner": "👤",
    reviewer: "🤖",
    "tech-lead": "👤",
  };
  for (const f of files) {
    const name = f.slice(0, -3);
    const role = parseRole(name, readFileSync(new URL(f, dir), "utf8"));
    expect(role.title).toBe(titles[name]);
    expect(role.icon).toBe(icons[name]);
    expect(role.instructions.startsWith("# ")).toBe(true);
  }
});

test("agent role", () => {
  const r = parseRole("coder", AGENT);
  expect(r).toEqual({
    name: "coder",
    kind: "ai",
    icon: "🤖",
    title: "Coder",
    instructions: "# Coder\n\nDo things.\n\n## More\n",
    model: { default: "m1", allowed: ["m1", "m2"], thinking: "high" },
    limits: { run_time: "45m", spend_usd: 2.5, questions: 0 },
    access: "code",
  });
});

test("agent role without limits", () => {
  const text = AGENT.replace(/limits:\n(  .*\n)+/, "");
  const r = parseRole("coder", text);
  expect(r.kind === "ai" && r.limits).toEqual({});
});

test("person role, with and without deadline and reminder", () => {
  expect(parseRole("boss", PERSON)).toEqual({
    name: "boss",
    kind: "human",
    icon: "👤",
    title: "Boss",
    instructions: "# Boss\n\nDecide.\n",
    deadline: "3d",
    reminder: "2d",
  });
  const bare = parseRole("boss", "---\nname: boss\nkind: human\n---\n# Boss\n");
  expect(bare).toEqual({ name: "boss", kind: "human", icon: "👤", title: "Boss", instructions: "# Boss\n" });
});

test("title ignores ## headings and code fences", () => {
  const r = parseRole("boss", "---\nname: boss\nkind: human\n---\n## Not\n```\n# no\n```\n# Yes\n");
  expect(r.title).toBe("Yes");
});

test("title ignores headings inside a longer fence", () => {
  const r = parseRole("boss", "---\nname: boss\nkind: human\n---\n````\n```\n# Example\n````\n# Boss\n");
  expect(r.title).toBe("Boss");
  const t = parseRole("boss", "---\nname: boss\nkind: human\n---\n~~~\n```\n# Example\n~~~\n# Boss\n");
  expect(t.title).toBe("Boss");
});

test("bad YAML and no heading are both reported", () => {
  const p = problems("coder", "---\nname: [oops\n---\nNo heading\n");
  has(p, "front matter");
  has(p, "body");
});

test("no front matter", () => {
  has(problems("coder", "# Coder\n"), "front matter");
  has(problems("coder", "---\nname: coder\n# Coder\n"), "front matter");
});

test("invalid YAML", () => {
  has(problems("coder", "---\nname: [oops\n---\n# Coder\n"), "front matter");
  has(problems("coder", "---\njust text\n---\n# Coder\n"), "front matter");
});

test("no heading", () => {
  has(problems("boss", "---\nname: boss\nkind: human\n---\nNo heading\n## Sub\n"), "body");
});

test("name differs", () => {
  has(problems("other", AGENT), "name");
});

test("kind invalid", () => {
  has(problems("coder", agentWith("kind: ai", "kind: robot")), "kind");
  has(problems("coder", agentWith("kind: ai\n", "")), "kind");
});

test("missing required agent fields", () => {
  has(problems("coder", agentWith("access: code\n", "")), "access");
  has(problems("coder", agentWith("  default: m1\n", "")), "model.default");
  has(problems("coder", agentWith("  allowed: [m1, m2]\n", "")), "model.allowed");
  has(problems("coder", agentWith("  thinking: high\n", "")), "model.thinking");
  has(problems("coder", AGENT.replace(/model:\n(  .*\n)+/, "")), "model");
});

test("fields of the wrong kind or unknown", () => {
  has(problems("coder", agentWith("access: code", "access: code\ndeadline: 1d")), "deadline");
  has(problems("boss", PERSON.replace("deadline", "model: x\ndeadline")), "model");
  has(problems("boss", PERSON.replace("reminder", "remindr")), "remindr");
  has(problems("coder", agentWith("thinking: high", "thinking: high\n  extra: 1")), "model.extra");
  has(problems("coder", agentWith("questions: 0", "questions: 0\n  tokens: 1")), "limits.tokens");
  has(problems("coder", agentWith("access: code", "access: code\nlimit: 1")), "limit");
});

test("model.allowed lacks default", () => {
  has(problems("coder", agentWith("[m1, m2]", "[m2]")), "model.allowed");
});

test("access invalid", () => {
  has(problems("coder", agentWith("access: code", "access: admin")), "access");
});

test("durations", () => {
  for (const bad of ["45", "1.5h", "2w", "h", "-1m", "1 h"]) {
    has(problems("coder", agentWith("run_time: 45m", `run_time: "${bad}"`)), "limits.run_time");
    has(problems("boss", PERSON.replace("deadline: 3d", `deadline: "${bad}"`)), "deadline");
    has(problems("boss", PERSON.replace("reminder: 2d", `reminder: "${bad}"`)), "reminder");
  }
  has(problems("coder", agentWith("run_time: 45m", "run_time: 45")), "limits.run_time");
});

test("spend_usd and questions", () => {
  for (const bad of ["0", "-1", '"5"']) has(problems("coder", agentWith("spend_usd: 2.5", `spend_usd: ${bad}`)), "limits.spend_usd");
  for (const bad of ["-1", "1.5", '"1"']) has(problems("coder", agentWith("questions: 0", `questions: ${bad}`)), "limits.questions");
});

test("several problems in one error", () => {
  const text = `---
name: wrong
kind: ai
model:
  default: m1
  allowed: [m2]
access: root
deadline: 1w
typo: 1
limits:
  run_time: 5
  spend_usd: 0
  questions: -1
---
No heading
`;
  const ps = problems("coder", text);
  for (const f of ["body", "name", "model.thinking", "model.allowed", "access", "deadline", "typo", "limits.run_time", "limits.spend_usd", "limits.questions"]) {
    has(ps, f);
  }
  try {
    parseRole("coder", text);
  } catch (e) {
    for (const p of ps) expect((e as Error).message).toContain(p);
  }
});

test("a self-referencing value gives a RoleFileError, not a TypeError", async () => {
  const { parseRole, RoleFileError } = await import("../src/index.js");
  let err: unknown;
  try {
    parseRole("dev", "---\nname: dev\nkind: &k [*k]\naccess: &a [*a]\n---\n# T\nbody\n");
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(RoleFileError);
});
