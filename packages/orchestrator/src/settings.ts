import { parse } from "yaml";
import { checkDuration } from "./duration.js";
import { show } from "./show.js";

export interface Settings {
  version: 1;
  /** Person role name to the GitHub usernames who play it. */
  people: Record<string, string[]>;
  /** Each default may be left out. Durations stay as written, like `1h`. */
  defaults: {
    agent: { run_time?: string; spend_usd?: number; questions?: number };
    person: { deadline?: string; reminder?: string };
    issue: { spend_usd?: number };
  };
  checks: { max_wait: string; max_rounds: number };
  egress: { allowed_hosts: string[] };
  learning: {
    enabled: boolean;
    issues_before_fix: number;
    model: string;
    limits: { run_time: string; spend_usd: number };
  };
  preamble: { custom: boolean; file?: string };
}

/** Thrown when centaur.yaml has problems. `problems` lists every one, each naming the field. */
export class SettingsFileError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Invalid centaur.yaml:\n${problems.map((p) => `- ${p}`).join("\n")}`);
    this.name = "SettingsFileError";
    this.problems = [...problems];
  }
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const ROLE_NAME = /^[a-z0-9-]+$/;
const USERNAME = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;
const LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?";
const HOST = new RegExp(`^(?:\\*\\.)?${LABEL}(?:\\.${LABEL})*$`);

/** Reads a mapping field; records a problem and returns undefined when present but not a mapping. */
function section(parent: Obj, key: string, path: string, allowed: readonly string[], problems: string[]): Obj {
  const v = parent[key];
  if (key in parent && !isObj(v)) {
    problems.push(`${path}: must be a mapping (got ${show(v)})`);
    return {};
  }
  const o = (v ?? {}) as Obj;
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) problems.push(`${path}.${k}: not a field of the centaur.yaml format`);
  }
  return o;
}

function spend(o: Obj, key: string, path: string, problems: string[]): number | undefined {
  if (!(key in o)) return undefined;
  const v = o[key];
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  problems.push(`${path}.${key}: must be a number above 0 (got ${show(v)})`);
  return undefined;
}

function whole(o: Obj, key: string, path: string, min: number, problems: string[]): number | undefined {
  if (!(key in o)) return undefined;
  const v = o[key];
  if (typeof v === "number" && Number.isInteger(v) && v >= min) return v;
  problems.push(`${path}.${key}: must be a whole number of ${min} or more (got ${show(v)})`);
  return undefined;
}

function duration(o: Obj, key: string, path: string, problems: string[]): string | undefined {
  return key in o ? checkDuration(o[key], `${path}.${key}`, problems) : undefined;
}

function bool(o: Obj, key: string, path: string, problems: string[]): boolean | undefined {
  if (!(key in o)) return undefined;
  const v = o[key];
  if (typeof v === "boolean") return v;
  problems.push(`${path}.${key}: must be true or false (got ${show(v)})`);
  return undefined;
}

/**
 * Reads the text of centaur.yaml, filling in documented defaults.
 * Throws one SettingsFileError listing every problem found, and returns no settings.
 */
export function parseSettings(text: string): Settings {
  const problems: string[] = [];
  const fail = (): never => {
    throw new SettingsFileError(problems);
  };

  let data: unknown;
  try {
    data = parse(text);
  } catch (e) {
    problems.push(`file: not valid YAML (${(e as Error).message.split("\n")[0]})`);
    return fail();
  }
  if (!isObj(data)) {
    problems.push("file: must be a YAML mapping of fields");
    return fail();
  }

  for (const k of Object.keys(data)) {
    if (!["version", "people", "defaults", "checks", "egress", "learning", "preamble"].includes(k)) {
      problems.push(`${k}: not a field of the centaur.yaml format`);
    }
  }
  if (data["version"] !== 1) problems.push(`version: must be 1 (got ${show(data["version"])})`);

  // people
  const people: Record<string, string[]> = {};
  if ("people" in data) {
    const p = data["people"];
    if (!isObj(p)) problems.push(`people: must be a mapping of role names to lists of GitHub usernames (got ${show(p)})`);
    else {
      for (const [role, users] of Object.entries(p)) {
        if (!ROLE_NAME.test(role)) {
          problems.push(`people.${role}: role name must use only lowercase letters, digits and - (got ${show(role)})`);
        }
        if (!Array.isArray(users) || users.length === 0) {
          problems.push(`people.${role}: must be a non-empty list of GitHub usernames (got ${show(users)})`);
          continue;
        }
        users.forEach((u, i) => {
          if (typeof u !== "string" || u.length > 39 || !USERNAME.test(u)) {
            problems.push(
              `people.${role}[${i}]: must be a GitHub username: letters, digits and single -, not at the start or end, at most 39 characters (got ${show(u)})`,
            );
          }
        });
        if (users.every((u) => typeof u === "string")) people[role] = users as string[];
      }
    }
  }

  // defaults
  const defaults = section(data, "defaults", "defaults", ["agent", "person", "issue"], problems);
  const agent = section(defaults, "agent", "defaults.agent", ["run_time", "spend_usd", "questions"], problems);
  const person = section(defaults, "person", "defaults.person", ["deadline", "reminder"], problems);
  const issue = section(defaults, "issue", "defaults.issue", ["spend_usd"], problems);
  const agentOut: Settings["defaults"]["agent"] = {};
  const runTime = duration(agent, "run_time", "defaults.agent", problems);
  if (runTime !== undefined) agentOut.run_time = runTime;
  const aSpend = spend(agent, "spend_usd", "defaults.agent", problems);
  if (aSpend !== undefined) agentOut.spend_usd = aSpend;
  const questions = whole(agent, "questions", "defaults.agent", 0, problems);
  if (questions !== undefined) agentOut.questions = questions;
  const personOut: Settings["defaults"]["person"] = {};
  const deadline = duration(person, "deadline", "defaults.person", problems);
  if (deadline !== undefined) personOut.deadline = deadline;
  const reminder = duration(person, "reminder", "defaults.person", problems);
  if (reminder !== undefined) personOut.reminder = reminder;
  const issueOut: Settings["defaults"]["issue"] = {};
  const iSpend = spend(issue, "spend_usd", "defaults.issue", problems);
  if (iSpend !== undefined) issueOut.spend_usd = iSpend;

  // checks
  const checks = section(data, "checks", "checks", ["max_wait", "max_rounds"], problems);
  const maxWait = duration(checks, "max_wait", "checks", problems) ?? "6h";
  const maxRounds = whole(checks, "max_rounds", "checks", 1, problems) ?? 3;

  // egress
  const egress = section(data, "egress", "egress", ["allowed_hosts"], problems);
  let hosts: string[] = [];
  if ("allowed_hosts" in egress) {
    const h = egress["allowed_hosts"];
    if (!Array.isArray(h)) problems.push(`egress.allowed_hosts: must be a list of host names (got ${show(h)})`);
    else {
      h.forEach((x, i) => {
        if (typeof x !== "string" || x.length > 253 || !HOST.test(x)) {
          problems.push(
            `egress.allowed_hosts[${i}]: must be a host name, optionally starting with *. like *.example.com (got ${show(x)})`,
          );
        }
      });
      hosts = h.filter((x): x is string => typeof x === "string");
    }
  }

  // learning
  const learning = section(data, "learning", "learning", ["enabled", "issues_before_fix", "model", "limits"], problems);
  const enabled = bool(learning, "enabled", "learning", problems) ?? true;
  const before = whole(learning, "issues_before_fix", "learning", 1, problems) ?? 3;
  let model = "claude-sonnet-5-5";
  if ("model" in learning) {
    if (typeof learning["model"] === "string" && learning["model"].trim() !== "") model = learning["model"];
    else problems.push(`learning.model: must be a non-empty text (got ${show(learning["model"])})`);
  }
  const lim = section(learning, "limits", "learning.limits", ["run_time", "spend_usd"], problems);
  const limRun = duration(lim, "run_time", "learning.limits", problems) ?? "20m";
  const limSpend = spend(lim, "spend_usd", "learning.limits", problems) ?? 2;

  // preamble
  const preamble = section(data, "preamble", "preamble", ["custom", "file"], problems);
  const custom = bool(preamble, "custom", "preamble", problems) ?? false;
  let file: string | undefined;
  if (custom === true) {
    const f = preamble["file"];
    if (
      typeof f !== "string" ||
      f.trim() === "" ||
      f.startsWith("/") ||
      f.startsWith("\\") ||
      f.split(/[/\\]/).includes("..")
    ) {
      problems.push(
        `preamble.file: with preamble.custom true, must be a relative path inside the repository: no leading /, no .. part (got ${show(f)})`,
      );
    } else file = f;
  }

  if (problems.length > 0) return fail();
  const out: Settings = {
    version: 1,
    people,
    defaults: { agent: agentOut, person: personOut, issue: issueOut },
    checks: { max_wait: maxWait, max_rounds: maxRounds },
    egress: { allowed_hosts: hosts },
    learning: { enabled, issues_before_fix: before, model, limits: { run_time: limRun, spend_usd: limSpend } },
    preamble: { custom },
  };
  if (file !== undefined) out.preamble.file = file;
  return out;
}
