import { expect, test } from "vitest";
import { EnvError, readEnv } from "../src/env.js";

const KEY = "sk-secret-job-key-123";
const full = {
  CENTAUR_PROMPT_FILE: "/p",
  CENTAUR_MODEL: "claude-x",
  CENTAUR_AI_PROXY_URL: "http://proxy",
  CENTAUR_JOB_KEY: KEY,
};

test("reads the required variables and optional ones", () => {
  const env = readEnv({ ...full, CENTAUR_THINKING: "high", CENTAUR_GIT_NAME: "n", CENTAUR_GIT_EMAIL: "e" });
  expect(env).toMatchObject({ promptFile: "/p", model: "claude-x", thinking: "high", gitName: "n", gitEmail: "e" });
  expect(readEnv(full).thinking).toBeUndefined();
});

test.each(["CENTAUR_PROMPT_FILE", "CENTAUR_MODEL", "CENTAUR_AI_PROXY_URL", "CENTAUR_JOB_KEY"])(
  "missing %s fails with a one-line error that never shows the key",
  (name) => {
    const env: Record<string, string> = { ...full };
    delete env[name];
    try {
      readEnv(env);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(EnvError);
      const message = (e as Error).message;
      expect(message).toContain(name);
      expect(message).not.toContain(KEY);
      expect(message).not.toContain("\n");
    }
  },
);

test("an empty value counts as missing, and the key stays out of the error", () => {
  expect(() => readEnv({ ...full, CENTAUR_MODEL: "" })).toThrow(/CENTAUR_MODEL/);
  expect(() => readEnv({ ...full, CENTAUR_THINKING: "bogus" })).toThrow(EnvError);
  try {
    readEnv({ ...full, CENTAUR_THINKING: "bogus" });
  } catch (e) {
    expect((e as Error).message).not.toContain(KEY);
  }
});
