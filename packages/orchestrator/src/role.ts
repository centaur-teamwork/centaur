import { parse } from "yaml";

export type Access = "comment" | "review" | "code";

/** Settings shared by both kinds of role. */
interface RoleBase {
  name: string;
  /** Text of the first `# ` heading of the instructions. */
  title: string;
  /** The role's instructions: the body after the front matter, without leading blank lines. */
  instructions: string;
}

export interface AgentRole extends RoleBase {
  kind: "ai";
  icon: "🤖";
  model: { default: string; allowed: string[]; thinking: string };
  /** Each limit may be left out. Durations stay as written, like `45m`. */
  limits: { run_time?: string; spend_usd?: number; questions?: number };
  access: Access;
}

export interface PersonRole extends RoleBase {
  kind: "human";
  icon: "👤";
  /** Durations stay as written, like `3d`. */
  deadline?: string;
  reminder?: string;
}

export type Role = AgentRole | PersonRole;

/** Thrown when a role file has problems. `problems` lists every one, each naming the field. */
export class RoleFileError extends Error {
  readonly problems: readonly string[];

  constructor(name: string, problems: readonly string[]) {
    super(`Invalid role file "${name}":\n${problems.map((p) => `- ${p}`).join("\n")}`);
    this.name = "RoleFileError";
    this.problems = [...problems];
  }
}

const COMMON = ["name", "kind"];
const AGENT_ONLY = ["model", "limits", "access"];
const PERSON_ONLY = ["deadline", "reminder"];
const MODEL_FIELDS = ["default", "allowed", "thinking"];
const LIMIT_FIELDS = ["run_time", "spend_usd", "questions"];
const ACCESS = ["comment", "review", "code"];
const DURATION = /^[0-9]+[mhd]$/;

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function splitFrontMatter(text: string): { front: string; body: string } | undefined {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0] !== "---") return undefined;
  const end = lines.indexOf("---", 1);
  if (end === -1) return undefined;
  return { front: lines.slice(1, end).join("\n"), body: lines.slice(end + 1).join("\n") };
}

function findTitle(body: string): string | undefined {
  let fence: string | undefined;
  for (const line of body.split("\n")) {
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (f) {
      const run = f[1]!;
      if (fence === undefined) {
        // A backtick fence's info string can't contain backticks.
        if (run[0] !== "`" || !f[2]!.includes("`")) fence = run;
      } else if (run[0] === fence[0] && run.length >= fence.length && f[2]!.trim() === "") {
        fence = undefined;
      }
      continue;
    }
    if (fence === undefined && line.startsWith("# ")) {
      const title = line.slice(2).trim();
      if (title !== "") return title;
    }
  }
  return undefined;
}

function checkDuration(value: unknown, field: string, problems: string[]): string | undefined {
  if (typeof value === "string" && DURATION.test(value)) return value;
  problems.push(`${field}: must be a whole number followed by m, h or d, like 45m (got ${JSON.stringify(value)})`);
  return undefined;
}

function checkString(value: unknown, field: string, problems: string[]): string | undefined {
  if (typeof value === "string" && value.trim() !== "") return value;
  problems.push(`${field}: must be a non-empty text`);
  return undefined;
}

function unknownFields(obj: Obj, allowed: readonly string[], prefix: string, problems: string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) problems.push(`${prefix}${key}: not a field of the role file format`);
  }
}

/**
 * Reads a role file. `name` is the file name without `.md`; `text` is the file's text.
 * Throws one RoleFileError listing every problem found, and returns no role.
 */
export function parseRole(name: string, text: string): Role {
  const problems: string[] = [];
  const fail = (): never => {
    throw new RoleFileError(name, problems);
  };

  const parts = splitFrontMatter(text);
  if (!parts) {
    problems.push("front matter: the file must start with a line `---` and have a closing line `---`");
    return fail();
  }

  const instructions = parts.body.replace(/^(?:[ \t]*\n)+/, "");
  const title = findTitle(instructions);
  const noTitle = "body: no `# ` heading to use as the role's title";

  let data: unknown;
  try {
    data = parse(parts.front);
  } catch (e) {
    problems.push(`front matter: not valid YAML (${(e as Error).message.split("\n")[0]})`);
    if (title === undefined) problems.push(noTitle);
    return fail();
  }
  if (!isObj(data)) {
    problems.push("front matter: must be a YAML mapping of fields");
    if (title === undefined) problems.push(noTitle);
    return fail();
  }

  if (title === undefined) problems.push(noTitle);

  if (data["name"] !== name) {
    problems.push(`name: must be ${JSON.stringify(name)}, the file name without .md (got ${JSON.stringify(data["name"])})`);
  }

  const kind = data["kind"];
  if (kind !== "ai" && kind !== "human") {
    problems.push(`kind: must be "ai" or "human" (got ${JSON.stringify(kind)})`);
    unknownFields(data, [...COMMON, ...AGENT_ONLY, ...PERSON_ONLY], "", problems);
    return fail();
  }

  const own = kind === "ai" ? AGENT_ONLY : PERSON_ONLY;
  const other = kind === "ai" ? PERSON_ONLY : AGENT_ONLY;
  for (const key of Object.keys(data)) {
    if (COMMON.includes(key) || own.includes(key)) continue;
    problems.push(
      other.includes(key)
        ? `${key}: doesn't belong to a role of kind "${kind}"`
        : `${key}: not a field of the role file format`,
    );
  }

  if (kind === "human") {
    const deadline = "deadline" in data ? checkDuration(data["deadline"], "deadline", problems) : undefined;
    const reminder = "reminder" in data ? checkDuration(data["reminder"], "reminder", problems) : undefined;
    if (problems.length > 0) return fail();
    const role: PersonRole = { name, kind, icon: "👤", title: title!, instructions };
    if (deadline !== undefined) role.deadline = deadline;
    if (reminder !== undefined) role.reminder = reminder;
    return role;
  }

  // Agent
  let model: AgentRole["model"] | undefined;
  if (!("model" in data)) {
    problems.push("model: required for an agent (model.default, model.allowed, model.thinking)");
  } else if (!isObj(data["model"])) {
    problems.push("model: must be a mapping with default, allowed and thinking");
  } else {
    const m = data["model"];
    unknownFields(m, MODEL_FIELDS, "model.", problems);
    let def: string | undefined;
    let allowed: string[] | undefined;
    let thinking: string | undefined;
    if (!("default" in m)) problems.push("model.default: required for an agent");
    else def = checkString(m["default"], "model.default", problems);
    if (!("allowed" in m)) problems.push("model.allowed: required for an agent");
    else if (
      !Array.isArray(m["allowed"]) ||
      m["allowed"].length === 0 ||
      !m["allowed"].every((x) => typeof x === "string" && x.trim() !== "")
    ) {
      problems.push("model.allowed: must be a non-empty list of model names");
    } else allowed = m["allowed"] as string[];
    if (!("thinking" in m)) problems.push("model.thinking: required for an agent");
    else thinking = checkString(m["thinking"], "model.thinking", problems);
    if (def !== undefined && allowed !== undefined && !allowed.includes(def)) {
      problems.push(`model.allowed: must include model.default (${JSON.stringify(def)})`);
    }
    if (def !== undefined && allowed !== undefined && thinking !== undefined) {
      model = { default: def, allowed, thinking };
    }
  }

  const limits: AgentRole["limits"] = {};
  if ("limits" in data) {
    const l = data["limits"];
    if (!isObj(l)) problems.push("limits: must be a mapping of run_time, spend_usd and questions");
    else {
      unknownFields(l, LIMIT_FIELDS, "limits.", problems);
      if ("run_time" in l) {
        const v = checkDuration(l["run_time"], "limits.run_time", problems);
        if (v !== undefined) limits.run_time = v;
      }
      if ("spend_usd" in l) {
        const v = l["spend_usd"];
        if (typeof v === "number" && Number.isFinite(v) && v > 0) limits.spend_usd = v;
        else problems.push(`limits.spend_usd: must be a number above 0 (got ${JSON.stringify(v)})`);
      }
      if ("questions" in l) {
        const v = l["questions"];
        if (typeof v === "number" && Number.isInteger(v) && v >= 0) limits.questions = v;
        else problems.push(`limits.questions: must be a whole number of 0 or more (got ${JSON.stringify(v)})`);
      }
    }
  }

  let access: Access | undefined;
  if (!("access" in data)) problems.push("access: required for an agent");
  else if (typeof data["access"] === "string" && ACCESS.includes(data["access"])) access = data["access"] as Access;
  else problems.push(`access: must be "comment", "review" or "code" (got ${JSON.stringify(data["access"])})`);

  if (problems.length > 0 || model === undefined || access === undefined) return fail();
  return { name, kind, icon: "🤖", title: title!, instructions, model, limits, access };
}
