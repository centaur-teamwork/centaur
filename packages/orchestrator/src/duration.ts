import { show } from "./show.js";

const DURATION = /^[0-9]+[mhd]$/;

/** Returns the duration as written if valid (a whole number then m, h or d); otherwise records a problem. */
export function checkDuration(value: unknown, field: string, problems: string[]): string | undefined {
  if (typeof value === "string" && DURATION.test(value)) return value;
  problems.push(`${field}: must be a whole number followed by m, h or d, like 45m (got ${show(value)})`);
  return undefined;
}

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** The length in milliseconds of a duration `checkDuration` accepted, like `6h`. */
export function durationMs(value: string): number {
  const m = /^([0-9]+)([mhd])$/.exec(value);
  if (!m) throw new Error(`Not a duration: ${show(value)}.`);
  return Number(m[1]) * UNIT_MS[m[2] as keyof typeof UNIT_MS];
}

export const MIN_INTERVAL_MS = 15_000;

/** The length in milliseconds of `--interval`: a whole number then s, m, h or d, at least 15 s. */
export function parseInterval(text: string): number {
  const m = /^([0-9]+)([smhd])$/.exec(text);
  if (!m) throw new Error(`--interval must be a whole number followed by s, m, h or d, like 1m (got ${show(text)}).`);
  const ms = Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
  if (!Number.isSafeInteger(ms) || ms < MIN_INTERVAL_MS) throw new Error("--interval must be at least 15s.");
  return ms;
}
