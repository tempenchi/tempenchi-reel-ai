import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { dataRoot } from "./project-utils.mjs";
import { ensurePrivateDirectory } from "./paths.mjs";

const projectId = process.env.CI_RENDER_PROJECT_ID ?? "ci-render-smoke";
if (!/^[a-z0-9][a-z0-9_-]*$/.test(projectId)) throw new Error("fixture project idが不正です");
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
  throw new Error("render fixtureはRUNNER_TEMP内のCI_TEST_DIR/worktreeでのみ作成できます");
}
const projectDirectory = path.join(dataRoot, "projects", projectId);
const musicDirectory = path.join(dataRoot, "assets", "music");
const audioDirectory = path.join(dataRoot, "assets", "audio");
if (
  fs.existsSync(projectDirectory) ||
  fs.existsSync(musicDirectory) ||
  fs.existsSync(audioDirectory)
) {
  throw new Error("render smoke fixtureがすでに存在します");
}
fs.mkdirSync(projectDirectory, { recursive: true });
fs.mkdirSync(musicDirectory, { recursive: true });
fs.mkdirSync(audioDirectory, { recursive: true });
const sampleDirectory = path.join(dataRoot, "assets", "samples");
fs.mkdirSync(sampleDirectory, { recursive: true });
// Keep the artwork and title inside the central crop shared by landscape and portrait.
fs.writeFileSync(
  path.join(sampleDirectory, "ci-render-smoke.svg"),
  '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640" viewBox="0 0 640 640"><rect width="640" height="640" fill="#203040"/><circle cx="320" cy="250" r="68" fill="#d4a85c"/><text x="320" y="365" fill="#fff" font-family="sans-serif" font-size="26" text-anchor="middle">CI audio render</text></svg>\n',
  { flag: "wx" },
);
for (const [directory, name, frequency, duration] of [
  [musicDirectory, "ci-render-smoke-music.wav", 220, 2],
  [audioDirectory, "ci-render-smoke-narration.wav", 880, 2],
  [audioDirectory, "ci-render-smoke-sfx.wav", 1760, 1],
]) {
  const generated = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${frequency}:sample_rate=44100:duration=${duration}`,
      "-ac",
      "2",
      "-c:a",
      "pcm_s16le",
      path.join(directory, name),
    ],
    { encoding: "utf8" },
  );
  if (generated.error || generated.status !== 0) {
    throw new Error(
      `短尺の音声fixtureを生成できません (${name}): ${generated.stderr ?? generated.error}`,
    );
  }
}
const plan = {
  schemaVersion: 1,
  id: projectId,
  title: "CI render smoke",
  fps: 30,
  style: "youtuber",
  scenes: [
    {
      id: "smoke-scene",
      type: "image",
      asset: "assets/samples/ci-render-smoke.svg",
      durationFrames: 60,
      transitionOut: { type: "cut", durationFrames: 0 },
      framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
      zoom: { from: 1, to: 1, durationFrames: 60 },
      captions: [{ text: "CI smoke frame", startFrame: 0, durationFrames: 60 }],
    },
  ],
  audio: {
    music: { asset: "assets/music/ci-render-smoke-music.wav", volume: 0.15 },
    voice: {
      asset: "assets/audio/ci-render-smoke-narration.wav",
      durationFrames: 60,
      volume: 0.75,
    },
    sfx: [
      {
        asset: "assets/audio/ci-render-smoke-sfx.wav",
        startFrame: 30,
        durationFrames: 15,
        volume: 0.5,
      },
    ],
  },
};
fs.writeFileSync(
  path.join(projectDirectory, "edit-plan.json"),
  `${JSON.stringify(plan, null, 2)}\n`,
);
