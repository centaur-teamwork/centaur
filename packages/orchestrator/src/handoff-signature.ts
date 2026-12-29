import { createHmac, timingSafeEqual } from "node:crypto";
import { assertId, assertKey } from "./checks.js";

const SIGNATURE_LINE = /^<!-- centaur-handoff: ([0-9a-f]{64}) -->$/;

/** Normalises line endings to `\n` and removes trailing spaces and newlines. */
function normalise(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[ \n]+$/, "");
}

/**
 * The message that is signed: `JSON.stringify(["handoff", repository, issue, text])`.
 * Unambiguous, and never equal to a job code's message, which starts with the
 * repository and has three items.
 */
function message(repository: string, issue: number, text: string): string {
  return JSON.stringify(["handoff", repository, issue, text]);
}

function sign(key: Uint8Array, repository: string, issue: number, text: string): string {
  return createHmac("sha256", key).update(message(repository, issue, text), "utf8").digest("hex");
}

/** Returns the text, a blank line and the signature line. */
export function signHandoff(
  key: Uint8Array,
  repository: string,
  issue: number,
  text: string,
): string {
  assertKey("handoff signature", key);
  assertId("issue", issue);
  const clean = normalise(text);
  return `${clean}\n\n<!-- centaur-handoff: ${sign(key, repository, issue, clean)} -->`;
}

/**
 * The handoff's text if the last non-empty line is a matching signature line,
 * otherwise `undefined`. Compares in constant time.
 */
export function readSignedHandoff(
  key: Uint8Array,
  repository: string,
  issue: number,
  comment: string,
): string | undefined {
  assertKey("handoff signature", key);
  assertId("issue", issue);
  const lines = normalise(comment).split("\n");
  const last = lines.pop() ?? "";
  const match = SIGNATURE_LINE.exec(last);
  if (!match) return undefined;
  const text = normalise(lines.join("\n"));
  const expected = Buffer.from(sign(key, repository, issue, text), "ascii");
  const given = Buffer.from(match[1] as string, "ascii");
  return timingSafeEqual(expected, given) ? text : undefined;
}

/** For tests: the exact message that is signed. */
export const handoffMessage = message;
