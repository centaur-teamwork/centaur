import { expect, test } from "vitest";
import { ghWrapperText, gitConfigEnv } from "../src/git-access.js";

test("git variables use a helper that reads the token file on each call", () => {
  const env = gitConfigEnv({ name: "Bot", email: "bot@example.com" });
  expect(env["GIT_CONFIG_COUNT"]).toBe("3");
  expect(env["GIT_CONFIG_KEY_0"]).toBe("credential.https://github.com.helper");
  expect(env["GIT_CONFIG_VALUE_0"]).toContain("$(cat /var/run/centaur/git-token)");
  expect(env["GIT_CONFIG_KEY_1"]).toBe("user.name");
  expect(env["GIT_CONFIG_VALUE_1"]).toBe("Bot");
  expect(env["GIT_CONFIG_KEY_2"]).toBe("user.email");
  expect(env["GIT_CONFIG_VALUE_2"]).toBe("bot@example.com");
});

test("name and email are left out when not set", () => {
  const env = gitConfigEnv({});
  expect(env["GIT_CONFIG_COUNT"]).toBe("1");
  expect(Object.keys(env)).toHaveLength(3);
});

test("neither the git variables nor the gh wrapper contain a token value", () => {
  const token = "ghs_realtokenvalue";
  const text = JSON.stringify(gitConfigEnv({ name: "a", email: "b" })) + ghWrapperText();
  expect(text).not.toContain(token);
  expect(text).not.toMatch(/ghs_|github_pat_/);
});

test("the gh wrapper reads the file per call and runs the real gh", () => {
  const text = ghWrapperText();
  expect(text.startsWith("#!/bin/sh\n")).toBe(true);
  expect(text).toContain(`GH_TOKEN="$(cat '/var/run/centaur/git-token')"`);
  expect(text).toContain(`exec '/usr/local/bin/gh' "$@"`);
});
