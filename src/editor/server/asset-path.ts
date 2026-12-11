import fs from "node:fs/promises";
import path from "node:path";
import type { BigIntStats } from "node:fs";
import { classifyAssetExtension, isSafeAssetPath, type AssetKind } from "../shared/asset-types.js";

export class AssetPathError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "AssetPathError";
  }
}

export interface ResolvedAssetFile {
  asset: string;
  kind: AssetKind;
  extension: string;
  file: string;
  realPath: string;
  device: string;
  inode: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  mtimeNs: string;
  ctimeNs: string;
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

function hasCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

export async function resolveSafeAssetFile(
  dataRoot: string,
  asset: string,
): Promise<ResolvedAssetFile> {
  if (!isSafeAssetPath(asset)) {
    throw new AssetPathError("assets/以下の安全な相対パスを指定してください。", 400);
  }
  const extension = `.${asset.split("/").at(-1)?.split(".").at(-1)?.toLowerCase() ?? ""}`;
  const kind = classifyAssetExtension(extension);
  if (!kind) throw new AssetPathError("この素材形式には対応していません。", 415);

  let realRepositoryRoot: string;
  try {
    realRepositoryRoot = await fs.realpath(dataRoot);
  } catch {
    throw new AssetPathError("リポジトリの実パスを確認できません。", 500);
  }
  const expectedRoot = path.join(realRepositoryRoot, "assets");
  let rootStat: BigIntStats;
  try {
    rootStat = await fs.lstat(expectedRoot, { bigint: true });
  } catch (error) {
    if (hasCode(error, "ENOENT")) throw new AssetPathError("素材が見つかりません。", 404);
    throw new AssetPathError("素材フォルダーを確認できません。", 500);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new AssetPathError("assetsは通常のフォルダーである必要があります。", 400);
  }
  let assetsRoot: string;
  try {
    assetsRoot = await fs.realpath(expectedRoot);
  } catch {
    throw new AssetPathError("素材フォルダーの実パスを確認できません。", 500);
  }
  if (assetsRoot !== expectedRoot) {
    throw new AssetPathError("assetsの実パスがリポジトリ内の素材フォルダーと一致しません。", 400);
  }

  const parts = asset.split("/").slice(1);
  let absolute = assetsRoot;
  let realPath = assetsRoot;
  let stat: BigIntStats | undefined;
  for (let index = 0; index < parts.length; index += 1) {
    absolute = path.join(absolute, parts[index]!);
    try {
      stat = await fs.lstat(absolute, { bigint: true });
      if (stat.isSymbolicLink()) {
        throw new AssetPathError("シンボリックリンク経由の素材は使用できません。", 400);
      }
      realPath = await fs.realpath(absolute);
      if (!isWithinRoot(assetsRoot, realPath) || realPath !== absolute) {
        throw new AssetPathError("素材の実パスがassetsの範囲外です。", 400);
      }
    } catch (error) {
      if (error instanceof AssetPathError) throw error;
      if (hasCode(error, "ENOENT")) throw new AssetPathError("素材が見つかりません。", 404);
      throw new AssetPathError("素材の実パスを確認できません。", 400);
    }
    if (index < parts.length - 1 && !stat.isDirectory()) {
      throw new AssetPathError("素材フォルダーが見つかりません。", 404);
    }
  }
  if (!stat?.isFile()) throw new AssetPathError("素材ファイルが見つかりません。", 404);
  return {
    asset,
    kind,
    extension,
    file: absolute,
    realPath,
    device: stat.dev.toString(),
    inode: stat.ino.toString(),
    size: Number(stat.size),
    mtimeMs: Number(stat.mtimeNs) / 1_000_000,
    ctimeMs: Number(stat.ctimeNs) / 1_000_000,
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
  };
}
