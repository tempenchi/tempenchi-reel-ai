import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { sourceRoot } from "./paths.mjs";

const testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "video-studio-vitest-")));
const env = {
  ...process.env,
  VIDEO_STUDIO_TEST_ROOT: testRoot,
  VIDEO_STUDIO_DATA_DIR: testRoot,
  VIDEO_STUDIO_CACHE_DIR: path.join(testRoot, ".cache"),
};
try {
  const { createTestFixtures } = await import("../tests/support/fixtures.mjs");
  createTestFixtures(testRoot);
  const result = spawnSync("pnpm", ["exec", "vp", "test", "run", ...process.argv.slice(2)], {
    cwd: sourceRoot,
    env,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  fs.rmSync(testRoot, { recursive: true, force: true });
}
