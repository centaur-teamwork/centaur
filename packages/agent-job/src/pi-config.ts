// Pi's model settings and command line.
import type { ThinkingLevel } from "./env.js";

/** models.json text. The key is a reference to the environment variable, never the key itself. */
export function modelsJsonText(aiProxyUrl: string): string {
  return (
    JSON.stringify(
      { providers: { anthropic: { baseUrl: aiProxyUrl, apiKey: "$CENTAUR_JOB_KEY" } } },
      null,
      2,
    ) + "\n"
  );
}

export function piArgs(opts: { model: string; thinking?: ThinkingLevel | undefined; prompt: string }): string[] {
  return [
    "--print",
    "--offline",
    "--no-session",
    "--no-mcp",
    "--provider",
    "anthropic",
    "--model",
    opts.model,
    ...(opts.thinking !== undefined ? ["--thinking", opts.thinking] : []),
    "--",
    opts.prompt,
  ];
}
