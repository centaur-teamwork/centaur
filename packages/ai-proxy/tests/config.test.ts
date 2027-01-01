import { describe, expect, test } from "vitest";
import { loadConfig } from "../src/config.js";

const SECRET = "0123456789abcdef".repeat(4);
const ok = { ALLOWED_MODELS: "a", MODEL_PRICES: "a=3/15", JOB_KEY_SECRET: SECRET };

describe("loadConfig", () => {
  test("refuses empty ALLOWED_MODELS", () => {
    expect(() => loadConfig({})).toThrow(/ALLOWED_MODELS/);
    expect(() => loadConfig({ ...ok, ALLOWED_MODELS: " , " })).toThrow(/ALLOWED_MODELS/);
  });

  test("refuses an unknown UPSTREAM_AUTH", () => {
    expect(() => loadConfig({ ...ok, UPSTREAM_AUTH: "basic" })).toThrow(/UPSTREAM_AUTH/);
  });

  test("reads variables", () => {
    const c = loadConfig({
      JOB_KEY_SECRET: SECRET,
      MODEL_PRICES: "a=3/15, b=0.8/4",
      ALLOWED_MODELS: "a, b",
      MODEL_MAP: "a=x/a, b=y",
      UPSTREAM_AUTH: "bearer",
      PORT: "9",
      MAX_REQUESTS_PER_JOB: "3",
      HOURLY_TOKEN_BUDGET: "4",
      MAX_TOKENS_CAP: "5",
      UPSTREAM_TIMEOUT_MS: "6",
      UPSTREAM_IDLE_TIMEOUT_MS: "8",
      MAX_BODY_BYTES: "7",
      LOG_BODIES: "true",
      UPSTREAM_URL: "https://gw/api/",
      UPSTREAM_API_KEY: "k",
    });
    expect([...c.allowedModels]).toEqual(["a", "b"]);
    expect(c.modelMap.get("a")).toBe("x/a");
    expect(c.prices.get("b")).toEqual({ input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1, cacheWrite1h: 1.6 });
    expect(c.jobKeySecret).toBe(SECRET);
    expect(c).toMatchObject({
      upstreamAuth: "bearer", port: 9, maxRequestsPerJob: 3, hourlyTokenBudget: 4, maxTokensCap: 5,
      upstreamTimeoutMs: 6, upstreamIdleTimeoutMs: 8, maxBodyBytes: 7, logBodies: true, upstreamUrl: "https://gw/api", upstreamApiKey: "k",
    });
  });

  test.each(["UPSTREAM_TIMEOUT_MS", "UPSTREAM_IDLE_TIMEOUT_MS", "MAX_TOKENS_CAP", "MAX_BODY_BYTES", "MAX_REQUESTS_PER_JOB", "HOURLY_TOKEN_BUDGET"])(
    "%s must be a whole number of 1 or more",
    (name) => {
      for (const bad of ["0", "-1", "1.5", "x"]) expect(() => loadConfig({ ...ok, [name]: bad })).toThrow(new RegExp(name));
      expect(() => loadConfig({ ...ok, [name]: "1" })).not.toThrow();
    },
  );

  test("rejects malformed numbers and MODEL_MAP", () => {
    expect(() => loadConfig({ ...ok, PORT: "x" })).toThrow(/PORT/);
    expect(() => loadConfig({ ...ok, MODEL_MAP: "nope" })).toThrow(/MODEL_MAP/);
  });

  test("JOB_KEY_SECRET is required, hex or base64, at least 32 bytes", () => {
    const { JOB_KEY_SECRET: _, ...without } = ok;
    expect(() => loadConfig(without)).toThrow(/JOB_KEY_SECRET is required/);
    expect(() => loadConfig({ ...ok, JOB_KEY_SECRET: "ab".repeat(31) })).toThrow(/32 bytes/);
    expect(() => loadConfig({ ...ok, JOB_KEY_SECRET: "not a secret!" })).toThrow(/hex or base64/);
    expect(() => loadConfig({ ...ok, JOB_KEY_SECRET: "ab".repeat(32) })).not.toThrow();
    expect(() => loadConfig({ ...ok, JOB_KEY_SECRET: Buffer.alloc(32, 7).toString("base64") })).not.toThrow();
    expect(() => loadConfig({ ...ok, JOB_KEY_SECRET: Buffer.alloc(31, 7).toString("base64") })).toThrow(/32 bytes/);
  });

  test("the error never contains the secret", () => {
    const bad = "zz-short-secret-value";
    expect(() => loadConfig({ ...ok, JOB_KEY_SECRET: bad })).toThrow(/^(?!.*zz-short)/s);
  });

  test("every allowed model needs a price", () => {
    expect(() => loadConfig({ ...ok, ALLOWED_MODELS: "a,b" })).toThrow(/no price for allowed model "b"/);
    expect(() => loadConfig({ ...ok, MODEL_PRICES: undefined })).toThrow(/MODEL_PRICES/);
    expect(() => loadConfig({ ...ok, ALLOWED_MODELS: "a", MODEL_PRICES: "a=3/15,extra=1/1" })).not.toThrow();
  });

  test.each(["a", "a=3", "a=3/", "a=/3", "a=-1/2", "a=x/y", "a=1/2/3", "a=1/2/3/4/5", "a=1/2/3/"])("rejects MODEL_PRICES %j", (bad) => {
    expect(() => loadConfig({ ...ok, MODEL_PRICES: bad })).toThrow(/MODEL_PRICES/);
  });
});

describe("MODEL_PRICES cache rates", () => {
  const price = (v: string) => loadConfig({ ...ok, MODEL_PRICES: v }).prices.get("a");

  test("two numbers: cache read 0.1x and cache write 1.25x the input rate, 1-hour write 2x", () => {
    expect(price("a=4/20")).toEqual({ input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5, cacheWrite1h: 8 });
  });

  test("four numbers set the cache rates", () => {
    expect(price("a=4/20/0.3/6")).toEqual({ input: 4, output: 20, cacheRead: 0.3, cacheWrite: 6, cacheWrite1h: 8 });
  });

  test("three numbers fail with a clear message", () => {
    expect(() => price("a=4/20/1")).toThrow(/must look like name=input\/output or name=input\/output\/cacheRead\/cacheWrite/);
  });
});
