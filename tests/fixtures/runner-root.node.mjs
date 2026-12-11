import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { dataRoot } from "../../scripts/paths.mjs";

test("node test runner exports a canonical data root", () => {
  assert.equal(fs.realpathSync(dataRoot), dataRoot);
});
