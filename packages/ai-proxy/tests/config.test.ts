import { describe, expect, test } from "vitest";
import { loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  test("refuses empty ALLOWED_MODELS", () => {
    expect(() => loadConfig({})).toThrow(/ALLOWED_MODELS/);
    expect(() => loadConfig({ ALLOWED_MODELS: " , " })).toThrow(/ALLOWED_MODELS/);
  });

  test("refuses an unknown UPSTREAM_AUTH", () => {
    expect(() => loadConfig({ ALLOWED_MODELS: "a", UPSTREAM_AUTH: "basic" })).toThrow(/UPSTREAM_AUTH/);
  });

  test("reads variables", () => {
    const c = loadConfig({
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
    expect(c).toMatchObject({
      upstreamAuth: "bearer", port: 9, maxRequestsPerJob: 3, hourlyTokenBudget: 4, maxTokensCap: 5,
      upstreamTimeoutMs: 6, upstreamIdleTimeoutMs: 8, maxBodyBytes: 7, logBodies: true, upstreamUrl: "https://gw/api", upstreamApiKey: "k",
    });
  });

  test.each(["UPSTREAM_TIMEOUT_MS", "UPSTREAM_IDLE_TIMEOUT_MS", "MAX_TOKENS_CAP", "MAX_BODY_BYTES", "MAX_REQUESTS_PER_JOB", "HOURLY_TOKEN_BUDGET"])(
    "%s must be a whole number of 1 or more",
    (name) => {
      for (const bad of ["0", "-1", "1.5", "x"]) expect(() => loadConfig({ ALLOWED_MODELS: "a", [name]: bad })).toThrow(new RegExp(name));
      expect(() => loadConfig({ ALLOWED_MODELS: "a", [name]: "1" })).not.toThrow();
    },
  );

  test("rejects malformed numbers and MODEL_MAP", () => {
    expect(() => loadConfig({ ALLOWED_MODELS: "a", PORT: "x" })).toThrow(/PORT/);
    expect(() => loadConfig({ ALLOWED_MODELS: "a", MODEL_MAP: "nope" })).toThrow(/MODEL_MAP/);
  });
});
