import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parseWorkflow, WorkflowFileError } from "../src/index.js";

const OK = `version: 1
start: a
steps:
  a:
    role: dev-1
    results:
      go:
        next: b
        description: Go on.
        max_rounds: 2
      stop:
        next: closed_completed
        description: Done.
  b:
    role: x
    results:
      back:
        next: a
        description: Back.
`;

function problems(text: string): readonly string[] {
  try {
    parseWorkflow(text);
  } catch (e) {
    expect(e).toBeInstanceOf(WorkflowFileError);
    return (e as WorkflowFileError).problems;
  }
  throw new Error("expected WorkflowFileError");
}

function has(text: string, field: string): void {
  const ps = problems(text);
  expect(ps.some((p) => p.startsWith(field + ":")), ps.join("\n")).toBe(true);
}

const mod = (from: string, to: string) => {
  expect(OK).toContain(from);
  return OK.replace(from, to);
};

test("template workflow parses", () => {
  const text = readFileSync(new URL("../../../templates/workflow.yaml", import.meta.url), "utf8");
  const w = parseWorkflow(text);
  expect(w.start).toBe("triage");
  expect(Object.keys(w.steps)).toEqual([
    "triage",
    "requirements_review",
    "design",
    "design_approval",
    "build",
    "agent_review",
    "maintainer_review",
  ]);
  expect(w.steps["agent_review"]!.role).toBe("reviewer");
  expect(w.steps["agent_review"]!.results["changes_requested"]!.max_rounds).toBe(3);
  expect(w.steps["agent_review"]!.results["changes_requested"]!.next).toBe("build");
  expect(w.steps["requirements_review"]!.results["not_planned"]!.max_rounds).toBeUndefined();
  expect(Object.keys(w.steps["requirements_review"]!.results)).toEqual([
    "requirements_approved",
    "revise_analysis",
    "not_planned",
  ]);
});

test("valid workflow is returned in file order", () => {
  expect(parseWorkflow(OK)).toEqual({
    start: "a",
    steps: {
      a: {
        role: "dev-1",
        results: {
          go: { next: "b", description: "Go on.", max_rounds: 2 },
          stop: { next: "closed_completed", description: "Done." },
        },
      },
      b: { role: "x", results: { back: { next: "a", description: "Back." } } },
    },
  });
});

test("invalid YAML or not a mapping", () => {
  has("a: [1", "file");
  has("- a\n- b\n", "file");
  has("", "file");
  has("a: 1\na: 2\n", "file");
});

test("version", () => {
  has(mod("version: 1", "version: 2"), "version");
  has(mod("version: 1\n", ""), "version");
  has(mod("version: 1", 'version: "1"'), "version");
});

test("start", () => {
  has(mod("start: a\n", ""), "start");
  has(mod("start: a", "start: zzz"), "start");
});

test("no steps, or a step without results", () => {
  has("version: 1\nstart: a\nsteps: {}\n", "steps");
  has("version: 1\nstart: a\n", "steps");
  has(mod("    results:\n      back:\n        next: a\n        description: Back.\n", "    results: {}\n"), "steps.b.results");
  has(mod("    results:\n      back:\n        next: a\n        description: Back.\n", ""), "steps.b.results");
});

test("required fields", () => {
  has(mod("    role: x\n", ""), "steps.b.role");
  has(mod("        next: a\n", ""), "steps.b.results.back.next");
  has(mod("        description: Back.\n", ""), "steps.b.results.back.description");
});

test("unknown fields at every level", () => {
  has(OK + "extra: 1\n", "extra");
  has(mod("    role: x\n", "    role: x\n    rol: y\n"), "steps.b.rol");
  has(mod("        description: Back.\n", "        description: Back.\n        max_round: 2\n"), "steps.b.results.back.max_round");
});

test("names", () => {
  has(mod("  b:\n    role", "  Bad:\n    role"), "steps.Bad");
  has(mod("  b:\n    role", "  1b:\n    role"), "steps.1b");
  has(mod("  b:\n    role", "  b-c:\n    role"), "steps.b-c");
  has(mod("      back:", "      Back:"), "steps.b.results.Back");
  has(mod("      back:", "      1back:"), "steps.b.results.1back");
  has(mod("      back:", "      back-it:"), "steps.b.results.back-it");
});

test("reserved names", () => {
  for (const r of ["need_input", "limit_reached", "merge_conflict", "checks_failed", "closed_completed", "closed_not_planned", "init"]) {
    has(mod("      back:", `      ${r}:`), `steps.b.results.${r}`);
    has(mod("  b:\n    role", `  ${r}:\n    role`), `steps.${r}`);
  }
});

test("next", () => {
  has(mod("        next: a\n", "        next: nowhere\n"), "steps.b.results.back.next");
  has(mod("        next: a\n", "        next: 5\n"), "steps.b.results.back.next");
  expect(parseWorkflow(mod("        next: a\n", "        next: closed_not_planned\n")).steps["b"]!.results["back"]!.next).toBe(
    "closed_not_planned",
  );
});

test("max_rounds", () => {
  for (const v of ["0", "-1", "1.5", '"2"', "true", "null"]) {
    has(mod("max_rounds: 2", `max_rounds: ${v}`), "steps.a.results.go.max_rounds");
  }
});

test("role and description", () => {
  has(mod("role: x", 'role: ""'), "steps.b.role");
  has(mod("role: x", "role: 5"), "steps.b.role");
  has(mod("role: x", "role: Dev_Ops"), "steps.b.role");
  has(mod("description: Back.", 'description: "  "'), "steps.b.results.back.description");
  has(mod("description: Back.", "description: 7"), "steps.b.results.back.description");
});

test("role file existence isn't checked", () => {
  expect(parseWorkflow(mod("role: x", "role: no-such-role")).steps["b"]!.role).toBe("no-such-role");
});

test("several problems are reported in one error", () => {
  const text = `version: 2
start: nope
extra: 1
steps:
  Bad:
    role: ""
    results:
      init:
        next: nowhere
        description: ""
        max_rounds: 0
  empty:
    role: r
    results: {}
`;
  const ps = problems(text);
  for (const f of ["version", "start", "extra", "steps.Bad", "steps.Bad.role", "steps.Bad.results.init", "steps.Bad.results.init.next", "steps.Bad.results.init.description", "steps.Bad.results.init.max_rounds", "steps.empty.results"]) {
    expect(ps.some((p) => p.startsWith(f + ":")), f).toBe(true);
  }
  expect(ps.length).toBeGreaterThanOrEqual(10);
});

const wf = (steps: string, start = "a") => `version: 1\nstart: ${start}\nsteps:\n${steps}`;
const step = (n: string, next = "closed_completed") =>
  `  ${n}:\n    role: dev\n    results:\n      go:\n        next: ${next}\n        description: Go.\n`;

test("a step named __proto__ is kept as an own entry, in file order", () => {
  const w = parseWorkflow(wf(step("a", "__proto__") + step("__proto__"), "__proto__"));
  expect(Object.keys(w.steps)).toEqual(["a", "__proto__"]);
  expect(w.start).toBe("__proto__");
  expect(w.steps["a"]!.results["go"]!.next).toBe("__proto__");
});

test("a result named __proto__ is kept", () => {
  const w = parseWorkflow(wf("  a:\n    role: dev\n    results:\n      __proto__:\n        next: closed_completed\n        description: Go.\n"));
  expect(Object.keys(w.steps["a"]!.results)).toEqual(["__proto__"]);
});

test("keys that YAML would merge are reported", () => {
  const text = wf(step("a") + `  true:\n    role: dev\n    results:\n      go:\n        next: a\n        description: Go.\n  "true":\n    role: dev\n    results:\n      go:\n        next: closed_completed\n        description: Go.\n`);
  expect(() => parseWorkflow(text)).toThrow(/more than once/);
});

test("odd values in several fields give a WorkflowFileError naming all of them", () => {
  let err: unknown;
  try {
    parseWorkflow("version: &bad [*bad]\nstart: missing\nsteps: {}\n");
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(WorkflowFileError);
  const msg = (err as Error).message;
  expect(msg).toMatch(/version/);
  expect(msg).toMatch(/start/);
  expect(msg).toMatch(/steps/);
});
