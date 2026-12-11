import fs from "node:fs";
import path from "node:path";
import { migrateV1 } from "../dist/editor-server/shared/edit-plan-v2.js";
import { dataRoot } from "./project-utils.mjs";
import { ensurePrivateDirectory } from "./paths.mjs";

function requireRunnerTempRoot() {
  const runnerTemp = process.env.RUNNER_TEMP;
  const runDirectory = process.env.CI_TEST_DIR;
  if (!runnerTemp || !runDirectory || !path.isAbsolute(runDirectory)) {
    throw new Error("RUNNER_TEMPとCI_TEST_DIRの絶対パスが必要です");
  }
  const relative = path.relative(fs.realpathSync(runnerTemp), fs.realpathSync(runDirectory));
  ensurePrivateDirectory(dataRoot);
  const rootRelative = path.relative(fs.realpathSync(runDirectory), fs.realpathSync(dataRoot));
  if (relative.startsWith("..") || path.isAbsolute(relative) || rootRelative.startsWith("..") || path.isAbsolute(rootRelative)) {
    throw new Error("fixtureはRUNNER_TEMP内のCI_TEST_DIR/worktreeでのみ作成できます");
  }
}

requireRunnerTempRoot();
const projectId = process.env.CI_EDITOR_PROJECT_ID ?? "ci-editor-e2e";
if (!/^[a-z0-9][a-z0-9_-]*$/.test(projectId)) throw new Error("fixture project idが不正です");
const sampleAsset = path.join(dataRoot, "assets", "samples", "generated-image.svg");
fs.mkdirSync(path.dirname(sampleAsset), { recursive: true });
fs.writeFileSync(sampleAsset, '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="32" height="64" fill="#345"/><rect x="32" width="32" height="64" fill="#f80"/></svg>\n', { flag: "wx" });
const projectDirectory = path.join(dataRoot, "projects", projectId);
if (fs.existsSync(projectDirectory)) throw new Error(`fixture project already exists: ${projectId}`);
const plan = migrateV1({
  schemaVersion: 1,
  id: projectId,
  title: "CI editor E2E",
  fps: 30,
  style: "youtuber",
  scenes: [
    {
      id: "scene-one",
      type: "image",
      asset: "assets/samples/generated-image.svg",
      durationFrames: 120,
      transitionOut: { type: "cut", durationFrames: 0 },
      framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
      zoom: { from: 1, to: 1, durationFrames: 120 },
      captions: [{ text: "編集前の字幕", startFrame: 0, durationFrames: 90 }],
    },
  ],
  audio: { music: null, voice: null, sfx: [] },
});
for (const item of plan.items) {
  if (item.type === "caption") {
    item.settings.placement = {
      landscape: { mode: "center", x: 0.5, y: 0.9, width: 0.8, lineBreaks: [] },
      portrait: { mode: "center", x: 0.5, y: 0.9, width: 0.8, lineBreaks: [] },
    };
  }
}
fs.mkdirSync(projectDirectory, { recursive: true });
fs.writeFileSync(path.join(projectDirectory, "edit-plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
