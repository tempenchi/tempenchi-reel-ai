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
if (
  runRelative.startsWith("..") ||
  path.isAbsolute(runRelative) ||
  rootRelative.startsWith("..") ||
  path.isAbsolute(rootRelative)
) {
  throw new Error("render smokeはRUNNER_TEMP内のCI_TEST_DIR/worktreeでのみ実行できます");
}
const { checked, renderPlan } = await loadPlan(projectId);
if (
  checked.audio.music?.durationFrames !== renderPlan.durationFrames ||
  checked.audio.music.volume !== 0.15
) {
  throw new Error("BGMの尺または音量が編集計画どおりではありません");
}
if (
  checked.audio.voice?.durationFrames !== renderPlan.durationFrames ||
  checked.audio.voice.volume !== 0.75
) {
  throw new Error("ナレーションの尺または音量が編集計画どおりではありません");
}
if (
  checked.audio.sfx.length !== 1 ||
  checked.audio.sfx[0].startFrame !== 30 ||
  checked.audio.sfx[0].durationFrames !== 15 ||
  checked.audio.sfx[0].volume !== 0.5
) {
  throw new Error("SFXの配置または音量が編集計画どおりではありません");
}
const hyperframesCheck = spawnSync("pnpm", ["run", "check", projectId], {
  cwd: sourceRoot,
  stdio: "inherit",
});
if (hyperframesCheck.error || hyperframesCheck.status !== 0) {
  throw new Error(
    `HyperFrames checkに失敗しました${hyperframesCheck.error ? `: ${hyperframesCheck.error.message}` : ` (exit ${hyperframesCheck.status})`}`,
  );
}
const render = spawnSync("pnpm", ["run", "render", projectId], {
  cwd: sourceRoot,
  stdio: "inherit",
});
if (render.error || render.status !== 0) {
  throw new Error(
    `render smokeに失敗しました${render.error ? `: ${render.error.message}` : ` (exit ${render.status})`}`,
  );
}
const snapshotDirectory = path.join(testDirectory, "snapshots");
fs.mkdirSync(snapshotDirectory, { recursive: true });

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.error || result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")}に失敗しました: ${result.stderr || result.error?.message || result.status}`,
    );
  }
  return result.stdout;
}

function audioRms(file, startSeconds, durationSeconds, filter) {
  const bytes = runBytes("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-ss",
    String(startSeconds),
    "-i",
    file,
    "-t",
    String(durationSeconds),
    "-map",
    "0:a:0",
    "-vn",
    "-af",
    filter,
    "-ac",
    "1",
    "-ar",
    "48000",
    "-f",
    "f32le",
    "pipe:1",
  ]);
  const pcm = Buffer.from(bytes);
  const samples = Math.floor(pcm.length / 4);
  if (!samples) throw new Error(`音声を解析できませんでした: ${file}`);
  let squares = 0;
  for (let index = 0; index < samples; index += 1) {
    const sample = pcm.readFloatLE(index * 4);
    squares += sample * sample;
  }
  return Math.sqrt(squares / samples);
}

function runBytes(command, args) {
  const result = spawnSync(command, args, { encoding: null });
  if (result.error || result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")}に失敗しました: ${result.stderr?.toString("utf8") || result.error?.message || result.status}`,
    );
  }
  return result.stdout;
}

for (const aspect of ["landscape", "portrait"]) {
  const outputFile = path.join(dataRoot, "output", `${projectId}-${aspect}.mp4`);
  verifyRender(renderPlan, aspect, outputFile);
  const snapshot = path.join(snapshotDirectory, `${projectId}-${aspect}-frame-30.png`);
  run("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-ss",
    "1",
    "-i",
    outputFile,
    "-frames:v",
    "1",
    "-y",
    snapshot,
  ]);
  const probe = JSON.parse(
    run("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height",
      "-of",
      "json",
      snapshot,
    ]),
  );
  const expected =
    aspect === "landscape" ? { width: 1920, height: 1080 } : { width: 1080, height: 1920 };
  if (
    probe.streams?.[0]?.width !== expected.width ||
    probe.streams?.[0]?.height !== expected.height
  ) {
    throw new Error(
      `${aspect}: snapshot寸法が違います (${probe.streams?.[0]?.width}x${probe.streams?.[0]?.height})`,
    );
  }
  run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", snapshot, "-f", "null", "-"]);
  const stats = run("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    snapshot,
    "-vf",
    "signalstats,metadata=print:file=-",
    "-frames:v",
    "1",
    "-f",
    "null",
    "-",
  ]);
  const minimum = Number(stats.match(/lavfi\.signalstats\.YMIN=([\d.]+)/)?.[1]);
  const maximum = Number(stats.match(/lavfi\.signalstats\.YMAX=([\d.]+)/)?.[1]);
  if (!Number.isFinite(minimum) || !Number.isFinite(maximum) || maximum - minimum < 2) {
    throw new Error(`${aspect}: frame-30 snapshotがblankです`);
  }
  console.log(
    `${aspect}: frame 30 snapshot decoded (${expected.width}x${expected.height}, Y range ${minimum}-${maximum})`,
  );
}

const landscapeOutput = path.join(dataRoot, "output", `${projectId}-landscape.mp4`);
const narrationBand = "highpass=f=700,lowpass=f=1100";
const musicBand = "highpass=f=120,lowpass=f=350";
const sfxBand = "highpass=f=1500,lowpass=f=2000";
const narrationRms = audioRms(landscapeOutput, 0.25, 0.5, narrationBand);
const musicRms = audioRms(landscapeOutput, 0.25, 0.5, musicBand);
const sfxBeforeRms = audioRms(landscapeOutput, 0.5, 0.3, sfxBand);
const sfxDuringRms = audioRms(landscapeOutput, 1.05, 0.3, sfxBand);
if (!(musicRms > 0) || narrationRms < musicRms * 2)
  throw new Error(`ナレーションがBGMより十分大きくありません (${narrationRms}/${musicRms})`);
if (!(sfxDuringRms > 0) || sfxDuringRms < sfxBeforeRms * 1.4)
  throw new Error(`SFXが指定位置で再生されません (${sfxDuringRms}/${sfxBeforeRms})`);
console.log(
  `audio mix: narration/BGM RMS ${narrationRms.toFixed(4)}/${musicRms.toFixed(4)}, SFX before/during ${sfxBeforeRms.toFixed(4)}/${sfxDuringRms.toFixed(4)}`,
);
