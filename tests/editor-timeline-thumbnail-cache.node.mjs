import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createTimelineThumbnailService } from "../scripts/editor-timeline-thumbnail-cache.mjs";

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-timeline-thumbnails-")));
  await fs.mkdir(path.join(root, "assets"));
  const source = path.join(root, "assets", "clip.mp4");
  await fs.writeFile(source, "source bytes");
  const resolve = async (_root, asset) => {
    if (asset !== "assets/clip.mp4") throw new Error("missing asset");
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

test("persists thumbnails across service restarts and keys extraction and source fingerprints", async (t) => {
  const { root, source, resolve } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let generations = 0;
  const generate = async (_asset, _frame, target) => {
    generations += 1;
    await fs.writeFile(target, "jpeg bytes");
  };
  let service = createTimelineThumbnailService({ dataRoot: root,
    cacheRoot: root, resolve, generate });
  await service.get("assets/clip.mp4", 0, 30);
  await service.close();
  service = createTimelineThumbnailService({ dataRoot: root,
    cacheRoot: root, resolve, generate });
  await service.get("assets/clip.mp4", 0, 30);
  assert.equal(generations, 1);
  await service.get("assets/clip.mp4", 30, 30);
  await fs.writeFile(source, "changed source bytes");
  await service.get("assets/clip.mp4", 30, 30);
  assert.equal(generations, 3);
  await service.close();
});

test("deduplicates simultaneous keys and bounds queued generation", async (t) => {
  const { root, resolve } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let release;
  const gate = new Promise((done) => {
    release = done;
  });
  let started = 0;
  const service = createTimelineThumbnailService({
    dataRoot: root,
    cacheRoot: root,
    resolve,
    generate: async (_asset, _frame, target) => {
      started += 1;
      await gate;
      await fs.writeFile(target, "jpeg");
    },
  });
  const same1 = service.get("assets/clip.mp4", 0, 30);
  const same2 = service.get("assets/clip.mp4", 0, 30);
  const first = service.get("assets/clip.mp4", 30, 30);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  assert.equal(started, 2);
  const queued = [60, 90, 120, 150].map((frame) => service.get("assets/clip.mp4", frame, 30));
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  await assert.rejects(service.get("assets/clip.mp4", 180, 30), { statusCode: 429 });
  release();
  await Promise.all([same1, same2, first, ...queued]);
  await service.close();
});

test("keeps a generation failure as a fallback state", async (t) => {
  const { root, resolve } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let attempts = 0;
  const service = createTimelineThumbnailService({
    dataRoot: root,
    cacheRoot: root,
    resolve,
    generate: async () => {
      attempts += 1;
      throw new Error("broken media");
    },
  });
  await assert.rejects(service.get("assets/clip.mp4", 0, 30), /broken media/);
  await assert.rejects(service.get("assets/clip.mp4", 0, 30), /broken media/);
  assert.equal(attempts, 1);
  await service.close();
});

test("rejects queued work and waits for active generation during shutdown", async (t) => {
  const { root, resolve } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let release;
  let started = 0;
  const gate = new Promise((done) => {
    release = done;
  });
  const service = createTimelineThumbnailService({
    dataRoot: root,
    cacheRoot: root,
    resolve,
    generate: async (_asset, _frame, target) => {
      started += 1;
      await gate;
      await fs.writeFile(target, "jpeg");
    },
  });
  const active = Promise.allSettled([
    service.get("assets/clip.mp4", 0, 30),
    service.get("assets/clip.mp4", 30, 30),
  ]);
  for (let attempt = 0; attempt < 100 && started < 2; attempt += 1)
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  assert.equal(started, 2);
  const queuedResult = service.get("assets/clip.mp4", 60, 30).then(
    () => undefined,
    (error) => error,
  );
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  const closing = service.close();
  assert.match((await queuedResult).message, /stopped/);
  release();
  assert.deepEqual((await active).map((result) => result.status), ["fulfilled", "fulfilled"]);
  await closing;
});
