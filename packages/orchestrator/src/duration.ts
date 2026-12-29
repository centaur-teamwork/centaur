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
