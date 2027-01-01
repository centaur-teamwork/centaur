import { describe, expect, test } from "vitest";
import { checkJobKey, checkUsageKey, jobKey, usageKey } from "../src/job-key.js";

const HEX = "0123456789abcdef".repeat(4); // 32 bytes
const BASE64 = Buffer.from(HEX, "hex").toString("base64");
const NOW = 1_000;
const key = (cents = 50, exp = 2_000_000_000) => jobKey(HEX, "pi-job-1", cents, exp);

describe("job keys", () => {
  test("known answer (signature computed with openssl dgst -sha256 -mac HMAC -macopt hexkey:…)", () => {
    expect(key()).toBe("cj1.pi-job-1.50.2000000000.064c27895cf6fd32a8dfe66ab8878835");
  });

  test("base64 secret with the same bytes gives the same key", () => {
    expect(jobKey(BASE64, "pi-job-1", 50, 2_000_000_000)).toBe(key());
  });

  test("round trip", () => {
    expect(checkJobKey(HEX, key(7, 5_000), NOW)).toEqual({ jobId: "pi-job-1", spendCents: 7, expiresAt: 5_000 });
  });

  test("another secret fails", () => {
    expect(checkJobKey("ab".repeat(32), key(), NOW)).toBeUndefined();
  });

  test("a changed field fails", () => {
    const [p, id, , exp, sig] = key().split(".");
    expect(checkJobKey(HEX, [p, id, "5000", exp, sig].join("."), NOW)).toBeUndefined();
    expect(checkJobKey(HEX, [p, "pi-other", "50", exp, sig].join("."), NOW)).toBeUndefined();
  });

  test("expired key fails; expiry equal to now is expired", () => {
    expect(checkJobKey(HEX, key(50, 1_001), NOW)).toBeDefined();
    expect(checkJobKey(HEX, key(50, 1_000), NOW)).toBeUndefined();
    expect(checkJobKey(HEX, key(50, 999), NOW)).toBeUndefined();
  });

  test.each(["0", "-1", "1.5", "01", "x", ""])("bad cents %j fails", (cents) => {
    const [p, id, , exp, sig] = key().split(".");
    expect(checkJobKey(HEX, [p, id, cents, exp, sig].join("."), NOW)).toBeUndefined();
  });

  test.each(["job-1", "pi-UP", "pi-", "pi-" + "a".repeat(61)])("bad job ID %j fails", (id) => {
    const [p, , c, exp, sig] = key().split(".");
    expect(checkJobKey(HEX, [p, id, c, exp, sig].join("."), NOW)).toBeUndefined();
  });

  test("too many or too few dots fail; bare job ID fails", () => {
    expect(checkJobKey(HEX, key() + ".x", NOW)).toBeUndefined();
    expect(checkJobKey(HEX, key().split(".").slice(1).join("."), NOW)).toBeUndefined();
    expect(checkJobKey(HEX, "pi-job-1", NOW)).toBeUndefined();
  });

  test("wrong prefix and short or non-hex signature fail", () => {
    expect(checkJobKey(HEX, key().replace("cj1", "cj2"), NOW)).toBeUndefined();
    expect(checkJobKey(HEX, key().slice(0, -1), NOW)).toBeUndefined();
    expect(checkJobKey(HEX, key().slice(0, -1) + "Z", NOW)).toBeUndefined();
  });

  test("jobKey refuses bad input and short secrets, without quoting the secret", () => {
    expect(() => jobKey(HEX, "bad", 1, 1)).toThrow();
    expect(() => jobKey(HEX, "pi-a", 0, 1)).toThrow();
    expect(() => jobKey(HEX, "pi-a", 1, 1.5)).toThrow();
    expect(() => jobKey("abcd", "pi-a", 1, 1)).toThrow(/32 bytes/);
    expect(() => jobKey("abcd", "pi-a", 1, 1)).not.toThrow(/abcd/);
  });
});

describe("usage keys", () => {
  const ukey = (exp = 2_000_000_000) => usageKey(HEX, "pi-job-1", exp);

  test("round trip gives the job ID", () => {
    expect(checkUsageKey(HEX, ukey(5_000), NOW)).toBe("pi-job-1");
    expect(ukey()).toMatch(/^cu1\.pi-job-1\.2000000000\.[0-9a-f]{32}$/);
  });

  test("expired, tampered and wrong-secret keys fail", () => {
    expect(checkUsageKey(HEX, ukey(NOW), NOW)).toBeUndefined();
    expect(checkUsageKey(HEX, ukey().replace("pi-job-1", "pi-job-2"), NOW)).toBeUndefined();
    expect(checkUsageKey("ab".repeat(32), ukey(), NOW)).toBeUndefined();
  });

  test("a usage key is never a job key and a job key is never a usage key", () => {
    expect(checkJobKey(HEX, ukey(), NOW)).toBeUndefined();
    expect(checkUsageKey(HEX, key(), NOW)).toBeUndefined();
  });
});
