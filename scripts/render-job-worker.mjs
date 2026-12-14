import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { buildProject, dataRoot, sourceRoot } from "./project-utils.mjs";
import { publishRenderOutput } from "./publish-render-output.mjs";
import { jobArtifactPath, realJobDirectory, removeJobArtifact } from "./render-job-paths.mjs";
import { finalizeRenderJob } from "./render-job-cleanup.mjs";
import { verifyRender } from "./verify-render.mjs";

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? null : process.argv[index + 1];
}

const projectId = argument("--project");
const jobId = argument("--job");
const nonce = argument("--owner");
if (
  !/^[a-z0-9][a-z0-9_-]*$/.test(projectId ?? "") ||
  !/^[a-f0-9-]{36}$/.test(jobId ?? "") ||
  !/^[a-f0-9]{32}$/.test(nonce ?? "")
)
  throw new Error("render job worker arguments are invalid");

const directory = path.join(dataRoot, "output", ".jobs", projectId, jobId);
if (realJobDirectory(directory) !== directory)
  throw new Error("書き出しjobフォルダーが安全ではありません");
if (!jobArtifactPath(directory, "job.json"))
  throw new Error("書き出しjobの状態ファイルが安全ではありません");
const stateFile = path.join(directory, "job.json");
const lockFile = path.join(dataRoot, "output", ".jobs", projectId, "active.json");
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
const aspectNames = new Set(["landscape", "portrait"]);
if (
  !state.aspects ||
  typeof state.aspects !== "object" ||
  Array.isArray(state.aspects) ||
  Object.keys(state.aspects).length === 0 ||
  Object.keys(state.aspects).some((aspect) => !aspectNames.has(aspect))
)
  throw new Error("書き出しjobのaspect状態が不正です");
const requestedAspects = Object.keys(state.aspects).filter(
  (aspect) => state.aspects[aspect].status !== "skipped",
);
const cli = path.join(sourceRoot, "node_modules", ".bin", "hyperframes");
const finalOutputs = {
  landscape: path.join(dataRoot, "output", `${projectId}-landscape.mp4`),
  portrait: path.join(dataRoot, "output", `${projectId}-portrait.mp4`),
};

let ownsLock = false;
for (let attempt = 0; attempt < 100; attempt += 1) {
  try {
    const lock = JSON.parse(fs.readFileSync(lockFile, "utf8"));
    if (lock.jobId !== jobId || lock.nonce !== nonce) break;
    if (lock.pid === process.pid) {
      ownsLock = true;
      break;
    }
  } catch {
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 25));
}
if (!ownsLock) throw new Error("書き出しjobのowner lockを取得できません");

function persist() {
  const temporary = `${stateFile}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(state)}\n`, { flag: "wx", mode: 0o600 });
  fs.renameSync(temporary, stateFile);
}

try {
  state.status = "running";
  state.startedAt = new Date().toISOString();
  persist();
  const workRootPath = path.join(directory, "work");
  if (
    !jobArtifactPath(directory, "assets", "directory") ||
    !jobArtifactPath(directory, "work", "directory") ||
    (fs.existsSync(workRootPath) &&
      ["landscape", "portrait"].some(
        (aspect) => !jobArtifactPath(directory, `work/${aspect}`, "directory"),
      ))
  )
    throw new Error("書き出しjobの作業パスが安全ではありません");
  const { renderPlan, workRoot } = await buildProject(projectId, {
    plan: state.sourcePlan,
    renderPlan: state.renderPlan,
    workRoot: path.join(directory, "work"),
    assetsRoot: path.join(directory, "assets"),
  });
  for (const aspect of requestedAspects) {
    if (state.cancelRequested) {
      state.status = "cancelled";
      state.phase = "cancelled";
      break;
    }
    const aspectState = state.aspects[aspect];
    aspectState.status = "rendering";
    aspectState.phase = "render";
    aspectState.progress = 0;
    state.phase = `render:${aspect}`;
    persist();
    const temporaryOutput = path.join(directory, `${aspect}.partial.mp4`);
    if (!jobArtifactPath(directory, `${aspect}.partial.mp4`))
      throw new Error("一時出力パスが安全ではありません");
    removeJobArtifact(directory, `${aspect}.partial.mp4`);
    const result = spawnSync(
      cli,
      [
        "render",
        "--output",
        temporaryOutput,
        "--fps",
        String(renderPlan.fps),
        "--workers",
        "1",
        "--quality",
        "standard",
        ...(state.range &&
        (state.range.startFrame > 0 || state.range.endFrame < renderPlan.durationFrames)
          ? [
              "--start",
              String(state.range.startFrame / renderPlan.fps),
              "--end",
              String(state.range.endFrame / renderPlan.fps),
            ]
          : []),
      ],
      { cwd: path.join(workRoot, aspect), stdio: "inherit" },
    );
    if (result.error) throw result.error;
    if (result.status !== 0)
      throw new Error(`${aspect}のレンダーに失敗しました (exit=${result.status})`);
    state.phase = `verify:${aspect}`;
    aspectState.phase = "verify";
    persist();
    verifyRender(renderPlan, aspect, temporaryOutput, state.range);
    if (state.cancelRequested) {
      removeJobArtifact(directory, `${aspect}.partial.mp4`);
      state.status = "cancelled";
      state.phase = "cancelled";
      break;
    }
    state.phase = `publish:${aspect}`;
    aspectState.phase = "publish";
    persist();
    if (!jobArtifactPath(directory, `${aspect}.previous.mp4`))
      throw new Error("既存出力退避パスが安全ではありません");
    publishRenderOutput(
      temporaryOutput,
      finalOutputs[aspect],
      path.join(directory, `${aspect}.previous.mp4`),
    );
    aspectState.status = "succeeded";
    aspectState.phase = "complete";
    aspectState.progress = 1;
    state.completedAtAspect = aspect;
    persist();
  }
  if (state.status !== "cancelled") {
    state.status = "succeeded";
    state.phase = "complete";
  }
} catch (error) {
  state.status = state.cancelRequested ? "cancelled" : "failed";
  state.phase = state.status;
  state.error = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
  if (!state.cancelRequested) {
    const failedAspect = Object.values(state.aspects).find((item) => item.status === "rendering");
    if (failedAspect) failedAspect.error = state.error;
  }
} finally {
  for (const aspect of Object.keys(state.aspects)) {
    if (state.aspects[aspect].status !== "succeeded") {
      if (state.aspects[aspect].status === "rendering") {
        state.aspects[aspect].status = state.cancelRequested ? "cancelled" : "failed";
        state.aspects[aspect].phase = state.aspects[aspect].status;
      } else if (state.aspects[aspect].status === "queued") {
        state.aspects[aspect].status = state.cancelRequested ? "cancelled" : "failed";
        state.aspects[aspect].phase = state.aspects[aspect].status;
        if (!state.cancelRequested)
          state.aspects[aspect].error = "前の画角で失敗したため実行されませんでした";
      }
    }
  }
  state.completedAt = new Date().toISOString();
  finalizeRenderJob({
    state,
    persist,
    cleanup() {
      const remove = (relativePath, recursive = false) => {
        const safePath = jobArtifactPath(directory, relativePath, recursive ? "directory" : "file");
        if (!safePath) throw new Error("書き出し一時ファイルの安全性を確認できません");
        if (fs.existsSync(safePath) && !removeJobArtifact(directory, relativePath, recursive))
          throw new Error("書き出し一時ファイルを削除できません");
      };
      remove("work", true);
      remove("assets", true);
      for (const aspect of Object.keys(state.aspects)) {
        remove(`${aspect}.partial.mp4`);
        remove(`${aspect}.previous.mp4`);
      }
    },
    releaseLock() {
      const lock = JSON.parse(fs.readFileSync(lockFile, "utf8"));
      if (lock.jobId === jobId && lock.nonce === nonce) fs.unlinkSync(lockFile);
    },
  });
}
