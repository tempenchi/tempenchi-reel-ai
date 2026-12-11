import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";
import { publishRenderOutput } from "../scripts/publish-render-output.mjs";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "render-publish-test-"));
after(() => fs.rmSync(directory, { recursive: true, force: true }));

it("replaces a final only after the verified temp exists and retains it on publish failure", () => {
  const final = path.join(directory, "final.mp4");
  const backup = path.join(directory, "previous.mp4");
  const temporary = path.join(directory, "verified.mp4");
  fs.writeFileSync(final, "previous output");
  fs.writeFileSync(temporary, "verified output");

  publishRenderOutput(temporary, final, backup);
  assert.equal(fs.readFileSync(final, "utf8"), "verified output");
  assert.equal(fs.existsSync(backup), false);

  fs.writeFileSync(final, "committed output");
  assert.throws(() => publishRenderOutput(path.join(directory, "missing.mp4"), final, backup));
  assert.equal(fs.readFileSync(final, "utf8"), "committed output");
  assert.equal(fs.existsSync(backup), false);
});
