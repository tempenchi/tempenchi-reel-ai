import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { dataRoot } from "../../scripts/paths.mjs";

function writeWav(file, seconds = 24) {
  const sampleRate = 48_000;
  const samples = sampleRate * seconds;
  const data = Buffer.alloc(samples * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, data]));
}

function writeVideo(file, includeAudio = true) {
  const inputs = ["-f", "lavfi", "-i", "color=c=navy:s=64x64:r=30:d=8"];
  if (includeAudio) inputs.push("-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono");
  const result = spawnSync(
    "ffmpeg",
    ["-hide_banner", "-loglevel", "error", ...inputs, "-t", "8", "-c:v", "mpeg4", "-pix_fmt", "yuv420p", ...(includeAudio ? ["-c:a", "aac", "-shortest"] : []), "-y", file],
    { encoding: "utf8" },
  );
  if (result.error || result.status !== 0) throw new Error("could not generate synthetic video fixture");
}

function writePng(file) {
  const result = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=navy:s=64x64", "-frames:v", "1", "-y", file], { encoding: "utf8" });
  if (result.error || result.status !== 0) throw new Error("could not generate synthetic image fixture");
}

function scene(id, type, asset, durationFrames = 120, transition = "crossfade") {
  return {
    id,
    type,
    asset,
    durationFrames,
    transitionOut: { type: transition, durationFrames: transition === "crossfade" ? 12 : 0 },
    framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
    ...(type === "video" ? { zoom: { from: 1, to: 1, durationFrames } } : {}),
    captions: [{ text: "Generated test caption", startFrame: 0, durationFrames: 60 }],
  };
}

export function createTestFixtures(root = dataRoot) {
  const assetDirectory = path.join(root, "assets", "samples");
  fs.mkdirSync(assetDirectory, { recursive: true });
  fs.mkdirSync(path.join(root, "assets", "audio"), { recursive: true });
  const imageNames = ["generated-image.svg"];
  for (const name of imageNames) {
    const file = path.join(assetDirectory, name);
    if (!fs.existsSync(file)) fs.writeFileSync(file, '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="32" height="64" fill="#345"/><rect x="32" width="32" height="64" fill="#f80"/></svg>\n');
  }
  const png = path.join(assetDirectory, "generated-image.png");
  if (!fs.existsSync(png)) writePng(png);
  const audioNames = ["generated-silence.wav"];
  for (const name of audioNames) {
    const file = path.join(assetDirectory, name);
    if (!fs.existsSync(file)) writeWav(file);
  }
  const videoNames = ["generated-video.mp4", "generated-video-silent.mp4"];
  for (const name of videoNames) {
    const file = path.join(assetDirectory, name);
    if (!fs.existsSync(file)) writeVideo(file, name !== "generated-video-silent.mp4");
  }

  const projects = path.join(root, "projects");
  const travelDirectory = path.join(projects, "fixture-travel");
  fs.mkdirSync(travelDirectory, { recursive: true });
  const travelPlan = path.join(travelDirectory, "edit-plan.json");
  if (!fs.existsSync(travelPlan)) {
    const scenes = [
      scene("scene-one", "video", "assets/samples/generated-video.mp4"),
      scene("scene-two", "image", "assets/samples/generated-image.svg"),
      scene("scene-three", "image", "assets/samples/generated-image.svg"),
      scene("scene-four", "video", "assets/samples/generated-video.mp4"),
      scene("scene-five", "image", "assets/samples/generated-image.svg", 150, "cut"),
    ];
    const plan = {
      schemaVersion: 1,
      id: "fixture-travel",
      title: "Generated test project",
      fps: 30,
      style: "youtuber",
      scenes,
      audio: {
        music: { asset: "assets/samples/generated-silence.wav", volume: 0.1, preservePitch: true },
        voice: null,
        sfx: [{ asset: "assets/samples/generated-silence.wav", startFrame: 60, durationFrames: 30, volume: 0.2 }],
      },
    };
    fs.writeFileSync(travelPlan, `${JSON.stringify(plan, null, 2)}\n`);
  }

  const compositeDirectory = path.join(projects, "fixture-composite");
  fs.mkdirSync(compositeDirectory, { recursive: true });
  const compositePlan = path.join(compositeDirectory, "edit-plan.json");
  if (!fs.existsSync(compositePlan)) {
    const halfLayout = {
      landscape: { x: 0.5, y: 0, width: 0.5, height: 1 },
      portrait: { x: 0, y: 0.5, width: 1, height: 0.5 },
    };
    const plan = {
      schemaVersion: 1,
      id: "fixture-composite",
      title: "Generated composite fixture",
      fps: 30,
      style: "youtuber",
      scenes: [
        {
          ...scene("picture-overlay", "video", "assets/samples/generated-video.mp4", 126, "crossfade"),
          zoom: { from: 1, to: 1, durationFrames: 120 },
          layers: [{ id: "coffee-picture", type: "image", asset: "assets/samples/generated-image.svg", startFrame: 18, durationFrames: 90, layout: halfLayout }],
        },
        {
          ...scene("split-scene", "video", "assets/samples/generated-video.mp4", 126, "cut"),
          zoom: { from: 1, to: 1, durationFrames: 1 },
          layout: { landscape: { x: 0, y: 0, width: 0.5, height: 1 }, portrait: { x: 0, y: 0, width: 1, height: 0.5 } },
          layers: [{ id: "train-video", type: "video", asset: "assets/samples/generated-video.mp4", startFrame: 12, durationFrames: 96, sourceStartFrame: 15, layout: halfLayout }],
        },
      ],
    };
    fs.writeFileSync(compositePlan, `${JSON.stringify(plan, null, 2)}\n`);
  }
}
