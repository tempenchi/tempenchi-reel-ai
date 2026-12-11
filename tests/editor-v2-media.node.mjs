import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { migrateV1, parseV2 } from "../dist/editor-server/shared/edit-plan-v2.js";
import { dataRoot } from "../scripts/project-utils.mjs";
import { validatePlan, validatePlanV2Assets } from "../src/validate-plan.mjs";
import { createMediaProbeCache } from "../src/media-probe-cache.mjs";

async function readPlan(projectId) {
  const file = path.join(dataRoot, "projects", projectId, "edit-plan.json");
  return JSON.parse(await fs.readFile(file, "utf8"));
}

async function createVideoWithAudio() {
  const filename = `v2-audio-${crypto.randomUUID()}.mp4`;
  const asset = `assets/samples/${filename}`;
  const file = path.join(dataRoot, asset);
  try {
    const result = spawnSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=black:s=64x64:r=24:d=10",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=48000:duration=10",
        "-t",
        "10",
        "-c:v",
        "mpeg4",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        "-n",
        file,
      ],
      { encoding: "utf8" },
    );
    if (result.error || result.status !== 0) {
      throw new Error(
        `動画/音声fixtureを生成できません: ${result.stderr || result.error?.message}`,
      );
    }
  } catch (error) {
    await fs.rm(file, { force: true });
    throw error;
  }
  return { asset, file };
}

test("validates tracked v2 project assets", async () => {
  for (const projectId of ["fixture-travel", "fixture-composite"]) {
    const plan = parseV2(migrateV1(await readPlan(projectId)));
    await validatePlanV2Assets(plan, dataRoot);
  }
});

test("V1 and V2 validation share cold and warm probe results", async () => {
  const source = await readPlan("fixture-travel");
  let probes = 0;
  const cache = createMediaProbeCache({ probe: async () => {
    probes += 1;
    return { format: { duration: "1000" }, streams: [{ codec_type: "video" }, { codec_type: "audio" }] };
  } });
  const legacyCold = await validatePlan(source, dataRoot, { probeCache: cache });
  const coldProbeCount = probes;
  const legacyWarm = await validatePlan(source, dataRoot, { probeCache: cache });
  assert.deepEqual(legacyWarm, legacyCold);
  assert.equal(probes, coldProbeCount);
  const v2 = parseV2(migrateV1(source));
  const v2Cold = await validatePlanV2Assets(v2, dataRoot, { probeCache: cache });
  const v2Warm = await validatePlanV2Assets(v2, dataRoot, { probeCache: cache });
  assert.deepEqual(v2Warm, v2Cold);
  assert.equal(probes, coldProbeCount);
  assert.ok(coldProbeCount > 0);
});

test("parallel V2 probes report the earliest plan item error", async () => {
  const source = parseV2(migrateV1(await readPlan("fixture-travel")));
  const video = source.items.find((item) => item.type === "video");
  assert.ok(video);
  const firstName = `assets/samples/cache-order-first-${crypto.randomUUID()}.mp4`;
  const secondName = `assets/samples/cache-order-second-${crypto.randomUUID()}.mp4`;
  const firstFile = path.join(dataRoot, firstName);
  const secondFile = path.join(dataRoot, secondName);
  await fs.writeFile(firstFile, "first");
  await fs.writeFile(secondFile, "second");
  try {
    const first = { ...structuredClone(video), asset: firstName };
    const second = { ...structuredClone(video), id: `${video.id}-second`, asset: secondName };
    const plan = { ...source, items: [first, second] };
    const realFirst = await fs.realpath(firstFile);
    const cache = createMediaProbeCache({ probe: async (file) => {
      if (file === realFirst) await new Promise((resolve) => setTimeout(resolve, 30));
      throw new Error(file === realFirst ? "first invalid" : "second invalid");
    } });
    await assert.rejects(validatePlanV2Assets(plan, dataRoot, { probeCache: cache }), /cache-order-first/);
  } finally {
    await fs.rm(firstFile, { force: true });
    await fs.rm(secondFile, { force: true });
  }
});

test("accepts linked and independently edited video-sourced audio above unity gain", async () => {
  const { asset, file } = await createVideoWithAudio();
  try {
    const source = await readPlan("fixture-composite");
    const videoScene = source.scenes.find((scene) => scene.type === "video");
    assert.ok(videoScene);
    videoScene.asset = asset;
    videoScene.hasAudio = true;
    videoScene.volume = 1;
    const linked = parseV2(migrateV1(source));
    const wrapper = linked.legacyV1.sceneWrappers.find((candidate) => candidate.sourceAudioItemId);
    assert.ok(wrapper);
    const video = linked.items.find((item) => item.id === wrapper.baseItemId);
    const audio = linked.items.find((item) => item.id === wrapper.sourceAudioItemId);
    const audioTrack = linked.tracks.find((track) => track.id === "audio-video");
    assert.ok(video && video.type === "video");
    assert.ok(audio && audio.type === "audio");
    assert.ok(audioTrack && audioTrack.type === "audio");
    audio.settings.gain = 1.5;
    audioTrack.gain = 2;
    await validatePlanV2Assets(parseV2(linked), dataRoot);

    const unlinked = structuredClone(linked);
    const unlinkedVideo = unlinked.items.find((item) => item.id === video.id);
    const unlinkedAudio = unlinked.items.find((item) => item.id === audio.id);
    assert.ok(unlinkedVideo && unlinkedVideo.type === "video");
    assert.ok(unlinkedAudio && unlinkedAudio.type === "audio");
    delete unlinkedVideo.groupId;
    delete unlinkedAudio.groupId;
    delete unlinkedAudio.sourceVideoItemId;
    unlinkedAudio.startFrame += 3;
    unlinkedAudio.durationFrames -= 2;
    unlinkedAudio.sourceStartFrame += 1;
    await validatePlanV2Assets(parseV2(unlinked), dataRoot);
  } finally {
    await fs.rm(file, { force: true });
  }
});

test("rejects missing, linked media without audio, invalid trims, and non-own preset names", async () => {
  const source = await readPlan("fixture-composite");

  const missing = parseV2(migrateV1(source));
  const missingImage = missing.items.find((item) => item.type === "image");
  assert.ok(missingImage);
  missingImage.asset = `assets/samples/missing-${crypto.randomUUID()}.svg`;
  await assert.rejects(validatePlanV2Assets(parseV2(missing), dataRoot), /素材がありません/);

  const noAudioStream = structuredClone(source);
  const videoScene = noAudioStream.scenes.find((scene) => scene.type === "video");
  assert.ok(videoScene);
  videoScene.asset = "assets/samples/generated-video-silent.mp4";
  videoScene.hasAudio = true;
  videoScene.volume = 1;
  const videoOnly = parseV2(migrateV1(noAudioStream));
  await assert.rejects(validatePlanV2Assets(videoOnly, dataRoot), /音声ストリームがありません/);

  const badTrim = parseV2(migrateV1(source));
  const video = badTrim.items.find((item) => item.type === "video");
  assert.ok(video);
  video.sourceStartFrame = 1_000_000;
  await assert.rejects(
    validatePlanV2Assets(parseV2(badTrim), dataRoot),
    /トリム範囲が素材尺を超えています/,
  );

  const inheritedStyle = parseV2(migrateV1(source));
  inheritedStyle.style = "constructor";
  await assert.rejects(validatePlanV2Assets(inheritedStyle, dataRoot), /未定義のスタイル/);
});

test("rejects symlinked v2 assets and unsupported media types", async () => {
  const outsideDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-v2-media-"));
  const outsideImage = path.join(outsideDirectory, "outside.svg");
  const symlinkName = `v2-media-${crypto.randomUUID()}.svg`;
  const symlinkFile = path.join(dataRoot, "assets", "samples", symlinkName);
  try {
    await fs.writeFile(outsideImage, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    await fs.symlink(outsideImage, symlinkFile);
    const symlinkPlan = parseV2(migrateV1(await readPlan("fixture-travel")));
    const image = symlinkPlan.items.find((item) => item.type === "image");
    assert.ok(image);
    image.asset = `assets/samples/${symlinkName}`;
    await assert.rejects(
      validatePlanV2Assets(parseV2(symlinkPlan), dataRoot),
      /素材パスが許可範囲外/,
    );

    const unsupportedAudio = migrateV1(await readPlan("fixture-travel"));
    const audio = unsupportedAudio.items.find((item) => item.type === "audio");
    assert.ok(audio && audio.type === "audio");
    audio.asset = "assets/samples/generated-image.svg";
    assert.throws(() => parseV2(unsupportedAudio), /audio形式/);

    const nonImage = parseV2(migrateV1(await readPlan("fixture-travel")));
    const nonImageItem = nonImage.items.find((item) => item.type === "image");
    assert.ok(nonImageItem);
    nonImageItem.asset = "assets/samples/generated-video.mp4";
    assert.throws(() => parseV2(nonImage), /image形式/);
  } finally {
    await fs.rm(symlinkFile, { force: true });
    await fs.rm(outsideDirectory, { recursive: true, force: true });
  }
});

test("keeps accepting an internal assets symlink through cached validation", async () => {
  const targetName = `cache-symlink-target-${crypto.randomUUID()}.mp4`;
  const linkName = `cache-symlink-link-${crypto.randomUUID()}.mp4`;
  const targetFile = path.join(dataRoot, "assets", "samples", targetName);
  const linkFile = path.join(dataRoot, "assets", "samples", linkName);
  await fs.writeFile(targetFile, "media");
  await fs.symlink(targetFile, linkFile);
  try {
    const source = await readPlan("fixture-travel");
    const scene = source.scenes.find((candidate) => candidate.type === "video");
    assert.ok(scene);
    scene.asset = `assets/samples/${linkName}`;
    const plan = parseV2(migrateV1(source));
    const cache = createMediaProbeCache({ probe: async () => ({ format: { duration: "1000" }, streams: [{ codec_type: "video" }, { codec_type: "audio" }] }) });
    await validatePlanV2Assets(plan, dataRoot, { probeCache: cache });
  } finally {
    await fs.rm(linkFile, { force: true });
    await fs.rm(targetFile, { force: true });
  }
});

test("rejects an assets directory that points outside the repository", async () => {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-v2-root-"));
  const outsideAssets = path.join(temporaryRoot, "outside-assets");
  const temporaryRepo = path.join(temporaryRoot, "repo");
  const plan = parseV2(migrateV1(await readPlan("fixture-travel")));
  try {
    await fs.mkdir(path.join(outsideAssets, "samples"), { recursive: true });
    await fs.mkdir(path.join(temporaryRepo, "src", "styles"), { recursive: true });
    await fs.writeFile(path.join(outsideAssets, "samples", "generated-image.svg"), "<svg/>");
    await fs.writeFile(
      path.join(temporaryRepo, "src", "styles", "presets.json"),
      JSON.stringify({ [plan.style]: {} }),
    );
    await fs.symlink(outsideAssets, path.join(temporaryRepo, "assets"), "dir");
    await assert.rejects(validatePlanV2Assets(plan, temporaryRepo), /素材ルートが許可範囲外/);
  } finally {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  }
});
