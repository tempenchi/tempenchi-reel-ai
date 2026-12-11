import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const realRepositoryRoot = await fs.realpath(repositoryRoot);
const distDirectory = path.join(realRepositoryRoot, "dist");
const outputDirectory = path.join(distDirectory, "editor-server");
const compiler = path.join(realRepositoryRoot, "node_modules", "typescript", "bin", "tsc");
const config = path.join(realRepositoryRoot, "tsconfig.editor-server.json");

async function lstatIfPresent(target) {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
}

async function assertSafeOutputPaths() {
  let distStat = await lstatIfPresent(distDirectory);
  if (!distStat) {
    try {
      await fs.mkdir(distDirectory);
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "EEXIST"))
        throw error;
    }
    distStat = await lstatIfPresent(distDirectory);
  }
  if (!distStat || distStat.isSymbolicLink() || !distStat.isDirectory()) {
    throw new Error(
      "distは通常のディレクトリである必要があります。シンボリックリンクは許可されません。",
    );
  }
  if ((await fs.realpath(distDirectory)) !== distDirectory) {
    throw new Error("distの実パスがリポジトリのdistと一致しません。");
  }
  const confirmedDist = await fs.lstat(distDirectory);
  if (confirmedDist.isSymbolicLink() || !confirmedDist.isDirectory()) {
    throw new Error("distの安全性を確認できません。");
  }

  const outputStat = await lstatIfPresent(outputDirectory);
  if (outputStat?.isSymbolicLink()) {
    throw new Error("dist/editor-serverがシンボリックリンクです。ビルドを中止しました。");
  }
  if (outputStat && !outputStat.isDirectory()) {
    throw new Error("dist/editor-serverは通常のディレクトリである必要があります。");
  }
  if (outputStat && (await fs.realpath(outputDirectory)) !== outputDirectory) {
    throw new Error("dist/editor-serverの実パスが出力先と一致しません。");
  }
}

await assertSafeOutputPaths();
await fs.rm(outputDirectory, { recursive: true, force: true });
await assertSafeOutputPaths();

const result = spawnSync(process.execPath, [compiler, "--project", config], {
  cwd: realRepositoryRoot,
  stdio: "inherit",
});

if (result.error) {
  console.error(`Node向け編集コアのビルドに失敗しました: ${result.error.message}`);
  process.exitCode = 1;
} else if (result.status !== 0) {
  // Partial output is left in place; the next run will validate the paths before cleaning it.
  process.exitCode = result.status ?? 1;
} else {
  await assertSafeOutputPaths();
}
