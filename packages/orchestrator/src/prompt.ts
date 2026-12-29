/** Thrown when a prompt's placeholders and the given values don't match. */
export class PlaceholderError extends Error {
  readonly missing: readonly string[];
  readonly unknown: readonly string[];
  readonly malformed: readonly string[];

  constructor(missing: readonly string[], unknown: readonly string[], malformed: readonly string[]) {
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`missing values for: ${missing.join(", ")}`);
    if (unknown.length > 0) parts.push(`values given for names not in the text: ${unknown.map((u) => JSON.stringify(u)).join(", ")}`);
    if (malformed.length > 0) parts.push(`malformed placeholders: ${malformed.map((m) => JSON.stringify(m)).join(", ")}`);
    super(`Cannot fill prompt: ${parts.join("; ")}`);
    this.name = "PlaceholderError";
    this.missing = missing;
    this.unknown = unknown;
    this.malformed = malformed;
  }
}

const VALID_NAME = /^[a-z][a-z0-9_]*$/;

/**
 * Replaces every `{{name}}` in `text` with `values[name]`. Values are inserted as they are
 * (never filled again). Throws one PlaceholderError listing all problems, and returns no text.
 */
export function fillPlaceholders(text: string, values: Readonly<Record<string, string>>): string {
  const used = new Set<string>();
  const missing = new Set<string>();
  const malformed: string[] = [];

  const result = text.replace(/\{\{([\s\S]*?)\}\}/g, (match, name: string) => {
    if (!VALID_NAME.test(name)) {
      malformed.push(match);
      return match;
    }
    used.add(name);
    if (!Object.hasOwn(values, name)) {
      missing.add(name);
      return match;
    }
    return values[name] as string;
  });

  const unknown = Object.getOwnPropertyNames(values).filter((k) => !used.has(k));
  if (missing.size > 0 || unknown.length > 0 || malformed.length > 0) {
    throw new PlaceholderError([...missing], unknown, malformed);
  }
  return result;
}
