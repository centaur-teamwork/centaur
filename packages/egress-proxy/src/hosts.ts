// Allowlist parsing and host matching.

/** Hosts every job may reach. */
export const BUILT_IN_HOSTS = [
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "*.githubusercontent.com",
];

/** Lower-case a host and drop one trailing dot. */
export function normalizeHost(host: string): string {
  const lower = host.toLowerCase();
  return lower.endsWith(".") ? lower.slice(0, -1) : lower;
}

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * True for a syntactically valid DNS name. IP literals are not valid: the last label
 * of a name must not be all digits, which also rules out odd forms such as `1.2.3` or `0x7f.1`.
 */
export function isValidHostname(host: string): boolean {
  const name = normalizeHost(host);
  if (name.length === 0 || name.length > 253) return false;
  const labels = name.split(".");
  if (!labels.every((l) => LABEL.test(l))) return false;
  const last = labels[labels.length - 1] ?? "";
  if (/^[0-9]+$/.test(last) || /^0x[0-9a-f]*$/.test(last)) return false;
  return true;
}

export interface Allowlist {
  /** Exact hosts, normalized. */
  exact: Set<string>;
  /** Suffixes from `*.x` entries, normalized without the `*.`. */
  suffixes: string[];
}

export interface ParsedAllowlist {
  entries: string[];
  warnings: string[];
}

/** Parse the file text: `#` comments, blank lines ignored, bad lines skipped with a warning. */
export function parseAllowlistFile(text: string): ParsedAllowlist {
  const entries: string[] = [];
  const warnings: string[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/#.*$/, "").trim();
    if (line === "") return;
    const body = line.startsWith("*.") ? line.slice(2) : line;
    if (/\s/.test(line) || !isValidHostname(body)) {
      warnings.push(`allowlist line ${i + 1}: invalid entry ${JSON.stringify(line)}, skipped`);
      return;
    }
    entries.push(normalizeHost(line));
  });
  return { entries, warnings };
}

export function buildAllowlist(entries: readonly string[]): Allowlist {
  const exact = new Set<string>();
  const suffixes: string[] = [];
  for (const e of entries) {
    const n = normalizeHost(e);
    if (n.startsWith("*.")) suffixes.push(n.slice(2));
    else exact.add(n);
  }
  return { exact, suffixes };
}

export function isHostAllowed(list: Allowlist, host: string): boolean {
  const n = normalizeHost(host);
  if (list.exact.has(n)) return true;
  return list.suffixes.some((s) => n === s || n.endsWith("." + s));
}
