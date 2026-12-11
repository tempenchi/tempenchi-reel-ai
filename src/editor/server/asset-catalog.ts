import fs from "node:fs/promises";
import path from "node:path";
import {
  classifyAssetExtension,
  isSafeAssetPath,
  type AssetCatalog,
  type AssetCatalogEntry,
} from "../shared/asset-types.js";

export class AssetCatalogError extends Error {
  readonly statusCode = 500;

  constructor(message: string) {
    super(message);
    this.name = "AssetCatalogError";
  }
}

interface ScanOptions {
  maxScanEntries?: number;
  deadlineMs?: number;
  now?: () => number;
  openDirectory?: typeof fs.opendir;
}

const defaultMaxScanEntries = 2_000;
const defaultDeadlineMs = 12_000;
const cacheTtlMs = 15_000;
const maxCacheEntries = 8;

interface CacheEntry {
  expiresAt: number;
  value: AssetCatalog;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<AssetCatalog>>();

export function invalidateAssetCatalog(dataRoot: string): void {
  const key = path.resolve(dataRoot);
  cache.delete(key);
  inFlight.delete(key);
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function isMissing(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

async function safeAssetsRoot(dataRoot: string): Promise<string | undefined> {
  let realRepositoryRoot: string;
  try {
    realRepositoryRoot = await fs.realpath(dataRoot);
  } catch {
    throw new AssetCatalogError("リポジトリの実パスを確認できません。");
  }
  const expectedRoot = path.join(realRepositoryRoot, "assets");
  let rootStat;
  try {
    rootStat = await fs.lstat(expectedRoot);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw new AssetCatalogError("素材フォルダーを読み込めません。");
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new AssetCatalogError(
      "assetsはシンボリックリンクでない通常のフォルダーである必要があります。",
    );
  }
  let realRoot: string;
  try {
    realRoot = await fs.realpath(expectedRoot);
  } catch {
    throw new AssetCatalogError("素材フォルダーの実パスを確認できません。");
  }
  if (realRoot !== expectedRoot) {
    throw new AssetCatalogError("素材フォルダーの実パスがリポジトリ内のassetsと一致しません。");
  }
  return realRoot;
}

export async function scanAssetCatalog(
  dataRoot: string,
  options: ScanOptions = {},
): Promise<AssetCatalog> {
  const maxScanEntries = options.maxScanEntries ?? defaultMaxScanEntries;
  const deadlineMs = options.deadlineMs ?? defaultDeadlineMs;
  const now = options.now ?? Date.now;
  const openDirectory = options.openDirectory ?? fs.opendir;
  const startedAt = now();
  const deadline = startedAt + Math.max(0, deadlineMs);
  const root = await safeAssetsRoot(path.resolve(dataRoot));
  if (!root) return { assets: [], folders: ["assets"], truncated: false };
  if (maxScanEntries <= 0) return { assets: [], folders: ["assets"], truncated: true };

  const folders = new Set(["assets"]);
  const assets: AssetCatalogEntry[] = [];
  const pending = [{ absolute: root, relative: "assets" }];
  let scannedEntries = 0;
  let truncated = false;

  scan: while (pending.length > 0) {
    if (now() >= deadline || scannedEntries >= maxScanEntries) {
      truncated = true;
      break;
    }
    const current = pending.pop()!;
    try {
      const currentStat = await fs.lstat(current.absolute);
      const currentRealPath = await fs.realpath(current.absolute);
      if (
        currentStat.isSymbolicLink() ||
        !currentStat.isDirectory() ||
        (current.relative === "assets"
          ? currentRealPath !== root
          : !isWithinRoot(root, currentRealPath))
      ) {
        truncated = true;
        continue;
      }
    } catch {
      truncated = true;
      continue;
    }
    let directory;
    try {
      directory = await openDirectory(current.absolute);
    } catch {
      truncated = true;
      continue;
    }

    try {
      for await (const entry of directory) {
        if (now() >= deadline || scannedEntries >= maxScanEntries) {
          truncated = true;
          break scan;
        }
        scannedEntries += 1;
        const relative = `${current.relative}/${entry.name}`;
        if (!isSafeAssetPath(relative)) continue;
        if (entry.isSymbolicLink()) continue;

        const absolute = path.join(current.absolute, entry.name);
        let stat;
        try {
          stat = await fs.lstat(absolute);
        } catch {
          truncated = true;
          continue;
        }
        if (stat.isSymbolicLink()) continue;

        let realPath: string;
        try {
          realPath = await fs.realpath(absolute);
        } catch {
          truncated = true;
          continue;
        }
        if (!isWithinRoot(root, realPath)) continue;

        if (stat.isDirectory()) {
          folders.add(relative);
          pending.push({ absolute, relative });
          continue;
        }
        if (!stat.isFile()) continue;
        const extension = path.extname(entry.name).toLowerCase();
        const kind = classifyAssetExtension(extension);
        if (!kind) continue;
        assets.push({ asset: relative, kind, extension });
      }
    } catch {
      truncated = true;
    }
  }

  assets.sort((left, right) => left.asset.localeCompare(right.asset));
  return {
    assets,
    folders: [...folders].sort((left, right) => left.localeCompare(right)),
    truncated,
  };
}

function storeCache(key: string, value: AssetCatalog): void {
  cache.delete(key);
  cache.set(key, { expiresAt: Date.now() + cacheTtlMs, value });
  while (cache.size > maxCacheEntries) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function getAssetCatalog(
  dataRoot: string,
  refresh = false,
  scan: (root: string) => Promise<AssetCatalog> = scanAssetCatalog,
): Promise<AssetCatalog> {
  const key = path.resolve(dataRoot);
  if (refresh) cache.delete(key);
  if (!refresh) {
    const existing = cache.get(key);
    if (existing && Date.now() < existing.expiresAt) return Promise.resolve(existing.value);
  }
  const pending = inFlight.get(key);
  if (pending) return pending;

  const request = scan(key)
    .then((value) => {
      if (inFlight.get(key) === request) storeCache(key, value);
      return value;
    })
    .finally(() => {
      if (inFlight.get(key) === request) inFlight.delete(key);
    });
  inFlight.set(key, request);
  return request;
}
