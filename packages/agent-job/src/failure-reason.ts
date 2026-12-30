// One short, redacted line saying why the job ended. Built only from known fields, never from Pi's output.
import { redact } from "./redact.js";
import type { ProxyOutcome } from "./proxy-relay.js";

export const MAX_REASON = 200;

/** One line of at most `max` characters; control characters and newlines become single spaces. */
export function capLine(s: string, max: number = MAX_REASON): string {
  // eslint-disable-next-line no-control-regex
  const flat = s.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export interface FailureInput {
  exitCode: number | null;
  signal: string | null;
  spawnFailed?: boolean;
  /** A stop signal the runner itself received. Pi traps it and exits with a code, so the code alone hides the cause. */
  receivedSignal?: string | undefined;
  outcome?: ProxyOutcome | undefined;
  secrets: string[];
}

function pick(i: FailureInput): string | undefined {
  const o = i.outcome;
  if (o?.kind === "refused") {
    const detail = `${o.status}${o.message !== undefined ? `: ${o.message}` : ""}`;
    if (o.status === 502 || o.status === 503 || o.status === 504) return `model unreachable through the AI proxy (${detail})`;
    if (o.status >= 500) return `AI proxy error (${detail})`;
    return `AI proxy refused the request (${detail})`;
  }
  if (o?.kind === "unreachable") return `AI proxy unreachable${o.code !== undefined ? ` (${o.code})` : ""}`;
  if (i.spawnFailed === true) return "cannot start pi";
  const stop = i.signal ?? i.receivedSignal ?? null;
  if (stop === "SIGTERM" || stop === "SIGINT") return `stopped by ${stop}: the run time ran out or the job was stopped`;
  if (i.signal !== null) return `pi was ended by signal ${i.signal}`;
  return `pi exited with code ${i.exitCode ?? "unknown"}`;
}

/** `undefined` for a clean exit. */
export function failureReason(i: FailureInput): string | undefined {
  if (i.exitCode === 0 && i.signal === null && i.spawnFailed !== true) return undefined;
  const line = pick(i);
  return line === undefined ? undefined : capLine(redact(capLine(line, 1000), i.secrets));
}
