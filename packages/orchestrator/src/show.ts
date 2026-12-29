/** Formats any parsed value for an error message; never throws (cycles, BigInt, etc.). */
export function show(value: unknown): string {
  try {
    const s = JSON.stringify(value);
    if (s !== undefined) return s;
  } catch {
    // fall through
  }
  return Array.isArray(value) ? "[a list]" : typeof value === "object" && value !== null ? "[a mapping]" : String(value);
}
