import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { sourceRoot } from "../scripts/paths.mjs";

function symlinkedTemporaryDirectory(t, prefix) {
  if (process.platform === "win32") {
    t.skip("Windows temporary-directory symlink creation is not consistently available");
    return;
  }
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, "target");
  const alias = path.join(root, "tmp-alias");
  fs.mkdirSync(target);
  fs.symlinkSync(target, alias, "dir");
  const env = { ...process.env, TMPDIR: alias };
  const probe = spawnSync(
    process.execPath,
    ["-e", 'process.stdout.write(require("node:os").tmpdir())'],
    {
      encoding: "utf8",
      env,
    },
  );
  assert.equal(probe.status, 0, probe.stderr);
  if (probe.stdout !== alias || fs.realpathSync(alias) === alias) {
    t.skip("Node did not use the symlinked TMPDIR on this platform");
    return;
  }
  return { env };
}

test("node test runner canonicalizes a test root created through a symlinked TMPDIR", (t) => {
  const temporary = symlinkedTemporaryDirectory(t, "video-studio-runner-node-");
  if (!temporary) return;
  const result = spawnSync(
    process.execPath,
    ["scripts/run-node-tests.mjs", "tests/fixtures/runner-root.node.mjs"],
    { cwd: sourceRoot, encoding: "utf8", env: temporary.env },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});

test("vitest runner canonicalizes a test root created through a symlinked TMPDIR", (t) => {
  const temporary = symlinkedTemporaryDirectory(t, "video-studio-runner-vitest-");
  if (!temporary) return;
  const result = spawnSync(
    process.execPath,
    ["scripts/run-vitest.mjs", "src/editor/server/storage-root-runner.vitest.ts"],
    { cwd: sourceRoot, encoding: "utf8", env: temporary.env },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});
