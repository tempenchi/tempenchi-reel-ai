import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vite-plus/test";
import { resolveSafeAssetFile } from "./asset-path.js";

async function withRepository(run: (dataRoot: string) => Promise<void>): Promise<void> {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-asset-path-"));
  try {
    await run(dataRoot);
  } finally {
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
}

it("resolves a regular allowlisted asset and returns a stat fingerprint", async () => {
  await withRepository(async (dataRoot) => {
    const file = path.join(await fs.realpath(dataRoot), "assets", "travel", "station.mp4");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "video-bytes");

    await expect(
      resolveSafeAssetFile(dataRoot, "assets/travel/station.mp4"),
    ).resolves.toMatchObject({
      asset: "assets/travel/station.mp4",
      kind: "video",
      extension: ".mp4",
      file,
      realPath: file,
      size: 11,
    });
  });
});

it("rejects unsafe, unsupported, and missing assets with explicit status codes", async () => {
  await withRepository(async (dataRoot) => {
    const assetsRoot = path.join(dataRoot, "assets");
    await fs.mkdir(assetsRoot);
    await fs.writeFile(path.join(assetsRoot, "clip.avi"), "unsupported");

    await expect(resolveSafeAssetFile(dataRoot, "assets/../secret.mp4")).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(resolveSafeAssetFile(dataRoot, "assets/clip.avi")).rejects.toMatchObject({
      statusCode: 415,
    });
    await expect(resolveSafeAssetFile(dataRoot, "assets/missing.mp4")).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});

it("rejects symlinks at the assets root, intermediate folders, and target file", async () => {
  await withRepository(async (dataRoot) => {
    const assetsRoot = path.join(dataRoot, "assets");
    const outside = path.join(dataRoot, "outside");
    await fs.mkdir(path.join(assetsRoot, "inside"), { recursive: true });
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, "clip.mp4"), "outside");
    await fs.writeFile(path.join(assetsRoot, "inside", "real.mp4"), "inside");
    await fs.symlink(outside, path.join(assetsRoot, "linked-folder"), "dir");
    await fs.symlink(
      path.join(assetsRoot, "inside", "real.mp4"),
      path.join(assetsRoot, "linked-file.mp4"),
    );

    await expect(
      resolveSafeAssetFile(dataRoot, "assets/linked-folder/clip.mp4"),
    ).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(resolveSafeAssetFile(dataRoot, "assets/linked-file.mp4")).rejects.toMatchObject({
      statusCode: 400,
    });

    const linkedRepo = path.join(dataRoot, "linked-repo");
    await fs.mkdir(linkedRepo);
    await fs.symlink(assetsRoot, path.join(linkedRepo, "assets"), "dir");
    await expect(resolveSafeAssetFile(linkedRepo, "assets/inside/real.mp4")).rejects.toMatchObject({
      statusCode: 400,
    });
  });
});
