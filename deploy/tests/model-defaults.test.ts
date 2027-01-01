// Every role's default model must be allowed and priced by the AI proxy's ConfigMap.
// Uses the proxy's own loadConfig and the orchestrator's own parseRole, so it cannot drift from them.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { loadConfig } from "../../packages/ai-proxy/src/config.js";
import { parseRole } from "../../packages/orchestrator/src/role.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CONFIGMAP = path.join(root, "deploy", "ai-proxy", "configmap.yaml");
const SECRET = "0".repeat(64);

interface Default { file: string; model: string }

export function modelProblems(
  allowed: ReadonlySet<string>,
  prices: ReadonlyMap<string, unknown>,
  defaults: Default[],
): string[] {
  return defaults.flatMap(({ file, model }) => [
    ...(allowed.has(model) ? [] : [`${file}: model.default "${model}" is not in ALLOWED_MODELS`]),
    ...(prices.has(model) ? [] : [`${file}: model.default "${model}" has no entry in MODEL_PRICES`]),
  ]);
}

const configText = readFileSync(CONFIGMAP, "utf8");
const data = (parse(configText) as { data: Record<string, string> }).data;
const config = loadConfig({ ...data, JOB_KEY_SECRET: SECRET });

function roleDefaults(dir: string): Default[] {
  const full = path.join(root, dir);
  return readdirSync(full).filter((f) => f.endsWith(".md")).sort().flatMap((f) => {
    const role = parseRole(f.replace(/\.md$/, ""), readFileSync(path.join(full, f), "utf8"));
    return role.kind === "ai" ? [{ file: `${dir}/${f}`, model: role.model.default }] : [];
  });
}
const templateDefaults = roleDefaults("templates/roles");
const repoDefaults = roleDefaults(".centaur/roles");
const defaults = [...templateDefaults, ...repoDefaults];

describe("AI proxy ConfigMap", () => {
  it("allows and prices exactly opus, sonnet and haiku", () => {
    expect([...config.allowedModels].sort()).toEqual(["claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5"]);
    expect(Object.fromEntries(config.prices)).toEqual({
      "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5, cacheWrite1h: 8 },
      "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5, cacheWrite1h: 4 },
      "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, cacheWrite1h: 0.2 },
    });
  });

  it("says the prices are list prices to keep up to date", () => {
    expect(configText).toMatch(/Anthropic list prices/);
  });

  it("is documented with the current Sonnet price in the ai-proxy README", () => {
    const readme = readFileSync(path.join(root, "packages", "ai-proxy", "README.md"), "utf8");
    expect(readme).toContain("claude-sonnet-5-5=2/10");
    expect(readme).not.toContain("=3/15");
  });
});

describe("role default models", () => {
  it("finds the agent roles in both directories", () => {
    for (const list of [templateDefaults, repoDefaults]) {
      expect(list.map((d) => path.basename(d.file)).sort()).toEqual(
        expect.arrayContaining(["architect.md", "developer.md", "product-analyst.md", "reviewer.md"]),
      );
      expect(list.length).toBeGreaterThanOrEqual(4);
    }
  });

  it("are all allowed and priced", () => {
    expect(modelProblems(config.allowedModels, config.prices, defaults)).toEqual([]);
  });

  it("use opus for the architect and reviewer in .centaur", () => {
    for (const f of ["architect.md", "reviewer.md"]) {
      expect(repoDefaults.find((d) => d.file.endsWith(`/${f}`))?.model).toBe("claude-opus-5-5");
    }
  });

  it("names the model when it is not allowed", () => {
    const allowed = new Set(config.allowedModels);
    allowed.delete("claude-opus-5-5");
    const problems = modelProblems(allowed, config.prices, defaults);
    expect(problems.length).toBeGreaterThan(0);
    for (const p of problems) expect(p).toContain(`"claude-opus-5-5" is not in ALLOWED_MODELS`);
  });

  it("names the model when it has no price", () => {
    const prices = new Map(config.prices);
    prices.delete("claude-opus-5-5");
    const problems = modelProblems(config.allowedModels, prices, defaults);
    expect(problems.length).toBeGreaterThan(0);
    for (const p of problems) expect(p).toContain(`"claude-opus-5-5" has no entry in MODEL_PRICES`);
  });

  it("the proxy refuses to start when an allowed model has no price", () => {
    expect(() =>
      loadConfig({ ...data, MODEL_PRICES: "claude-sonnet-5-5=2/10,claude-haiku-5-5=0.1/0.5", JOB_KEY_SECRET: SECRET }),
    ).toThrow('has no price for allowed model "claude-opus-5-5"');
  });
});
