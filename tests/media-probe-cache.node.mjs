import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createMediaProbeCache } from "../src/media-probe-cache.mjs";

test("media probe cache reuses unchanged files and invalidates on change or deletion", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "media-probe-cache-"));
  const file = path.join(directory, "media.mp4");
  await fs.writeFile(file, "one");
  let probes = 0;
  const cache = createMediaProbeCache({ probe: async () => ({ probe: ++probes }) });
  try {
    assert.deepEqual(await cache.get(file), { probe: 1 });
    assert.deepEqual(await cache.get(file), { probe: 1 });
    assert.equal(probes, 1);
    await fs.writeFile(file, "a different file");
    assert.deepEqual(await cache.get(file), { probe: 2 });
    assert.equal(probes, 2);
    await fs.rm(file);
    await assert.rejects(cache.get(file));
    assert.equal(probes, 2);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("parallel requests share one cold probe and failed probes are retried", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "media-probe-cache-"));
  const file = path.join(directory, "media.mp4");
  await fs.writeFile(file, "media");
  let probes = 0;
  let release;
  let startProbe;
  const started = new Promise((resolve) => {
    startProbe = resolve;
  });
  const cache = createMediaProbeCache({
    probe: async () => {
      probes += 1;
      startProbe();
      if (probes === 1)
        await new Promise((resolve) => {
          release = resolve;
        });
      if (probes === 2) throw new Error("bad media");
      return { duration: 1 };
    },
  });
  try {
    const first = cache.get(file);
    const second = cache.get(file);
    await started;
    assert.equal(probes, 1);
    release();
    assert.deepEqual(await Promise.all([first, second]), [{ duration: 1 }, { duration: 1 }]);
    await cache.clear();
    await assert.rejects(cache.get(file), /bad media/);
    assert.deepEqual(await cache.get(file), { duration: 1 });
    assert.equal(probes, 3);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("a file changed during a cold probe is rejected and never cached", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "media-probe-cache-"));
  const file = path.join(directory, "media.mp4");
  await fs.writeFile(file, "before");
  let probes = 0;
  const cache = createMediaProbeCache({
    probe: async () => {
      probes += 1;
      if (probes === 1) await fs.writeFile(file, "changed while probing");
      return { probe: probes };
    },
  });
  try {
    await assert.rejects(cache.get(file), /changed while probing/);
    assert.deepEqual(await cache.get(file), { probe: 2 });
    assert.equal(probes, 2);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("LRU evicts the least recently used entry and bounds concurrent probes", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "media-probe-cache-"));
  const files = ["a", "b", "c"].map((name) => path.join(directory, name));
  for (const file of files) await fs.writeFile(file, file);
  const counts = new Map();
  let active = 0;
  let maxActive = 0;
  const cache = createMediaProbeCache({
    maxEntries: 2,
    maxConcurrent: 2,
    probe: async (file) => {
      counts.set(path.basename(file), (counts.get(path.basename(file)) ?? 0) + 1);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { file };
    },
  });
  try {
    await Promise.all(files.map((file) => cache.get(file)));
    assert.equal(maxActive, 2);
    await cache.get(files[1]);
    await cache.get(files[2]);
    await cache.get(files[0]);
    assert.equal(counts.get("a"), 2);
    assert.equal(counts.get("b"), 1);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("166 cold assets complete through bounded concurrency and are all warm-cache hits", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "media-probe-cache-"));
  const files = Array.from({ length: 166 }, (_, index) => path.join(directory, `asset-${index}`));
  await Promise.all(files.map((file) => fs.writeFile(file, "media")));
  let probes = 0;
  let active = 0;
  let maxActive = 0;
  const cache = createMediaProbeCache({
    maxEntries: 200,
    maxConcurrent: 4,
    probe: async () => {
      probes += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setImmediate(resolve));
      active -= 1;
      return { duration: 1 };
    },
  });
  try {
    await Promise.all(files.map((file) => cache.get(file)));
    assert.equal(probes, 166);
    assert.equal(maxActive, 4);
    await Promise.all(files.map((file) => cache.get(file)));
    assert.equal(probes, 166);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
