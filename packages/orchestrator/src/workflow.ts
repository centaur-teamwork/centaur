import { isScalar, parseDocument, visit } from "yaml";
import type { Role } from "./role.js";
import { show } from "./show.js";

export interface WorkflowResult {
  next: string;
  description: string;
  max_rounds?: number;
}

export interface WorkflowStep {
  role: string;
  /** Results in file order. */
  results: Record<string, WorkflowResult>;
}

export interface Workflow {
  start: string;
  /** Steps in file order. */
  steps: Record<string, WorkflowStep>;
}

/** Thrown when the workflow file has problems. `problems` lists every one, each naming the field. */
export class WorkflowFileError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Invalid workflow file:\n${problems.map((p) => `- ${p}`).join("\n")}`);
    this.name = "WorkflowFileError";
    this.problems = [...problems];
  }
}

const TOP_FIELDS = ["version", "start", "steps"];
const STEP_FIELDS = ["role", "results"];
const RESULT_FIELDS = ["next", "description", "max_rounds"];
const RESERVED = [
  "need_input",
  "limit_reached",
  "merge_conflict",
  "checks_failed",
  "closed_completed",
  "closed_not_planned",
  "init",
];
const END_STEPS = ["closed_completed", "closed_not_planned"];
const NAME = /^[a-z_][a-z0-9_]*$/;
const ROLE_NAME = /^[a-z0-9-]+$/;

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function unknownFields(obj: Obj, allowed: readonly string[], prefix: string, problems: string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) problems.push(`${prefix}${key}: not a field of the workflow file format`);
  }
}

function checkName(name: string, field: string, kind: string, problems: string[]): void {
  if (!NAME.test(name)) {
    problems.push(`${field}: a ${kind} name may only use lowercase letters, digits and underscores, and can't start with a digit`);
  } else if (RESERVED.includes(name)) {
    problems.push(`${field}: "${name}" is a reserved name`);
  }
}

/**
 * Reads the text of `workflow.yaml`.
 * Throws one WorkflowFileError listing every problem found, and returns no workflow.
 */
export function parseWorkflow(text: string): Workflow {
  const problems: string[] = [];
  const fail = (): never => {
    throw new WorkflowFileError(problems);
  };

  let data: unknown;
  try {
    const doc = parseDocument(text);
    if (doc.errors.length > 0) throw doc.errors[0];
    visit(doc, {
      Map(_k, map) {
        const seen = new Set<string>();
        for (const item of map.items) {
          if (!isScalar(item.key)) continue;
          const k = String(item.key.value);
          if (seen.has(k)) problems.push(`file: the key "${k}" appears more than once in a mapping (YAML reads keys such as true and "true" as the same name)`);
          seen.add(k);
        }
      },
    });
    data = doc.toJS();
  } catch (e) {
    problems.length = 0;
    problems.push(`file: not valid YAML (${(e as Error).message.split("\n")[0]})`);
    return fail();
  }
  if (problems.length > 0) return fail();
  if (!isObj(data)) {
    problems.push("file: must be a YAML mapping of fields");
    return fail();
  }

  unknownFields(data, TOP_FIELDS, "", problems);
  if (data["version"] !== 1) {
    problems.push(`version: must be 1 (got ${show(data["version"])})`);
  }

  const steps: Record<string, WorkflowStep> = {};
  const rawSteps = data["steps"];
  let stepNames: string[] = [];
  if (!("steps" in data) || rawSteps === null || rawSteps === undefined) {
    problems.push("steps: required, with at least one step");
  } else if (!isObj(rawSteps)) {
    problems.push("steps: must be a mapping of step names to steps");
  } else {
    stepNames = Object.keys(rawSteps);
    if (stepNames.length === 0) problems.push("steps: must have at least one step");
  }

  const start = data["start"];
  if (!("start" in data) || start === null || start === undefined) {
    problems.push("start: required, the name of a step");
  } else if (typeof start !== "string" || !stepNames.includes(start)) {
    problems.push(`start: must be one of the steps (got ${show(start)})`);
  }

  for (const stepName of stepNames) {
    const sf = `steps.${stepName}`;
    checkName(stepName, sf, "step", problems);
    const step = (rawSteps as Obj)[stepName];
    if (!isObj(step)) {
      problems.push(`${sf}: must be a mapping with role and results`);
      continue;
    }
    unknownFields(step, STEP_FIELDS, `${sf}.`, problems);

    let role: string | undefined;
    if (!("role" in step)) problems.push(`${sf}.role: required`);
    else if (typeof step["role"] !== "string" || step["role"].trim() === "") {
      problems.push(`${sf}.role: must be a non-empty text`);
    } else if (!ROLE_NAME.test(step["role"])) {
      problems.push(`${sf}.role: a role name may only use lowercase letters, digits and - (got ${show(step["role"])})`);
    } else role = step["role"];

    const results: Record<string, WorkflowResult> = {};
    const rawResults = step["results"];
    if (!("results" in step) || rawResults === null || rawResults === undefined) {
      problems.push(`${sf}.results: required, with at least one result`);
    } else if (!isObj(rawResults)) {
      problems.push(`${sf}.results: must be a mapping of result names to results`);
    } else if (Object.keys(rawResults).length === 0) {
      problems.push(`${sf}.results: must have at least one result`);
    } else {
      for (const resName of Object.keys(rawResults)) {
        const rf = `${sf}.results.${resName}`;
        checkName(resName, rf, "result", problems);
        const res = rawResults[resName];
        if (!isObj(res)) {
          problems.push(`${rf}: must be a mapping with next and description`);
          continue;
        }
        unknownFields(res, RESULT_FIELDS, `${rf}.`, problems);

        let next: string | undefined;
        if (!("next" in res)) problems.push(`${rf}.next: required`);
        else if (
          typeof res["next"] !== "string" ||
          !(stepNames.includes(res["next"]) || END_STEPS.includes(res["next"]))
        ) {
          problems.push(
            `${rf}.next: must be one of the steps, closed_completed or closed_not_planned (got ${show(res["next"])})`,
          );
        } else next = res["next"];

        let description: string | undefined;
        if (!("description" in res)) problems.push(`${rf}.description: required`);
        else if (typeof res["description"] !== "string" || res["description"].trim() === "") {
          problems.push(`${rf}.description: must be a non-empty text`);
        } else description = res["description"];

        let maxRounds: number | undefined;
        let maxOk = true;
        if ("max_rounds" in res) {
          const v = res["max_rounds"];
          if (typeof v === "number" && Number.isInteger(v) && v >= 1) maxRounds = v;
          else {
            maxOk = false;
            problems.push(`${rf}.max_rounds: must be a whole number of 1 or more (got ${show(v)})`);
          }
        }

        if (next !== undefined && description !== undefined && maxOk) {
          const r: WorkflowResult = { next, description };
          if (maxRounds !== undefined) r.max_rounds = maxRounds;
          Object.defineProperty(results, resName, { value: r, enumerable: true, writable: true, configurable: true });
        }
      }
    }
    if (role !== undefined) Object.defineProperty(steps, stepName, { value: { role, results }, enumerable: true, writable: true, configurable: true });
  }

  if (problems.length > 0) return fail();
  return { start: start as string, steps };
}

/**
 * Checks the rules about the workflow as a whole, given the roles that exist (by name).
 * Returns nothing when the workflow follows them; otherwise throws one WorkflowFileError listing every problem.
 * A step whose role is missing counts as an agent step.
 */
export function checkWorkflow(workflow: Workflow, roles: Readonly<Record<string, Role>>): void {
  const problems: string[] = [];
  const names = Object.keys(workflow.steps);
  const isHuman = (s: string): boolean => {
    const name = workflow.steps[s]!.role;
    return Object.hasOwn(roles, name) && roles[name]!.kind === "human";
  };
  const edges = (s: string, keep: (r: WorkflowResult) => boolean = () => true): string[] =>
    Object.values(workflow.steps[s]!.results)
      .filter(keep)
      .map((r) => r.next)
      .filter((n) => Object.hasOwn(workflow.steps, n));

  // Roles exist.
  for (const s of names) {
    const role = workflow.steps[s]!.role;
    if (!Object.hasOwn(roles, role)) problems.push(`steps.${s}.role: no role named "${role}"`);
  }

  // Every step can reach an end.
  const canEnd = new Set<string>();
  for (let changed = true; changed; ) {
    changed = false;
    for (const s of names) {
      if (canEnd.has(s)) continue;
      const leads = Object.values(workflow.steps[s]!.results).some(
        (r) => END_STEPS.includes(r.next) || canEnd.has(r.next),
      );
      if (leads) {
        canEnd.add(s);
        changed = true;
      }
    }
  }
  for (const s of names) {
    if (!canEnd.has(s)) problems.push(`steps.${s}: can't reach closed_completed or closed_not_planned`);
  }

  // Agent loops have a limit: once results with max_rounds and person steps are dropped, no cycle may remain.
  const done = new Set<string>();
  const onPath: string[] = [];
  const reported = new Set<string>();
  const dfs = (s: string): void => {
    onPath.push(s);
    for (const n of edges(s, (r) => r.max_rounds === undefined)) {
      if (isHuman(n)) continue;
      const at = onPath.indexOf(n);
      if (at >= 0) {
        const cycle = onPath.slice(at);
        const k = cycle.indexOf([...cycle].sort()[0]!);
        const ordered = [...cycle.slice(k), ...cycle.slice(0, k)];
        const key = ordered.join(" -> ");
        if (!reported.has(key)) {
          reported.add(key);
          problems.push(
            `steps.${ordered[0]}: loop of agent steps without a limit (${[...ordered, ordered[0]].join(" -> ")}); give one of its results max_rounds`,
          );
        }
      } else if (!done.has(n)) dfs(n);
    }
    onPath.pop();
    done.add(s);
  };
  for (const s of names) {
    if (!isHuman(s) && !done.has(s)) dfs(s);
  }

  // Person steps.
  const reaches = (from: string, target: string): boolean => {
    const seen = new Set<string>();
    const todo = [from];
    while (todo.length > 0) {
      const c = todo.pop()!;
      if (c === target) return true;
      if (seen.has(c)) continue;
      seen.add(c);
      todo.push(...edges(c));
    }
    return false;
  };
  for (const s of names) {
    if (!isHuman(s)) continue;
    const results = Object.entries(workflow.steps[s]!.results);
    const merges = results.filter(([, r]) => r.next === "closed_completed").map(([n]) => n);
    if (merges.length > 1) {
      problems.push(
        `steps.${s}.results: at most one result may lead to closed_completed, found ${merges.join(", ")}`,
      );
    }
    if (merges.length >= 1) {
      const back = results
        .filter(([, r]) => Object.hasOwn(workflow.steps, r.next) && reaches(r.next, s))
        .map(([n]) => n);
      if (back.length > 1) {
        problems.push(`steps.${s}.results: at most one result may lead back, found ${back.join(", ")}`);
      }
    }
  }

  if (problems.length > 0) throw new WorkflowFileError(problems);
}
