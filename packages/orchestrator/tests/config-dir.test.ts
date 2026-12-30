import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ConfigDirError, loadConfigDir } from "../src/index.js";

const TEMPLATES = new URL("../../../templates/", import.meta.url).pathname;
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "centaur-config-"));
  await cp(TEMPLATES, dir, { recursive: true });
  const f = join(dir, "centaur.yaml");
  await writeFile(f, (await readFile(f, "utf8")).replaceAll("<github-username>", "alice"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const problemsOf = async (): Promise<string[]> => {
  try {
    await loadConfigDir(dir);
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigDirError);
    return [...(e as ConfigDirError).problems];
  }
  throw new Error("expected loadConfigDir to throw");
};

describe("loadConfigDir", () => {
  test("loads templates/ with usernames filled in", async () => {
    const c = await loadConfigDir(dir);
    expect(c.settings.people["maintainer"]).toEqual(["alice"]);
    expect(Object.keys(c.roles).sort()).toContain("developer");
    expect(c.workflow.steps["build"]!.role).toBe("developer");
  });

  test("a missing role file is named", async () => {
    await rm(join(dir, "roles", "developer.md"));
    const p = await problemsOf();
    expect(p.some((x) => x.startsWith("roles/developer.md:"))).toBe(true);
    expect(p.filter((x) => x.includes("no role named"))).toEqual([]);
  });

  test("a broken role file is named, and every problem is listed", async () => {
    await writeFile(join(dir, "roles", "reviewer.md"), "no front matter");
    await writeFile(join(dir, "centaur.yaml"), "version: 2\n");
    const p = await problemsOf();
    expect(p.some((x) => x.startsWith("roles/reviewer.md:"))).toBe(true);
    expect(p.some((x) => x.startsWith("centaur.yaml:"))).toBe(true);
  });

  test("workflow problems name workflow.yaml", async () => {
    await writeFile(join(dir, "workflow.yaml"), "not: [valid");
    expect((await problemsOf()).some((x) => x.startsWith("workflow.yaml:"))).toBe(true);
  });

  test("a missing centaur.yaml is named", async () => {
    await rm(join(dir, "centaur.yaml"));
    expect(await problemsOf()).toContain("centaur.yaml: file is missing");
  });

  test("a custom preamble is read relative to the folder's parent; missing, it is a named problem", async () => {
    const f = join(dir, "centaur.yaml");
    await writeFile(f, (await readFile(f, "utf8")) + "\npreamble:\n  custom: true\n  file: own-preamble.md\n");
    expect(await problemsOf()).toEqual(["own-preamble.md: file is missing (preamble.file)"]);
    await writeFile(join(dir, "..", "own-preamble.md"), "MINE");
    try {
      expect((await loadConfigDir(dir)).preamble).toBe("MINE");
    } finally {
      await rm(join(dir, "..", "own-preamble.md"), { force: true });
    }
  });

  test("a file over 1 MB is refused, naming the file", async () => {
    await writeFile(join(dir, "roles", "developer.md"), "a".repeat(1_048_577));
    expect(await problemsOf()).toContain("roles/developer.md: file is larger than 1 MB (1048577 bytes)");
  });
});
