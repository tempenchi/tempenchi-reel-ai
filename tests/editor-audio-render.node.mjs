import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { renderPlanHtml } from "../src/render-plan-html.mjs";
import { dataRoot, sourceRoot } from "../scripts/project-utils.mjs";

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: sourceRoot,
    encoding: null,
    maxBuffer: 8 * 1024 * 1024,
    timeout: 180_000,
    ...options,
  });
  if (result.error || result.status !== 0) {
    const stderr = result.stderr?.toString("utf8").trim();
    throw new Error(`${command} failed${stderr ? `: ${stderr}` : ""}`, { cause: result.error });
  }
  return result;
}

function rmsOf(pcm) {
  const sampleCount = Math.floor(pcm.length / 4);
  if (sampleCount === 0) throw new Error("FFmpegが音声サンプルを返しませんでした");
  let sumSquares = 0;
  for (let index = 0; index < sampleCount; index += 1) {
    const sample = pcm.readFloatLE(index * 4);
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / sampleCount);
}

function estimateFrequency(pcm, sampleRate = 48_000) {
  const sampleCount = Math.floor(pcm.length / 4);
  let crossings = 0;
  for (let index = 1; index < sampleCount; index += 1) {
    if (pcm.readFloatLE((index - 1) * 4) <= 0 && pcm.readFloatLE(index * 4) > 0) crossings += 1;
  }
  return crossings / (sampleCount / sampleRate);
}

function decodeWindow(file, startSeconds, durationSeconds) {
  return run("ffmpeg", [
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
    "-ac",
    "1",
    "-ar",
    "48000",
    "-f",
    "f32le",
    "-acodec",
    "pcm_f32le",
    "pipe:1",
  ]).stdout;
}

test("HyperFrames exports V2 audio gain as 1x/2x RMS, preserves source offsets, and leaves gaps silent", async () => {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-audio-render-"));
  const assetName = `audio-rms-${process.pid}-${Date.now()}.wav`;
  const assetPath = path.join(dataRoot, "assets", "samples", assetName);
  const assetRelativePath = `assets/samples/${assetName}`;
  const stage = path.join(temporaryRoot, "stage");
  const output = path.join(temporaryRoot, "audio-rms.mp4");

  try {
    run("ffmpeg", [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=1",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=880:sample_rate=48000:duration=1",
      "-filter_complex",
      "[0:a][1:a]concat=n=2:v=0:a=1[out]",
      "-map",
      "[out]",
      "-c:a",
      "pcm_s16le",
      assetPath,
    ]);

    await fs.mkdir(stage);
    await fs.symlink(path.join(dataRoot, "assets"), path.join(stage, "assets"), "dir");
    await fs.symlink(path.join(sourceRoot, "node_modules"), path.join(stage, "node_modules"), "dir");

    const renderPlan = {
      id: "audio-rms-contract",
      fps: 30,
      durationFrames: 120,
      legacyDurationFrames: 0,
      style: {
        background: "#101820",
        accent: "#ffe14a",
        captionColor: "#ffffff",
        captionPlate: "rgba(8, 12, 18, 0.78)",
        captionFont: "Noto Sans JP",
        captionWeight: 900,
        captionOutline: "#111820",
        captionRadius: 22,
        titleFont: "Noto Sans JP",
      },
      visualNodes: [
        {
          kind: "native-media",
          id: "audio-rms-background",
          itemId: "audio-rms-background",
          trackId: "visuals",
          trackOrder: 0,
          itemOrder: 0,
          mediaType: "image",
          asset: "assets/samples/generated-image.svg",
          startFrame: 0,
          durationFrames: 120,
          sourceStartFrame: 0,
          framing: {
            landscape: { x: 0.5, y: 0.5 },
            portrait: { x: 0.5, y: 0.5 },
          },
        },
      ],
      audioClips: [
        {
          kind: "item",
          id: "audio-rms-one-times",
          itemId: "audio-rms-one-times",
          trackId: "audio",
          asset: assetRelativePath,
          startFrame: 30,
          durationFrames: 30,
          sourceStartFrame: 0,
          volume: 1,
          fadeInFrames: 6,
          fadeOutFrames: 12,
        },
        {
          kind: "item",
          id: "audio-rms-two-times",
          itemId: "audio-rms-two-times",
          trackId: "audio",
          asset: assetRelativePath,
          startFrame: 90,
          durationFrames: 30,
          sourceStartFrame: 30,
          volume: 2,
          fadeInFrames: 6,
          fadeOutFrames: 12,
        },
      ],
      audioExpected: true,
      hasNativeVisuals: true,
      hasNativeItems: true,
      isV2: true,
    };

    await fs.writeFile(path.join(stage, "index.html"), renderPlanHtml(renderPlan, "landscape"));
    await fs.writeFile(
      path.join(stage, "meta.json"),
      JSON.stringify({ id: "audio-rms-contract", name: "audio rms" }),
    );
    const hyperframes = path.join(sourceRoot, "node_modules", ".bin", "hyperframes");
    run(
      hyperframes,
      [
        "render",
        "--output",
        output,
        "--fps",
        "30",
        "--workers",
        "1",
        "--quality",
        "draft",
        "--resolution",
        "landscape",
      ],
      { cwd: stage, encoding: "utf8" },
    );

    const oneTimes = decodeWindow(output, 1.1, 0.8);
    const silence = decodeWindow(output, 2.1, 0.7);
    const twoTimes = decodeWindow(output, 3.1, 0.8);
    const fadeInEdge = decodeWindow(output, 1.01, 0.06);
    const stableCenter = decodeWindow(output, 1.3, 0.1);
    const fadeOutEdge = decodeWindow(output, 1.92, 0.06);
    const oneTimesRms = rmsOf(oneTimes);
    const twoTimesRms = rmsOf(twoTimes);
    const ratio = twoTimesRms / oneTimesRms;
    assert.ok(ratio > 1.8 && ratio < 2.2, `2x/1x RMS ratio was ${ratio}`);
    assert.ok(
      rmsOf(fadeInEdge) < rmsOf(stableCenter) * 0.5,
      "fade-in did not lower the clip's leading edge",
    );
    assert.ok(
      rmsOf(fadeOutEdge) < rmsOf(stableCenter) * 0.5,
      "fade-out did not lower the clip's trailing edge",
    );
    assert.ok(rmsOf(silence) < 0.001, `audio gap was not silent (RMS ${rmsOf(silence)})`);
    const sourceFrequency = estimateFrequency(twoTimes);
    assert.ok(
      sourceFrequency > 820 && sourceFrequency < 940,
      `trimmed source frequency was ${sourceFrequency} Hz`,
    );
  } finally {
    await fs.rm(assetPath, { force: true });
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("HyperFrames keeps or shifts pitch at clip speed according to preservePitch", async () => {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-audio-pitch-"));
  const assetName = `audio-pitch-${process.pid}-${Date.now()}.wav`;
  const assetPath = path.join(dataRoot, "assets", "samples", assetName);
  const assetRelativePath = `assets/samples/${assetName}`;
  const stage = path.join(temporaryRoot, "stage");
  const output = path.join(temporaryRoot, "audio-pitch.mp4");

  try {
    run("ffmpeg", [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=4",
      "-c:a",
      "pcm_s16le",
      assetPath,
    ]);
    await fs.mkdir(stage);
    await fs.symlink(path.join(dataRoot, "assets"), path.join(stage, "assets"), "dir");
    await fs.symlink(path.join(sourceRoot, "node_modules"), path.join(stage, "node_modules"), "dir");

    const renderPlan = {
      id: "audio-pitch-contract",
      fps: 30,
      durationFrames: 120,
      legacyDurationFrames: 0,
      style: {
        background: "#101820",
        accent: "#ffe14a",
        captionColor: "#ffffff",
        captionPlate: "rgba(8, 12, 18, 0.78)",
        captionFont: "Noto Sans JP",
        captionWeight: 900,
        captionOutline: "#111820",
        captionRadius: 22,
        titleFont: "Noto Sans JP",
      },
      visualNodes: [],
      audioClips: [
        {
          kind: "item",
          id: "pitch-preserved",
          asset: assetRelativePath,
          startFrame: 0,
          durationFrames: 60,
          sourceStartFrame: 0,
          speed: 2,
          preservePitch: true,
          volume: 1,
        },
        {
          kind: "item",
          id: "pitch-shifted",
          asset: assetRelativePath,
          startFrame: 60,
          durationFrames: 60,
          sourceStartFrame: 0,
          speed: 2,
          preservePitch: false,
          volume: 1,
        },
      ],
      audioExpected: true,
      hasNativeVisuals: false,
      hasNativeItems: false,
      isV2: true,
    };

    await fs.writeFile(path.join(stage, "index.html"), renderPlanHtml(renderPlan, "landscape"));
    await fs.writeFile(
      path.join(stage, "meta.json"),
      JSON.stringify({ id: "audio-pitch-contract", name: "audio pitch" }),
    );
    const hyperframes = path.join(sourceRoot, "node_modules", ".bin", "hyperframes");
    run(
      hyperframes,
      [
        "render",
        "--output",
        output,
        "--fps",
        "30",
        "--workers",
        "1",
        "--quality",
        "draft",
        "--resolution",
        "landscape",
      ],
      { cwd: stage, encoding: "utf8" },
    );

    const preservedFrequency = estimateFrequency(decodeWindow(output, 0.5, 0.8));
    const shiftedFrequency = estimateFrequency(decodeWindow(output, 2.5, 0.8));
    assert.ok(
      preservedFrequency > 410 && preservedFrequency < 470,
      `preserved pitch was ${preservedFrequency} Hz`,
    );
    assert.ok(
      shiftedFrequency > 820 && shiftedFrequency < 940,
      `shifted pitch was ${shiftedFrequency} Hz`,
    );
  } finally {
    await fs.rm(assetPath, { force: true });
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("HyperFrames renders clip gain keyframe windows, a nonzero curve, and edge fades together", async () => {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-audio-keyframes-"));
  const assetName = `audio-keyframes-${process.pid}-${Date.now()}.wav`;
  const assetPath = path.join(dataRoot, "assets", "samples", assetName);
  const assetRelativePath = `assets/samples/${assetName}`;
  const stage = path.join(temporaryRoot, "stage");
  const output = path.join(temporaryRoot, "audio-keyframes.mp4");

  try {
    run("ffmpeg", [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=4",
      "-c:a",
      "pcm_s16le",
      assetPath,
    ]);

    await fs.mkdir(stage);
    await fs.symlink(path.join(dataRoot, "assets"), path.join(stage, "assets"), "dir");
    await fs.symlink(path.join(sourceRoot, "node_modules"), path.join(stage, "node_modules"), "dir");

    const renderPlan = {
      id: "audio-keyframe-rms-contract",
      fps: 30,
      durationFrames: 120,
      legacyDurationFrames: 0,
      style: {
        background: "#101820",
        accent: "#ffe14a",
        captionColor: "#ffffff",
        captionPlate: "rgba(8, 12, 18, 0.78)",
        captionFont: "Noto Sans JP",
        captionWeight: 900,
        captionOutline: "#111820",
        captionRadius: 22,
        titleFont: "Noto Sans JP",
      },
      visualNodes: [
        {
          kind: "native-media",
          id: "audio-keyframe-background",
          itemId: "audio-keyframe-background",
          trackId: "visuals",
          trackOrder: 0,
          itemOrder: 0,
          mediaType: "image",
          asset: "assets/samples/generated-image.svg",
          startFrame: 0,
          durationFrames: 120,
          sourceStartFrame: 0,
          framing: {
            landscape: { x: 0.5, y: 0.5 },
            portrait: { x: 0.5, y: 0.5 },
          },
        },
      ],
      audioClips: [
        {
          kind: "item",
          id: "audio-keyframe-curve",
          itemId: "audio-keyframe-curve",
          trackId: "voice",
          asset: assetRelativePath,
          startFrame: 0,
          durationFrames: 120,
          sourceStartFrame: 0,
          volume: 1,
          fadeInFrames: 6,
          fadeOutFrames: 6,
          gainPoints: [
            { frame: 0, value: 1, interpolation: "linear" },
            { frame: 30, value: 1, interpolation: "curve", curve: 0.5 },
            { frame: 90, value: 0.2, interpolation: "linear" },
          ],
        },
      ],
      audioExpected: true,
      hasNativeVisuals: true,
      hasNativeItems: true,
      isV2: true,
    };

    await fs.writeFile(path.join(stage, "index.html"), renderPlanHtml(renderPlan, "landscape"));
    await fs.writeFile(
      path.join(stage, "meta.json"),
      JSON.stringify({ id: "audio-keyframe-rms-contract", name: "audio keyframes" }),
    );
    const hyperframes = path.join(sourceRoot, "node_modules", ".bin", "hyperframes");
    run(
      hyperframes,
      [
        "render",
        "--output",
        output,
        "--fps",
        "30",
        "--workers",
        "1",
        "--quality",
        "draft",
        "--resolution",
        "landscape",
      ],
      { cwd: stage, encoding: "utf8" },
    );

    const base = rmsOf(decodeWindow(output, 0.5, 0.2));
    const curvedMidpoint = rmsOf(decodeWindow(output, 2, 0.1));
    const heldFinalLevel = rmsOf(decodeWindow(output, 3.25, 0.3));
    const fadeInEdge = rmsOf(decodeWindow(output, 0.02, 0.06));
    const curveRatio = curvedMidpoint / base;
    const finalRatio = heldFinalLevel / base;
    assert.ok(curveRatio > 0.72 && curveRatio < 0.88, `curve midpoint RMS ratio was ${curveRatio}`);
    assert.ok(finalRatio > 0.14 && finalRatio < 0.26, `final keyframe RMS ratio was ${finalRatio}`);
    assert.ok(fadeInEdge < base * 0.5, "automation replaced the requested fade-in");
  } finally {
    await fs.rm(assetPath, { force: true });
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  }
});
