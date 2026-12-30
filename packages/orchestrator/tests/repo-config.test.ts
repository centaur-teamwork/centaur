import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ConfigDirError, loadConfigDir } from "../src/index.js";

const REPO_CONFIG = new URL("../../../.centaur/", import.meta.url).pathname;
const TEMPLATES = new URL("../../../templates/", import.meta.url).pathname;
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "centaur-repo-config-"));
  await cp(REPO_CONFIG, dir, { recursive: true });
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

describe("this repository's .centaur/", () => {
  test("loads, with the people filled in", async () => {
    const c = await loadConfigDir(REPO_CONFIG);
    for (const r of ["product-owner", "tech-lead", "maintainer"]) {
      expect(c.settings.people[r]).toEqual(["hitenpatel01"]);
    }
    expect(await readFile(join(REPO_CONFIG, "centaur.yaml"), "utf8")).not.toContain("<github-username>");
    for (const r of ["architect", "developer", "maintainer", "product-analyst", "product-owner", "reviewer", "tech-lead"]) {
      expect(Object.keys(c.roles)).toContain(r);
    }
  });

  test("architect and reviewer default to Sonnet, with the template's allowed lists", async () => {
    const c = await loadConfigDir(REPO_CONFIG);
    const tpl = join(dir, "tpl");
    await cp(TEMPLATES, tpl, { recursive: true });
    const f = join(tpl, "centaur.yaml");
    await writeFile(f, (await readFile(f, "utf8")).replaceAll("<github-username>", "alice"));
    const t = await loadConfigDir(tpl);
    for (const r of ["architect", "reviewer"]) {
      const mine = c.roles[r]!;
      const theirs = t.roles[r]!;
      if (mine.kind !== "ai" || theirs.kind !== "ai") throw new Error(`${r} is not an agent`);
      expect(mine.model.default).toBe("claude-sonnet-5-5");
      expect(mine.model.allowed).toEqual(theirs.model.allowed);
    }
  });

  test("a missing role file is reported", async () => {
    await rm(join(dir, "roles", "developer.md"));
    expect((await problemsOf()).some((x) => x.startsWith("roles/developer.md:"))).toBe(true);
  });

  test("a broken role file is reported", async () => {
    await writeFile(join(dir, "roles", "reviewer.md"), "no front matter");
    expect((await problemsOf()).some((x) => x.startsWith("roles/reviewer.md:"))).toBe(true);
  });

  test("a left-behind placeholder is reported", async () => {
    const f = join(dir, "centaur.yaml");
    await writeFile(f, (await readFile(f, "utf8")).replace("hitenpatel01", "<github-username>"));
    expect((await problemsOf()).some((x) => x.startsWith("centaur.yaml:"))).toBe(true);
  });
});
