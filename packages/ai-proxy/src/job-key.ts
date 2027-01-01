import { createHmac, timingSafeEqual } from "node:crypto";

/** Job keys: `cj1.<job id>.<spend limit in cents>.<expiry, Unix seconds>.<signature>`. */

export const JOB_ID = /^pi-[a-z0-9-]{1,60}$/;
const PREFIX = "cj1";
const SIGNATURE = /^[0-9a-f]{32}$/;
const WHOLE = /^[1-9][0-9]*$/;
const MIN_SECRET_BYTES = 32;

export interface JobKeyClaims {
  jobId: string;
  spendCents: number;
  /** Unix seconds. */
  expiresAt: number;
}

/**
 * Turns the configured secret into bytes. Hex (even length, only 0-9a-f) is tried first, then base64.
 * Throws, without quoting the secret, when it is neither or shorter than 32 bytes.
 */
export function parseSecret(secret: string): Buffer {
  const s = secret.trim();
  let bytes: Buffer;
  if (/^(?:[0-9a-fA-F]{2})+$/.test(s)) bytes = Buffer.from(s, "hex");
  else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) bytes = Buffer.from(s, "base64");
  else throw new Error("JOB_KEY_SECRET must be hex or base64");
  if (bytes.length < MIN_SECRET_BYTES) {
    throw new Error(`JOB_KEY_SECRET must be at least ${MIN_SECRET_BYTES} bytes (got ${bytes.length})`);
  }
  return bytes;
}

function sign(secret: string, payload: string): string {
  return createHmac("sha256", parseSecret(secret)).update(payload).digest("hex").slice(0, 32);
}

/** Makes a signed key. `secret` is the hex or base64 text of `JOB_KEY_SECRET`. */
export function jobKey(secret: string, jobId: string, spendCents: number, expiresAt: number): string {
  if (!JOB_ID.test(jobId)) throw new Error("job ID is not valid");
  if (!Number.isSafeInteger(spendCents) || spendCents < 1) throw new Error("spend limit must be a whole number of cents, 1 or more");
  if (!Number.isSafeInteger(expiresAt) || expiresAt < 0) throw new Error("expiry must be a whole number of Unix seconds");
  const payload = `${PREFIX}.${jobId}.${spendCents}.${expiresAt}`;
  return `${payload}.${sign(secret, payload)}`;
}

/**
 * Checks format, signature (constant time) and expiry. `now` is Unix seconds.
 * Returns the claims, or undefined for any failure.
 */
export function checkJobKey(secret: string, key: string, now: number): JobKeyClaims | undefined {
  const parts = key.split(".");
  if (parts.length !== 5) return undefined;
  const [prefix, jobId, cents, expiry, signature] = parts as [string, string, string, string, string];
  if (prefix !== PREFIX || !JOB_ID.test(jobId) || !WHOLE.test(cents) || !/^[0-9]+$/.test(expiry) || !SIGNATURE.test(signature)) {
    return undefined;
  }
  const spendCents = Number(cents);
  const expiresAt = Number(expiry);
  if (!Number.isSafeInteger(spendCents) || !Number.isSafeInteger(expiresAt)) return undefined;
  const expected = Buffer.from(sign(secret, `${PREFIX}.${jobId}.${cents}.${expiry}`));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
  if (expiresAt <= now) return undefined;
  return { jobId, spendCents, expiresAt };
}

/**
 * Usage keys let the orchestrator read one job's usage record: `cu1.<job id>.<expiry, Unix seconds>.<signature>`.
 * The prefix differs from a job key's, so neither kind is ever valid as the other.
 */
const USAGE_PREFIX = "cu1";

export function usageKey(secret: string, jobId: string, expiresAt: number): string {
  if (!JOB_ID.test(jobId)) throw new Error("job ID is not valid");
  if (!Number.isSafeInteger(expiresAt) || expiresAt < 0) throw new Error("expiry must be a whole number of Unix seconds");
  const payload = `${USAGE_PREFIX}.${jobId}.${expiresAt}`;
  return `${payload}.${sign(secret, payload)}`;
}

/** Checks a usage key like `checkJobKey` does. Returns the job ID, or undefined for any failure. `now` is Unix seconds. */
export function checkUsageKey(secret: string, key: string, now: number): string | undefined {
  const parts = key.split(".");
  if (parts.length !== 4) return undefined;
  const [prefix, jobId, expiry, signature] = parts as [string, string, string, string];
  if (prefix !== USAGE_PREFIX || !JOB_ID.test(jobId) || !/^[0-9]+$/.test(expiry) || !SIGNATURE.test(signature)) return undefined;
  const expiresAt = Number(expiry);
  if (!Number.isSafeInteger(expiresAt)) return undefined;
  const expected = Buffer.from(sign(secret, `${USAGE_PREFIX}.${jobId}.${expiry}`));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
  if (expiresAt <= now) return undefined;
  return jobId;
}
