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

test("the status variables: all three give a status comment, none or part of them never fail", () => {
  const status = { CENTAUR_STATUS_REPOSITORY: "o/r", CENTAUR_STATUS_ISSUE: "7", CENTAUR_STATUS_BODY: "hello" };
  expect(readEnv({ ...full, ...status })).toMatchObject({ status: { repository: "o/r", issue: 7, body: "hello" }, statusIncomplete: false });
  expect(readEnv(full)).toMatchObject({ status: undefined, statusIncomplete: false });
  expect(readEnv({ ...full, ...status, CENTAUR_STATUS_BODY: "" })).toMatchObject({ status: undefined, statusIncomplete: true });
  expect(readEnv({ ...full, CENTAUR_STATUS_ISSUE: "7" })).toMatchObject({ status: undefined, statusIncomplete: true });
  expect(readEnv({ ...full, ...status, CENTAUR_STATUS_ISSUE: "x" })).toMatchObject({ status: undefined, statusIncomplete: true });
  expect(readEnv({ ...full, ...status, CENTAUR_STATUS_REPOSITORY: "a b" })).toMatchObject({ status: undefined, statusIncomplete: true });
});
