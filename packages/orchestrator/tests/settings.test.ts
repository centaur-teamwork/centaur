import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { parseSettings, SettingsFileError } from "../src/index.js";

const TEMPLATE = readFileSync(new URL("../../../templates/centaur.yaml", import.meta.url), "utf8");

function problems(text: string): readonly string[] {
  try {
    parseSettings(text);
  } catch (e) {
    expect(e).toBeInstanceOf(SettingsFileError);
    return (e as SettingsFileError).problems;
  }
  throw new Error("expected an error");
}

function expectProblem(text: string, field: string): void {
  const p = problems(text);
  expect(p.some((x) => x.startsWith(field))).toBe(true);
}

const V = "version: 1\n";

test("template with octocat parses with its values", () => {
  const s = parseSettings(TEMPLATE.replaceAll("<github-username>", "octocat"));
  expect(s.people).toEqual({ "product-owner": ["octocat"], "tech-lead": ["octocat"], maintainer: ["octocat"] });
  expect(s.defaults).toEqual({
    agent: { run_time: "1h", spend_usd: 5, questions: 5 },
    person: { deadline: "3d", reminder: "2d" },
    issue: { spend_usd: 25 },
  });
  expect(s.checks).toEqual({ max_wait: "6h", max_rounds: 3 });
  expect(s.egress.allowed_hosts).toEqual(["registry.npmjs.org"]);
  expect(s.learning).toEqual({
    enabled: true,
    issues_before_fix: 3,
    model: "claude-sonnet-5-5",
    limits: { run_time: "20m", spend_usd: 2 },
  });
  expect(s.preamble).toEqual({ custom: false });
});

test("unchanged template fails, naming each people entry", () => {
  const p = problems(TEMPLATE);
  for (const r of ["product-owner", "tech-lead", "maintainer"]) {
    expect(p.some((x) => x.startsWith(`people.${r}[0]`))).toBe(true);
  }
  expect(p).toHaveLength(3);
});

test("only version: 1 gets every default", () => {
  expect(parseSettings(V)).toEqual({
    version: 1,
    people: {},
    defaults: { agent: {}, person: {}, issue: {} },
    checks: { max_wait: "6h", max_rounds: 3 },
    egress: { allowed_hosts: [] },
    learning: {
      enabled: true,
      issues_before_fix: 3,
      model: "claude-sonnet-5-5",
      limits: { run_time: "20m", spend_usd: 2 },
    },
    preamble: { custom: false },
  });
});

test("an explicit custom preamble parses", () => {
  const s = parseSettings(`${V}preamble:\n  custom: true\n  file: docs/preamble.md\n`);
  expect(s.preamble).toEqual({ custom: true, file: "docs/preamble.md" });
});

describe("file shape", () => {
  test("invalid YAML", () => expectProblem("a: [", "file"));
  test("not a mapping", () => {
    expectProblem("- 1\n", "file");
    expectProblem("", "file");
  });
  test("version", () => {
    expectProblem("version: 2\n", "version");
    expectProblem("people: {}\n", "version");
    expectProblem('version: "1"\n', "version");
  });
  test("unknown fields at any level", () => {
    expectProblem(`${V}extra: 1\n`, "extra");
    expectProblem(`${V}checks:\n  max_wiat: 1h\n`, "checks.max_wiat");
    expectProblem(`${V}defaults:\n  agent:\n    runtime: 1h\n`, "defaults.agent.runtime");
    expectProblem(`${V}defaults:\n  other: {}\n`, "defaults.other");
    expectProblem(`${V}learning:\n  limits:\n    x: 1\n`, "learning.limits.x");
    expectProblem(`${V}preamble:\n  fle: a\n`, "preamble.fle");
    expectProblem(`${V}egress:\n  hosts: []\n`, "egress.hosts");
  });
  test("a section that isn't a mapping", () => {
    expectProblem(`${V}checks: 3\n`, "checks");
    expectProblem(`${V}defaults:\n  agent: [1]\n`, "defaults.agent");
  });
});

describe("people", () => {
  test("invalid role name", () => {
    expectProblem(`${V}people:\n  Tech_Lead: [octocat]\n`, "people.Tech_Lead");
  });
  test("not a non-empty list", () => {
    expectProblem(`${V}people:\n  a: []\n`, "people.a");
    expectProblem(`${V}people:\n  a: octocat\n`, "people.a");
    expectProblem(`${V}people:\n  a:\n`, "people.a");
    expectProblem(`${V}people: [a]\n`, "people");
  });
  test.each(["<github-username>", "-a", "a-", "a--b", "a_b", "a".repeat(40), "", "a b"])("bad username %j", (u) => {
    expectProblem(`${V}people:\n  a: [${JSON.stringify(u)}]\n`, "people.a[0]");
  });
  test("non-string username", () => expectProblem(`${V}people:\n  a: [12x, 5]\n`, "people.a[1]"));
  test.each(["a", "octocat", "a-b-c", "A1", "a".repeat(39)])("good username %j", (u) => {
    expect(parseSettings(`${V}people:\n  a: [${u}]\n`).people).toEqual({ a: [u] });
  });
});

describe("durations", () => {
  const cases: [string, string][] = [
    ["defaults.agent.run_time", "defaults:\n  agent:\n    run_time: X\n"],
    ["defaults.person.deadline", "defaults:\n  person:\n    deadline: X\n"],
    ["defaults.person.reminder", "defaults:\n  person:\n    reminder: X\n"],
    ["checks.max_wait", "checks:\n  max_wait: X\n"],
    ["learning.limits.run_time", "learning:\n  limits:\n    run_time: X\n"],
  ];
  for (const [field, tpl] of cases) {
    test(field, () => {
      for (const bad of ["1", "1.5h", "h", "1w", "-1h", "1 h", "[1h]"]) expectProblem(V + tpl.replace("X", bad), field);
      expect(() => parseSettings(V + tpl.replace("X", "90m"))).not.toThrow();
    });
  }
});

describe("spend", () => {
  const cases: [string, string][] = [
    ["defaults.agent.spend_usd", "defaults:\n  agent:\n    spend_usd: X\n"],
    ["defaults.issue.spend_usd", "defaults:\n  issue:\n    spend_usd: X\n"],
    ["learning.limits.spend_usd", "learning:\n  limits:\n    spend_usd: X\n"],
  ];
  for (const [field, tpl] of cases) {
    test(field, () => {
      for (const bad of ["0", "-1", '"5"', ".nan", ".inf", "true"]) expectProblem(V + tpl.replace("X", bad), field);
      expect(() => parseSettings(V + tpl.replace("X", "0.5"))).not.toThrow();
    });
  }
});

describe("counts", () => {
  test("defaults.agent.questions", () => {
    for (const bad of ["-1", "1.5", '"2"']) expectProblem(`${V}defaults:\n  agent:\n    questions: ${bad}\n`, "defaults.agent.questions");
    expect(parseSettings(`${V}defaults:\n  agent:\n    questions: 0\n`).defaults.agent.questions).toBe(0);
  });
  test("checks.max_rounds", () => {
    for (const bad of ["0", "1.5", '"2"']) expectProblem(`${V}checks:\n  max_rounds: ${bad}\n`, "checks.max_rounds");
    expect(parseSettings(`${V}checks:\n  max_rounds: 1\n`).checks.max_rounds).toBe(1);
  });
  test("learning.issues_before_fix", () => {
    for (const bad of ["0", "-2", "2.5", "x"]) expectProblem(`${V}learning:\n  issues_before_fix: ${bad}\n`, "learning.issues_before_fix");
    expect(parseSettings(`${V}learning:\n  issues_before_fix: 1\n`).learning.issues_before_fix).toBe(1);
  });
});

describe("allowed hosts", () => {
  test.each(["https://a.com", "a.com/x", "a b.com", "*a.com", "*.", "a..com", "-a.com", "a.com:80", "", "*.*.a.com"])(
    "bad host %j",
    (h) => expectProblem(`${V}egress:\n  allowed_hosts: [${JSON.stringify(h)}]\n`, "egress.allowed_hosts[0]"),
  );
  test("not a list", () => expectProblem(`${V}egress:\n  allowed_hosts: a.com\n`, "egress.allowed_hosts"));
  test("good hosts", () => {
    const s = parseSettings(`${V}egress:\n  allowed_hosts: [registry.npmjs.org, "*.example.com", localhost]\n`);
    expect(s.egress.allowed_hosts).toEqual(["registry.npmjs.org", "*.example.com", "localhost"]);
  });
});

describe("booleans", () => {
  test("learning.enabled", () => {
    for (const bad of ["yes", '"true"', "1", "null"]) expectProblem(`${V}learning:\n  enabled: ${bad}\n`, "learning.enabled");
    expect(parseSettings(`${V}learning:\n  enabled: false\n`).learning.enabled).toBe(false);
  });
  test("preamble.custom", () => {
    for (const bad of ["yes", '"false"', "0"]) expectProblem(`${V}preamble:\n  custom: ${bad}\n`, "preamble.custom");
  });
});

describe("preamble.file", () => {
  test.each(["/etc/x", "../x", "a/../x", "a/..", "..", "", "\\x", "a\\..\\b"])("bad path %j", (f) => {
    expectProblem(`${V}preamble:\n  custom: true\n  file: ${JSON.stringify(f)}\n`, "preamble.file");
  });
  test("missing or not text when custom", () => {
    expectProblem(`${V}preamble:\n  custom: true\n`, "preamble.file");
    expectProblem(`${V}preamble:\n  custom: true\n  file: 5\n`, "preamble.file");
  });
  test("not checked when custom is false", () => {
    expect(parseSettings(`${V}preamble:\n  custom: false\n  file: /x\n`).preamble).toEqual({ custom: false });
  });
  test("names with dots in them are fine", () => {
    expect(parseSettings(`${V}preamble:\n  custom: true\n  file: a/..b/c.md\n`).preamble.file).toBe("a/..b/c.md");
  });
});

test("several problems come in one error", () => {
  let err: unknown;
  try {
    parseSettings(
      `version: 2\nbogus: 1\npeople:\n  Bad: [octocat]\n  ok: ["<x>"]\nchecks:\n  max_wait: soon\n  max_rounds: 0\n` +
        `egress:\n  allowed_hosts: ["http://x"]\nlearning:\n  enabled: maybe\npreamble:\n  custom: true\n  file: /x\n`,
    );
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(SettingsFileError);
  const e = err as SettingsFileError;
  for (const f of ["version", "bogus", "people.Bad", "people.ok[0]", "checks.max_wait", "checks.max_rounds", "egress.allowed_hosts[0]", "learning.enabled", "preamble.file"]) {
    expect(e.problems.some((p) => p.startsWith(f))).toBe(true);
    expect(e.message).toContain(f);
  }
  expect(e.problems).toHaveLength(9);
});
