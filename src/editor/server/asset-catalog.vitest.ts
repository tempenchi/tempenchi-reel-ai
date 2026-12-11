import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vite-plus/test";
import {
  classifyAssetExtension,
  isSafeAssetPath,
  type AssetCatalog,
} from "../shared/asset-types.js";
import { getAssetCatalog, scanAssetCatalog } from "./asset-catalog.js";

async function withRepository(run: (dataRoot: string) => Promise<void>): Promise<void> {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-assets-"));
  try {
    await run(dataRoot);
  } finally {
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
}

it("classifies the shared media allowlist and rejects unsafe asset paths", () => {
  const cases: Array<[string, string]> = [
    [".mp4", "video"],
    [".mov", "video"],
    [".webm", "video"],
    [".m4v", "video"],
    [".mkv", "video"],
    [".png", "image"],
    [".jpg", "image"],
    [".jpeg", "image"],
    [".webp", "image"],
    [".svg", "image"],
    [".gif", "image"],
    [".wav", "audio"],
    [".mp3", "audio"],
    [".m4a", "audio"],
    [".aac", "audio"],
    [".flac", "audio"],
    [".ogg", "audio"],
  ];
  for (const [extension, kind] of cases) expect(classifyAssetExtension(extension)).toBe(kind);
  expect(classifyAssetExtension(".avi")).toBeUndefined();
  expect(classifyAssetExtension(".MP4")).toBe("video");

  expect(isSafeAssetPath("assets")).toBe(false);
  expect(isSafeAssetPath("assets", true)).toBe(true);
  expect(isSafeAssetPath("assets/travel/scene.mp4")).toBe(true);
  for (const pathValue of [
    "/assets/scene.mp4",
    "assets/../secret.mp4",
    "assets//scene.mp4",
    "assets/./scene.mp4",
    "assets\\scene.mp4",
    "assets/bad%name.mp4",
    "assets/bad#name.mp4",
    "assets/bad?name.mp4",
    "https://example.test/movie.mp4",
    "assets/with\u0000null.mp4",
  ]) {
    expect(isSafeAssetPath(pathValue)).toBe(false);
  }
});

it("recursively lists only safe allowlisted files and includes full folder paths", async () => {
  await withRepository(async (dataRoot) => {
    const assetsRoot = path.join(dataRoot, "assets");
    await fs.mkdir(path.join(assetsRoot, "travel", "day-one"), { recursive: true });
    await fs.writeFile(path.join(assetsRoot, "travel", "day-one", "station.MP4"), "video");
    await fs.writeFile(path.join(assetsRoot, "cover.webp"), "image");
    await fs.writeFile(path.join(assetsRoot, "voice.wav"), "audio");
    await fs.writeFile(path.join(assetsRoot, "ignore.avi"), "unsupported");
    await fs.mkdir(path.join(assetsRoot, "bad#folder"));
    await fs.writeFile(path.join(assetsRoot, "bad#folder", "hidden.mp4"), "unsafe path");
    await fs.writeFile(path.join(assetsRoot, "bad%name.jpg"), "unsafe path");

    const catalog = await scanAssetCatalog(dataRoot);
    expect(catalog.truncated).toBe(false);
    expect(catalog.assets).toEqual([
      { asset: "assets/cover.webp", kind: "image", extension: ".webp" },
      { asset: "assets/travel/day-one/station.MP4", kind: "video", extension: ".mp4" },
      { asset: "assets/voice.wav", kind: "audio", extension: ".wav" },
    ]);
    expect(catalog.folders).toEqual(["assets", "assets/travel", "assets/travel/day-one"]);
  });
});

it("omits child symlinks and rejects an assets root symlink", async () => {
  await withRepository(async (dataRoot) => {
    const assetsRoot = path.join(dataRoot, "assets");
    const outside = path.join(dataRoot, "outside");
    await fs.mkdir(assetsRoot);
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, "secret.mp4"), "outside");
    await fs.symlink(outside, path.join(assetsRoot, "linked-folder"), "dir");
    await fs.symlink(path.join(outside, "secret.mp4"), path.join(assetsRoot, "linked-file.mp4"));

    const catalog = await scanAssetCatalog(dataRoot);
    expect(catalog.assets).toEqual([]);
    expect(catalog.folders).toEqual(["assets"]);

    const rootWithSymlink = path.join(dataRoot, "symlink-root");
    await fs.mkdir(rootWithSymlink);
    await fs.symlink(assetsRoot, path.join(rootWithSymlink, "assets"), "dir");
    await expect(scanAssetCatalog(rootWithSymlink)).rejects.toThrow(/シンボリックリンク/);
  });
});

it("marks catalogs truncated at the scan limit, deadline, or unreadable subtree", async () => {
  await withRepository(async (dataRoot) => {
    const assetsRoot = path.join(dataRoot, "assets");
    await fs.mkdir(path.join(assetsRoot, "blocked"), { recursive: true });
    await fs.writeFile(path.join(assetsRoot, "root.mp4"), "video");
    await fs.writeFile(path.join(assetsRoot, "blocked", "nested.png"), "image");

    const limited = await scanAssetCatalog(dataRoot, { maxScanEntries: 1 });
    expect(limited.truncated).toBe(true);

    let clock = 0;
    const expired = await scanAssetCatalog(dataRoot, { deadlineMs: 1, now: () => (clock += 2) });
    expect(expired.truncated).toBe(true);

    const unreadable = await scanAssetCatalog(dataRoot, {
      openDirectory: async (directory) => {
        if (String(directory).endsWith("blocked")) throw new Error("permission denied");
        return fs.opendir(directory);
      },
    });
    expect(unreadable.truncated).toBe(true);
  });
});

it("continues scanning accessible siblings when a subtree fails", async () => {
  await withRepository(async (dataRoot) => {
    const assetsRoot = path.join(dataRoot, "assets");
    await fs.mkdir(path.join(assetsRoot, "a-good"), { recursive: true });
    await fs.mkdir(path.join(assetsRoot, "z-blocked"), { recursive: true });
    await fs.writeFile(path.join(assetsRoot, "a-good", "clip.mp4"), "video");
    await fs.writeFile(path.join(assetsRoot, "z-blocked", "hidden.png"), "image");

    const catalog = await scanAssetCatalog(dataRoot, {
      openDirectory: async (directory) => {
        if (String(directory).endsWith("z-blocked")) throw new Error("permission denied");
        return fs.opendir(directory);
      },
    });

    expect(catalog.truncated).toBe(true);
    expect(catalog.assets).toEqual([
      { asset: "assets/a-good/clip.mp4", kind: "video", extension: ".mp4" },
    ]);
    expect(catalog.folders).toContain("assets/a-good");
  });
});

it("returns an empty complete catalog when assets is absent and reports an invalid root", async () => {
  await withRepository(async (dataRoot) => {
    expect(await scanAssetCatalog(dataRoot)).toEqual({
      assets: [],
      folders: ["assets"],
      truncated: false,
    });
    await fs.writeFile(path.join(dataRoot, "assets"), "not a directory");
    await assert.rejects(scanAssetCatalog(dataRoot), /通常のフォルダー/);
  });
});

it("coalesces concurrent refresh requests into one scan", async () => {
  let resolveScan: ((catalog: AssetCatalog) => void) | undefined;
  const result = { assets: [], folders: ["assets"], truncated: false } satisfies AssetCatalog;
  const scanResult = new Promise<AssetCatalog>((resolve) => {
    resolveScan = resolve;
  });
  let scanCount = 0;
  const scan = async () => {
    scanCount += 1;
    return scanResult;
  };
  const dataRoot = path.join(os.tmpdir(), `asset-catalog-refresh-${process.pid}-${Date.now()}`);

  const first = getAssetCatalog(dataRoot, true, scan);
  const second = getAssetCatalog(dataRoot, true, scan);
  const third = getAssetCatalog(dataRoot, false, scan);
  expect(second).toBe(first);
  expect(third).toBe(first);
  expect(scanCount).toBe(1);

  resolveScan!(result);
  expect(await Promise.all([first, second, third])).toEqual([result, result, result]);
  expect(scanCount).toBe(1);
});
