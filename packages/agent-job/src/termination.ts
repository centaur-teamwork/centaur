// Writes the container's termination message, which Kubernetes shows in the pod status.
import { writeFileSync } from "node:fs";

export const TERMINATION_LOG = "/dev/termination-log";

/** Best effort: a failed write is swallowed and never changes the exit code. */
export function writeTerminationMessage(reason: string, path: string = process.env["CENTAUR_TERMINATION_LOG"] ?? TERMINATION_LOG): void {
  try {
    writeFileSync(path, reason);
  } catch {
    // The orchestrator falls back to the exit code alone.
  }
}
