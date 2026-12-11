import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { cacheRoot as defaultCacheRoot, ensurePrivateDirectory } from "./paths.mjs";
import { resolveAsset } from "../src/validate-plan.mjs";

const maxDimension = 1920;
const cleanupAfterMs = 30 * 24 * 60 * 60 * 1000;
let lastCleanup = 0;
const inFlight = new Map();

function runFfmpeg(source, target) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        source,
        "-vf",
        `scale=w='min(${maxDimension},iw)':h='min(${maxDimension},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`,
        "-frames:v",
        "1",
        "-update",
        "1",
        target,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      if (code === 0) resolve();
      else reject(new Error(`画像プレビューを生成できません。ffmpeg: ${stderr.slice(-500)}`));
    });
  });
}

async function findHeicSource(dataRoot, pngAsset) {
  const slash = pngAsset.lastIndexOf("/");
  const directory = path.join(dataRoot, pngAsset.slice(0, slash));
  const stem = path.basename(pngAsset, path.extname(pngAsset)).toLowerCase();
  const candidates = (await fs.readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && /\.(heic|heif)$/i.test(entry.name))
    .filter((entry) => path.basename(entry.name, path.extname(entry.name)).toLowerCase() === stem)
    .map((entry) => `${pngAsset.slice(0, slash + 1)}${entry.name}`);
  if (candidates.length > 1)
    throw new Error(`PNG素材に対応するHEIC原画像が複数あります: ${pngAsset}`);
  return candidates[0];
}

async function removeExpired(cacheDirectory, now) {
  if (now - lastCleanup < 60 * 60 * 1000) return;
  lastCleanup = now;
  let entries;
  try {
    entries = await fs.readdir(cacheDirectory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  await Promise.all(
    entries
      .filter((entry) => entry.isFile() && /^[a-f0-9]{64}\.png$/.test(entry.name))
      .map(async (entry) => {
        const file = path.join(cacheDirectory, entry.name);
        const stat = await fs.stat(file);
        if (now - stat.mtimeMs > cleanupAfterMs) await fs.rm(file, { force: true });
      }),
  );
}

async function ensureCacheDirectory(cacheRoot) {
  ensurePrivateDirectory(cacheRoot);
  await fs.mkdir(cacheRoot, { recursive: true });
  let directory = await fs.realpath(cacheRoot);
  for (const part of ["editor-preview-images"]) {
    const next = path.join(directory, part);
    try {
      await fs.mkdir(next);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    const stat = await fs.lstat(next);
    if (stat.isSymbolicLink() || !stat.isDirectory() || (await fs.realpath(next)) !== next) {
      throw new Error("プレビュー画像cacheは通常フォルダーである必要があります。");
    }
    directory = next;
  }
  return directory;
}

export async function getPreviewImage(
  dataRoot,
  asset,
  { convert = runFfmpeg, now = Date.now, cacheRoot = defaultCacheRoot } = {},
) {
  if (!/\.(png|jpe?g|webp)$/i.test(asset)) {
    const error = new Error("PNG、JPEG、WebP以外は縮小プレビューに対応していません。");
    error.statusCode = 415;
    throw error;
  }
  const source = resolveAsset(dataRoot, asset);
  const heicAsset = asset.toLowerCase().endsWith(".png")
    ? await findHeicSource(dataRoot, asset)
    : undefined;
  const heic = heicAsset ? resolveAsset(dataRoot, heicAsset) : undefined;
  const sourceStat = await fs.stat(source, { bigint: true });
  const heicStat = heic ? await fs.stat(heic, { bigint: true }) : undefined;
  const identity = [
    asset,
    sourceStat.dev,
    sourceStat.ino,
    sourceStat.size,
    sourceStat.mtimeNs,
    sourceStat.ctimeNs,
    heicAsset,
    heicStat?.dev,
    heicStat?.ino,
    heicStat?.size,
    heicStat?.mtimeNs,
    heicStat?.ctimeNs,
  ].join("\0");
  const key = crypto.createHash("sha256").update(identity).digest("hex");
  const cacheDirectory = await ensureCacheDirectory(cacheRoot);
  const output = path.join(cacheDirectory, `${key}.png`);
  await removeExpired(cacheDirectory, now());
  try {
    const cached = await fs.stat(output);
    if (cached.isFile()) return output;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const pending = inFlight.get(output);
  if (pending) return pending;
  const temporary = path.join(
    cacheDirectory,
    `${key}.${process.pid}.${crypto.randomUUID()}.tmp.png`,
  );
  const generation = convert(source, temporary)
    .then(() => fs.rename(temporary, output))
    .then(() => output)
    .catch(async (error) => {
      await fs.rm(temporary, { force: true });
      throw error;
    })
    .finally(() => inFlight.delete(output));
  inFlight.set(output, generation);
  return generation;
}
