// Removes secrets from a line of text before it leaves the job.
const SHAPES: RegExp[] = [
  /github_pat_[A-Za-z0-9_]+/g,
  /gh[pousr]_[A-Za-z0-9]+/g,
  /cj1\.[A-Za-z0-9_.-]+/g,
  /sk-[A-Za-z0-9_-]+/g,
  /Bearer\s+\S+/gi,
  /[A-Za-z0-9_-]{32,}/g,
];

/** Replaces each literal secret and each token-shaped string with `[redacted]`. */
export function redact(text: string, secrets: string[] = []): string {
  let out = text;
  for (const s of secrets) if (s.length >= 4) out = out.split(s).join("[redacted]");
  for (const re of SHAPES) out = out.replace(re, "[redacted]");
  return out;
}
