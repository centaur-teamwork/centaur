import { cp, mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ConfigDirError, createConfigWatcher, createRepoReader, loadConfigDir, loadGitHubConfig } from "../src/index.js";
import type { ConfigWatcher } from "../src/index.js";
import { fakeRepo, templateFiles } from "./fake-repo.js";

const TOKEN = "ghs_" + "t".repeat(30);
const readerOf = (r: ReturnType<typeof fakeRepo>) => createRepoReader({ token: TOKEN, repository: "o/r", fetch: r.fetch });
const problemsOf = async (p: Promise<unknown>): Promise<string[]> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigDirError);
    return [...(e as ConfigDirError).problems];
  }
  throw new Error("expected ConfigDirError");
};
const load = (r: ReturnType<typeof fakeRepo>) => loadGitHubConfig(readerOf(r), "o/r");
const without = (files: Record<string, string>, ...paths: string[]) => Object.fromEntries(Object.entries(files).filter(([k]) => !paths.includes(k)));

describe("loadGitHubConfig", () => {
  test("loads the templates from the default branch", async () => {
    const r = fakeRepo();
    const l = await load(r);
    expect(l.branch).toBe("main");
    expect(l.sha).toBe(r.head("main"));
    expect(l.config.settings.people["maintainer"]).toEqual(["alice"]);
    expect(l.config.preamble).toBeUndefined();
  });

  test("AC-4: a feature branch with another .centaur/ has no effect; every read is at the default head", async () => {
    const r = fakeRepo();
    r.commit("feature", { ".centaur/centaur.yaml": "version: 2\n" });
    const l = await load(r);
    expect(l.config.settings.people["maintainer"]).toEqual(["alice"]);
    for (const u of r.urls.filter((x) => x.includes("/contents/"))) expect(u.endsWith(`?ref=${r.head("main")}`)).toBe(true);
    expect(r.urls.some((u) => u.includes("feature"))).toBe(false);
  });

  test("AC-5: no .centaur/ gives one problem with the real branch name", async () => {
    const r = fakeRepo("trunk", { "README.md": "x" });
    expect(await problemsOf(load(r))).toEqual([".centaur/ not found on trunk"]);
  });

  test("AC-6: no roles/ names roles and the role files the workflow needs", async () => {
    const files = templateFiles();
    const r = fakeRepo("main", Object.fromEntries(Object.entries(files).filter(([k]) => !k.startsWith(".centaur/roles/"))));
    const p = await problemsOf(load(r));
    expect(p).toContain("roles: directory is missing");
    expect(p).toContain(`roles/developer.md: file is missing (step "build" uses this role)`);
  });

  test("a role that is a directory or a symlink-like entry is not a role file", async () => {
    const files = { ...templateFiles(), ".centaur/roles/sub.md/x": "y" };
    const l = await load(fakeRepo("main", files));
    expect(Object.keys(l.config.roles)).not.toContain("sub");
  });

  describe("AC-7: custom preamble", () => {
    const custom = (files: Record<string, string>) => ({
      ...files,
      ".centaur/centaur.yaml": files[".centaur/centaur.yaml"]! + "\npreamble:\n  custom: true\n  file: docs/preamble.md\n",
    });
    test("is read from the repository root and returned", async () => {
      const r = fakeRepo("main", { ...custom(templateFiles()), "docs/preamble.md": "OWN PREAMBLE" });
      expect((await load(r)).config.preamble).toBe("OWN PREAMBLE");
    });
    test("missing: the config is rejected naming the file", async () => {
      const p = await problemsOf(load(fakeRepo("main", custom(templateFiles()))));
      expect(p).toEqual(["docs/preamble.md: file is missing (preamble.file)"]);
    });
    test("custom false: the file is not requested", async () => {
      const r = fakeRepo("main", { ...templateFiles(), "docs/preamble.md": "X" });
      expect((await load(r)).config.preamble).toBeUndefined();
      expect(r.urls.some((u) => u.includes("preamble"))).toBe(false);
    });
    test("too large: names the file", async () => {
      const r = fakeRepo("main", { ...custom(templateFiles()), "docs/preamble.md": "x" });
      r.sizes.set("docs/preamble.md", 2_000_000);
      expect((await problemsOf(load(r)))[0]).toBe("docs/preamble.md: file is larger than 1 MB (2000000 bytes)");
    });
  });

  test("AC-8: a role file and centaur.yaml over 1 MB are refused, naming the file; no content is used", async () => {
    for (const [path, name] of [[".centaur/roles/developer.md", "roles/developer.md"], [".centaur/centaur.yaml", "centaur.yaml"], [".centaur/workflow.yaml", "workflow.yaml"]] as const) {
      const r = fakeRepo();
      r.sizes.set(path, 1_048_577);
      const p = await problemsOf(load(r));
      expect(p).toContain(`${name}: file is larger than 1 MB (1048577 bytes)`);
      expect(p.filter((x) => x.startsWith(`${name}:`))).toHaveLength(1);
    }
  });

  test("a failed GitHub call is not a config problem", async () => {
    const r = fakeRepo();
    r.failing.set("/contents/.centaur/centaur.yaml", 500);
    await expect(load(r)).rejects.not.toBeInstanceOf(ConfigDirError);
  });

  test("snapshot: a push during the load doesn't mix commits", async () => {
    const r = fakeRepo();
    const first = r.head("main");
    let moved = false;
    r.onRequest = (u) => {
      if (u.includes("/contents/.centaur/workflow.yaml") && !moved) {
        moved = true;
        r.commit("main", { ".centaur/centaur.yaml": "version: 2\n" });
      }
    };
    const l = await load(r);
    expect(moved).toBe(true);
    expect(l.sha).toBe(first);
    for (const u of r.urls.filter((x) => x.includes("/contents/"))) expect(u.endsWith(`?ref=${first}`)).toBe(true);
  });
});

describe("AC-3: local and GitHub give the same problems", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "centaur-same-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  test("for the same bad content", async () => {
    const files = {
      ...without(templateFiles(), ".centaur/roles/reviewer.md", ".centaur/roles/tech-lead.md"),
      ".centaur/workflow.yaml": "not: [valid",
      ".centaur/roles/architect.md": "no front matter",
    };
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), text);
    }
    const local = await problemsOf(loadConfigDir(join(dir, ".centaur")));
    const remote = await problemsOf(load(fakeRepo("main", files)));
    expect(local.length).toBeGreaterThan(1);
    expect(remote).toEqual(local);
    for (const p of remote) expect(p).toMatch(/^[a-z./-]+: /);
  });

  test("a local file over 1 MB is refused the same way", async () => {
    await cp(new URL("../../../templates/", import.meta.url).pathname, join(dir, ".centaur"), { recursive: true });
    await writeFile(join(dir, ".centaur", "roles", "developer.md"), "a".repeat(1_048_577));
    expect(await problemsOf(loadConfigDir(join(dir, ".centaur")))).toContain("roles/developer.md: file is larger than 1 MB (1048577 bytes)");
  });
});

describe("createConfigWatcher", () => {
  function setup() {
    const r = fakeRepo();
    const logs: Record<string, unknown>[] = [];
    const w: ConfigWatcher = createConfigWatcher({ reader: async () => readerOf(r), repository: "o/r", log: (x) => logs.push(x) });
    const reads = () => r.urls.filter((u) => u.includes("/contents/")).length;
    return { r, logs, w, reads };
  }
  const bad = { ".centaur/workflow.yaml": "not: [valid" };

  test("AC-9: reads again only when the head SHA changes, and logs one line with the SHA", async () => {
    const { r, logs, w, reads } = setup();
    await w.refresh();
    const n = reads();
    expect(n).toBeGreaterThan(0);
    await w.refresh();
    await w.refresh();
    expect(reads()).toBe(n);
    expect(logs).toEqual([{ event: "config_loaded", branch: "main", sha: r.head("main") }]);
    const sha2 = r.commit("main", templateFiles());
    await w.refresh();
    expect(reads()).toBe(2 * n);
    expect(logs).toHaveLength(2);
    expect(logs[1]).toEqual({ event: "config_loaded", branch: "main", sha: sha2 });
    expect(w.current()?.sha).toBe(sha2);
  });

  test("AC-10: a bad commit keeps the last good config and is logged once; the next commit is read", async () => {
    const { r, logs, w, reads } = setup();
    await w.refresh();
    const good = w.current();
    const badSha = r.commit("main", { ...templateFiles(), ...bad });
    await w.refresh();
    const n = reads();
    await w.refresh();
    await w.refresh();
    expect(reads()).toBe(n);
    expect(w.current()).toBe(good);
    const invalid = logs.filter((l) => l["event"] === "config_invalid");
    expect(invalid).toHaveLength(1);
    expect(invalid[0]).toMatchObject({ sha: badSha, branch: "main" });
    expect((invalid[0]!["problems"] as string[])[0]).toMatch(/^workflow\.yaml: /);
    const fixed = r.commit("main", templateFiles());
    await w.refresh();
    expect(w.current()?.sha).toBe(fixed);
  });

  test("AC-11: with no good config there is no current; a fixing commit gives one", async () => {
    const r = fakeRepo("main", { ...templateFiles(), ...bad });
    const logs: Record<string, unknown>[] = [];
    const w = createConfigWatcher({ reader: async () => readerOf(r), repository: "o/r", log: (x) => logs.push(x) });
    await w.refresh();
    await w.refresh();
    expect(w.current()).toBeUndefined();
    expect(logs.filter((l) => l["event"] === "config_invalid")).toHaveLength(1);
    r.commit("main", templateFiles());
    await w.refresh();
    expect(w.current()).toBeDefined();
  });

  test("AC-13: GitHub and network failures never throw, keep the last good config and retry the same SHA", async () => {
    for (const how of ["500", "403", "network"]) {
      const { r, logs, w } = setup();
      await w.refresh();
      const good = w.current();
      r.commit("main", templateFiles());
      const restore = r.fetch;
      if (how === "network") r.onRequest = (u) => { if (u.includes("/contents/")) throw new TypeError(`fetch failed ${TOKEN}`); };
      else r.failing.set("/contents/.centaur/centaur.yaml", Number(how));
      await expect(w.refresh()).resolves.toBeUndefined();
      expect(w.current()).toBe(good);
      const failed = logs.filter((l) => l["event"] === "config_read_failed");
      expect(failed).toHaveLength(1);
      // Retried on the next refresh (same SHA), and works once GitHub does.
      r.failing.clear();
      r.onRequest = undefined;
      await w.refresh();
      expect(w.current()?.sha).toBe(r.head("main"));
      expect(restore).toBe(r.fetch);
    }
  });

  test("AC-13: a failing head check at startup is logged and leaves no config", async () => {
    const { r, logs, w } = setup();
    r.failing.set("/repos/o/r", 500);
    await w.refresh();
    expect(w.current()).toBeUndefined();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ event: "config_read_failed" });
  });

  test("AC-13: a reader that can't be made is a failed read", async () => {
    const logs: Record<string, unknown>[] = [];
    const w = createConfigWatcher({ reader: async () => { throw new Error("no token"); }, repository: "o/r", log: (x) => logs.push(x) });
    await w.refresh();
    expect(logs).toEqual([{ event: "config_read_failed", error: "no token" }]);
  });
});
