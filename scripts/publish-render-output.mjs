import fs from "node:fs";

export function publishRenderOutput(temporary, final, backup) {
  let hadPrevious = false;
  try {
    const existing = fs.lstatSync(final);
    if (existing.isSymbolicLink() || !existing.isFile())
      throw new Error(`既存の出力先が通常ファイルではありません: ${final}`);
    fs.linkSync(final, backup);
    hadPrevious = true;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  try {
    fs.renameSync(temporary, final);
  } catch (error) {
    if (hadPrevious) fs.rmSync(backup, { force: true });
    throw error;
  }
  if (hadPrevious) fs.rmSync(backup, { force: true });
}
