import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertEngineVersion, getTarget, installEngine, parseManifest, responseHasSpeakers, runManagedEngine, withEngine } from "../scripts/voicevox-engine.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const temporaryDirectory = async (prefix) => fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));

test("maps supported platforms and rejects Windows before installing", () => {
  assert.equal(getTarget("darwin", "arm64"), "macos-arm64");
  assert.equal(getTarget("darwin", "x64"), "macos-x64");
  assert.equal(getTarget("linux", "arm64"), "linux-cpu-arm64");
  assert.equal(getTarget("linux", "x64"), "linux-cpu-x64");
  assert.throws(() => getTarget("win32", "x64"), /macOSとLinux/);
});

test("accepts only the pinned Engine version before using it in paths", async (t) => {
  assert.equal(assertEngineVersion("0.26.2"), "0.26.2");
  assert.throws(() => assertEngineVersion("../0.26.2"), /未対応のVOICEVOX Engineバージョン/);
  const tempRoot = await temporaryDirectory("voicevox-version-test-");
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
  await assert.rejects(installEngine({ target: "linux-cpu-x64", rootDir: tempRoot, version: "../0.26.2" }), /未対応のVOICEVOX Engineバージョン/);
  await assert.rejects(fs.stat(path.join(tempRoot, "voicevox-engine")), { code: "ENOENT" });
  let healthChecks = 0;
  await assert.rejects(withEngine(() => assert.fail("editor must not run"), {
    target: "linux-cpu-x64",
    version: "../0.26.2",
    fetcher: async () => { healthChecks++; return new Response("[]"); },
  }), /未対応のVOICEVOX Engineバージョン/);
  assert.equal(healthChecks, 0);
});

test("accepts only the pinned one-file archive manifest", () => {
  assert.equal(parseManifest("engine.7z.001\n", "engine.7z.001"), "engine.7z.001");
  assert.throws(() => parseManifest("../engine.7z.001\n", "../engine.7z.001"));
  assert.throws(() => parseManifest("engine.7z.001\nother.7z.002\n", "engine.7z.001"));
  assert.throws(() => parseManifest("other.7z.001\n", "engine.7z.001"));
});

test("VOICEVOX readiness requires a successful non-empty speaker list", async () => {
  assert.equal(await responseHasSpeakers(new Response('[{"name":"speaker"}]')), true);
  assert.equal(await responseHasSpeakers(new Response("[]")), false);
  assert.equal(await responseHasSpeakers(new Response("[]", { status: 503 })), false);
  assert.equal(await responseHasSpeakers(new Response("invalid json")), false);
  const oversized = `[${JSON.stringify("speaker")},${" ".repeat(1024 * 1024)}]`;
  assert.equal(await responseHasSpeakers(new Response(oversized)), false);
});

test("install verifies both downloads and publishes only a complete engine", async (t) => {
  const tempRoot = await temporaryDirectory("voicevox-install-test-");
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
  const manifest = "test-engine.7z.001\n";
  const archive = Buffer.from("archive bytes");
  const testAssets = {
    "linux-cpu-x64": {
      manifest: { name: "test-manifest.txt", size: Buffer.byteLength(manifest), sha256: digest(manifest) },
      archive: { name: "test-engine.7z.001", size: archive.length, sha256: digest(archive) },
      directory: "linux-cpu-x64",
    },
  };
  const fetcher = async (url) => new Response(url.endsWith(".txt") ? manifest : archive);
  const extract = async (_archive, outputDir) => {
    const engineDir = path.join(outputDir, "linux-cpu-x64");
    await fs.mkdir(engineDir);
    await fs.writeFile(path.join(engineDir, "run"), "test executable");
  };
  const run = await installEngine({ target: "linux-cpu-x64", fetcher, extract, rootDir: tempRoot, version: "0.26.2", assetConfig: testAssets });
  assert.equal(await fs.readFile(run, "utf8"), "test executable");
  assert.equal((await fs.stat(run)).mode & 0o111, 0o111);
  assert.deepEqual(await fs.readdir(path.dirname(path.dirname(run))), ["linux-cpu-x64"]);
});

test("a checksum mismatch leaves no installed engine", async (t) => {
  const tempRoot = await temporaryDirectory("voicevox-checksum-test-");
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
  const manifest = "test-engine.7z.001\n";
  const testAssets = {
    "linux-cpu-x64": {
      manifest: { name: "test-manifest.txt", size: Buffer.byteLength(manifest), sha256: digest(manifest) },
      archive: { name: "test-engine.7z.001", size: 5, sha256: "0".repeat(64) },
      directory: "linux-cpu-x64",
    },
  };
  await assert.rejects(installEngine({
    target: "linux-cpu-x64",
    fetcher: async (url) => new Response(url.endsWith(".txt") ? manifest : "wrong"),
    extract: async () => assert.fail("extract must not run after checksum mismatch"),
    rootDir: tempRoot,
    version: "0.26.2",
    assetConfig: testAssets,
  }), /SHA-256/);
  await assert.rejects(fs.stat(path.join(tempRoot, "voicevox-engine", "0.26.2", "linux-cpu-x64")), { code: "ENOENT" });
});

test("download redirects are checked before following the next host", async (t) => {
  const tempRoot = await temporaryDirectory("voicevox-redirect-test-");
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
  const testAssets = {
    "linux-cpu-x64": {
      manifest: { name: "test-manifest.txt", size: 1, sha256: digest("x") },
      archive: { name: "test-engine.7z.001", size: 1, sha256: digest("x") },
      directory: "linux-cpu-x64",
    },
  };
  const requested = [];
  await assert.rejects(installEngine({
    target: "linux-cpu-x64",
    fetcher: async (url, options) => {
      requested.push({ url, redirect: options.redirect });
      return new Response(null, { status: 302, headers: { location: "https://example.com/engine.7z.txt" } });
    },
    rootDir: tempRoot,
    version: "0.26.2",
    assetConfig: testAssets,
  }), /ダウンロード先が想定外/);
  assert.equal(requested.length, 1);
  assert.equal(requested[0].redirect, "manual");
  assert.match(requested[0].url, /^https:\/\/github\.com\//);
});

function fakeEngine() {
  const child = new EventEmitter();
  child.pid = undefined;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = (signal) => {
    child.signalCode = signal;
    child.emit("close", null, signal);
  };
  return child;
}

for (const [signalName, expectedExitCode] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  test(`voicevox start preserves ${signalName} exit status`, async (t) => {
    const tempRoot = await temporaryDirectory("voicevox-start-signal-test-");
    t.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
    const run = path.join(tempRoot, "voicevox-engine", "0.26.2", "linux-cpu-x64", "run");
    await fs.mkdir(path.dirname(run), { recursive: true });
    await fs.writeFile(run, "test executable");
    const signalSource = new EventEmitter();
    const exitCodes = [];
    let child;
    await runManagedEngine({
      rootDir: tempRoot,
      target: "linux-cpu-x64",
      signalSource,
      setExitCode: (code) => exitCodes.push(code),
      fetcher: async () => new Response("[]"),
      spawnEngine: () => {
        child = fakeEngine();
        queueMicrotask(() => signalSource.emit(signalName));
        return child;
      },
    });
    assert.equal(child.signalCode, "SIGTERM");
    assert.deepEqual(exitCodes, [expectedExitCode]);
    assert.equal(signalSource.listenerCount("SIGINT"), 0);
    assert.equal(signalSource.listenerCount("SIGTERM"), 0);
  });
}

test("edit reuses an already-running external engine without stopping it", async () => {
  let launches = 0;
  let editorRuns = 0;
  const result = await withEngine(async () => ++editorRuns, {
    target: "linux-cpu-x64",
    fetcher: async () => new Response('[{"name":"speaker"}]'),
    spawnEngine: () => { launches++; return fakeEngine(); },
  });
  assert.equal(result, 1);
  assert.equal(launches, 0);
});

test("edit stops only the engine child it starts after the editor exits", async (t) => {
  const tempRoot = await temporaryDirectory("voicevox-lifecycle-test-");
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
  const run = path.join(tempRoot, "voicevox-engine", "0.26.2", "linux-cpu-x64", "run");
  await fs.mkdir(path.dirname(run), { recursive: true });
  await fs.writeFile(run, "test executable");
  let healthChecks = 0;
  let child;
  let editorRuns = 0;
  await withEngine(async () => ++editorRuns, {
    rootDir: tempRoot,
    target: "linux-cpu-x64",
    fetcher: async () => {
      healthChecks++;
      return new Response(healthChecks === 1 ? "[]" : '[{"name":"speaker"}]');
    },
    spawnEngine: () => { child = fakeEngine(); return child; },
  });
  assert.equal(editorRuns, 1);
  assert.equal(child.signalCode, "SIGTERM");
});

for (const [signalName, expectedExitCode] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  test(`edit cancels readiness and stops its child before returning on ${signalName}`, async (t) => {
    const tempRoot = await temporaryDirectory("voicevox-signal-test-");
    t.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
    const run = path.join(tempRoot, "voicevox-engine", "0.26.2", "linux-cpu-x64", "run");
    await fs.mkdir(path.dirname(run), { recursive: true });
    await fs.writeFile(run, "test executable");
    const signalSource = new EventEmitter();
    const exitCodes = [];
    let healthChecks = 0;
    let child;
    let editorRuns = 0;
    const result = await withEngine(() => ++editorRuns, {
      rootDir: tempRoot,
      target: "linux-cpu-x64",
      signalSource,
      setExitCode: (code) => exitCodes.push(code),
      fetcher: async (_url, { signal }) => {
        healthChecks++;
        if (healthChecks === 1) return new Response("[]");
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
      spawnEngine: () => {
        assert.equal(signalSource.listenerCount("SIGINT"), 1);
        assert.equal(signalSource.listenerCount("SIGTERM"), 1);
        child = fakeEngine();
        queueMicrotask(() => signalSource.emit(signalName));
        return child;
      },
    });
    assert.equal(result, undefined);
    assert.equal(editorRuns, 0);
    assert.equal(child.signalCode, "SIGTERM");
    assert.deepEqual(exitCodes, [expectedExitCode]);
    assert.equal(signalSource.listenerCount("SIGINT"), 0);
    assert.equal(signalSource.listenerCount("SIGTERM"), 0);
  });
}

for (const [signalName, expectedExitCode] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  test(`edit forwards ${signalName} during the editor session and preserves its exit status`, async (t) => {
    const tempRoot = await temporaryDirectory("voicevox-editor-signal-test-");
    t.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
    const run = path.join(tempRoot, "voicevox-engine", "0.26.2", "linux-cpu-x64", "run");
    await fs.mkdir(path.dirname(run), { recursive: true });
    await fs.writeFile(run, "test executable");
    const signalSource = new EventEmitter();
    const exitCodes = [];
    let healthChecks = 0;
    let child;
    let editorReceivedSignal = false;
    const setExitCode = (code) => exitCodes.push(code);
    const result = await withEngine(() => new Promise((resolve) => {
      signalSource.once(signalName, () => {
        editorReceivedSignal = true;
        setExitCode(1);
        resolve("editor exited");
      });
      queueMicrotask(() => signalSource.emit(signalName));
    }), {
      rootDir: tempRoot,
      target: "linux-cpu-x64",
      signalSource,
      setExitCode,
      fetcher: async () => {
        healthChecks++;
        return new Response(healthChecks === 1 ? "[]" : '[{"name":"speaker"}]');
      },
      spawnEngine: () => { child = fakeEngine(); return child; },
    });
    assert.equal(result, "editor exited");
    assert.equal(editorReceivedSignal, true);
    assert.equal(child.signalCode, "SIGTERM");
    assert.deepEqual(exitCodes, [1, expectedExitCode]);
    assert.equal(signalSource.listenerCount("SIGINT"), 0);
    assert.equal(signalSource.listenerCount("SIGTERM"), 0);
  });
}

test("edit remains available when the Engine is missing or cannot spawn", async (t) => {
  const tempRoot = await temporaryDirectory("voicevox-optional-test-");
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
  const noEngine = await withEngine(() => "continued", {
    rootDir: tempRoot,
    target: "linux-cpu-x64",
    fetcher: async () => new Response("[]"),
  });
  assert.equal(noEngine, "continued");

  const run = path.join(tempRoot, "voicevox-engine", "0.26.2", "linux-cpu-x64", "run");
  await fs.mkdir(path.dirname(run), { recursive: true });
  await fs.writeFile(run, "test executable");
  const spawnFailure = await withEngine(() => "continued", {
    rootDir: tempRoot,
    target: "linux-cpu-x64",
    fetcher: async () => new Response("[]"),
    spawnEngine: () => { throw new Error("spawn failed"); },
  });
  assert.equal(spawnFailure, "continued");
});
