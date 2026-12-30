import { checkConfig, ConfigDirError } from "./config-dir.js";
import type { ConfigDir, ConfigFiles } from "./config-dir.js";
import type { RepoReader } from "./github.js";

export interface LoadedConfig {
  config: ConfigDir;
  branch: string;
  sha: string;
}

/** The files of `.centaur/` as they are at one commit; every read carries the same SHA. */
function githubFiles(reader: RepoReader, sha: string): ConfigFiles {
  return {
    async list(sub) {
      const entries = await reader.listDirectory(sub === "" ? ".centaur" : `.centaur/${sub}`, sha);
      return entries?.filter((e) => e.type === "file").map((e) => e.name);
    },
    read: (path) => reader.readFile(`.centaur/${path}`, sha),
    readRepoFile: (path) => reader.readFile(path, sha),
  };
}

/**
 * Reads and checks `.centaur/` on the default branch, all at one commit.
 * Throws ConfigDirError for content problems; a GitHub or network failure is thrown as it is.
 */
export async function loadGitHubConfig(
  reader: RepoReader,
  repository: string,
  head?: { branch: string; sha: string },
): Promise<LoadedConfig> {
  const { branch, sha } = head ?? (await reader.getDefaultBranchHead());
  const label = `${repository} .centaur at ${branch} (${sha.slice(0, 7)})`;
  if ((await reader.listDirectory(".centaur", sha)) === undefined) {
    throw new ConfigDirError(label, [`.centaur/ not found on ${branch}`]);
  }
  return { config: await checkConfig(githubFiles(reader, sha), label), branch, sha };
}

export interface ConfigWatcher {
  /** Reads the config again when the default branch has a new head. Never throws. */
  refresh(): Promise<void>;
  /** The last good config, if any. */
  current(): LoadedConfig | undefined;
}

export interface ConfigWatcherOptions {
  reader: () => Promise<RepoReader>;
  repository: string;
  log(record: Record<string, unknown>): void;
}

export function createConfigWatcher(options: ConfigWatcherOptions): ConfigWatcher {
  let current: LoadedConfig | undefined;
  let lastSeen: string | undefined;
  const log = (record: Record<string, unknown>): void => {
    try {
      options.log(record);
    } catch {
      // logging must not break the watcher
    }
  };
  return {
    current: () => current,
    async refresh() {
      let head: { branch: string; sha: string } | undefined;
      try {
        const reader = await options.reader();
        head = await reader.getDefaultBranchHead();
        if (head.sha === lastSeen) return;
        current = await loadGitHubConfig(reader, options.repository, head);
        lastSeen = head.sha;
        log({ event: "config_loaded", branch: head.branch, sha: head.sha });
      } catch (e) {
        if (e instanceof ConfigDirError && head !== undefined) {
          lastSeen = head.sha;
          log({ event: "config_invalid", branch: head.branch, sha: head.sha, problems: e.problems });
        } else {
          // Not a content problem: keep the last good config and try the same commit again next time.
          log({ event: "config_read_failed", error: e instanceof Error ? e.message : String(e) });
        }
      }
    },
  };
}
