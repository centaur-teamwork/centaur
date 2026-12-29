import { createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import { readSignedHandoff, signHandoff } from "../src/index.js";
import { handoffMessage } from "../src/handoff-signature.js";

const KEY = new TextEncoder().encode("k".repeat(32));
const REPO = "centaur-teamwork/centaur";
const TEXT = "🧭 Centaur · build\n\nGo ahead.";

describe("signHandoff / readSignedHandoff", () => {
  test("round trip", () => {
    expect(readSignedHandoff(KEY, REPO, 27, signHandoff(KEY, REPO, 27, TEXT))).toBe(TEXT);
  });

  test("round trip with CRLF and trailing newline", () => {
    const c = signHandoff(KEY, REPO, 27, TEXT).replace(/\n/g, "\r\n") + "\r\n";
    expect(readSignedHandoff(KEY, REPO, 27, c)).toBe(TEXT);
  });

  test("normalises text before signing", () => {
    expect(signHandoff(KEY, REPO, 27, "a\r\nb  \n\n")).toBe(signHandoff(KEY, REPO, 27, "a\nb"));
  });

  test("format: text, blank line, signature line", () => {
    expect(signHandoff(KEY, REPO, 27, TEXT)).toMatch(
      /^🧭 Centaur · build\n\nGo ahead\.\n\n<!-- centaur-handoff: [0-9a-f]{64} -->$/,
    );
  });

  test("known answer", () => {
    expect(signHandoff(KEY, REPO, 27, "hello")).toBe(
      "hello\n\n<!-- centaur-handoff: 548947b4adb4b1808f96de9c35ed02b4b646a41316b36f46639ff15fcc57a33e -->",
    );
  });

  test("fails on tampering", () => {
    const c = signHandoff(KEY, REPO, 27, TEXT);
    const sig = /[0-9a-f]{64}/.exec(c)![0];
    const other = new TextEncoder().encode("j".repeat(32));
    expect(readSignedHandoff(KEY, REPO, 27, c.replace("Go", "No"))).toBeUndefined();
    expect(readSignedHandoff(KEY, REPO, 28, c)).toBeUndefined();
    expect(readSignedHandoff(KEY, "centaur-teamwork/other", 27, c)).toBeUndefined();
    expect(readSignedHandoff(KEY, REPO, 27, c.replace(sig, (sig[0] === "a" ? "b" : "a") + sig.slice(1)))).toBeUndefined();
    expect(readSignedHandoff(KEY, REPO, 27, TEXT)).toBeUndefined();
    expect(readSignedHandoff(KEY, REPO, 27, c + "\nmore")).toBeUndefined();
    expect(readSignedHandoff(other, REPO, 27, c)).toBeUndefined();
  });

  test("message differs from a job code's message", () => {
    const jobMessage = JSON.stringify([REPO, 27, 3]);
    expect(handoffMessage(REPO, 27, "3")).not.toBe(jobMessage);
    expect(JSON.parse(handoffMessage(REPO, 27, "x"))[0]).toBe("handoff");
    expect(handoffMessage(REPO, 27, "x")).toBe(JSON.stringify(["handoff", REPO, 27, "x"]));
  });

  test("known answer matches independent HMAC", () => {
    const h = createHmac("sha256", KEY).update('["handoff","centaur-teamwork/centaur",27,"hello"]').digest("hex");
    expect(signHandoff(KEY, REPO, 27, "hello")).toContain(h);
  });

  test("rejects short key and bad issue", () => {
    expect(() => signHandoff(new Uint8Array(31), REPO, 27, "x")).toThrow(/32 bytes/);
    expect(() => signHandoff(KEY, REPO, 0, "x")).toThrow(/issue/);
    expect(() => readSignedHandoff(KEY, REPO, 1.5, "x")).toThrow(/issue/);
  });
});
