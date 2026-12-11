import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getPreviewImage } from "../scripts/editor-preview-image-cache.mjs";

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-preview-cache-")));
  await fs.mkdir(path.join(root, "assets"));
  return root;
}

test("preview image cache reuses unchanged PNGs and invalidates the HEIC pair", async (t) => {
  const root = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const png = path.join(root, "assets", "photo.png");
  const heic = path.join(root, "assets", "photo.HEIC");
  await fs.writeFile(png, "full-resolution-png");
  await fs.writeFile(heic, "original-heic");
  let generations = 0;
  const convert = async (source, target) => {
    generations += 1;
    assert.equal(source, png);
    await fs.writeFile(target, "scaled-png");
  };

  const first = await getPreviewImage(root, "assets/photo.png", { convert, cacheRoot: root });
  assert.equal(await getPreviewImage(root, "assets/photo.png", { convert, cacheRoot: root }), first);
  assert.equal(generations, 1);

  await fs.writeFile(png, "changed-full-resolution-png");
  const changedPng = await getPreviewImage(root, "assets/photo.png", { convert, cacheRoot: root });
  assert.notEqual(changedPng, first);
  assert.equal(generations, 2);

  await fs.writeFile(heic, "changed-original-heic");
  const refreshed = await getPreviewImage(root, "assets/photo.png", { convert, cacheRoot: root });
  assert.notEqual(refreshed, changedPng);
  assert.equal(generations, 3);
});

test("preview image cache rejects ambiguous HEIC source associations", async (t) => {
  const root = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, "assets", "photo.png"), "png");
  await fs.writeFile(path.join(root, "assets", "photo.heic"), "heic");
  await fs.writeFile(path.join(root, "assets", "photo.HEIF"), "heif");
  await assert.rejects(
    getPreviewImage(root, "assets/photo.png", { convert: async () => {}, cacheRoot: root }),
    /複数あります/,
  );
});

test("preview image cache refuses a symlinked cache directory", async (t) => {
  const root = await fixture();
  const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-preview-cache-outside-")));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(root, "assets", "photo.png"), "png");
  await fs.symlink(outside, path.join(root, "editor-preview-images"));
  await assert.rejects(getPreviewImage(root, "assets/photo.png", { cacheRoot: root }), /通常フォルダー/);
  assert.deepEqual(await fs.readdir(outside), []);
});

test("preview image cache rejects non-raster assets", async (t) => {
  const root = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await assert.rejects(
    getPreviewImage(root, "assets/samples/unsafe.svg"),
    (error) => error.statusCode === 415,
  );
});

test("preview image derivative bounds dimensions without changing the source", async (t) => {
  const root = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, "assets", "wide.png");
  const width = 2400;
  const height = 1200;
  const pixels = Buffer.alloc(width * height * 3);
  for (let offset = 0; offset < pixels.length; offset += 3) {
    pixels[offset] = 240;
    pixels[offset + 1] = 80;
    pixels[offset + 2] = 30;
  }
  await fs.writeFile(source, Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`), pixels]));
  const sourceSize = (await fs.stat(source)).size;
  const derivative = await getPreviewImage(root, "assets/wide.png", { cacheRoot: root });
  const header = await fs.readFile(derivative);
  assert.deepEqual([header.readUInt32BE(16), header.readUInt32BE(20)], [1920, 960]);
  assert.equal((await fs.stat(source)).size, sourceSize);
});
