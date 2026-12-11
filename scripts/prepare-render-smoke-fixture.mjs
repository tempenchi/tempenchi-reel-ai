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
if (runRelative.startsWith("..") || path.isAbsolute(runRelative) || rootRelative.startsWith("..") || path.isAbsolute(rootRelative)) {
  throw new Error("render fixtureはRUNNER_TEMP内のCI_TEST_DIR/worktreeでのみ作成できます");
}
const projectDirectory = path.join(dataRoot, "projects", projectId);
const assetDirectory = path.join(dataRoot, "assets", "ci-render-smoke");
if (fs.existsSync(projectDirectory) || fs.existsSync(assetDirectory)) {
  throw new Error("render smoke fixtureがすでに存在します");
}
fs.mkdirSync(projectDirectory, { recursive: true });
fs.mkdirSync(assetDirectory, { recursive: true });
const sampleDirectory = path.join(dataRoot, "assets", "samples");
fs.mkdirSync(sampleDirectory, { recursive: true });
fs.writeFileSync(path.join(sampleDirectory, "generated-image.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="32" height="64" fill="#345"/><rect x="32" width="32" height="64" fill="#f80"/></svg>\n', { flag: "wx" });
const silenceFile = path.join(assetDirectory, "silence.wav");
const generated = spawnSync(
  "ffmpeg",
  ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", "2", "-c:a", "pcm_s16le", silenceFile],
  { encoding: "utf8" },
);
if (generated.error || generated.status !== 0) {
  throw new Error(`短尺の無音fixtureを生成できません: ${generated.stderr ?? generated.error}`);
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
      asset: "assets/samples/generated-image.svg",
      durationFrames: 60,
      transitionOut: { type: "cut", durationFrames: 0 },
      framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
      zoom: { from: 1, to: 1, durationFrames: 60 },
      captions: [{ text: "CI smoke frame", startFrame: 0, durationFrames: 60 }],
    },
  ],
  audio: { music: { asset: "assets/ci-render-smoke/silence.wav", volume: 1 }, voice: null, sfx: [] },
};
fs.writeFileSync(path.join(projectDirectory, "edit-plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
