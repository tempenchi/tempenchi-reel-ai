import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const sourceRoot = fs.realpathSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
);

export function platformDataDirectory(
  kind,
  { platform = process.platform, env = process.env, home = os.homedir() } = {},
) {
  const join = platform === "win32" ? path.win32.join : path.join;
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || join(home, "AppData", "Local");
    return join(base, "Video Studio", kind === "cache" ? "Cache" : "Data");
  }
  if (platform === "darwin") {
    return join(
      home,
      "Library",
      kind === "cache" ? "Caches" : "Application Support",
      "Video Studio",
    );
  }
  const base =
    kind === "cache"
      ? env.XDG_CACHE_HOME || join(home, ".cache")
      : env.XDG_DATA_HOME || join(home, ".local", "share");
  return join(base, "video-studio");
}

export function resolveStorageRoot(directory, label = "data/cache") {
  const resolved = path.resolve(directory);
  const relativeToSource = path.relative(sourceRoot, resolved);
  if (
    !relativeToSource ||
    (!relativeToSource.startsWith(`..${path.sep}`) &&
      relativeToSource !== ".." &&
      !path.isAbsolute(relativeToSource))
  ) {
    throw new Error(`${label} root must be outside the source checkout`);
  }
  const root = path.parse(resolved).root;
  let current = root;
  for (const segment of resolved.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const info = fs.lstatSync(current);
      if (info.isSymbolicLink()) throw new Error(`${label} root cannot contain symbolic links`);
      if (!info.isDirectory()) throw new Error(`${label} root ancestors must be directories`);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      break;
    }
  }
  return resolved;
}

export function ensurePrivateDirectory(directory) {
  const resolved = resolveStorageRoot(directory);
  let exists = true;
  try {
    const info = fs.lstatSync(resolved);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error("data/cache root must be a regular directory");
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    exists = false;
  }
  if (!exists) fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  resolveStorageRoot(resolved);
  const info = fs.lstatSync(resolved);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("data/cache root must be a regular directory");
  }
  if (
    process.platform !== "win32" &&
    ((info.mode & 0o077) !== 0 || (info.mode & 0o700) !== 0o700)
  ) {
    throw new Error("existing data/cache root permissions must be private; set mode 0700");
  }
}

export const dataRoot = resolveStorageRoot(
  process.env.VIDEO_STUDIO_TEST_ROOT ||
    process.env.VIDEO_STUDIO_DATA_DIR ||
    platformDataDirectory("data"),
  "data",
);
export const cacheRoot = resolveStorageRoot(
  process.env.VIDEO_STUDIO_CACHE_DIR ||
    (process.env.VIDEO_STUDIO_TEST_ROOT
      ? path.join(dataRoot, ".cache")
      : platformDataDirectory("cache")),
  "cache",
);
