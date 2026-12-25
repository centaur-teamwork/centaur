import { expect, test } from "vitest";

// Placeholder so the test setup is proven to work. Replace it with the first real test.
test("orchestrator loads", async () => {
  await expect(import("../src/index.js")).resolves.toBeDefined();
});
