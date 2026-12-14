import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { spawnSync } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { prepareRenderPlan, dataRoot, sourceRoot } from "./project-utils.mjs";
import { resolveSafeAssetFile } from "../dist/editor-server/server/asset-path.js";
import { safePlanLocation, samePlanLocation } from "./plan-storage.mjs";
import { finalizeQueuedCancellation } from "./render-job-cleanup.mjs";
import {
  jobArtifactPath,
  realJobDirectory,
  removeJobArtifact,
  removeJobDirectory,
} from "./render-job-paths.mjs";

const aspects = new Set(["landscape", "portrait"]);
const jobsRoot = path.join(dataRoot, "output", ".jobs");
const worker = fileURLToPath(new URL("./render-job-worker.mjs", import.meta.url));

function jobDirectory(projectId, jobId) {
  return path.join(jobsRoot, projectId, jobId);
}

function stateFile(projectId, jobId) {
  return path.join(jobDirectory(projectId, jobId), "job.json");
}

function readJobState(projectId, jobId) {
  if (!/^[a-f0-9-]{36}$/.test(jobId ?? "")) return null;
  const directory = realJobDirectory(jobDirectory(projectId, jobId));
  return directory ? readJson(path.join(directory, "job.json")) : null;
}

function persistedAspects(job) {
  if (!job?.aspects || typeof job.aspects !== "object" || Array.isArray(job.aspects)) return [];
  return Object.keys(job.aspects).filter(
    (aspect) =>
      aspects.has(aspect) &&
      job.aspects[aspect] &&
      typeof job.aspects[aspect] === "object" &&
      !Array.isArray(job.aspects[aspect]),
  );
}

function allAspectsSucceeded(job) {
  const keys =
    job?.aspects && typeof job.aspects === "object" && !Array.isArray(job.aspects)
      ? Object.keys(job.aspects)
      : [];
  return (
    keys.length > 0 &&
    keys.every(
      (aspect) =>
        aspects.has(aspect) && ["succeeded", "skipped"].includes(job.aspects[aspect]?.status),
    )
  );
}

function readJson(file) {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function processCommand(pid) {
  if (process.platform === "win32") {
    const result = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `$p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; if ($p) { "$($p.CreationDate)|$($p.CommandLine)" }`,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    return new Promise((resolve) => {
      let output = "";
      result.stdout.setEncoding("utf8").on("data", (chunk) => (output += chunk));
      result.on("close", () => resolve(output.trim() || null));
      result.on("error", () => resolve(null));
    });
  }
  return new Promise((resolve) => {
    const result = spawn("ps", ["-ww", "-p", String(pid), "-o", "lstart=,command="], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let output = "";
    result.stdout.setEncoding("utf8").on("data", (chunk) => (output += chunk));
    result.on("close", () => resolve(output.trim() || null));
    result.on("error", () => resolve(null));
  });
}

async function ownerIsLive(lock) {
  if (!Number.isSafeInteger(lock?.pid) || lock.pid <= 0 || !/^[a-f0-9]{32}$/.test(lock.nonce ?? ""))
    return null;
  try {
    process.kill(lock.pid, 0);
  } catch (error) {
    return error?.code === "ESRCH" ? false : null;
  }
  const command = await processCommand(lock.pid);
  if (!command) return null;
  if (lock.launcher) return command === lock.processMarker;
  return command.includes(worker) && command.includes(lock.nonce);
}

function sameOwner(left, right) {
  return (
    left?.projectId === right?.projectId &&
    left?.jobId === right?.jobId &&
    left?.nonce === right?.nonce &&
    left?.pid === right?.pid &&
    left?.launcher === right?.launcher &&
    left?.processMarker === right?.processMarker
  );
}

async function recoverDeadOwner(projectId, observedLock, recover) {
  const projectDirectory = path.join(jobsRoot, projectId);
  const activeFile = path.join(projectDirectory, "active.json");
  const recoveryFile = path.join(projectDirectory, `.recovery-${observedLock.nonce}.json`);
  const processMarker = await processCommand(process.pid);
  if (!processMarker) return false;
  const recoveryNonce = crypto.randomBytes(16).toString("hex");
  let descriptor;
  try {
    descriptor = fs.openSync(recoveryFile, "wx", 0o600);
  } catch (error) {
    // Match plan-storage's fail-closed recovery-marker contract; never remove a marker we do not own.
    if (error?.code === "EEXIST") return false;
    throw error;
  }
  try {
    fs.writeSync(
      descriptor,
      JSON.stringify({
        projectId,
        jobId: observedLock.jobId,
        nonce: recoveryNonce,
        pid: process.pid,
        launcher: true,
        processMarker,
      }),
    );
    const current = readJson(activeFile);
    if (!sameOwner(current, observedLock) || (await ownerIsLive(current)) !== false) return false;
    await recover();
    const latest = readJson(activeFile);
    if (!sameOwner(latest, observedLock) || (await ownerIsLive(latest)) !== false) return false;
    fs.unlinkSync(activeFile);
    return true;
  } finally {
    fs.closeSync(descriptor);
    if (readJson(recoveryFile)?.nonce === recoveryNonce) fs.rmSync(recoveryFile, { force: true });
  }
}

async function recoveryMarkerStatus(projectId, activeLock) {
  const file = path.join(jobsRoot, projectId, `.recovery-${activeLock.nonce}.json`);
  const marker = readJson(file);
  if (!marker) return null;
  const live = await ownerIsLive(marker);
  if (live === true) return { recoveryInProgress: true };
  if (live === null) return { recoveryProtected: true };
  return {
    recoveryRequired: true,
    error: `異常終了した書き出し回復marker ${path.relative(dataRoot, file)} が残っています。所有PID ${marker.pid} の終了を確認してからmarkerだけを削除し、再試行してください。`,
  };
}

function writeState(file, state) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(state)}\n`, { flag: "wx", mode: 0o600 });
  fs.renameSync(temporary, file);
}

function writeLock(file, lock) {
  writeState(file, lock);
}

function createLockFile(file, lock) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  const descriptor = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(descriptor, `${JSON.stringify(lock)}\n`);
    fs.linkSync(temporary, file);
    fs.unlinkSync(temporary);
  } catch (error) {
    fs.closeSync(descriptor);
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  fs.closeSync(descriptor);
}

function safeProjectId(projectId) {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(projectId ?? "")) throw new Error("作品名が不正です");
}

function recoverJobState(projectId, jobId) {
  const directory = realJobDirectory(jobDirectory(projectId, jobId));
  if (!directory) return;
  const file = path.join(directory, "job.json");
  const job = readJson(file);
  if (job) {
    for (const aspect of persistedAspects(job)) {
      const partial = jobArtifactPath(directory, `${aspect}.partial.mp4`);
      const previous = `${aspect}.previous.mp4`;
      if (job.aspects[aspect].status !== "skipped") {
        if (!partial || !jobArtifactPath(directory, previous)) {
          job.aspects[aspect].status = job.cancelRequested ? "cancelled" : "failed";
          job.aspects[aspect].phase = job.aspects[aspect].status;
          continue;
        }
        if (
          job.phase === `publish:${aspect}` &&
          job.aspects[aspect].status === "rendering" &&
          !fs.existsSync(partial)
        ) {
          job.aspects[aspect].status = "succeeded";
          job.aspects[aspect].phase = "complete";
          job.aspects[aspect].progress = 1;
        } else if (job.aspects[aspect].status !== "succeeded") {
          job.aspects[aspect].status = job.cancelRequested ? "cancelled" : "failed";
          job.aspects[aspect].phase = job.aspects[aspect].status;
        }
      }
      removeJobArtifact(directory, `${aspect}.partial.mp4`);
      removeJobArtifact(directory, previous);
    }
    job.status = allAspectsSucceeded(job)
      ? "succeeded"
      : job.cancelRequested
        ? "cancelled"
        : "failed";
    job.phase = job.status === "succeeded" ? "complete" : job.status;
    if (job.status !== "succeeded") job.error ??= "書き出しowner processが異常終了しました";
    job.completedAt = new Date().toISOString();
    job.cleanup = { status: "running", startedAt: new Date().toISOString() };
    writeState(file, job);
  }
  removeJobArtifact(directory, "work", true);
  removeJobArtifact(directory, "assets", true);
  if (job) {
    job.cleanup = { status: "complete", completedAt: new Date().toISOString() };
    writeState(file, job);
  }
  for (const name of fs.readdirSync(directory)) {
    if (/^job\.json\.[a-f0-9-]{36}\.tmp$/.test(name)) removeJobArtifact(directory, name);
  }
}

async function snapshotAsset(asset, directory) {
  const resolved = await resolveSafeAssetFile(dataRoot, asset);
  const target = path.join(directory, "assets", asset.slice("assets/".length));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const descriptor = fs.openSync(
    resolved.file,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const before = fs.fstatSync(descriptor, { bigint: true });
    if (before.dev.toString() !== resolved.device || before.ino.toString() !== resolved.inode)
      throw new Error(`素材の実体が検証後に変わりました: ${asset}`);
    const output = fs.createWriteStream(target, { flags: "wx", mode: 0o600 });
    await pipeline(fs.createReadStream(null, { fd: descriptor, autoClose: false }), output);
    const after = fs.fstatSync(descriptor, { bigint: true });
    if (
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    )
      throw new Error(`job開始中に素材が変更されました: ${asset}`);
  } catch (error) {
    fs.rmSync(target, { force: true });
    throw error;
  } finally {
    fs.closeSync(descriptor);
  }
}

export async function startRenderJob(
  projectId,
  requestedAspects = ["landscape", "portrait"],
  expectedRevision = undefined,
  options = {},
) {
  safeProjectId(projectId);
  const aspectPolicies = Array.isArray(requestedAspects)
    ? Object.fromEntries(requestedAspects.map((aspect) => [aspect, "overwrite"]))
    : requestedAspects;
  const selectedAspects = Object.entries(aspectPolicies ?? {})
    .filter(([, policy]) => policy !== "skip")
    .map(([aspect]) => aspect);
  if (
    !aspectPolicies ||
    typeof aspectPolicies !== "object" ||
    Array.isArray(aspectPolicies) ||
    Object.keys(aspectPolicies).some(
      (aspect) => !aspects.has(aspect) || !["overwrite", "skip"].includes(aspectPolicies[aspect]),
    ) ||
    selectedAspects.length === 0
  )
    throw new Error("書き出す画角を選択し、各画角にoverwriteまたはskipを指定してください");
  const launcherMarker = await processCommand(process.pid);
  if (!launcherMarker) throw new Error("job所有プロセスの識別情報を取得できません");
  const jobId = crypto.randomUUID();
  const nonce = crypto.randomBytes(16).toString("hex");
  const lockFile = path.join(jobsRoot, projectId, "active.json");
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const initialLock = {
    projectId,
    jobId,
    nonce,
    pid: process.pid,
    launcher: true,
    processMarker: launcherMarker,
  };
  try {
    createLockFile(lockFile, initialLock);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    const active = readJson(lockFile);
    const live = await ownerIsLive(active);
    if (live === false) {
      // The nonce is part of the command line, so a reused PID cannot claim this job.
      if (!/^[a-f0-9-]{36}$/.test(active?.jobId ?? ""))
        return {
          conflict: true,
          job: publicJob(active ?? { projectId, status: "unknown" }),
        };
      const recovered = await recoverDeadOwner(projectId, active, () =>
        recoverJobState(projectId, active.jobId),
      );
      if (recovered) return startRenderJob(projectId, requestedAspects, expectedRevision, options);
      const current = readJson(lockFile);
      const state = current?.jobId ? readJobState(projectId, current.jobId) : null;
      const recovery = await recoveryMarkerStatus(projectId, active);
      return {
        conflict: true,
        job: publicJob({ ...(state ?? current ?? active), ...recovery }),
      };
    }
    const state = active?.jobId ? readJobState(projectId, active.jobId) : null;
    return {
      conflict: true,
      job: publicJob(state ?? active ?? { projectId, status: "unknown" }),
    };
  }
  const directory = jobDirectory(projectId, jobId);
  let sourcePlan;
  let renderPlan;
  let revision;
  let initial;
  try {
    fs.mkdirSync(directory, { recursive: true });
    const location = safePlanLocation(projectId);
    const contents = fs.readFileSync(location.file);
    if (!samePlanLocation(location, safePlanLocation(projectId)))
      throw new Error("書き出しjob開始中に編集計画の保存先が変わりました");
    sourcePlan = JSON.parse(contents.toString("utf8"));
    if (sourcePlan.id !== projectId)
      throw new Error(`作品フォルダ名と編集計画idが一致しません: ${projectId} != ${sourcePlan.id}`);
    ({ renderPlan } = await prepareRenderPlan(sourcePlan));
    const range =
      options.range === undefined ? undefined : resolveRenderRange(options.range, renderPlan);
    revision = crypto.createHash("sha256").update(contents).digest("hex");
    if (expectedRevision !== undefined && expectedRevision !== revision) {
      fs.rmSync(lockFile, { force: true });
      removeJobDirectory(directory);
      return { revisionConflict: true, revision };
    }
    const outputPolicies = Object.fromEntries(
      Object.entries(aspectPolicies).map(([aspect, policy]) => {
        const exists = fs.existsSync(path.join(dataRoot, "output", `${projectId}-${aspect}.mp4`));
        if (options.observedOutputs && options.observedOutputs[aspect] !== exists) {
          const error = new Error(
            "出力の有無が確認後に変わりました。書き出し画面を更新してください",
          );
          error.statusCode = 409;
          throw error;
        }
        if (policy === "skip")
          return [aspect, { status: "skipped", phase: "skipped", policy, exists }];
        return [aspect, { status: "queued", policy, exists }];
      }),
    );
    initial = {
      id: jobId,
      projectId,
      source: options.source === "editor" ? "editor" : "cli",
      revision,
      ...(range ? { range } : {}),
      status: "queued",
      phase: "queued",
      aspects: Object.fromEntries(
        Object.entries(outputPolicies).map(([aspect, value]) => [
          aspect,
          {
            ...value,
            phase: value.phase ?? "queued",
            progress: 0,
            output: `output/${projectId}-${aspect}.mp4`,
          },
        ]),
      ),
      cleanup: { status: "pending" },
      createdAt: new Date().toISOString(),
      cancelRequested: false,
    };
    writeState(stateFile(projectId, jobId), { ...initial, sourcePlan, renderPlan });
    const snapshotAssets = new Set();
    const collectAssets = (value) => {
      if (Array.isArray(value)) return value.forEach(collectAssets);
      if (!value || typeof value !== "object") return;
      if (typeof value.asset === "string") snapshotAssets.add(value.asset);
      Object.values(value).forEach(collectAssets);
    };
    collectAssets(sourcePlan);
    for (const asset of snapshotAssets) {
      await snapshotAsset(asset, directory);
    }
  } catch (error) {
    fs.rmSync(lockFile, { force: true });
    removeJobDirectory(directory);
    throw error;
  }
  const queued = readJson(stateFile(projectId, jobId));
  if (queued?.cancelRequested) {
    const persist = () => writeState(stateFile(projectId, jobId), queued);
    finalizeQueuedCancellation({
      state: queued,
      persist,
      cleanup: () => removeJobArtifact(directory, "assets", true),
      releaseLock: () => {
        const current = readJson(lockFile);
        if (current?.jobId === jobId && current.nonce === nonce)
          fs.rmSync(lockFile, { force: true });
      },
    });
    return { conflict: false, job: publicJob(queued) };
  }
  try {
    const child = spawn(
      process.execPath,
      [worker, "--job", jobId, "--owner", nonce, "--project", projectId],
      {
        cwd: sourceRoot,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      },
    );
    writeLock(lockFile, { projectId, jobId, nonce, pid: child.pid });
    child.unref();
    return { conflict: false, job: publicJob(initial) };
  } catch (error) {
    fs.rmSync(lockFile, { force: true });
    throw error;
  }
}

function resolveRenderRange(range, renderPlan) {
  if (
    !range ||
    typeof range !== "object" ||
    Array.isArray(range) ||
    !Number.isFinite(range.startSeconds) ||
    !Number.isFinite(range.endSeconds)
  )
    throw new Error("書き出し範囲は開始秒と終了秒を指定してください");
  const startFrame = Math.round(range.startSeconds * renderPlan.fps);
  const endFrame = Math.round(range.endSeconds * renderPlan.fps);
  if (
    range.startSeconds < 0 ||
    range.endSeconds <= range.startSeconds ||
    range.endSeconds > renderPlan.durationFrames / renderPlan.fps ||
    startFrame < 0 ||
    endFrame > renderPlan.durationFrames ||
    endFrame <= startFrame
  )
    throw new Error("書き出し範囲は動画尺内の開始秒・終了秒を指定してください");
  if (
    (startFrame > 0 || endFrame < renderPlan.durationFrames) &&
    ![24, 25, 30, 60].includes(renderPlan.fps)
  )
    throw new Error("部分書き出しは24、25、30、60 FPSの動画に対応しています");
  return { startFrame, endFrame };
}

export function publicJob(job) {
  if (!job) return null;
  const publicState = { ...job };
  delete publicState.sourcePlan;
  delete publicState.renderPlan;
  const publicError = (error) => String(error).replaceAll(dataRoot, "[project]").slice(0, 1000);
  if (publicState.error) publicState.error = publicError(publicState.error);
  for (const state of Object.values(publicState.aspects ?? {})) {
    if (state?.error) state.error = publicError(state.error);
  }
  return publicState;
}

export async function getActiveRenderJob(projectId) {
  safeProjectId(projectId);
  const lock = readJson(path.join(jobsRoot, projectId, "active.json"));
  if (!lock) return null;
  const job = readJobState(projectId, lock.jobId);
  if (!job)
    return publicJob({
      id: lock.jobId,
      projectId,
      source: lock.source ?? "unknown",
      status: "recoveryRequired",
      phase: "recoveryRequired",
      recoveryProtected: true,
      aspects: {},
    });
  const live = await ownerIsLive(lock);
  // Dead owners may enter recovery through job GET; active reads stay read-only, and unknown owners remain protected.
  return publicJob({
    ...job,
    ...(live === false ? { recoveryRequired: true } : {}),
    ...(live === null ? { recoveryProtected: true } : {}),
  });
}

export async function preflightRenderJob(projectId, expectedRevision, requestedAspects) {
  safeProjectId(projectId);
  const location = safePlanLocation(projectId);
  const contents = fs.readFileSync(location.file);
  if (!samePlanLocation(location, safePlanLocation(projectId)))
    throw new Error("編集計画の保存先が変わりました");
  const plan = JSON.parse(contents.toString("utf8"));
  if (plan.id !== projectId) throw new Error("編集計画の作品IDが一致しません");
  await prepareRenderPlan(plan);
  const revision = crypto.createHash("sha256").update(contents).digest("hex");
  const output = Object.fromEntries(
    ["landscape", "portrait"].map((aspect) => [
      aspect,
      {
        exists: fs.existsSync(path.join(dataRoot, "output", `${projectId}-${aspect}.mp4`)),
        path: `output/${projectId}-${aspect}.mp4`,
      },
    ]),
  );
  return {
    revision,
    revisionMatches: revision === expectedRevision,
    activeJob: await getActiveRenderJob(projectId),
    outputs: Object.fromEntries(
      Object.entries(output).filter(([aspect]) => requestedAspects.includes(aspect)),
    ),
  };
}

export async function getRenderJob(projectId, jobId) {
  safeProjectId(projectId);
  if (!/^[a-f0-9-]{36}$/.test(jobId ?? "")) throw new Error("job idが不正です");
  const directory = realJobDirectory(jobDirectory(projectId, jobId));
  if (!directory) return null;
  const file = path.join(directory, "job.json");
  const job = readJson(file);
  if (!job) return null;
  const lockFile = path.join(jobsRoot, projectId, "active.json");
  const lock = readJson(lockFile);
  if (lock?.jobId === jobId && (await ownerIsLive(lock)) === false) {
    const recovered = await recoverDeadOwner(projectId, lock, () =>
      recoverJobState(projectId, jobId),
    );
    if (recovered) return publicJob(readJson(file));
    const recovery = await recoveryMarkerStatus(projectId, lock);
    if (recovery) return publicJob({ ...job, ...recovery });
  }
  return publicJob(job);
}

export async function cancelRenderJob(projectId, jobId) {
  safeProjectId(projectId);
  if (!/^[a-f0-9-]{36}$/.test(jobId ?? "")) throw new Error("job idが不正です");
  const directory = realJobDirectory(jobDirectory(projectId, jobId));
  if (!directory) return null;
  const file = path.join(directory, "job.json");
  let job = readJson(file);
  if (!job) return null;
  if (["succeeded", "failed", "cancelled"].includes(job.status)) return publicJob(job);
  const lockFile = path.join(jobsRoot, projectId, "active.json");
  let lock = readJson(lockFile);
  let live;
  for (;;) {
    if (lock?.jobId !== jobId) return publicJob(readJson(file) ?? job);
    live = await ownerIsLive(lock);
    if (live === null) {
      const error = new Error(
        "書き出しプロセスの識別を確認できないため、安全にキャンセルできません",
      );
      error.statusCode = 409;
      throw error;
    }
    const latestLock = readJson(lockFile);
    job = readJson(file) ?? job;
    if (["succeeded", "failed", "cancelled"].includes(job.status)) return publicJob(job);
    if (!sameOwner(latestLock, lock)) {
      if (latestLock?.jobId === jobId) {
        lock = latestLock;
        continue;
      }
      return publicJob(job);
    }
    if (live === false) return (await getRenderJob(projectId, jobId)) ?? publicJob(job);
    break;
  }
  job.cancelRequested = true;
  job.status = "cancelling";
  writeState(file, job);
  if (lock.launcher && live) return publicJob(job);
  if (Number.isSafeInteger(lock.pid)) {
    if (process.platform === "win32") {
      const stopped = spawnSync("taskkill.exe", ["/pid", String(lock.pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
      });
      if (stopped.error) throw stopped.error;
    } else {
      try {
        process.kill(-lock.pid, "SIGTERM");
      } catch (error) {
        if (error?.code !== "ESRCH") throw error;
      }
    }
    for (let attempt = 0; attempt < 30 && (await ownerIsLive(lock)) !== false; attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 100));
    if ((await ownerIsLive(lock)) !== false) {
      const error = new Error("書き出しプロセスが終了しないため、jobを保護したままにしています");
      error.statusCode = 409;
      throw error;
    }
    const recovered = await recoverDeadOwner(projectId, lock, async () => {
      job = readJson(file) ?? job;
      if (!["succeeded", "failed"].includes(job.status)) {
        for (const aspect of persistedAspects(job)) {
          const temporary = jobArtifactPath(directory, `${aspect}.partial.mp4`);
          const previous = `${aspect}.previous.mp4`;
          if (job.aspects[aspect].status === "skipped") {
            removeJobArtifact(directory, `${aspect}.partial.mp4`);
            removeJobArtifact(directory, previous);
            continue;
          }
          if (!temporary || !jobArtifactPath(directory, previous)) {
            job.aspects[aspect].status = "cancelled";
            job.aspects[aspect].phase = "cancelled";
            continue;
          }
          if (
            job.phase === `publish:${aspect}` &&
            job.aspects[aspect].status === "rendering" &&
            !fs.existsSync(temporary)
          ) {
            job.aspects[aspect].status = "succeeded";
            job.aspects[aspect].phase = "complete";
            job.aspects[aspect].progress = 1;
          } else if (job.aspects[aspect].status !== "succeeded") {
            job.aspects[aspect].status = "cancelled";
            job.aspects[aspect].phase = "cancelled";
          }
          if (job.aspects[aspect].status !== "succeeded")
            removeJobArtifact(directory, `${aspect}.partial.mp4`);
          removeJobArtifact(directory, previous);
        }
        job.status = allAspectsSucceeded(job) ? "succeeded" : "cancelled";
        job.phase = job.status === "succeeded" ? "complete" : "cancelled";
      }
      job.cleanup = { status: "running", startedAt: new Date().toISOString() };
      writeState(file, job);
      removeJobArtifact(directory, "work", true);
      removeJobArtifact(directory, "assets", true);
      job.cleanup = { status: "complete", completedAt: new Date().toISOString() };
      writeState(file, job);
    });
    return recovered ? publicJob(readJson(file)) : publicJob(readJson(file) ?? job);
  }
  return publicJob(job);
}

export function waitForRenderJob(projectId, jobId, onProgress = () => {}) {
  return new Promise((resolve, reject) => {
    let previousPhase;
    const poll = async () => {
      let job;
      try {
        job = await getRenderJob(projectId, jobId);
      } catch (error) {
        reject(error);
        return;
      }
      if (!job) {
        reject(new Error("書き出しjobの状態ファイルが見つかりません"));
        return;
      }
      if (["succeeded", "failed", "cancelled"].includes(job.status)) {
        if (job.status === "succeeded") resolve(job);
        else reject(new Error(job.error ?? `render ${job.status}`));
      } else {
        if (job.phase !== previousPhase) {
          previousPhase = job.phase;
          onProgress(job);
        }
        setTimeout(poll, 150);
      }
    };
    void poll();
  });
}
