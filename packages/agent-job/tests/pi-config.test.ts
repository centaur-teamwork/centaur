import { expect, test } from "vitest";
import { modelsJsonText, piArgs } from "../src/pi-config.js";

test("models.json points anthropic at the proxy with a key reference, not the key", () => {
  const text = modelsJsonText("http://ai-proxy:8080");
  expect(JSON.parse(text)).toEqual({
    providers: { anthropic: { baseUrl: "http://ai-proxy:8080", apiKey: "$CENTAUR_JOB_KEY" } },
  });
  expect(text).not.toMatch(/sk-/);
});

test("Pi arguments without thinking", () => {
  expect(piArgs({ model: "m", prompt: "do it" })).toEqual([
    "--print", "--offline", "--no-session", "--no-mcp", "--provider", "anthropic", "--model", "m", "--", "do it",
  ]);
});

test("Pi arguments with thinking; a prompt starting with a dash stays after --", () => {
  const args = piArgs({ model: "m", thinking: "high", prompt: "--help" });
  expect(args).toEqual([
    "--print", "--offline", "--no-session", "--no-mcp", "--provider", "anthropic", "--model", "m",
    "--thinking", "high", "--", "--help",
  ]);
});
