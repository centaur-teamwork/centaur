import { createHmac, timingSafeEqual } from "node:crypto";

const MIN_KEY_BYTES = 32;
const CODE_PATTERN = /^[0-9a-f]{32}$/;

function assertId(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a safe integer greater than 0, got ${value}`);
  }
}

/**
 * The one-time job code: the first 128 bits (32 lowercase hex characters) of
 * HMAC-SHA256 over the repository, issue number and handoff comment ID.
 *
 * The message is `JSON.stringify([repository, issue, handoffCommentId])`, so
 * different inputs can't give the same message. Do not change this: it would
 * invalidate the codes of running jobs.
 */
export function jobCode(
  key: Uint8Array,
  repository: string,
  issue: number,
  handoffCommentId: number,
): string {
  if (key.length < MIN_KEY_BYTES) {
    throw new Error(`job code key must be at least ${MIN_KEY_BYTES} bytes, got ${key.length}`);
  }
  assertId("issue", issue);
  assertId("handoffCommentId", handoffCommentId);
  const message = JSON.stringify([repository, issue, handoffCommentId]);
  return createHmac("sha256", key).update(message, "utf8").digest("hex").slice(0, 32);
}

/** Checks a code in constant time. A malformed code is `false`, not an error. */
export function checkJobCode(
  key: Uint8Array,
  repository: string,
  issue: number,
  handoffCommentId: number,
  code: string,
): boolean {
  const expected = jobCode(key, repository, issue, handoffCommentId);
  if (typeof code !== "string" || !CODE_PATTERN.test(code)) return false;
  return timingSafeEqual(Buffer.from(expected, "ascii"), Buffer.from(code, "ascii"));
}
