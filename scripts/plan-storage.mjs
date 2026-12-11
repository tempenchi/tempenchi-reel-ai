import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dataRoot } from "./project-utils.mjs";
import { ensurePrivateDirectory } from "./paths.mjs";

export class PlanWriteLockedError extends Error {
  constructor(
    message = "この作品の編集計画を別の保存処理が更新中です。再読み込みしてから保存してください",
  ) {
    super(message);
    this.name = "PlanWriteLockedError";
  }
}

function assertRealDirectory(directory, expectedPath, label) {
  const stat = fs.lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory() || fs.realpathSync(directory) !== expectedPath) {
    throw new Error(`${label}が通常のディレクトリではありません`);
  }
  return { device: stat.dev, inode: stat.ino };
}

export function safePlanLocation(projectId, root = dataRoot) {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(projectId ?? "")) {
    throw new Error("作品名は小文字英数字、_、-のみで指定してください");
  }
  ensurePrivateDirectory(root);
  const realRepositoryRoot = fs.realpathSync(root);
  const projectsDirectory = path.join(realRepositoryRoot, "projects");
  const projectsIdentity = assertRealDirectory(projectsDirectory, projectsDirectory, "projects");

  const projectDirectory = path.join(projectsDirectory, projectId);
  const directoryIdentity = assertRealDirectory(
    projectDirectory,
    projectDirectory,
    "作品フォルダー",
  );

  const planFile = path.join(projectDirectory, "edit-plan.json");
  const fileStat = fs.lstatSync(planFile);
  if (fileStat.isSymbolicLink() || !fileStat.isFile() || fs.realpathSync(planFile) !== planFile) {
    throw new Error("edit-plan.jsonは通常ファイルである必要があります");
  }

  return {
    projectId,
    file: planFile,
    directory: projectDirectory,
    projectsIdentity,
    directoryIdentity,
    fileIdentity: { device: fileStat.dev, inode: fileStat.ino },
  };
}

function sameIdentity(left, right) {
  return left?.device === right?.device && left?.inode === right?.inode;
}

export function samePlanLocation(left, right) {
  return (
    left.file === right.file &&
    left.directory === right.directory &&
    sameIdentity(left.projectsIdentity, right.projectsIdentity) &&
    sameIdentity(left.directoryIdentity, right.directoryIdentity) &&
    sameIdentity(left.fileIdentity, right.fileIdentity)
  );
}

function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && typeof error === "object" && error.code !== "ESRCH";
  }
}

function readLock(lockPath) {
  let stat;
  try {
    stat = fs.lstatSync(lockPath);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return null;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile())
    throw new Error("編集計画ロックファイルが安全な通常ファイルではありません");

  let value;
  try {
    value = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch {
    return { stat, value: null };
  }
  return { stat, value };
}

function lockOwnerIsDead(lock) {
  return Number.isSafeInteger(lock?.pid) && lock.pid > 0 && !processIsAlive(lock.pid);
}

function hasOwnerToken(lock) {
  return typeof lock?.ownerToken === "string" && /^[a-f0-9]{32}$/i.test(lock.ownerToken);
}

function unlinkLockIfUnchanged(lockPath, ownerToken) {
  const current = readLock(lockPath);
  if (!current) return true;
  if (!current.value || current.value.ownerToken !== ownerToken) return false;

  try {
    fs.unlinkSync(lockPath);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return true;
    throw error;
  }
  return true;
}

function publishLock(lockPath, ownerToken) {
  const temporary = `${lockPath}.${process.pid}.${ownerToken}.tmp`;
  const descriptor = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, ownerToken }));
    fs.fsyncSync(descriptor);
    fs.linkSync(temporary, lockPath);
  } catch (error) {
    fs.closeSync(descriptor);
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  try {
    fs.unlinkSync(temporary);
  } catch {
    // The published lock is valid; a later acquisition removes this dead owner's temp.
  }
  return { descriptor, lockPath, ownerToken };
}

function acquireRecoveryLock(location, staleOwnerToken) {
  const lockPath = path.join(location.directory, `.edit-plan.recovery-${staleOwnerToken}`);
  const ownerToken = crypto.randomBytes(16).toString("hex");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return publishLock(lockPath, ownerToken);
    } catch (error) {
      if (!error || typeof error !== "object" || error.code !== "EEXIST") throw error;
      const existing = readLock(lockPath);
      if (!existing) continue;
      if (!existing.value || !lockOwnerIsDead(existing.value)) return null;
      throw new PlanWriteLockedError(
        `保存ロックの回復マーカー ${path.basename(lockPath)} の所有プロセスは終了しています。安全のため保存を停止しました。作品フォルダーで元の .edit-plan.lock のPID終了を確認し、この回復マーカーだけを手動で削除してから再試行してください。`,
      );
    }
  }
  return null;
}

function releaseRecoveryLock(lock) {
  fs.closeSync(lock.descriptor);
  unlinkLockIfUnchanged(lock.lockPath, lock.ownerToken);
}

function removeAbandonedTemporaryFiles(directory, pid) {
  const planTempPattern = new RegExp(`^\\.edit-plan\\.json\\.${pid}\\.[a-f0-9]{16}\\.tmp$`);
  const lockTempPattern = /^\.edit-plan\.(?:lock|recovery-[a-f0-9]{32})\.(\d+)\.[a-f0-9]{32}\.tmp$/;
  for (const name of fs.readdirSync(directory)) {
    const lockTempMatch = lockTempPattern.exec(name);
    if (!planTempPattern.test(name) && Number(lockTempMatch?.[1]) !== pid) continue;
    const file = path.join(directory, name);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isSymbolicLink() && stat.isFile()) fs.unlinkSync(file);
    } catch (error) {
      if (!error || typeof error !== "object" || error.code !== "ENOENT") throw error;
    }
  }
}

function removeAbandonedLockTemporaryFiles(directory) {
  const pattern = /^\.edit-plan\.(?:lock|recovery-[a-f0-9]{32})\.(\d+)\.[a-f0-9]{32}\.tmp$/;
  for (const name of fs.readdirSync(directory)) {
    const match = pattern.exec(name);
    if (!match || !lockOwnerIsDead({ pid: Number(match[1]) })) continue;
    const file = path.join(directory, name);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isSymbolicLink() && stat.isFile()) fs.unlinkSync(file);
    } catch (error) {
      if (!error || typeof error !== "object" || error.code !== "ENOENT") throw error;
    }
  }
}

function removeStaleLock(location, lockPath) {
  const observed = readLock(lockPath);
  if (!observed) return true;
  const staleLock = observed.value;
  if (!lockOwnerIsDead(staleLock) || !hasOwnerToken(staleLock)) return false;

  const recoveryLock = acquireRecoveryLock(location, staleLock.ownerToken);
  if (!recoveryLock) return false;
  try {
    const current = readLock(lockPath);
    if (!current) return true;
    if (
      !current.value ||
      current.value.ownerToken !== staleLock.ownerToken ||
      !lockOwnerIsDead(current.value)
    ) {
      return false;
    }
    removeAbandonedTemporaryFiles(location.directory, staleLock.pid);
    return unlinkLockIfUnchanged(lockPath, staleLock.ownerToken);
  } finally {
    releaseRecoveryLock(recoveryLock);
  }
}

function acquireLock(location) {
  const lockPath = path.join(location.directory, ".edit-plan.lock");
  removeAbandonedLockTemporaryFiles(location.directory);
  const ownerToken = crypto.randomBytes(16).toString("hex");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return publishLock(lockPath, ownerToken);
    } catch (error) {
      if (!error || typeof error !== "object" || error.code !== "EEXIST") throw error;
      if (!removeStaleLock(location, lockPath)) throw new PlanWriteLockedError();
    }
  }
  throw new PlanWriteLockedError();
}

function releaseLock(lock) {
  fs.closeSync(lock.descriptor);
  try {
    const current = JSON.parse(fs.readFileSync(lock.lockPath, "utf8"));
    if (current.ownerToken === lock.ownerToken) fs.unlinkSync(lock.lockPath);
  } catch {
    // A replaced or malformed lock is left for the stale-lock recovery path.
  }
}

export async function withPlanWriteLock(projectId, action) {
  const location = safePlanLocation(projectId);
  const lock = acquireLock(location);
  try {
    const currentLocation = safePlanLocation(projectId);
    if (!samePlanLocation(location, currentLocation)) {
      throw new Error("保存先がロック取得後に変わりました");
    }
    return await action(location);
  } finally {
    releaseLock(lock);
  }
}
