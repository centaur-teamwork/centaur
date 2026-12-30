import { describe, expect, test } from "vitest";
import { createRepoReader, GitHubError, RepoFileTooLargeError } from "../src/index.js";
import { fakeRepo } from "./fake-repo.js";

const TOKEN = "ghs_" + "t".repeat(30);
const make = (r = fakeRepo("main", { ".centaur/a.yaml": "x: 1\n", ".centaur/roles/b.md": "hi", "f/ü.txt": "é" })) => ({
  r,
  reader: createRepoReader({ token: TOKEN, repository: "o/r", fetch: r.fetch }),
});

describe("createRepoReader", () => {
  test("gives the default branch and its head SHA", async () => {
    const { r, reader } = make();
    expect(await reader.getDefaultBranchHead()).toEqual({ branch: "main", sha: r.head("main") });
  });

  test("lists a directory, and reads files at the SHA only", async () => {
    const { r, reader } = make();
    const sha = r.head("main");
    expect(await reader.listDirectory(".centaur", sha)).toEqual([
      { name: "a.yaml", size: 5, type: "file" },
      { name: "roles", size: 0, type: "dir" },
    ]);
    expect(await reader.readFile(".centaur/a.yaml", sha)).toBe("x: 1\n");
    expect(await reader.readFile("f/ü.txt", sha)).toBe("é");
    for (const u of r.urls.filter((x) => x.includes("/contents/"))) expect(u.endsWith(`?ref=${sha}`)).toBe(true);
  });

  test("missing paths, a directory read as a file and a file listed as a directory give undefined", async () => {
    const { r, reader } = make();
    const sha = r.head("main");
    expect(await reader.readFile("nope", sha)).toBeUndefined();
    expect(await reader.listDirectory("nope", sha)).toBeUndefined();
    expect(await reader.readFile(".centaur", sha)).toBeUndefined();
    expect(await reader.listDirectory(".centaur/a.yaml", sha)).toBeUndefined();
  });

  test("AC-8: a file over 1 MiB is refused from its size, an exact 1 MiB file is read", async () => {
    const { r, reader } = make();
    const sha = r.head("main");
    r.sizes.set(".centaur/a.yaml", 1_048_577);
    await expect(reader.readFile(".centaur/a.yaml", sha)).rejects.toBeInstanceOf(RepoFileTooLargeError);
    await expect(reader.readFile(".centaur/a.yaml", sha)).rejects.toThrow(".centaur/a.yaml: file is larger than 1 MB (1048577 bytes)");
    const big = make(fakeRepo("main", { "x": "a".repeat(1_048_576), "y": "a".repeat(1_048_577) }));
    expect((await big.reader.readFile("x", big.r.head("main")))?.length).toBe(1_048_576);
    await expect(big.reader.readFile("y", big.r.head("main"))).rejects.toBeInstanceOf(RepoFileTooLargeError);
  });

  test("AC-4: a branch name or a bad path is never sent as ref", async () => {
    const { r, reader } = make();
    await expect(reader.readFile("a", "main")).rejects.toThrow("sha must be");
    await expect(reader.listDirectory(".centaur", "feature")).rejects.toThrow("sha must be");
    await expect(reader.readFile("../x", r.head("main"))).rejects.toThrow("invalid path");
    expect(r.urls).toEqual([]);
  });

  test("AC-13/14: other statuses are errors that don't contain the token", async () => {
    const { r, reader } = make();
    for (const status of [403, 429, 500]) {
      r.failing.set("/contents/", status);
      const e = await reader.readFile("a", r.head("main")).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(GitHubError);
      expect((e as GitHubError).status).toBe(status);
      expect((e as Error).message).not.toContain(TOKEN);
    }
  });

  test("a default branch with a slash is encoded per segment", async () => {
    const r = fakeRepo("release/1", { a: "b" });
    const reader = createRepoReader({ token: TOKEN, repository: "o/r", fetch: r.fetch });
    expect((await reader.getDefaultBranchHead()).branch).toBe("release/1");
  });
});
