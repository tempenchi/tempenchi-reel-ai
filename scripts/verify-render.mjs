import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { dataRoot, listProjectIds, loadPlan } from "./project-utils.mjs";

function probe(file) {
  const result = spawnSync("ffprobe", ["-v", "error", "-count_frames", "-show_entries", "format=duration,size:stream=codec_type,codec_name,width,height,avg_frame_rate,nb_read_frames", "-of", "json", file], { encoding: "utf8" });
  if (result.error || result.status !== 0) throw new Error(`ffprobeに失敗しました: ${file}${result.stderr ? ` (${result.stderr.trim()})` : ""}`);
  return JSON.parse(result.stdout);
}

function frameRate(value) {
  const [num, den] = String(value ?? "0/1").split("/").map(Number);
  return den ? num / den : 0;
}

export function verifyRender(renderPlan, aspect, file = path.join(dataRoot, "output", `${renderPlan.id}-${aspect}.mp4`), range = undefined) {
  if (!fs.existsSync(file) || fs.statSync(file).size === 0) throw new Error(`MP4出力がありません: ${file}`);
  const result = probe(file);
  const summary = validateProbeResult(result, renderPlan, aspect, file, range);
  console.log(JSON.stringify(summary));
  return summary;
}

export function validateProbeResult(result, renderPlan, aspect, file = "output.mp4", range = undefined) {
  const video = result.streams.find((stream) => stream.codec_type === "video");
  const audio = result.streams.find((stream) => stream.codec_type === "audio");
  const expected = aspect === "landscape" ? { width: 1920, height: 1080 } : { width: 1080, height: 1920 };
  const duration = Number(result.format.duration);
  const expectedFrames = range ? range.endFrame - range.startFrame : renderPlan.durationFrames;
  const expectedDuration = expectedFrames / renderPlan.fps;
  if (!video) throw new Error(`${aspect}: video streamがありません`);
  if (video.codec_name !== "h264") throw new Error(`${aspect}: video codecが違います (${video.codec_name ?? "unknown"}, expected h264)`);
  if (video.width !== expected.width || video.height !== expected.height) throw new Error(`${aspect}: 解像度が違います (${video.width}x${video.height})`);
  if (Math.abs(frameRate(video.avg_frame_rate) - renderPlan.fps) > 0.001) throw new Error(`${aspect}: FPSが違います (${video.avg_frame_rate})`);
  if (Math.abs(duration - expectedDuration) > 1 / renderPlan.fps) throw new Error(`${aspect}: 尺が違います (${duration}s, expected ${expectedDuration}s)`);
  const frames = Number(video.nb_read_frames);
  if (!Number.isInteger(frames) || frames !== expectedFrames) {
    throw new Error(`${aspect}: フレーム数が違います (${video.nb_read_frames ?? "unknown"}, expected ${expectedFrames})`);
  }
  if (renderPlan.audioExpected && !audio) throw new Error(`${aspect}: audio streamがありません`);
  if (!renderPlan.audioExpected && audio) throw new Error(`${aspect}: audio streamは不要ですが存在します`);
  if (audio && audio.codec_name !== "aac") throw new Error(`${aspect}: audio codecが違います (${audio.codec_name ?? "unknown"}, expected aac)`);

  return { aspect, file: path.relative(dataRoot, file), bytes: Number(result.format.size), width: video.width, height: video.height, fps: frameRate(video.avg_frame_rate), duration, frames, video: video.codec_name, audio: audio?.codec_name ?? null };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const requested = process.argv[2];
    const projects = requested
      ? [requested]
      : listProjectIds();
    if (projects.length === 0) throw new Error("projects/<作品名>/edit-plan.json がありません");
    for (const projectId of projects) {
      const { renderPlan } = await loadPlan(projectId);
      verifyRender(renderPlan, "landscape");
      verifyRender(renderPlan, "portrait");
    }
  } catch (error) {
    console.error(`出力検証失敗: ${error.message}`);
    process.exitCode = 1;
  }
}
