import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { sourceRoot } from "./paths.mjs";

const testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "video-studio-tests-")));
const env = {
  ...process.env,
  VIDEO_STUDIO_TEST_ROOT: testRoot,
  VIDEO_STUDIO_DATA_DIR: testRoot,
  VIDEO_STUDIO_CACHE_DIR: path.join(testRoot, ".cache"),
};
try {
  const fixtures = await import("../tests/support/fixtures.mjs");
  fixtures.createTestFixtures(testRoot);
  const result = spawnSync(process.execPath, ["--test", ...process.argv.slice(2)], {
    cwd: sourceRoot,
    env,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  fs.rmSync(testRoot, { recursive: true, force: true });
}
