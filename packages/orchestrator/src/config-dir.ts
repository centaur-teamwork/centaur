import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { MAX_CONFIG_FILE_BYTES, RepoFileTooLargeError } from "./github.js";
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
  /** The text of the team's own preamble (`preamble.custom`); absent: use Centaur's. */
  preamble?: string;
}

/** A file over the size limit; thrown by a ConfigFiles reader. */
export class ConfigFileTooLargeError extends Error {
  readonly path: string;
  readonly size: number;
  constructor(path: string, size: number) {
    super(`${path}: file is larger than 1 MB (${size} bytes)`);
    this.name = "ConfigFileTooLargeError";
    this.path = path;
    this.size = size;
  }
}

/** Where the checker reads from: a local folder or a commit on GitHub. A missing file or folder is `undefined`. */
export interface ConfigFiles {
  /** File names in the config folder itself ("") or in `roles`. */
  list(dir: "" | "roles"): Promise<string[] | undefined>;
  /** A file relative to the config folder, for example `centaur.yaml` or `roles/developer.md`. */
  read(path: string): Promise<string | undefined>;
  /** A file relative to the repository root (for `preamble.file`). */
  readRepoFile(path: string): Promise<string | undefined>;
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
    const size = (await stat(path)).size;
    if (size > MAX_CONFIG_FILE_BYTES) throw new ConfigFileTooLargeError(path, size);
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw e;
  }
}

/** A config folder on disk; `preamble.file` is relative to the folder's parent (the repository root). */
export function localFiles(dir: string): ConfigFiles {
  return {
    async list(sub) {
      try {
        return (await readdir(sub === "" ? dir : join(dir, sub), { withFileTypes: true })).filter((e) => !e.isDirectory()).map((e) => e.name);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
        throw e;
      }
    },
    read: (path) => readText(join(dir, path)),
    readRepoFile: (path) => readText(join(dir, "..", path)),
  };
}

/** Reads a directory laid out like `.centaur/`. Throws one ConfigDirError listing every problem, each naming its file. */
export function loadConfigDir(dir: string): Promise<ConfigDir> {
  return checkConfig(localFiles(dir), dir);
}

/**
 * Checks a config laid out like `.centaur/`: `centaur.yaml`, `workflow.yaml` and `roles/*.md`.
 * Throws one ConfigDirError listing every problem, each naming the file it is in.
 */
export async function checkConfig(files: ConfigFiles, label: string): Promise<ConfigDir> {
  const problems: string[] = [];
  const add = (file: string, list: readonly string[]): void => {
    for (const p of list) problems.push(`${file}: ${p}`);
  };
  // A too-large file is a problem naming the file; `undefined` means "missing".
  const read = async (file: string, repoRoot = false): Promise<{ text?: string; failed: boolean }> => {
    try {
      const text = await (repoRoot ? files.readRepoFile(file) : files.read(file));
      return text === undefined ? { failed: false } : { text, failed: false };
    } catch (e) {
      if (!(e instanceof ConfigFileTooLargeError || e instanceof RepoFileTooLargeError)) throw e;
      problems.push(`${file}: file is larger than 1 MB (${e.size} bytes)`);
      return { failed: true };
    }
  };

  let settings: Settings | undefined;
  const settingsFile = await read("centaur.yaml");
  if (settingsFile.text === undefined) {
    if (!settingsFile.failed) add("centaur.yaml", ["file is missing"]);
  } else {
    try {
      settings = parseSettings(settingsFile.text);
    } catch (e) {
      add("centaur.yaml", listOf(e));
    }
  }

  let workflow: Workflow | undefined;
  const workflowFile = await read("workflow.yaml");
  if (workflowFile.text === undefined) {
    if (!workflowFile.failed) add("workflow.yaml", ["file is missing"]);
  } else {
    try {
      workflow = parseWorkflow(workflowFile.text);
    } catch (e) {
      add("workflow.yaml", listOf(e));
    }
  }

  let preamble: string | undefined;
  if (settings?.preamble.custom === true && settings.preamble.file !== undefined) {
    const f = await read(settings.preamble.file, true);
    if (f.text === undefined) {
      if (!f.failed) add(settings.preamble.file, ["file is missing (preamble.file)"]);
    } else preamble = f.text;
  }

  const roles: Record<string, Role> = {};
  const failed = new Set<string>();
  const listed = await files.list("roles");
  if (listed === undefined) add("roles", ["directory is missing"]);
  for (const file of (listed ?? []).filter((f) => f.endsWith(".md")).sort()) {
    const name = file.slice(0, -3);
    const r = await read(`roles/${file}`);
    if (r.text === undefined) {
      failed.add(name);
      if (!r.failed) add(`roles/${file}`, ["file is missing"]);
      continue;
    }
    try {
      roles[name] = parseRole(name, r.text);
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

  if (problems.length > 0 || settings === undefined || workflow === undefined) throw new ConfigDirError(label, problems);
  return { workflow, roles, settings, ...(preamble !== undefined ? { preamble } : {}) };
}
