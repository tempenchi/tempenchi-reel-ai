import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  cacheRoot,
  dataRoot,
  ensurePrivateDirectory,
  platformDataDirectory,
  sourceRoot,
} from "../scripts/paths.mjs";
import { migrateUserData } from "../scripts/migrate-user-data.mjs";
import { listProjectIds } from "../scripts/project-utils.mjs";

function temporaryDirectory(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test("runtime roots keep source, user data, and regenerable cache separate", () => {
  assert.notEqual(sourceRoot, dataRoot);
  assert.notEqual(sourceRoot, cacheRoot);
  assert.notEqual(dataRoot, cacheRoot);
  assert.ok(path.isAbsolute(sourceRoot));
  assert.ok(path.isAbsolute(dataRoot));
  assert.ok(path.isAbsolute(cacheRoot));
});

test("environment roots reject the source checkout and its children", (t) => {
  const root = temporaryDirectory("video-studio-root-validation-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [key, invalid] of [
    ["VIDEO_STUDIO_TEST_ROOT", sourceRoot],
    ["VIDEO_STUDIO_TEST_ROOT", path.join(sourceRoot, "temporary-data")],
    ["VIDEO_STUDIO_DATA_DIR", sourceRoot],
    ["VIDEO_STUDIO_DATA_DIR", path.join(sourceRoot, "projects")],
    ["VIDEO_STUDIO_CACHE_DIR", sourceRoot],
    ["VIDEO_STUDIO_CACHE_DIR", path.join(sourceRoot, "cache")],
  ]) {
    const env = {
      ...process.env,
      VIDEO_STUDIO_TEST_ROOT: "",
      VIDEO_STUDIO_DATA_DIR: path.join(root, "data"),
      VIDEO_STUDIO_CACHE_DIR: path.join(root, "cache"),
      [key]: invalid,
    };
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", 'import "./scripts/paths.mjs"'],
      {
        cwd: sourceRoot,
        env,
        stdio: "ignore",
      },
    );
    assert.notEqual(result.status, 0, `${key}=${invalid} should be rejected`);
  }
});

test("environment roots reject a symlinked ancestor", (t) => {
  const root = temporaryDirectory("video-studio-root-symlink-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, "target");
  const alias = path.join(root, "alias");
  fs.mkdirSync(target);
  fs.symlinkSync(target, alias, "dir");
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", 'import "./scripts/paths.mjs"'],
    {
      cwd: sourceRoot,
      env: {
        ...process.env,
        VIDEO_STUDIO_TEST_ROOT: "",
        VIDEO_STUDIO_DATA_DIR: path.join(root, "data"),
        VIDEO_STUDIO_CACHE_DIR: path.join(alias, "cache"),
      },
      stdio: "ignore",
    },
  );
  assert.notEqual(result.status, 0);
});

test("Windows data and cache use LOCALAPPDATA for large files", () => {
  const env = {
    APPDATA: "C:\\Users\\user\\AppData\\Roaming",
    LOCALAPPDATA: "C:\\Users\\user\\AppData\\Local",
  };
  assert.equal(
    platformDataDirectory("data", { platform: "win32", env, home: "C:\\Users\\user" }),
    "C:\\Users\\user\\AppData\\Local\\Video Studio\\Data",
  );
  assert.equal(
    platformDataDirectory("cache", { platform: "win32", env, home: "C:\\Users\\user" }),
    "C:\\Users\\user\\AppData\\Local\\Video Studio\\Cache",
  );
});

test("private data and cache roots restrict POSIX directory permissions", (t) => {
  if (process.platform === "win32") return t.skip("POSIX permissions are unavailable");
  const root = temporaryDirectory("video-studio-private-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ["data", "cache"]) {
    const directory = path.join(root, name);
    ensurePrivateDirectory(directory);
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
    const unsafe = path.join(root, `${name}-unsafe`);
    fs.mkdirSync(unsafe, { mode: 0o755 });
    assert.throws(() => ensurePrivateDirectory(unsafe), /permissions must be private/);
    assert.equal(fs.statSync(unsafe).mode & 0o777, 0o755);
  }
});

test("empty legacy roots are a no-op", (t) => {
  const root = temporaryDirectory("video-studio-migration-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const destination = path.join(root, "data");
  fs.mkdirSync(source);
  assert.deepEqual(migrateUserData({ from: source, to: destination }), []);
  assert.equal(fs.existsSync(destination), false);
});

test("an empty user data root lists no projects", (t) => {
  const root = temporaryDirectory("video-studio-empty-data-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(listProjectIds(root), []);
});

test("migration verifies copies, preserves sources, and is idempotent", (t) => {
  const root = temporaryDirectory("video-studio-migration-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "old-checkout");
  const destination = path.join(root, "user-data");
  const sourceFile = path.join(source, "projects", "demo", "edit-plan.json");
  fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
  fs.writeFileSync(sourceFile, '{"id":"demo"}\n');
  const output = path.join(source, "output");
  fs.mkdirSync(path.join(output, ".jobs"), { recursive: true });
  fs.mkdirSync(path.join(output, ".work"), { recursive: true });
  fs.writeFileSync(path.join(output, "finished.mp4"), "completed render");
  fs.writeFileSync(path.join(output, ".jobs", "active.json"), "active job state");
  fs.writeFileSync(path.join(output, ".jobs", "render.lock"), "pid=123");
  fs.writeFileSync(path.join(output, ".work", "preview.html"), "temporary render cache");
  assert.deepEqual(migrateUserData({ from: source, to: destination }), ["projects", "output"]);
  assert.equal(
    fs.readFileSync(path.join(destination, "projects/demo/edit-plan.json"), "utf8"),
    '{"id":"demo"}\n',
  );
  assert.equal(
    fs.readFileSync(path.join(destination, "output/finished.mp4"), "utf8"),
    "completed render",
  );
  assert.equal(fs.existsSync(path.join(destination, "output/.jobs")), false);
  assert.equal(fs.existsSync(path.join(destination, "output/.work")), false);
  assert.equal(fs.existsSync(path.join(source, "output/.jobs/active.json")), true);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(destination).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(destination, "output/finished.mp4")).mode & 0o777, 0o600);
  }
  assert.equal(fs.readFileSync(sourceFile, "utf8"), '{"id":"demo"}\n');
  assert.deepEqual(migrateUserData({ from: source, to: destination }), ["projects", "output"]);
});

test("migration stops on conflicting names without overwriting or copying", (t) => {
  const root = temporaryDirectory("video-studio-migration-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "old-checkout");
  const destination = path.join(root, "user-data");
  fs.mkdirSync(path.join(source, "projects", "one"), { recursive: true });
  fs.mkdirSync(path.join(source, "projects", "two"), { recursive: true });
  fs.mkdirSync(path.join(destination, "projects", "one"), { recursive: true });
  if (process.platform !== "win32") fs.chmodSync(destination, 0o700);
  fs.writeFileSync(path.join(source, "projects", "one", "edit-plan.json"), "source");
  fs.writeFileSync(path.join(source, "projects", "two", "edit-plan.json"), "must-not-copy");
  fs.writeFileSync(path.join(destination, "projects", "one", "edit-plan.json"), "existing");
  assert.throws(() => migrateUserData({ from: source, to: destination }), /destination conflict/);
  assert.equal(
    fs.readFileSync(path.join(destination, "projects/one/edit-plan.json"), "utf8"),
    "existing",
  );
  assert.equal(fs.existsSync(path.join(destination, "projects/two")), false);
});

test("migration rejects symbolic links without following them", (t) => {
  const root = temporaryDirectory("video-studio-migration-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "old-checkout");
  const destination = path.join(root, "user-data");
  fs.mkdirSync(path.join(source, "assets"), { recursive: true });
  fs.mkdirSync(path.join(root, "outside"));
  fs.symlinkSync(path.join(root, "outside"), path.join(source, "assets", "linked"), "dir");
  assert.throws(
    () => migrateUserData({ from: source, to: destination }),
    /symlinks are not allowed/,
  );
  assert.equal(fs.existsSync(destination), false);
});

test("migration rejects a symlinked destination ancestor before writing into the source", (t) => {
  const root = temporaryDirectory("video-studio-migration-symlink-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "old-checkout");
  const alias = path.join(root, "source-alias");
  fs.mkdirSync(path.join(source, "projects", "demo"), { recursive: true });
  fs.writeFileSync(path.join(source, "projects", "demo", "edit-plan.json"), "{}");
  fs.symlinkSync(source, alias, "dir");
  assert.throws(
    () => migrateUserData({ from: source, to: path.join(alias, "data") }),
    /cannot contain symbolic links/,
  );
  assert.equal(fs.existsSync(path.join(source, "data")), false);
});
