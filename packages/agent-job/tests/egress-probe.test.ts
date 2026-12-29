import { expect, test } from "vitest";
import { networkIsClosed, parseTarget } from "../src/egress-probe.js";

function fakeClock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

test("a refused connection means go on, after one try", async () => {
  const calls: string[] = [];
  const ok = await networkIsClosed("1.1.1.1:443", {
    connect: async (h, p) => (calls.push(`${h}:${p}`), false),
    ...fakeClock(),
  });
  expect(ok).toBe(true);
  expect(calls).toEqual(["1.1.1.1:443"]);
});

test("waits for the network policy: connects at first, then dropped", async () => {
  let n = 0;
  const ok = await networkIsClosed("example.test:80", { connect: async () => ++n < 4, ...fakeClock() });
  expect(ok).toBe(true);
  expect(n).toBe(4);
});

test("connected for 30 seconds means stop", async () => {
  const clock = fakeClock();
  let n = 0;
  const ok = await networkIsClosed("1.1.1.1:443", { connect: async () => (n++, true), ...clock });
  expect(ok).toBe(false);
  expect(clock.now()).toBe(30_000);
  expect(n).toBe(31);
});

test("parses the target and rejects a bad one", () => {
  expect(parseTarget("10.0.0.1:8080")).toEqual({ host: "10.0.0.1", port: 8080 });
  expect(() => parseTarget("nope")).toThrow();
  expect(() => parseTarget("a:99999")).toThrow();
});
