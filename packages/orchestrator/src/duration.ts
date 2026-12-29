import { show } from "./show.js";

const DURATION = /^[0-9]+[mhd]$/;

/** Returns the duration as written if valid (a whole number then m, h or d); otherwise records a problem. */
export function checkDuration(value: unknown, field: string, problems: string[]): string | undefined {
  if (typeof value === "string" && DURATION.test(value)) return value;
  problems.push(`${field}: must be a whole number followed by m, h or d, like 45m (got ${show(value)})`);
  return undefined;
}
