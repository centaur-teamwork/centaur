import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { checkWorkflow, parseRole, parseWorkflow, WorkflowFileError } from "../src/index.js";
import type { AgentRole, Role } from "../src/index.js";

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

// --- checkWorkflow ---

const ai = { kind: "ai" as const, icon: "🤖" as const, title: "T", instructions: "", model: { default: "m", allowed: ["m"], thinking: "low" }, limits: {}, access: "code" as const } satisfies Omit<AgentRole, "name">;
const roleSet = (): Record<string, Role> => ({
  dev: { ...ai, name: "dev" },
  rev: { ...ai, name: "rev" },
  boss: { name: "boss", kind: "human", icon: "👤", title: "T", instructions: "" },
});

/** steps: name -> [role, {result: next or "next:max"}] */
function flow(steps: Record<string, [string, Record<string, string>]>): ReturnType<typeof parseWorkflow> {
  let text = `version: 1\nstart: ${Object.keys(steps)[0]}\nsteps:\n`;
  for (const [name, [role, results]] of Object.entries(steps)) {
    text += `  ${name}:\n    role: ${role}\n    results:\n`;
    for (const [r, spec] of Object.entries(results)) {
      const [next, max] = spec.split(":");
      text += `      ${r}:\n        next: ${next}\n        description: D.\n`;
      if (max) text += `        max_rounds: ${max}\n`;
    }
  }
  return parseWorkflow(text);
}

function check(w: ReturnType<typeof parseWorkflow>, roles = roleSet()): readonly string[] {
  try {
    checkWorkflow(w, roles);
  } catch (e) {
    expect(e).toBeInstanceOf(WorkflowFileError);
    return (e as WorkflowFileError).problems;
  }
  return [];
}

test("template workflow passes with the template roles", () => {
  const dir = new URL("../../../templates/", import.meta.url);
  const w = parseWorkflow(readFileSync(new URL("workflow.yaml", dir), "utf8"));
  const roles: Record<string, Role> = {};
  for (const f of readdirSync(new URL("roles/", dir))) {
    const r = parseRole(f.replace(/\.md$/, ""), readFileSync(new URL(`roles/${f}`, dir), "utf8"));
    roles[r.name] = r;
  }
  expect(check(w, roles)).toEqual([]);
});

test("a missing role is reported", () => {
  const ps = check(flow({ a: ["ghost", { ok: "closed_completed" }] }));
  expect(ps).toEqual([expect.stringMatching(/^steps\.a\.role:.*ghost/)]);
});

test("a step that can't reach an end is reported", () => {
  const ps = check(flow({
    a: ["dev", { go: "b", stop: "closed_completed" }],
    b: ["dev", { go: "c" }],
    c: ["dev", { go: "b:2" }],
  }));
  expect(ps.filter((p) => p.startsWith("steps.b:"))).toHaveLength(1);
  expect(ps.filter((p) => p.startsWith("steps.c:"))).toHaveLength(1);
  expect(ps.some((p) => p.startsWith("steps.a:"))).toBe(false);
});

test("a loop of two agent steps without max_rounds names both steps", () => {
  const w = flow({
    a: ["dev", { go: "b", stop: "closed_completed" }],
    b: ["rev", { back: "a" }],
  });
  const ps = check(w);
  expect(ps).toHaveLength(1);
  expect(ps[0]).toMatch(/a -> b -> a/);
});

test("max_rounds on one result of the loop makes it pass", () => {
  expect(check(flow({
    a: ["dev", { go: "b", stop: "closed_completed" }],
    b: ["rev", { back: "a:3" }],
  }))).toEqual([]);
});

test("the same loop through a person's step passes", () => {
  expect(check(flow({
    a: ["dev", { go: "b", stop: "closed_not_planned" }],
    b: ["boss", { back: "a", merge: "closed_completed" }],
  }))).toEqual([]);
});

test("a self loop of an agent step is reported", () => {
  const ps = check(flow({ a: ["dev", { again: "a", stop: "closed_completed" }] }));
  expect(ps).toEqual([expect.stringMatching(/a -> a/)]);
});

test("each cycle is reported once", () => {
  const ps = check(flow({
    a: ["dev", { x: "b", y: "c", stop: "closed_completed" }],
    b: ["dev", { x: "a" }],
    c: ["dev", { x: "a" }],
  }));
  expect(ps).toHaveLength(2);
});

test("a person's step with two results to closed_completed is reported", () => {
  const ps = check(flow({ a: ["boss", { m1: "closed_completed", m2: "closed_completed" }] }));
  expect(ps).toEqual([expect.stringMatching(/^steps\.a\.results:.*m1, m2/)]);
});

test("a person's step with a merge and two results that lead back is reported", () => {
  const ps = check(flow({
    a: ["dev", { go: "b:2" }],
    b: ["boss", { merge: "closed_completed", back1: "a", back2: "b" }],
  }));
  expect(ps).toEqual([expect.stringMatching(/^steps\.b\.results:.*back1, back2/)]);
});

test("a person's step without a merge may have several results that lead back", () => {
  expect(check(flow({
    a: ["dev", { go: "b:2", stop: "closed_not_planned" }],
    b: ["boss", { back1: "a", back2: "b", no: "closed_not_planned" }],
  }))).toEqual([]);
});

test("a missing role counts as an agent step", () => {
  const ps = check(flow({
    a: ["ghost", { go: "b", stop: "closed_completed" }],
    b: ["ghost", { back: "a" }],
  }));
  expect(ps).toHaveLength(3);
  expect(ps.some((p) => /a -> b -> a/.test(p))).toBe(true);
});

test("problems under several rules appear in one error", () => {
  const w = flow({
    a: ["ghost", { go: "b", stop: "closed_completed" }],
    b: ["dev", { back: "a" }],
    c: ["boss", { m1: "closed_completed", m2: "closed_completed" }],
    d: ["dev", { go: "e" }],
    e: ["dev", { go: "d" }],
  });
  let err: unknown;
  try {
    checkWorkflow(w, roleSet());
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(WorkflowFileError);
  const ps = (err as WorkflowFileError).problems;
  expect(ps.some((p) => p.startsWith("steps.a.role:"))).toBe(true);
  expect(ps.some((p) => /a -> b -> a/.test(p))).toBe(true);
  expect(ps.some((p) => p.startsWith("steps.c.results:"))).toBe(true);
  expect(ps.some((p) => p.startsWith("steps.d:"))).toBe(true);
  expect(ps.some((p) => /d -> e -> d/.test(p))).toBe(true);
});
