import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVideoProxyService } from "../scripts/editor-video-proxy.mjs";

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-video-proxy-")));
  await fs.mkdir(path.join(root, "assets"));
  const source = path.join(root, "assets", "clip.mp4");
  await fs.writeFile(source, "source bytes");
  const resolve = async (_root, asset) => {
    if (asset !== "assets/clip.mp4") throw Object.assign(new Error("missing"), { statusCode: 404 });
    const stat = await fs.stat(source, { bigint: true });
    return {
      asset,
      kind: "video",
      file: source,
      device: String(stat.dev),
      inode: String(stat.ino),
      size: Number(stat.size),
      mtimeNs: String(stat.mtimeNs),
      ctimeNs: String(stat.ctimeNs),
    };
  };
  return { root, source, resolve };
}

function validProxy() {
  return { streams: [{ codec_type: "video", codec_name: "h264" }], format: { duration: "3.5" } };
}

test("video proxy exposes sanitized conversion diagnostics through status", async (t) => {
  const { root, resolve } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const service = createVideoProxyService({ dataRoot: root,
    cacheRoot: root, resolve });
  t.after(() => service.close());
  let status;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    status = await service.status("assets/clip.mp4");
    if (status.state === "failed") break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  }
  assert.equal(status?.state, "failed");
  assert.match(status.error, /ffmpeg: input media data is invalid/);
  assert.equal(status.error.includes(root), false);
});

test("video proxy reuses identical fingerprints and invalidates changed sources", async (t) => {
  const { root, source, resolve } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let generations = 0;
  const service = createVideoProxyService({
    dataRoot: root,
    cacheRoot: root,
    resolve,
    generate: async (_root, _asset, _fingerprint, target) => {
      generations += 1;
      await fs.writeFile(target, Buffer.alloc(100));
    },
    probe: async () => validProxy(),
  });
  t.after(() => service.close());
  const first = await service.status("assets/clip.mp4");
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  assert.equal((await service.status("assets/clip.mp4")).state, "ready");
  assert.equal(first.state, "processing");
  assert.equal(generations, 1);
  await fs.writeFile(source, "changed source bytes");
  assert.equal((await service.status("assets/clip.mp4")).state, "processing");
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  assert.equal(generations, 2);
});

test("video proxy closes a cache handle when stat fails and preserves the stat error", async (t) => {
  const { root, resolve } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const service = createVideoProxyService({
    dataRoot: root,
    cacheRoot: root,
    resolve,
    generate: async (_root, _asset, _fingerprint, target) =>
      fs.writeFile(target, Buffer.alloc(2048)),
    probe: async () => validProxy(),
  });
  t.after(() => service.close());
  await service.status("assets/clip.mp4");
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  assert.equal((await service.status("assets/clip.mp4")).state, "ready");

  const originalOpen = fs.open;
  const statError = Object.assign(new Error("stat failed"), { code: "EIO" });
  const closeError = new Error("close failed");
  let closeCalls = 0;
  fs.open = async (...args) => {
    const handle = await originalOpen(...args);
    handle.stat = async () => {
      throw statError;
    };
    const close = handle.close.bind(handle);
    handle.close = async () => {
      closeCalls += 1;
      await close();
      throw closeError;
    };
    return handle;
  };
  try {
    await assert.rejects(service.getFile("assets/clip.mp4"), (error) => error === statError);
  } finally {
    fs.open = originalOpen;
  }
  assert.equal(closeCalls, 1);
});

test("video proxy reports a missing cache file and marks the entry failed", async (t) => {
  const { root, resolve } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const service = createVideoProxyService({
    dataRoot: root,
    cacheRoot: root,
    resolve,
    generate: async (_root, _asset, _fingerprint, target) =>
      fs.writeFile(target, Buffer.alloc(2048)),
    probe: async () => validProxy(),
  });
  t.after(() => service.close());
  await service.status("assets/clip.mp4");
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  const ready = await service.getFile("assets/clip.mp4");
  assert.ok(ready);
  await ready.handle.close();
  await fs.rm(ready.path);

  assert.equal(await service.getFile("assets/clip.mp4"), undefined);
  const missing = await service.status("assets/clip.mp4");
  assert.equal(missing.state, "failed");
  assert.match(missing.error, /cacheが見つかりません/);
});

test("video proxy deduplicates concurrent requests and regenerates broken cache files", async (t) => {
  const { root, resolve } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let generations = 0;
  const service = createVideoProxyService({
    dataRoot: root,
    cacheRoot: root,
    resolve,
    generate: async (_root, _asset, _fingerprint, target) => {
      generations += 1;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
      await fs.writeFile(target, Buffer.alloc(2048));
    },
    probe: async () => validProxy(),
  });
  t.after(() => service.close());
  await Promise.all([service.status("assets/clip.mp4"), service.status("assets/clip.mp4")]);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));
  const ready = await service.status("assets/clip.mp4");
  assert.equal(ready.state, "ready");
  const file = await service.getFile("assets/clip.mp4");
  assert.ok(file);
  await file.handle.close();
  await fs.writeFile(file.path, Buffer.alloc(2048));
  let restartProbes = 0;
  const restarted = createVideoProxyService({
    dataRoot: root,
    cacheRoot: root,
    resolve,
    generate: async (_root, _asset, _fingerprint, target) => {
      generations += 1;
      await fs.writeFile(target, Buffer.alloc(2048));
    },
    probe: async () => {
      if (restartProbes++ === 0) throw new Error("damaged cache");
      return validProxy();
    },
  });
  t.after(() => restarted.close());
  assert.ok(["processing", "ready"].includes((await restarted.status("assets/clip.mp4")).state));
  let regenerated;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    regenerated = await restarted.status("assets/clip.mp4");
    if (regenerated.state === "ready" || regenerated.state === "failed") break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  }
  assert.equal(regenerated?.state, "ready", regenerated?.error);
  assert.equal(generations, 2);
  const cachedFile = await restarted.getFile("assets/clip.mp4");
  await cachedFile.handle.close();
  const cacheDirectory = path.dirname(cachedFile.path);
  const cacheKey = path.basename(cachedFile.path, ".mp4");
  await fs.rm(cachedFile.path);
  const staleLock = path.join(cacheDirectory, `${cacheKey}.lock`);
  await fs.writeFile(staleLock, "stale lock");
  const staleDate = new Date(Date.now() - 11 * 60 * 1000);
  await fs.utimes(staleLock, staleDate, staleDate);
  const recovered = createVideoProxyService({
    dataRoot: root,
    cacheRoot: root,
    resolve,
    generate: async (_root, _asset, _fingerprint, target) => {
      generations += 1;
      await fs.writeFile(target, Buffer.alloc(2048));
    },
    probe: async () => validProxy(),
  });
  t.after(() => recovered.close());
  await recovered.status("assets/clip.mp4");
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  assert.equal((await recovered.status("assets/clip.mp4")).state, "ready");
  assert.equal(generations, 3);
});

test("video proxy promotes a queued background job when its clip is requested interactively", async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-video-proxy-priority-")));
  await fs.mkdir(path.join(root, "assets"));
  const assets = new Map();
  for (const name of ["first", "background", "focused"]) {
    const file = path.join(root, "assets", `${name}.mp4`);
    await fs.writeFile(file, name);
    assets.set(`assets/${name}.mp4`, file);
  }
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const resolve = async (_root, asset) => {
    const file = assets.get(asset);
    if (!file) throw Object.assign(new Error("missing"), { statusCode: 404 });
    const stat = await fs.stat(file, { bigint: true });
    return {
      asset,
      kind: "video",
      file,
      device: String(stat.dev),
      inode: String(stat.ino),
      size: Number(stat.size),
      mtimeNs: String(stat.mtimeNs),
      ctimeNs: String(stat.ctimeNs),
    };
  };
  let releaseFirst;
  const firstGate = new Promise((resolvePromise) => {
    releaseFirst = resolvePromise;
  });
  const started = [];
  const service = createVideoProxyService({
    dataRoot: root,
    cacheRoot: root,
    resolve,
    generate: async (_root, asset, _fingerprint, target) => {
      started.push(asset);
      if (asset === "assets/first.mp4") await firstGate;
      await fs.writeFile(target, Buffer.alloc(2048));
    },
    probe: async () => validProxy(),
  });
  t.after(() => service.close());
  await service.status("assets/first.mp4");
  while (started.length === 0) await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  await service.status("assets/background.mp4");
  await service.status("assets/focused.mp4");
  await service.status("assets/focused.mp4", { priority: true });
  releaseFirst();
  for (let attempt = 0; attempt < 100 && started.length < 3; attempt += 1) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  assert.deepEqual(started, ["assets/first.mp4", "assets/focused.mp4", "assets/background.mp4"]);
});

test("video proxy shares cold-cache validation across concurrent status requests", async (t) => {
  const { root, resolve } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const seed = createVideoProxyService({
    dataRoot: root,
    cacheRoot: root,
    resolve,
    generate: async (_root, _asset, _fingerprint, target) =>
      fs.writeFile(target, Buffer.alloc(2048)),
    probe: async () => validProxy(),
  });
  await seed.status("assets/clip.mp4");
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  await seed.close();

  let probes = 0;
  const restarted = createVideoProxyService({
    dataRoot: root,
    cacheRoot: root,
    resolve,
    generate: async () => assert.fail("valid cache should be reused"),
    probe: async () => {
      probes += 1;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
      return validProxy();
    },
  });
  t.after(() => restarted.close());
  const results = await Promise.all(
    Array.from({ length: 8 }, () => restarted.status("assets/clip.mp4")),
  );
  assert.equal(probes, 1);
  assert.ok(results.every((result) => result.state === "ready"));
});

test("video proxy cancellation invalidates resolving status and retry starts fresh work", async (t) => {
  const { root, resolve } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let releaseResolve;
  let didResolve;
  const resolverStarted = new Promise((resolvePromise) => {
    didResolve = resolvePromise;
  });
  const deferredResolve = new Promise((resolvePromise) => {
    releaseResolve = resolvePromise;
  });
  let deferFirstResolve = true;
  let generations = 0;
  const service = createVideoProxyService({
    dataRoot: root,
    cacheRoot: root,
    resolve: async (...args) => {
      if (deferFirstResolve) {
        deferFirstResolve = false;
        didResolve();
        await deferredResolve;
      }
      return resolve(...args);
    },
    generate: async (_root, _asset, _fingerprint, target) => {
      generations += 1;
      await fs.writeFile(target, Buffer.alloc(2048));
    },
    probe: async () => validProxy(),
  });
  t.after(() => service.close());

  const cancelledStatus = service.status("assets/clip.mp4");
  await resolverStarted;
  await service.cancel("assets/clip.mp4");
  releaseResolve();
  assert.equal((await cancelledStatus).state, "cancelled");
  assert.equal(generations, 0);

  await service.status("assets/clip.mp4", { retry: true });
  let retried;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    retried = await service.status("assets/clip.mp4");
    if (retried.state === "ready" || retried.state === "failed") break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  assert.equal(retried?.state, "ready", retried?.error);
  assert.equal(generations, 1);
});

test("video proxy queue limit reports failure and cancellation stops active generation", async (t) => {
  const { root, source, resolve } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let started;
  const didStart = new Promise((resolvePromise) => {
    started = resolvePromise;
  });
  const service = createVideoProxyService({
    dataRoot: root,
    cacheRoot: root,
    resolve,
    queueLimit: 1,
    generate: async (_root, _asset, _fingerprint, target, _timeout, signal) => {
      started();
      await new Promise((resolvePromise, reject) => {
        signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      });
      await fs.writeFile(target, Buffer.alloc(2048));
    },
    probe: async () => validProxy(),
  });
  t.after(() => service.close());
  await service.status("assets/clip.mp4");
  await didStart;
  await fs.writeFile(source, "another fingerprint");
  assert.equal((await service.status("assets/clip.mp4")).state, "pending");
  await fs.writeFile(source, "third fingerprint");
  assert.equal((await service.status("assets/clip.mp4")).state, "failed");
  await service.cancel("assets/clip.mp4");
  await service.close();
});

test("video proxy shutdown cancels queued and running work; unsafe symlink sources are rejected", async (t) => {
  const { root, source } = await fixture();
  const outside = path.join(root, "outside.mp4");
  await fs.writeFile(outside, "outside");
  await fs.rm(source);
  await fs.symlink(outside, source);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const service = createVideoProxyService({ dataRoot: root, cacheRoot: root });
  t.after(() => service.close());
  await assert.rejects(service.status("assets/clip.mp4"), /シンボリックリンク/);

  await fs.rm(source);
  await fs.writeFile(source, crypto.randomBytes(16));
  const second = createVideoProxyService({
    dataRoot: root,
    cacheRoot: root,
    generate: async (_root, _asset, _fingerprint, _target, _timeout, signal) =>
      new Promise((_resolvePromise, reject) => {
        if (signal.aborted) reject(new Error("cancelled"));
        else signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      }),
    probe: async () => validProxy(),
  });
  await second.status("assets/clip.mp4");
  await second.close();
  assert.equal((await second.status("assets/clip.mp4")).state, "cancelled");
});
