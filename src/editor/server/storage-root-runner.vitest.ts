import { realpathSync } from "node:fs";
import { expect, it } from "vite-plus/test";
import { dataRoot } from "../../../scripts/paths.mjs";

it("vitest runner exports a canonical data root", () => {
  expect(realpathSync(dataRoot)).toBe(dataRoot);
});
