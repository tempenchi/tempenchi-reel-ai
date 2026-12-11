import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dataRoot, ensurePrivateDirectory, resolveStorageRoot, sourceRoot } from "./paths.mjs";

const folders = ["projects", "assets", "output"];

function hashFile(file) {
  const hash = crypto.createHash("sha256");
  const descriptor = fs.openSync(file, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead;
    while ((bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } finally {
    fs.closeSync(descriptor);
  }
}

function entries(directory, excluded = new Set()) {
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => !excluded.has(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function assertSafeTree(directory, excluded) {
  for (const entry of entries(directory, excluded)) {
    const target = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error("symlinks are not allowed");
    if (entry.isDirectory()) assertSafeTree(target);
    else if (!entry.isFile()) throw new Error("unsupported file type");
  }
}

function sameFile(source, destination) {
  const target = fs.lstatSync(destination);
  if (!target.isFile() || target.isSymbolicLink()) return false;
  return hashFile(source) === hashFile(destination);
}

function preflight(source, destination, excluded) {
  for (const entry of entries(source, excluded)) {
    const sourcePath = path.join(source, entry.name);
    const destinationPath = path.join(destination, entry.name);
    let target;
    try {
      target = fs.lstatSync(destinationPath);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (entry.isDirectory() && target.isDirectory() && !target.isSymbolicLink()) {
      preflight(sourcePath, destinationPath);
    } else if (entry.isFile() && sameFile(sourcePath, destinationPath)) {
      continue;
    } else {
      throw new Error("destination conflict");
    }
  }
}

function copyVerifiedFile(source, destination) {
  const parent = path.dirname(destination);
  fs.mkdirSync(parent, { recursive: true });
  const temporary = path.join(
    parent,
    `.${path.basename(destination)}.${crypto.randomUUID()}.migration`,
  );
  try {
    fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
    if (process.platform !== "win32") fs.chmodSync(temporary, 0o600);
    if (hashFile(source) !== hashFile(temporary)) throw new Error("copy verification failed");
    try {
      fs.linkSync(temporary, destination);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (!sameFile(source, destination)) throw new Error("destination conflict");
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function copyMissing(source, destination, excluded) {
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of entries(source, excluded)) {
    const sourcePath = path.join(source, entry.name);
    const destinationPath = path.join(destination, entry.name);
    if (entry.isDirectory()) {
      copyMissing(sourcePath, destinationPath);
    } else {
      let target;
      try {
        target = fs.lstatSync(destinationPath);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (target && sameFile(sourcePath, destinationPath)) continue;
      copyVerifiedFile(sourcePath, destinationPath);
    }
  }
}

export function migrateUserData({ from = sourceRoot, to = dataRoot } = {}) {
  const sourceRootPath = fs.realpathSync(path.resolve(from));
  const dataRootPath = resolveStorageRoot(to, "migration destination");
  if (sourceRootPath === dataRootPath || dataRootPath.startsWith(`${sourceRootPath}${path.sep}`)) {
    throw new Error("data directory must be outside the source checkout");
  }
  const results = [];
  for (const name of folders) {
    const source = path.join(sourceRootPath, name);
    let sourceInfo;
    try {
      sourceInfo = fs.lstatSync(source);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) {
      throw new Error("source contains an unsafe directory");
    }
    const excluded = name === "output" ? new Set([".jobs", ".work"]) : undefined;
    assertSafeTree(source, excluded);
    ensurePrivateDirectory(dataRootPath);
    const destination = path.join(dataRootPath, name);
    let destinationInfo;
    try {
      destinationInfo = fs.lstatSync(destination);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (destinationInfo) {
      if (!destinationInfo.isDirectory() || destinationInfo.isSymbolicLink()) {
        throw new Error("destination contains an unsafe directory");
      }
      assertSafeTree(destination, excluded);
      preflight(source, destination, excluded);
    }
    copyMissing(source, destination, excluded);
    results.push(name);
  }
  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const sourceFlag = process.argv.indexOf("--source");
    const from = sourceFlag === -1 ? sourceRoot : process.argv[sourceFlag + 1];
    if (!from) throw new Error("usage: pnpm run migrate:data -- --source <old-checkout>");
    const migrated = migrateUserData({ from });
    console.log(migrated.length ? `Migrated: ${migrated.join(", ")}` : "No legacy data found.");
  } catch (error) {
    console.error(
      `Migration stopped: ${error.message.startsWith("symlinks") || error.message === "destination conflict" ? error.message : "data could not be copied or verified safely"}.`,
    );
    process.exitCode = 1;
  }
}
