import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseRole, RoleFileError } from "./role.js";
import type { Role } from "./role.js";
import { parseSettings, SettingsFileError } from "./settings.js";
import type { Settings } from "./settings.js";
import { checkWorkflow, parseWorkflow, WorkflowFileError } from "./workflow.js";
import type { Workflow } from "./workflow.js";

export interface ConfigDir {
  workflow: Workflow;
  /** Roles by name, as the workflow's steps refer to them. */
  roles: Record<string, Role>;
  settings: Settings;
}

/** Thrown when a config directory has problems. `problems` lists every one, each naming its file. */
export class ConfigDirError extends Error {
  readonly problems: readonly string[];

  constructor(dir: string, problems: readonly string[]) {
    super(`Invalid configuration in ${dir}:\n${problems.map((p) => `- ${p}`).join("\n")}`);
    this.name = "ConfigDirError";
    this.problems = [...problems];
  }
}

function listOf(e: unknown): string[] {
  if (e instanceof RoleFileError || e instanceof SettingsFileError || e instanceof WorkflowFileError) {
    return [...e.problems];
  }
  return [(e as Error).message.split("\n")[0]!];
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/**
 * Reads a directory laid out like `.centaur/`: `centaur.yaml`, `workflow.yaml` and `roles/*.md`.
 * Throws one ConfigDirError listing every problem, each naming the file it is in.
 */
export async function loadConfigDir(dir: string): Promise<ConfigDir> {
  const problems: string[] = [];
  const add = (file: string, list: readonly string[]): void => {
    for (const p of list) problems.push(`${file}: ${p}`);
  };

  let settings: Settings | undefined;
  const settingsText = await readText(join(dir, "centaur.yaml"));
  if (settingsText === undefined) add("centaur.yaml", ["file is missing"]);
  else {
    try {
      settings = parseSettings(settingsText);
    } catch (e) {
      add("centaur.yaml", listOf(e));
    }
  }

  let workflow: Workflow | undefined;
  const workflowText = await readText(join(dir, "workflow.yaml"));
  if (workflowText === undefined) add("workflow.yaml", ["file is missing"]);
  else {
    try {
      workflow = parseWorkflow(workflowText);
    } catch (e) {
      add("workflow.yaml", listOf(e));
    }
  }

  const roles: Record<string, Role> = {};
  const failed = new Set<string>();
  let files: string[] = [];
  try {
    files = (await readdir(join(dir, "roles"))).filter((f) => f.endsWith(".md")).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" && (e as NodeJS.ErrnoException).code !== "ENOTDIR") throw e;
    add("roles", ["directory is missing"]);
  }
  for (const file of files) {
    const name = file.slice(0, -3);
    try {
      roles[name] = parseRole(name, await readFile(join(dir, "roles", file), "utf8"));
    } catch (e) {
      failed.add(name);
      add(`roles/${file}`, listOf(e));
    }
  }

  if (workflow !== undefined) {
    // Say which role files are absent, naming the file, instead of the generic message.
    for (const [step, s] of Object.entries(workflow.steps)) {
      if (!Object.hasOwn(roles, s.role) && !failed.has(s.role)) {
        add(`roles/${s.role}.md`, [`file is missing (step "${step}" uses this role)`]);
      }
    }
    try {
      checkWorkflow(workflow, roles);
    } catch (e) {
      const own = listOf(e).filter((p) => !/^steps\.[^.]+\.role: no role named /.test(p));
      add("workflow.yaml", own);
    }
  }

  if (problems.length > 0 || settings === undefined || workflow === undefined) throw new ConfigDirError(dir, problems);
  return { workflow, roles, settings };
}
