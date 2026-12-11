import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { dataRoot, loadPlan, sourceRoot } from "./project-utils.mjs";
import { ensurePrivateDirectory } from "./paths.mjs";
import { verifyRender } from "./verify-render.mjs";

const projectId = process.env.CI_RENDER_PROJECT_ID ?? "ci-render-smoke";
const testDirectory = process.env.CI_TEST_DIR;
const runnerTemp = process.env.RUNNER_TEMP;
if (!runnerTemp || !testDirectory || !path.isAbsolute(testDirectory)) {
  throw new Error("RUNNER_TEMPとCI_TEST_DIRの絶対パスが必要です");
}
const runRelative = path.relative(fs.realpathSync(runnerTemp), fs.realpathSync(testDirectory));
ensurePrivateDirectory(dataRoot);
const rootRelative = path.relative(fs.realpathSync(testDirectory), fs.realpathSync(dataRoot));
if (runRelative.startsWith("..") || path.isAbsolute(runRelative) || rootRelative.startsWith("..") || path.isAbsolute(rootRelative)) {
  throw new Error("render smokeはRUNNER_TEMP内のCI_TEST_DIR/worktreeでのみ実行できます");
}
const render = spawnSync("pnpm", ["run", "render", projectId], { cwd: sourceRoot, stdio: "inherit" });
if (render.error || render.status !== 0) {
  throw new Error(`render smokeに失敗しました${render.error ? `: ${render.error.message}` : ` (exit ${render.status})`}`);
}
const { renderPlan } = await loadPlan(projectId);
const snapshotDirectory = path.join(testDirectory, "snapshots");
fs.mkdirSync(snapshotDirectory, { recursive: true });

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.error || result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")}に失敗しました: ${result.stderr || result.error?.message || result.status}`);
  }
  return result.stdout;
}

for (const aspect of ["landscape", "portrait"]) {
  const outputFile = path.join(dataRoot, "output", `${projectId}-${aspect}.mp4`);
  verifyRender(renderPlan, aspect, outputFile);
  const snapshot = path.join(snapshotDirectory, `${projectId}-${aspect}-frame-30.png`);
  run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-ss", "1", "-i", outputFile, "-frames:v", "1", "-y", snapshot]);
  const probe = JSON.parse(run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", snapshot]));
  const expected = aspect === "landscape" ? { width: 1920, height: 1080 } : { width: 1080, height: 1920 };
  if (probe.streams?.[0]?.width !== expected.width || probe.streams?.[0]?.height !== expected.height) {
    throw new Error(`${aspect}: snapshot寸法が違います (${probe.streams?.[0]?.width}x${probe.streams?.[0]?.height})`);
  }
  run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", snapshot, "-f", "null", "-"]);
  const stats = run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", snapshot, "-vf", "signalstats,metadata=print:file=-", "-frames:v", "1", "-f", "null", "-"]);
  const low = Number(stats.match(/lavfi\.signalstats\.YLOW=([\d.]+)/)?.[1]);
  const high = Number(stats.match(/lavfi\.signalstats\.YHIGH=([\d.]+)/)?.[1]);
  if (!Number.isFinite(low) || !Number.isFinite(high) || high - low < 2) {
    throw new Error(`${aspect}: frame-30 snapshotがblankです`);
  }
  console.log(`${aspect}: frame 30 snapshot decoded (${expected.width}x${expected.height}, Y range ${low}-${high})`);
}
