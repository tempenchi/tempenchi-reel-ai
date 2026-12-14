import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { migrateV1 } from "../dist/editor-server/shared/edit-plan-v2.js";
import {
  projectMigratedV2ToV1,
  V1ProjectionError,
} from "../dist/editor-server/shared/project-v2-to-v1.js";
import {
  createV1RenderPlan,
  createV2RenderPlan,
  MAX_HYPERFRAMES_AUDIO_VOLUME,
} from "../dist/editor-server/shared/render-plan.js";
import { renderHtml, renderPlanHtml } from "../src/render-html.mjs";
import { buildProject, loadPlan, prepareRenderPlan, dataRoot, sourceRoot } from "../scripts/project-utils.mjs";
import { validateProbeResult } from "../scripts/verify-render.mjs";

const fixtureIds = ["fixture-travel", "fixture-composite"];
const baselineHtmlHashes = {
  "fixture-travel:landscape": "8fd4ca19dc51aad6dea5ea5acc1cedcf4067edec4f3d378bd26980c055c9c5db",
  "fixture-travel:portrait": "0ff1526dfe3fe59925205ef0b2a13819740231baeb72c92fd0fd4b13f44e2c0a",
  "fixture-composite:landscape": "48d65215d0dffa1e0e58fa69b30c9ff01ce2517ebab073ef67eeff7170ec488e",
  "fixture-composite:portrait": "a4867028409f467d3f4ca72fe936580b5b3641799afedded407586145626a766",
};

async function readPlan(projectId) {
  const contents = await fs.readFile(
    path.join(dataRoot, "projects", projectId, "edit-plan.json"),
    "utf8",
  );
  return JSON.parse(contents);
}

async function createVideoWithAudio() {
  const filename = `render-plan-audio-${process.pid}-${crypto.randomBytes(4).toString("hex")}.mp4`;
  const asset = `assets/samples/${filename}`;
  const file = path.join(dataRoot, asset);
  const result = spawnSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=64x64:r=30:d=1",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=1",
      "-t",
      "1",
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
    await fs.rm(file, { force: true });
    throw new Error(`動画/音声fixtureを生成できません: ${result.stderr || result.error?.message}`);
  }
  return { asset, file };
}

function nativeVisualPlan(sourcePlan, id = sourcePlan.id) {
  const plan = migrateV1({ ...sourcePlan, id });
  for (const track of plan.tracks) track.order = track.order * 10 + 10;
  const maxLegacyOrder = Math.max(...plan.tracks.map((track) => track.order));
  plan.tracks.push(
    { id: "native-back", type: "video", order: 0, visible: true, locked: false },
    { id: "native-front", type: "video", order: maxLegacyOrder + 10, visible: true, locked: false },
    {
      id: "native-hidden",
      type: "video",
      order: maxLegacyOrder + 20,
      visible: false,
      locked: false,
    },
  );
  const framing = {
    landscape: { x: 0.4, y: 0.5 },
    portrait: { x: 0.6, y: 0.45 },
  };
  plan.items.push(
    {
      id: "native-back-image",
      type: "image",
      trackId: "native-back",
      asset: "assets/samples/generated-image.svg",
      startFrame: 30,
      durationFrames: 90,
      sourceStartFrame: 0,
      settings: { framing, fit: "contain", opacity: 0.8 },
    },
    {
      id: "native-front-video",
      type: "video",
      trackId: "native-front",
      asset: "assets/samples/generated-video.mp4",
      startFrame: 120,
      durationFrames: 60,
      sourceStartFrame: 12,
      settings: {
        framing,
        layout: {
          landscape: { x: 0.5, y: 0, width: 0.5, height: 1 },
          portrait: { x: 0.2, y: 0.1, width: 0.6, height: 0.8 },
        },
        fit: "cover",
        zoom: { from: 1, to: 1.2, durationFrames: 45 },
        sourceAudio: { hasAudio: true, gain: 0.8 },
      },
    },
    {
      id: "native-front-repeat",
      type: "image",
      trackId: "native-front",
      asset: "assets/samples/generated-image.svg",
      startFrame: 210,
      durationFrames: 45,
      sourceStartFrame: 0,
      settings: {
        framing,
        layout: {
          landscape: { x: 0, y: 0, width: 1, height: 1 },
          portrait: { x: 0, y: 0, width: 1, height: 1 },
        },
      },
    },
    {
      id: "native-hidden-image",
      type: "image",
      trackId: "native-hidden",
      asset: "assets/samples/generated-image.svg",
      startFrame: 600,
      durationFrames: 120,
      sourceStartFrame: 0,
      settings: { framing },
    },
  );
  return plan;
}

test("shared render preparation preserves v1 fixtures and projects migrated v2 plans", async () => {
  for (const projectId of fixtureIds) {
    const sourcePlan = await readPlan(projectId);
    const migrated = migrateV1(sourcePlan);
    const preparedV1 = await prepareRenderPlan(sourcePlan);
    const preparedV2 = await prepareRenderPlan(migrated);

    assert.deepEqual(preparedV1.plan, sourcePlan);
    assert.equal(
      preparedV2.checked.timeline.durationFrames,
      preparedV1.checked.timeline.durationFrames,
    );
    assert.deepEqual((await loadPlan(projectId)).plan, sourcePlan);
    const projected = projectMigratedV2ToV1(migrated);
    assert.deepEqual((await prepareRenderPlan(projected)).plan, projected);
    for (const aspect of ["landscape", "portrait"]) {
      const html = renderPlanHtml(preparedV1.renderPlan, aspect);
      assert.equal(renderHtml(preparedV1.plan, preparedV1.checked, aspect), html);
      const hash = crypto.createHash("sha256").update(html).digest("hex");
      assert.equal(hash, baselineHtmlHashes[`${projectId}:${aspect}`]);

      const v2Html = renderPlanHtml(preparedV2.renderPlan, aspect);
      assert.match(v2Html, /#root \{[^}]*background: #000/);
      for (const clip of preparedV2.renderPlan.audioClips) {
        assert.match(v2Html, new RegExp(`id="${clip.id}"[^>]+data-volume="${clip.volume}"`));
      }
      assert.equal(
        (v2Html.match(/<audio id="audio-/g) ?? []).length,
        preparedV2.renderPlan.audioClips.length,
      );
      assert.doesNotMatch(v2Html, /<video[^>]*data-has-audio="true"/);
    }
  }
});

test("legacy V2 track visibility hides layers and transitions without changing captions, audio, or timing", async () => {
  const source = await readPlan("fixture-composite");
  source.scenes[0].captions = [{ text: "Generated test caption", startFrame: 0, durationFrames: 30 }];
  source.audio = {
    music: { asset: "assets/samples/generated-silence.wav", volume: 0.4 },
  };
  const plan = migrateV1(source);
  const visible = (await prepareRenderPlan(plan)).renderPlan;
  const wrapper = plan.legacyV1.sceneWrappers[0];
  const layerItem = plan.items.find((item) => item.id === wrapper.layerItemIds[0]);
  assert.ok(layerItem);
  const layerTrack = plan.tracks.find((track) => track.id === layerItem.trackId);
  const transitionTrack = plan.tracks.find((track) => track.id === "transitions");
  assert.ok(layerTrack);
  assert.ok(transitionTrack);
  layerTrack.visible = false;
  transitionTrack.visible = false;

  const prepared = await prepareRenderPlan(plan);
  const scenes = prepared.renderPlan.visualNodes
    .filter((node) => node.kind === "legacy-scene")
    .map((node) => node.scene);
  const visibleScenes = visible.visualNodes
    .filter((node) => node.kind === "legacy-scene")
    .map((node) => node.scene);

  assert.equal(prepared.renderPlan.durationFrames, visible.durationFrames);
  assert.deepEqual(
    scenes.map(({ id, startFrame, endFrame }) => ({ id, startFrame, endFrame })),
    visibleScenes.map(({ id, startFrame, endFrame }) => ({ id, startFrame, endFrame })),
  );
  assert.equal(scenes[0].baseVisible, true);
  assert.equal(scenes[0].transitionVisible, false);
  assert.equal(scenes[1].incomingTransitionVisible, false);
  assert.equal(
    scenes[0].layers?.some((layer) => layer.id === wrapper.sourceLayerIds[0]),
    false,
  );
  assert.deepEqual(
    scenes[0].captions?.map((caption) => caption.text),
    ["Generated test caption"],
  );
  assert.deepEqual(
    prepared.renderPlan.audioClips.map((clip) => clip.itemId),
    [plan.legacyV1.audioItems.musicItemId],
  );
  const hiddenAudioPlan = structuredClone(plan);
  const musicItem = hiddenAudioPlan.items.find((item) => item.type === "audio");
  assert.ok(musicItem);
  const musicTrack = hiddenAudioPlan.tracks.find((track) => track.id === musicItem.trackId);
  assert.ok(musicTrack);
  musicTrack.visible = false;
  const hiddenAudioRenderPlan = (await prepareRenderPlan(hiddenAudioPlan)).renderPlan;
  assert.equal(
    hiddenAudioPlan.items.some((item) => item.id === musicItem.id),
    true,
  );
  assert.equal(hiddenAudioRenderPlan.audioClips.length, 0);
  for (const aspect of ["landscape", "portrait"]) {
    assert.doesNotMatch(renderPlanHtml(hiddenAudioRenderPlan, aspect), /<audio id="audio-/);
  }
  assert.throws(
    () => projectMigratedV2ToV1(plan),
    (error) => error instanceof V1ProjectionError && error.code === "UNSUPPORTED_V2_STATE",
  );

  for (const aspect of ["landscape", "portrait"]) {
    const visibleHtml = renderPlanHtml(visible, aspect);
    assert.match(visibleHtml, /tl\.to\("#scene-frame-0", \{ opacity: 0, duration:/);
    assert.match(visibleHtml, /tl\.to\("#scene-frame-1", \{ opacity: 1, duration:/);
    const html = renderPlanHtml(prepared.renderPlan, aspect);
    assert.doesNotMatch(html, /layer-viewport-0-coffee-picture/);
    assert.match(html, /Generated test caption/);
    assert.match(html, new RegExp(`<audio id="audio-${plan.legacyV1.audioItems.musicItemId}"`));
    assert.match(html, /tl\.set\("#scene-frame-0", \{ opacity: 0 \},/);
    assert.match(html, /tl\.set\("#scene-frame-1", \{ opacity: 1 \},/);
    assert.doesNotMatch(html, /tl\.to\("#scene-frame-0", \{ opacity: 0, duration:/);
  }
});

test("a hidden legacy main video reveals native media behind it or the black V2 background", async (t) => {
  const { asset, file } = await createVideoWithAudio();
  t.after(() => fs.rm(file, { force: true }));
  const plan = migrateV1({
    schemaVersion: 1,
    id: "hidden-main-render",
    fps: 30,
    style: "youtuber",
    scenes: [
      {
        id: "hidden-main-scene",
        type: "video",
        asset,
        durationFrames: 30,
        sourceStartFrame: 0,
        hasAudio: true,
        volume: 0.25,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing: {
          landscape: { x: 0.5, y: 0.5 },
          portrait: { x: 0.5, y: 0.5 },
        },
      },
    ],
  });
  const videoTrack = plan.tracks.find((track) => track.id === "video-main");
  assert.ok(videoTrack);
  videoTrack.visible = false;

  const withoutNative = await prepareRenderPlan(plan);
  assert.equal(withoutNative.renderPlan.visualNodes[0].scene.baseVisible, false);
  assert.equal(withoutNative.renderPlan.durationFrames, 30);
  assert.deepEqual(
    withoutNative.renderPlan.audioClips.map((clip) => clip.volume),
    [0.25],
  );
  for (const aspect of ["landscape", "portrait"]) {
    const html = renderPlanHtml(withoutNative.renderPlan, aspect);
    assert.match(html, /#root \{[^}]*background: #000/);
    assert.match(html, /scene-frame-0[^>]+background:transparent/);
    assert.match(html, /id="media-0"[^>]+opacity:0/);
    assert.match(html, /id="audio-[^"]+"[^>]+data-volume="0\.25"/);
  }

  const withNative = structuredClone(plan);
  for (const track of withNative.tracks) track.order += 10;
  withNative.tracks.push({
    id: "native-back",
    type: "video",
    order: 0,
    visible: true,
    locked: false,
  });
  withNative.items.push({
    id: "underlay",
    type: "image",
    trackId: "native-back",
    asset: "assets/samples/generated-image.svg",
    startFrame: 0,
    durationFrames: 30,
    sourceStartFrame: 0,
    settings: {
      framing: {
        landscape: { x: 0.5, y: 0.5 },
        portrait: { x: 0.5, y: 0.5 },
      },
    },
  });
  const withNativeRender = (await prepareRenderPlan(withNative)).renderPlan;
  assert.equal(withNativeRender.durationFrames, 30);
  for (const aspect of ["landscape", "portrait"]) {
    const html = renderPlanHtml(withNativeRender, aspect);
    assert.match(html, /legacy-composition[^>]+background:transparent/);
    assert.match(html, /scene-frame-0[^>]+background:transparent/);
    assert.match(html, /id="native-underlay"/);
    assert.match(html, /id="media-0"[^>]+opacity:0/);
  }
});

test("a hidden legacy dip removes its overlay but keeps scene timing", async () => {
  const plan = migrateV1({
    schemaVersion: 1,
    id: "hidden-dip-render",
    fps: 30,
    style: "youtuber",
    scenes: [
      {
        id: "dip-outgoing",
        type: "image",
        asset: "assets/samples/generated-image.svg",
        durationFrames: 30,
        sourceStartFrame: 0,
        transitionOut: { type: "dip", durationFrames: 12 },
        framing: {
          landscape: { x: 0.5, y: 0.5 },
          portrait: { x: 0.5, y: 0.5 },
        },
      },
      {
        id: "dip-incoming",
        type: "image",
        asset: "assets/samples/generated-image.svg",
        durationFrames: 30,
        sourceStartFrame: 0,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing: {
          landscape: { x: 0.5, y: 0.5 },
          portrait: { x: 0.5, y: 0.5 },
        },
      },
    ],
  });
  const visible = (await prepareRenderPlan(plan)).renderPlan;
  const transitions = plan.tracks.find((track) => track.id === "transitions");
  assert.ok(transitions);
  transitions.visible = false;

  const prepared = await prepareRenderPlan(plan);
  const scenes = prepared.renderPlan.visualNodes
    .filter((node) => node.kind === "legacy-scene")
    .map((node) => node.scene);
  const visibleScenes = visible.visualNodes
    .filter((node) => node.kind === "legacy-scene")
    .map((node) => node.scene);
  assert.equal(prepared.renderPlan.durationFrames, visible.durationFrames);
  assert.deepEqual(
    scenes.map(({ id, startFrame, endFrame }) => ({ id, startFrame, endFrame })),
    visibleScenes.map(({ id, startFrame, endFrame }) => ({ id, startFrame, endFrame })),
  );
  assert.equal(scenes[0].transitionVisible, false);
  for (const aspect of ["landscape", "portrait"]) {
    const visibleHtml = renderPlanHtml(visible, aspect);
    assert.match(visibleHtml, /id="dip-0"/);
    assert.match(visibleHtml, /tl\.fromTo\("#dip-0"/);
    const html = renderPlanHtml(prepared.renderPlan, aspect);
    assert.doesNotMatch(html, /id="dip-0"/);
    assert.doesNotMatch(html, /tl\.(?:fromTo|to)\("#dip-0"/);
  }
});

test("v1 render-plan adapter keeps integer-frame data, audio order, and source inputs intact", async () => {
  const source = await readPlan("fixture-travel");
  const prepared = await prepareRenderPlan(source);
  const sourceBefore = structuredClone({ plan: prepared.plan, checked: prepared.checked });
  const checked = structuredClone(prepared.checked);
  checked.audio.voice = {
    asset: "assets/samples/generated-silence.wav",
    startFrame: 27,
    durationFrames: 42,
    sourceStartFrame: 3,
    volume: 0.45,
  };

  const renderPlan = createV1RenderPlan(prepared.plan, checked);

  assert.deepEqual({ plan: prepared.plan, checked: prepared.checked }, sourceBefore);
  assert.equal(renderPlan.id, prepared.plan.id);
  assert.equal(renderPlan.fps, prepared.plan.fps);
  assert.equal(renderPlan.durationFrames, prepared.checked.timeline.durationFrames);
  assert.deepEqual(
    renderPlan.visualNodes.map(({ kind, index }) => ({ kind, index })),
    prepared.checked.timeline.scenes.map((_, index) => ({ kind: "legacy-scene", index })),
  );
  assert.equal(
    renderPlan.visualNodes[1]?.scene.startFrame,
    prepared.checked.timeline.scenes[1]?.startFrame,
  );
  assert.equal(
    renderPlan.visualNodes[1]?.scene.incomingTransition?.durationFrames,
    prepared.checked.timeline.scenes[1]?.incomingTransition.durationFrames,
  );
  assert.deepEqual(
    renderPlan.audioClips.map(({ id }) => id),
    ["music", "voiceover", "sfx-0"],
  );
  assert.deepEqual(renderPlan.audioClips[1], {
    kind: "voice",
    id: "voiceover",
    asset: "assets/samples/generated-silence.wav",
    startFrame: 27,
    durationFrames: 42,
    sourceStartFrame: 3,
    volume: 0.45,
  });
});

test("explicit caption placement reaches rendering before missing-asset validation", async () => {
  const source = await readPlan("fixture-travel");
  const unsupported = migrateV1(source);
  const caption = unsupported.items.find((item) => item.type === "caption");
  const base = unsupported.items.find((item) => item.type === "image");
  assert.ok(caption);
  assert.ok(base);
  base.asset = "assets/samples/missing-render-asset.svg";
  caption.settings.placement.landscape = {
    mode: "center",
    x: 0.5,
    y: 0.8,
    width: 0.6,
    lineBreaks: [],
  };

  await assert.rejects(
    prepareRenderPlan(unsupported),
    /素材がありません: assets\/samples\/missing-render-asset\.svg/,
  );

  const malformed = migrateV1(source);
  malformed.items[0].trackId = "missing-track";
  await assert.rejects(
    prepareRenderPlan(malformed),
    (error) =>
      error instanceof V1ProjectionError &&
      error.code === "INVALID_V2_PLAN" &&
      error.path.length > 0 &&
      error.message.indexOf(error.path) === error.message.lastIndexOf(error.path),
  );
});

test("native captions, transitions, and lower-track effects render through the shared plan", async () => {
  const source = await readPlan("fixture-travel");
  const nativeCaptionPlan = migrateV1(source);
  const nativeCaptionTrackId = "native-caption-track";
  const nativeCaptionId = "native-caption-supported";
  nativeCaptionPlan.tracks.push({
    id: nativeCaptionTrackId,
    type: "caption",
    order: Math.max(...nativeCaptionPlan.tracks.map((track) => track.order)) + 1,
    visible: true,
    locked: false,
  });
  nativeCaptionPlan.items.push({
    id: nativeCaptionId,
    type: "caption",
    trackId: nativeCaptionTrackId,
    startFrame: 0,
    durationFrames: 30,
    settings: {
      text: "native caption",
      placement: {
        landscape: { mode: "center", x: 0.5, y: 0.8, width: 0.8, lineBreaks: [] },
        portrait: { mode: "center", x: 0.5, y: 0.7, width: 0.8, lineBreaks: [] },
      },
    },
  });
  const nativeCaptionRender = (await prepareRenderPlan(nativeCaptionPlan)).renderPlan;
  assert.ok(nativeCaptionRender.captions.some((caption) => caption.id === nativeCaptionId));
  for (const aspect of ["landscape", "portrait"]) {
    assert.match(
      renderPlanHtml(nativeCaptionRender, aspect),
      new RegExp(`data-caption-item-id="${nativeCaptionId}" data-caption-placement="center"`),
    );
  }

  const plan = nativeVisualPlan(source);
  const maxTrackOrder = Math.max(...plan.tracks.map((track) => track.order));
  plan.tracks.push(
    { id: "native-top", type: "video", order: maxTrackOrder + 30, visible: true, locked: false },
    {
      id: "native-effects",
      type: "effect",
      order: maxTrackOrder + 15,
      visible: true,
      locked: false,
    },
    {
      id: "native-transitions",
      type: "transition",
      order: maxTrackOrder + 40,
      visible: true,
      locked: false,
    },
  );
  const framing = {
    landscape: { x: 0.5, y: 0.5 },
    portrait: { x: 0.5, y: 0.5 },
  };
  plan.items.push(
    {
      id: "native-transition-from",
      type: "image",
      trackId: "native-front",
      asset: "assets/samples/generated-image.svg",
      startFrame: 1000,
      durationFrames: 60,
      sourceStartFrame: 0,
      settings: { framing },
    },
    {
      id: "native-transition-to",
      type: "image",
      trackId: "native-front",
      asset: "assets/samples/generated-image.svg",
      startFrame: 1045,
      durationFrames: 60,
      sourceStartFrame: 0,
      settings: { framing },
    },
    {
      id: "native-upper-image",
      type: "image",
      trackId: "native-top",
      asset: "assets/samples/generated-image.svg",
      startFrame: 1000,
      durationFrames: 80,
      sourceStartFrame: 0,
      settings: { framing },
    },
    {
      id: "native-transition-supported",
      type: "transition",
      trackId: "native-transitions",
      startFrame: 1045,
      durationFrames: 15,
      settings: { type: "crossfade", targetTrackId: "native-front" },
    },
    {
      id: "native-effect-supported",
      type: "effect",
      trackId: "native-effects",
      startFrame: 1030,
      durationFrames: 45,
      settings: { effectType: "blur", parameters: { radius: 4 } },
    },
  );
  const nativeRender = (await prepareRenderPlan(plan)).renderPlan;
  assert.deepEqual(
    nativeRender.transitions.map(({ type, fromItemId, toItemId }) => ({
      type,
      fromItemId,
      toItemId,
    })),
    [{ type: "crossfade", fromItemId: "native-transition-from", toItemId: "native-transition-to" }],
  );
  assert.deepEqual(
    nativeRender.effectSegments.filter((segment) => segment.itemId === "native-upper-image"),
    [],
  );
  assert.ok(
    nativeRender.effectSegments.some(
      (segment) =>
        segment.itemId === "native-transition-from" &&
        segment.startFrame === 1030 &&
        segment.styles.filter === "blur(4px)",
    ),
  );
  assert.ok(
    nativeRender.effectSegments.some(
      (segment) =>
        segment.itemId === "native-transition-to" &&
        segment.startFrame === 1075 &&
        segment.styles.filter === "none",
    ),
  );
  const html = renderPlanHtml(nativeRender, "landscape");
  assert.match(html, /data-transition-item-id="native-transition-from"/);
  assert.match(
    html,
    /tl\.to\("\[data-transition-item-id=\\"native-transition-from\\"\]", \{ opacity: 0/,
  );
  assert.match(html, /filter.*blur\(4px\)/);

  const scriptBreakout = "</script><script>window.__effectInjection=true</script>";
  const hostileEffectRender = structuredClone(nativeRender);
  hostileEffectRender.effectSegments = [
    {
      itemId: "native-transition-from",
      startFrame: 1030,
      styles: { filter: scriptBreakout },
    },
  ];
  const hostileHtml = renderPlanHtml(hostileEffectRender, "landscape");
  assert.equal((hostileHtml.match(/<script\b/g) ?? []).length, 2);
  assert.equal((hostileHtml.match(/<\/script>/g) ?? []).length, 2);
  assert.ok(
    hostileHtml.includes(
      String.raw`\u003c/script\u003e\u003cscript\u003ewindow.__effectInjection=true\u003c/script\u003e`,
    ),
  );
  assert.doesNotMatch(hostileHtml, /<script>window\.__effectInjection=true<\/script>/);

  const invalidEffect = structuredClone(plan);
  invalidEffect.items.find((item) => item.id === "native-effect-supported").settings.effectType =
    "glow";
  await assert.rejects(
    prepareRenderPlan(invalidEffect),
    (error) =>
      error instanceof V1ProjectionError && error.path === "items.native-effect-supported.settings",
  );
  invalidEffect.items.find((item) => item.id === "native-effect-supported").settings = {
    effectType: "blur",
    parameters: { radius: 101 },
  };
  await assert.rejects(
    prepareRenderPlan(invalidEffect),
    (error) =>
      error instanceof V1ProjectionError && error.path === "items.native-effect-supported.settings",
  );
  for (const effectType of ["constructor", "__proto__", "toString"]) {
    const prototypeEffect = structuredClone(plan);
    prototypeEffect.items.find(
      (item) => item.id === "native-effect-supported",
    ).settings.effectType = effectType;
    await assert.rejects(
      prepareRenderPlan(prototypeEffect),
      (error) =>
        error instanceof V1ProjectionError &&
        error.path === "items.native-effect-supported.settings",
    );
  }
});

test("V2 compatibility rendering supports legacy slides while pure V1 projection still rejects them", async () => {
  const source = await readPlan("fixture-travel");
  const directions = ["slide-left", "slide-right", "slide-up", "slide-down"];
  for (const type of directions) {
    const legacy = structuredClone(source);
    legacy.scenes[0].transitionOut = { type: "crossfade", durationFrames: 15 };
    const plan = migrateV1(legacy);
    const transitionId = plan.legacyV1.sceneWrappers[0].transitionOutItemId;
    plan.items.find((item) => item.id === transitionId).settings = { type };
    assert.throws(() => projectMigratedV2ToV1(plan), V1ProjectionError);
    const renderPlan = (await prepareRenderPlan(plan)).renderPlan;
    const html = renderPlanHtml(renderPlan, "landscape");
    const directions = {
      "slide-left": ["xPercent: -100", "xPercent: 100"],
      "slide-right": ["xPercent: 100", "xPercent: -100"],
      "slide-up": ["yPercent: -100", "yPercent: 100"],
      "slide-down": ["yPercent: 100", "yPercent: -100"],
    }[type];
    assert.ok(html.includes(`tl.to("#scene-frame-0", { ${directions[0]}, duration:`));
    assert.ok(
      html.includes(
        `tl.fromTo("#scene-frame-1", { ${directions[1]} }, { xPercent: 0, yPercent: 0, duration:`,
      ),
    );
  }
});

test("clicking a legacy caption without pointer movement does not persist a placement", async () => {
  const source = await readPlan("fixture-travel");
  const plan = migrateV1(source);
  const caption = plan.items.find((item) => item.type === "caption");
  assert.ok(caption);
  const captionId = caption.id;
  const html = renderPlanHtml((await prepareRenderPlan(plan)).renderPlan, "landscape");
  const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/)?.[1];
  assert.ok(script);

  const postedMessages = [];
  const listeners = new Map();
  const layoutBox = {
    getBoundingClientRect: () => ({ left: 480, top: 820, width: 160, height: 44 }),
  };
  const node = {
    dataset: { captionPlacement: "legacy-v1", captionWidth: "", captionLineBreaks: "" },
    style: {},
    querySelector: () => layoutBox,
  };
  const root = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1920, height: 1080 }) };
  const window = {
    location: { origin: "http://localhost" },
    parent: { postMessage: (message) => postedMessages.push(message) },
    __timelines: {},
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type, listener) => {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
  };
  vm.runInNewContext(script, {
    window,
    document: {
      querySelectorAll: () => [node],
      querySelector: (selector) => (selector === "#root" ? root : node),
    },
    CSS: { escape: (value) => value },
    gsap: { timeline: () => ({ fromTo() {}, to() {}, set() {} }) },
  });
  listeners.get("message")({
    origin: "http://localhost",
    source: window.parent,
    data: { type: "video-studio-edit-caption", itemId: captionId },
  });

  const pointerDown = { clientX: 500, clientY: 840, preventDefault() {} };
  node.onpointerdown(pointerDown);
  listeners.get("pointerup")();
  assert.equal(
    postedMessages.some((message) => message.type === "video-studio-caption-placement"),
    false,
  );
  assert.equal(caption.settings.placement.landscape.mode, "legacy-v1");

  node.onpointerdown(pointerDown);
  listeners.get("pointermove")({ clientX: 510, clientY: 840 });
  listeners.get("pointerup")();
  assert.equal(
    postedMessages.filter((message) => message.type === "video-studio-caption-placement").length,
    1,
  );
});

test("caption width handle posts normalized width and measured height", async () => {
  const plan = migrateV1(await readPlan("fixture-travel"));
  const caption = plan.items.find((item) => item.type === "caption");
  assert.ok(caption);
  const html = renderPlanHtml((await prepareRenderPlan(plan)).renderPlan, "landscape");
  const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/)?.[1];
  assert.ok(script);
  const messages = [];
  const listeners = new Map();
  const root = {
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 500,
      width: 1000,
      height: 500,
    }),
  };
  const node = {
    dataset: { captionPlacement: "center", captionWidth: "0.5", captionLineBreaks: "" },
    style: { left: "50%", top: "90%", width: "50%" },
    append(handle) {
      this.handle = handle;
    },
    querySelector(selector) {
      return selector === ".caption-resize-handle" ? this.handle : this;
    },
    getBoundingClientRect() {
      const width = (Number.parseFloat(this.style.width) / 100) * 1000;
      const height = 60;
      const centerX = (Number.parseFloat(this.style.left) / 100) * 1000;
      const centerY = (Number.parseFloat(this.style.top) / 100) * 500;
      return {
        left: centerX - width / 2,
        top: centerY - height / 2,
        width,
        height,
        right: centerX + width / 2,
        bottom: centerY + height / 2,
      };
    },
  };
  const window = {
    location: { origin: "http://localhost" },
    parent: { postMessage: (message) => messages.push(message) },
    __timelines: {},
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type, listener) => {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
  };
  vm.runInNewContext(script, {
    window,
    document: {
      createElement: () => ({
        style: {},
        setAttribute() {},
        addEventListener() {},
        removeEventListener() {},
        setPointerCapture() {},
      }),
      querySelectorAll: () => [node],
      querySelector: (selector) => (selector === "#root" ? root : node),
    },
    CSS: { escape: (value) => value },
    gsap: { timeline: () => ({ fromTo() {}, to() {}, set() {} }) },
  });
  listeners.get("message")({
    origin: "http://localhost",
    source: window.parent,
    data: { type: "video-studio-edit-caption", itemId: caption.id },
  });
  assert.equal(
    messages.find((message) => message.type === "video-studio-caption-metrics")?.boxHeight,
    0.12,
  );
  node.handle.onpointerdown({
    pointerId: 4,
    clientX: 750,
    preventDefault() {},
    stopPropagation() {},
  });
  listeners.get("pointermove")({ pointerId: 4, clientX: 850 });
  listeners.get("pointerup")({ pointerId: 4 });
  const update = messages.find((message) => message.type === "video-studio-caption-placement");
  assert.ok(update);
  assert.equal(update.placement.width, 0.6);
  assert.equal(update.placement.x, 0.5);
  assert.equal(update.placement.boxHeight, 0.12);
});

test("caption resize width limit uses the canvas origin in letterboxed previews", async () => {
  const plan = migrateV1(await readPlan("fixture-travel"));
  const caption = plan.items.find((item) => item.type === "caption");
  assert.ok(caption);
  const script = renderPlanHtml((await prepareRenderPlan(plan)).renderPlan, "landscape").match(
    /<script>\s*([\s\S]*?)\s*<\/script>/,
  )?.[1];
  assert.ok(script);
  const listeners = new Map();
  const messages = [];
  const canvas = { left: 200, top: 0, right: 800, bottom: 500, width: 600, height: 500 };
  const root = { getBoundingClientRect: () => canvas };
  const node = {
    dataset: { captionPlacement: "center", captionWidth: "0.15", captionLineBreaks: "" },
    style: { left: "10%", top: "50%", width: "15%" },
    append(handle) {
      this.handle = handle;
    },
    querySelector(selector) {
      return selector === ".caption-resize-handle" ? this.handle : this;
    },
    getBoundingClientRect() {
      const width = (Number.parseFloat(this.style.width) / 100) * canvas.width;
      const centerX = canvas.left + (Number.parseFloat(this.style.left) / 100) * canvas.width;
      const centerY = (Number.parseFloat(this.style.top) / 100) * canvas.height;
      return {
        left: centerX - width / 2,
        top: centerY - 30,
        right: centerX + width / 2,
        bottom: centerY + 30,
        width,
        height: 60,
      };
    },
  };
  const window = {
    location: { origin: "http://localhost" },
    parent: { postMessage: (message) => messages.push(message) },
    __timelines: {},
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type, listener) => {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
  };
  vm.runInNewContext(script, {
    window,
    document: {
      createElement: () => ({
        style: {},
        setAttribute() {},
        addEventListener() {},
        removeEventListener() {},
        setPointerCapture() {},
      }),
      querySelectorAll: () => [node],
      querySelector: (selector) => (selector === "#root" ? root : node),
    },
    CSS: { escape: (value) => value },
    gsap: { timeline: () => ({ fromTo() {}, to() {}, set() {} }) },
  });
  listeners.get("message")({
    origin: "http://localhost",
    source: window.parent,
    data: { type: "video-studio-edit-caption", itemId: caption.id },
  });
  node.handle.onpointerdown({
    pointerId: 7,
    clientX: 290,
    preventDefault() {},
    stopPropagation() {},
  });
  listeners.get("pointermove")({ pointerId: 7, clientX: 590 });
  listeners.get("pointerup")({ pointerId: 7 });

  const update = messages.find((message) => message.type === "video-studio-caption-placement");
  assert.ok(update);
  assert.equal(update.placement.width, 0.2);
  assert.equal(update.placement.x, 0.1);
});

test("caption resize rejects inner text bounds that overflow the canvas", async () => {
  const plan = migrateV1(await readPlan("fixture-travel"));
  const caption = plan.items.find((item) => item.type === "caption");
  assert.ok(caption);
  const script = renderPlanHtml((await prepareRenderPlan(plan)).renderPlan, "portrait").match(
    /<script>\s*([\s\S]*?)\s*<\/script>/,
  )?.[1];
  assert.ok(script);
  const listeners = new Map();
  const messages = [];
  const canvas = { left: 0, top: 0, right: 1000, bottom: 1600, width: 1000, height: 1600 };
  const root = { getBoundingClientRect: () => canvas };
  const node = {
    dataset: { captionPlacement: "center", captionWidth: "0.2", captionLineBreaks: "" },
    style: { left: "5%", top: "50%", right: "auto", bottom: "auto", width: "20%", transform: "" },
    append(handle) {
      this.handle = handle;
    },
    querySelectorAll: () => [],
    querySelector(selector) {
      if (selector === ".caption-resize-handle") return this.handle;
      if (selector === ".caption-layout-box")
        return {
          getBoundingClientRect: () => {
            const groupWidth = (Number.parseFloat(this.style.width) / 100) * canvas.width;
            const width = groupWidth + 60;
            const centerX = (Number.parseFloat(this.style.left) / 100) * canvas.width;
            const centerY = (Number.parseFloat(this.style.top) / 100) * canvas.height;
            return {
              left: centerX - width / 2,
              top: centerY - 50,
              right: centerX + width / 2,
              bottom: centerY + 50,
              width,
              height: 100,
            };
          },
        };
      return this;
    },
    getBoundingClientRect() {
      const width = (Number.parseFloat(this.style.width) / 100) * canvas.width;
      const centerX = (Number.parseFloat(this.style.left) / 100) * canvas.width;
      const centerY = (Number.parseFloat(this.style.top) / 100) * canvas.height;
      return {
        left: centerX - width / 2,
        top: centerY - 50,
        right: centerX + width / 2,
        bottom: centerY + 50,
        width,
        height: 100,
      };
    },
  };
  const window = {
    location: { origin: "http://localhost" },
    parent: { postMessage: (message) => messages.push(message) },
    __timelines: {},
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type, listener) => {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
  };
  vm.runInNewContext(script, {
    window,
    document: {
      createElement: () => ({
        style: {},
        setAttribute() {},
        addEventListener() {},
        removeEventListener() {},
        setPointerCapture() {},
      }),
      querySelectorAll: () => [node],
      querySelector: (selector) => (selector === "#root" ? root : node),
    },
    CSS: { escape: (value) => value },
    gsap: { timeline: () => ({ fromTo() {}, to() {}, set() {} }) },
  });
  listeners.get("message")({
    origin: "http://localhost",
    source: window.parent,
    data: { type: "video-studio-edit-caption", itemId: caption.id },
  });
  const originalStyle = structuredClone(node.style);
  node.handle.onpointerdown({
    pointerId: 11,
    clientX: 250,
    preventDefault() {},
    stopPropagation() {},
  });
  listeners.get("pointermove")({ pointerId: 11, clientX: 350 });
  listeners.get("pointerup")({ pointerId: 11 });

  assert.deepEqual(node.style, originalStyle);
  const error = messages.find((message) => message.type === "video-studio-caption-placement-error");
  assert.match(error?.message, /画面に収まらない/);
  assert.equal(
    messages.some((message) => message.type === "video-studio-caption-placement"),
    false,
  );
});

test("caption selection replaces the previous resize handle instead of accumulating handles", async () => {
  const source = await readPlan("fixture-travel");
  const captionScene = source.scenes.find((scene) => scene.captions?.length);
  assert.ok(captionScene?.captions?.[0]);
  captionScene.captions.push({
    ...structuredClone(captionScene.captions[0]),
    text: "別の同時字幕",
  });
  const plan = migrateV1(source);
  const captions = plan.items.filter((item) => item.type === "caption");
  const script = renderPlanHtml((await prepareRenderPlan(plan)).renderPlan, "landscape").match(
    /<script>\s*([\s\S]*?)\s*<\/script>/,
  )?.[1];
  assert.ok(script);
  const messages = new Map();
  const posted = [];
  const root = {
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 500,
      width: 1000,
      height: 500,
    }),
  };
  const makeNode = (id) => {
    const node = {
      id,
      dataset: { captionPlacement: "center", captionWidth: "0.5", captionLineBreaks: "" },
      style: {},
      handles: [],
      append(handle) {
        this.handles.push(handle);
        handle.remove = () => {
          this.handles = this.handles.filter((item) => item !== handle);
        };
      },
      querySelectorAll(selector) {
        return selector === ".caption-resize-handle" ? this.handles : [];
      },
      querySelector(selector) {
        return selector === ".caption-resize-handle" ? this.handles[0] : this;
      },
      getBoundingClientRect() {
        return { left: 250, top: 400, right: 750, bottom: 450, width: 500, height: 50 };
      },
    };
    return node;
  };
  const nodes = captions.slice(0, 2).map((caption) => makeNode(caption.id));
  const window = {
    location: { origin: "http://localhost" },
    parent: { postMessage: (message) => posted.push(message) },
    __timelines: {},
    addEventListener: (type, listener) => messages.set(type, listener),
    removeEventListener: (type, listener) => {
      if (messages.get(type) === listener) messages.delete(type);
    },
  };
  vm.runInNewContext(script, {
    window,
    document: {
      createElement: () => ({
        style: {},
        setAttribute() {},
        addEventListener() {},
        removeEventListener() {},
        setPointerCapture() {},
      }),
      querySelectorAll: () => nodes,
      querySelector: (selector) =>
        selector === "#root" ? root : nodes.find((node) => selector.includes(node.id)),
    },
    CSS: { escape: (value) => value },
    gsap: { timeline: () => ({ fromTo() {}, to() {}, set() {} }) },
  });
  const select = (itemId) =>
    messages.get("message")({
      origin: "http://localhost",
      source: window.parent,
      data: { type: "video-studio-edit-caption", itemId },
    });
  select(captions[0].id);
  assert.equal(nodes[0].handles.length, 1);
  select(captions[1].id);
  assert.equal(nodes[0].handles.length, 0);
  assert.equal(nodes[1].handles.length, 1);
  select(captions[1].id);
  assert.equal(nodes[1].handles.length, 1);
  assert.equal(nodes[0].style.pointerEvents, "none");
  assert.equal(nodes[1].style.pointerEvents, "auto");
  assert.equal(
    posted.filter((message) => message.type === "video-studio-caption-metrics").length,
    3,
  );
});

test("numeric caption measurement applies candidate text and width, then restores preview DOM", async () => {
  const plan = migrateV1(await readPlan("fixture-travel"));
  const caption = plan.items.find((item) => item.type === "caption");
  assert.ok(caption);
  const script = renderPlanHtml((await prepareRenderPlan(plan)).renderPlan, "landscape").match(
    /<script>\s*([\s\S]*?)\s*<\/script>/,
  )?.[1];
  assert.ok(script);
  const listeners = new Map();
  const posted = [];
  const root = {
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 500,
      width: 1000,
      height: 500,
    }),
  };
  const textNode = { textContent: "original body" };
  const node = {
    dataset: { captionPlacement: "legacy-v1", captionWidth: "", captionLineBreaks: "" },
    style: { left: "4%", right: "4%", bottom: "7%" },
    querySelector: (selector) => (selector === ".caption-text" ? textNode : node),
    getBoundingClientRect() {
      const width = (Number.parseFloat(this.style.width ?? "100%") / 100) * 1000;
      const charsPerLine = Math.max(1, Math.floor(width / 30));
      const height = Math.ceil(textNode.textContent.length / charsPerLine) * 60;
      return {
        left: 500 - width / 2,
        top: 250 - height / 2,
        right: 500 + width / 2,
        bottom: 250 + height / 2,
        width,
        height,
      };
    },
  };
  const originalStyle = structuredClone(node.style);
  const window = {
    location: { origin: "http://localhost" },
    parent: { postMessage: (message) => posted.push(message) },
    __timelines: {},
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type, listener) => {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
  };
  vm.runInNewContext(script, {
    window,
    document: {
      querySelectorAll: () => [node],
      querySelector: (selector) => (selector === "#root" ? root : node),
    },
    CSS: { escape: (value) => value },
    gsap: { timeline: () => ({ fromTo() {}, to() {}, set() {} }) },
  });
  const request = (requestId, width, source = window.parent) =>
    listeners.get("message")({
      origin: "http://localhost",
      source,
      data: {
        type: "video-studio-measure-caption-placement",
        requestId,
        itemId: caption.id,
        aspect: "landscape",
        placement: { mode: "center", x: 0.6, y: 0.5, width, lineBreaks: [20] },
        text: "長文".repeat(100),
      },
    });
  request(0, 0.8, {});
  assert.equal(posted.length, 0);
  request(1, 0.1);
  assert.match(posted.at(-1).message, /幅または改行位置/);
  for (const property of ["left", "right", "bottom", "top", "width", "transform"]) {
    assert.equal(node.style[property], originalStyle[property]);
  }
  assert.equal(textNode.textContent, "original body");
  request(2, 0.8);
  const measurement = posted.at(-1);
  assert.equal(measurement.type, "video-studio-caption-placement-measured");
  assert.equal(measurement.requestId, 2);
  assert.equal(measurement.placement.width, 0.8);
  assert.equal(measurement.boxHeight, 0.96);
  for (const property of ["left", "right", "bottom", "top", "width", "transform"]) {
    assert.equal(node.style[property], originalStyle[property]);
  }
  assert.equal(textNode.textContent, "original body");
});

test("caption placement measurement rejects text bounds that overflow the canvas", async () => {
  const plan = migrateV1(await readPlan("fixture-travel"));
  const caption = plan.items.find((item) => item.type === "caption");
  assert.ok(caption);
  const script = renderPlanHtml((await prepareRenderPlan(plan)).renderPlan, "landscape").match(
    /<script>\s*([\s\S]*?)\s*<\/script>/,
  )?.[1];
  assert.ok(script);
  const listeners = new Map();
  const posted = [];
  const rootRect = { left: 0, top: 0, right: 1000, bottom: 500, width: 1000, height: 500 };
  const root = { getBoundingClientRect: () => rootRect };
  const textNode = { textContent: "original text" };
  const node = {
    dataset: { captionPlacement: "center", captionWidth: "0.5", captionLineBreaks: "" },
    style: {
      left: "50%",
      top: "50%",
      right: "auto",
      bottom: "auto",
      width: "50%",
      transform: "translate(-50%,-50%)",
    },
    querySelector(selector) {
      if (selector === ".caption-text") return textNode;
      if (selector === ".caption-layout-box")
        return {
          getBoundingClientRect: () => {
            const centerX = (Number.parseFloat(this.style.left) / 100) * rootRect.width;
            const centerY = (Number.parseFloat(this.style.top) / 100) * rootRect.height;
            return {
              left: centerX - 150,
              right: centerX + 150,
              top: centerY - 40,
              bottom: centerY + 40,
              width: 300,
              height: 80,
            };
          },
        };
      return this;
    },
    getBoundingClientRect() {
      const width = (Number.parseFloat(this.style.width) / 100) * rootRect.width;
      const centerX = (Number.parseFloat(this.style.left) / 100) * rootRect.width;
      const centerY = (Number.parseFloat(this.style.top) / 100) * rootRect.height;
      return {
        left: centerX - width / 2,
        right: centerX + width / 2,
        top: centerY - 30,
        bottom: centerY + 30,
        width,
        height: 60,
      };
    },
  };
  const window = {
    location: { origin: "http://localhost" },
    parent: { postMessage: (message) => posted.push(message) },
    __timelines: {},
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type, listener) => {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
  };
  vm.runInNewContext(script, {
    window,
    document: { querySelector: (selector) => (selector === "#root" ? root : node) },
    CSS: { escape: (value) => value },
    gsap: { timeline: () => ({ fromTo() {}, to() {}, set() {} }) },
  });
  const originalStyle = structuredClone(node.style);
  listeners.get("message")({
    origin: "http://localhost",
    source: window.parent,
    data: {
      type: "video-studio-measure-caption-placement",
      requestId: 9,
      itemId: caption.id,
      aspect: "landscape",
      placement: { mode: "center", x: 0.05, y: 0.5, width: 0.01, lineBreaks: [] },
      text: "狭い幅の長い本文",
    },
  });

  assert.equal(textNode.textContent, "original text");
  assert.deepEqual(node.style, originalStyle);
  const error = posted.find((message) => message.type === "video-studio-caption-placement-error");
  assert.equal(error?.requestId, 9);
  assert.match(error?.message, /画面に収まりません/);
  assert.equal(
    posted.some((message) => message.type === "video-studio-caption-placement-measured"),
    false,
  );
});

test("caption plan measurement returns inner text bounds outside the canvas for placement clamping", async () => {
  const plan = migrateV1(await readPlan("fixture-travel"));
  const caption = plan.items.find((item) => item.type === "caption");
  assert.ok(caption);
  caption.settings.placement.portrait = {
    mode: "center",
    x: 0.065,
    y: 0.5,
    width: 0.13,
    lineBreaks: [],
  };
  const script = renderPlanHtml((await prepareRenderPlan(plan)).renderPlan, "portrait").match(
    /<script>\s*([\s\S]*?)\s*<\/script>/,
  )?.[1];
  assert.ok(script);
  const listeners = new Map();
  const posted = [];
  const rootRect = { left: 0, top: 0, right: 1080, bottom: 1920, width: 1080, height: 1920 };
  const root = { getBoundingClientRect: () => rootRect };
  const node = {
    dataset: { captionPlacement: "center", captionWidth: "0.13", captionLineBreaks: "" },
    getBoundingClientRect: () => ({
      left: 0,
      top: 800,
      right: 140,
      bottom: 900,
      width: 140,
      height: 100,
    }),
    querySelector(selector) {
      return selector === ".caption-layout-box"
        ? {
            getBoundingClientRect: () => ({
              left: -15,
              top: 790,
              right: 155,
              bottom: 910,
              width: 170,
              height: 120,
            }),
          }
        : null;
    },
  };
  const window = {
    location: { origin: "http://localhost" },
    parent: { postMessage: (message) => posted.push(message) },
    __timelines: {},
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type, listener) => {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
  };
  vm.runInNewContext(script, {
    window,
    document: { querySelector: (selector) => (selector === "#root" ? root : node) },
    CSS: { escape: (value) => value },
    gsap: { timeline: () => ({ fromTo() {}, to() {}, set() {} }) },
  });
  listeners.get("message")({
    origin: "http://localhost",
    source: window.parent,
    data: {
      type: "video-studio-measure-caption-plan",
      requestId: 12,
      aspect: "portrait",
      itemIds: [caption.id],
    },
  });

  const result = posted.find((message) => message.type === "video-studio-caption-plan-measured");
  assert.equal(result?.requestId, 12);
  assert.equal(result?.measurements[caption.id]?.placement.x, 70 / 1080);
  assert.equal(result?.measurements[caption.id]?.placement.y, 850 / 1920);
  assert.equal(result?.measurements[caption.id]?.placement.width, 0.13);
  assert.equal(result?.measurements[caption.id]?.boxHeight, 120 / 1920);
});

test("caption resize restores the original style and reports when a narrow long caption cannot fit", async () => {
  const plan = migrateV1(await readPlan("fixture-travel"));
  const caption = plan.items.find((item) => item.type === "caption");
  assert.ok(caption);
  const script = renderPlanHtml((await prepareRenderPlan(plan)).renderPlan, "landscape").match(
    /<script>\s*([\s\S]*?)\s*<\/script>/,
  )?.[1];
  assert.ok(script);
  const messages = new Map();
  const posted = [];
  const root = {
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 500,
      width: 1000,
      height: 500,
    }),
  };
  const node = {
    dataset: { captionPlacement: "center", captionWidth: "0.5", captionLineBreaks: "" },
    style: { left: "50%", top: "50%", width: "50%", transform: "translate(-50%,-50%)" },
    append(handle) {
      this.handle = handle;
    },
    querySelectorAll: () => [],
    querySelector(selector) {
      return selector === ".caption-resize-handle" ? this.handle : this;
    },
    getBoundingClientRect() {
      const width = (Number.parseFloat(this.style.width) / 100) * 1000;
      const height = width < 200 ? 600 : 100;
      const centerX = (Number.parseFloat(this.style.left) / 100) * 1000;
      const centerY = (Number.parseFloat(this.style.top) / 100) * 500;
      return {
        left: centerX - width / 2,
        top: centerY - height / 2,
        right: centerX + width / 2,
        bottom: centerY + height / 2,
        width,
        height,
      };
    },
  };
  const window = {
    location: { origin: "http://localhost" },
    parent: { postMessage: (message) => posted.push(message) },
    __timelines: {},
    addEventListener: (type, listener) => messages.set(type, listener),
    removeEventListener: (type, listener) => {
      if (messages.get(type) === listener) messages.delete(type);
    },
  };
  vm.runInNewContext(script, {
    window,
    document: {
      createElement: () => ({
        style: {},
        setAttribute() {},
        addEventListener() {},
        removeEventListener() {},
        setPointerCapture() {},
      }),
      querySelectorAll: () => [node],
      querySelector: (selector) => (selector === "#root" ? root : node),
    },
    CSS: { escape: (value) => value },
    gsap: { timeline: () => ({ fromTo() {}, to() {}, set() {} }) },
  });
  messages.get("message")({
    origin: "http://localhost",
    source: window.parent,
    data: { type: "video-studio-edit-caption", itemId: caption.id },
  });
  const originalStyle = structuredClone(node.style);
  node.handle.onpointerdown({
    pointerId: 3,
    clientX: 750,
    preventDefault() {},
    stopPropagation() {},
  });
  messages.get("pointermove")({ pointerId: 3, clientX: 50 });
  messages.get("pointerup")({ pointerId: 3 });
  assert.equal(node.style.left, originalStyle.left);
  assert.equal(node.style.top, originalStyle.top);
  assert.equal(node.style.width, originalStyle.width);
  assert.equal(node.style.transform, originalStyle.transform);
  assert.equal(
    posted.some((message) => message.type === "video-studio-caption-placement"),
    false,
  );
  const error = posted.find((message) => message.type === "video-studio-caption-placement-error");
  assert.match(error?.message, /幅を広げるか改行位置を調整/);
});

test("caption dragging captures outside pointerup and cancels without saving", async () => {
  const source = await readPlan("fixture-travel");
  const plan = migrateV1(source);
  const caption = plan.items.find((item) => item.type === "caption");
  assert.ok(caption);
  const html = renderPlanHtml((await prepareRenderPlan(plan)).renderPlan, "landscape");
  const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/)?.[1];
  assert.ok(script);

  const postedMessages = [];
  const listeners = new Map();
  const pointerCaptures = new Map();
  const nodeListeners = new Map();
  const layoutBox = {
    getBoundingClientRect: () => ({ left: 480, top: 820, width: 160, height: 44 }),
  };
  const node = {
    dataset: { captionPlacement: "legacy-v1", captionWidth: "", captionLineBreaks: "" },
    style: {},
    querySelector: () => layoutBox,
    setPointerCapture(pointerId) {
      pointerCaptures.set(pointerId, this);
    },
    addEventListener(type, listener) {
      nodeListeners.set(type, listener);
    },
    removeEventListener(type, listener) {
      if (nodeListeners.get(type) === listener) nodeListeners.delete(type);
    },
  };
  const root = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1920, height: 1080 }) };
  const window = {
    location: { origin: "http://localhost" },
    parent: { postMessage: (message) => postedMessages.push(message) },
    __timelines: {},
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type, listener) => {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
  };
  vm.runInNewContext(script, {
    window,
    document: {
      querySelectorAll: () => [node],
      querySelector: (selector) => (selector === "#root" ? root : node),
    },
    CSS: { escape: (value) => value },
    gsap: { timeline: () => ({ fromTo() {}, to() {}, set() {} }) },
  });
  listeners.get("message")({
    origin: "http://localhost",
    source: window.parent,
    data: { type: "video-studio-edit-caption", itemId: caption.id },
  });

  node.onpointerdown({ pointerId: 7, clientX: 500, clientY: 840, preventDefault() {} });
  assert.equal(pointerCaptures.get(7), node);
  listeners.get("pointermove")({ pointerId: 7, clientX: 510, clientY: 850 });
  const outsidePointerUp = (pointerId) => {
    const capturedNode = pointerCaptures.get(pointerId);
    if (capturedNode) listeners.get("pointerup")({ pointerId });
  };
  outsidePointerUp(7);
  assert.equal(
    postedMessages.filter((message) => message.type === "video-studio-caption-placement").length,
    1,
  );
  assert.equal(listeners.has("pointermove"), false);

  const originalStyle = structuredClone(node.style);
  node.onpointerdown({ pointerId: 8, clientX: 500, clientY: 840, preventDefault() {} });
  listeners.get("pointermove")({ pointerId: 8, clientX: 520, clientY: 860 });
  listeners.get("pointercancel")({ pointerId: 8 });
  assert.deepEqual(node.style, originalStyle);
  assert.equal(listeners.has("pointermove"), false);
  assert.equal(
    postedMessages.filter((message) => message.type === "video-studio-caption-placement").length,
    1,
  );
});

test("first legacy caption drag uses animation-independent geometry during enter and exit", async () => {
  const source = await readPlan("fixture-travel");
  const plan = migrateV1(source);
  const caption = plan.items.find((item) => item.type === "caption");
  assert.ok(caption);
  const html = renderPlanHtml((await prepareRenderPlan(plan)).renderPlan, "landscape");
  assert.match(html, /class="caption-layout-box"><span class="caption-text"/);
  const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/)?.[1];
  assert.ok(script);

  for (const [phase, animatedRect] of [
    ["enter", { left: 828.8, top: 768, width: 262.4, height: 82 }],
    ["exit", { left: 800, top: 695, width: 320, height: 100 }],
  ]) {
    const postedMessages = [];
    const listeners = new Map();
    const layoutBox = {
      getBoundingClientRect: () => ({ left: 800, top: 700, width: 320, height: 100 }),
    };
    const text = { getBoundingClientRect: () => animatedRect };
    const node = {
      dataset: { captionPlacement: "legacy-v1", captionWidth: "", captionLineBreaks: "" },
      style: {},
      querySelector: (selector) => (selector === ".caption-layout-box" ? layoutBox : text),
    };
    const root = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1920, height: 1080 }) };
    const window = {
      location: { origin: "http://localhost" },
      parent: { postMessage: (message) => postedMessages.push(message) },
      __timelines: {},
      addEventListener: (type, listener) => listeners.set(type, listener),
      removeEventListener: (type, listener) => {
        if (listeners.get(type) === listener) listeners.delete(type);
      },
    };
    vm.runInNewContext(script, {
      window,
      document: {
        querySelectorAll: () => [node],
        querySelector: (selector) => (selector === "#root" ? root : node),
      },
      CSS: { escape: (value) => value },
      gsap: { timeline: () => ({ fromTo() {}, to() {}, set() {} }) },
    });
    listeners.get("message")({
      origin: "http://localhost",
      source: window.parent,
      data: { type: "video-studio-edit-caption", itemId: caption.id },
    });

    node.onpointerdown({ clientX: 960, clientY: 750, preventDefault() {} });
    listeners.get("pointermove")({ clientX: 970, clientY: 765 });
    listeners.get("pointerup")();
    const update = postedMessages.find(
      (message) => message.type === "video-studio-caption-placement",
    );
    assert.ok(update, `${phase} animation should save the first drag`);
    assert.equal(update.placement.x, 970 / 1920, `${phase} animation should use stable center x`);
    assert.equal(update.placement.y, 765 / 1080, `${phase} animation should use stable center y`);
    assert.equal(update.placement.width, 320 / 1920, `${phase} animation should use stable width`);
    assert.equal(
      update.placement.boxHeight,
      100 / 1080,
      `${phase} animation should use stable height`,
    );
  }
});

test("migrated video audio is projected once as a separate clip and the video stays silent", async (t) => {
  const { asset, file } = await createVideoWithAudio();
  t.after(() => fs.rm(file, { force: true }));
  const source = {
    schemaVersion: 1,
    id: "linked-audio-render",
    fps: 30,
    style: "youtuber",
    scenes: [
      {
        id: "linked-scene",
        type: "video",
        asset,
        durationFrames: 30,
        sourceStartFrame: 0,
        hasAudio: true,
        volume: 0.25,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing: {
          landscape: { x: 0.5, y: 0.5 },
          portrait: { x: 0.5, y: 0.5 },
        },
      },
    ],
  };
  const plan = migrateV1(source);
  const original = structuredClone(plan);
  const prepared = await prepareRenderPlan(plan);
  const audioItem = plan.items.find((item) => item.type === "audio");

  assert.ok(audioItem);
  assert.deepEqual(prepared.plan, original);
  assert.equal(prepared.renderPlan.audioExpected, true);
  assert.deepEqual(prepared.renderPlan.audioClips, [
    {
      kind: "item",
      id: `audio-${audioItem.id}`,
      itemId: audioItem.id,
      trackId: audioItem.trackId,
      asset: audioItem.asset,
      startFrame: audioItem.startFrame,
      durationFrames: audioItem.durationFrames,
      sourceStartFrame: audioItem.sourceStartFrame,
      volume: 0.25,
    },
  ]);

  const html = renderPlanHtml(prepared.renderPlan, "landscape");
  assert.match(
    html,
    /<video id="media-0"[^>]+data-volume="0"(?: data-render-item-id="[^"]+")? muted playsinline/,
  );
  assert.match(html, new RegExp(`<audio id="audio-${audioItem.id}"[^>]+data-volume="0.25"`));
  assert.equal((html.match(new RegExp(`<audio id="audio-${audioItem.id}"`, "g")) ?? []).length, 1);
});

test("legacy music, voice, and sound effects each render from their V2 audio items", async () => {
  const source = await readPlan("fixture-travel");
  source.audio.voice = {
    asset: "assets/samples/generated-silence.wav",
    startFrame: 30,
    durationFrames: 60,
    sourceStartFrame: 3,
    volume: 0.4,
  };
  const plan = migrateV1(source);
  const prepared = await prepareRenderPlan(plan);
  const expectedItemIds = [
    plan.legacyV1.audioItems.musicItemId,
    plan.legacyV1.audioItems.voiceItemId,
    ...plan.legacyV1.audioItems.sfxItemIds,
  ].filter(Boolean);

  assert.deepEqual(
    prepared.renderPlan.audioClips.map((clip) => clip.itemId),
    expectedItemIds,
  );
  assert.equal(prepared.renderPlan.audioExpected, true);
  assert.equal(prepared.checked.audio.music, undefined);
  assert.equal(prepared.checked.audio.voice, undefined);
  assert.deepEqual(prepared.checked.audio.sfx, []);
  const html = renderPlanHtml(prepared.renderPlan, "landscape");
  for (const itemId of expectedItemIds) {
    assert.equal((html.match(new RegExp(`<audio id="audio-${itemId}"`, "g")) ?? []).length, 1);
  }
  assert.doesNotMatch(html, /<video[^>]*data-has-audio="true"/);
});

test("V2 audio applies track times clip gain, keeps duplicate asset trims independent, and omits silent tracks", async () => {
  const plan = {
    schemaVersion: 2,
    id: "v2-audio-gain-render",
    fps: 30,
    style: "youtuber",
    tracks: [
      { id: "visuals", type: "video", order: 0, visible: true, locked: false },
      {
        id: "audio-main",
        type: "audio",
        order: 1,
        visible: true,
        locked: false,
        gain: 2,
        muted: false,
      },
      {
        id: "audio-hidden",
        type: "audio",
        order: 2,
        visible: false,
        locked: false,
        gain: 2,
        muted: false,
      },
      {
        id: "audio-muted",
        type: "audio",
        order: 3,
        visible: true,
        locked: false,
        gain: 2,
        muted: true,
      },
    ],
    items: [
      {
        id: "visual-background",
        type: "image",
        trackId: "visuals",
        asset: "assets/samples/generated-image.svg",
        startFrame: 0,
        durationFrames: 180,
        sourceStartFrame: 0,
        settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
      },
      {
        id: "audio-boosted",
        type: "audio",
        trackId: "audio-main",
        asset: "assets/samples/generated-silence.wav",
        startFrame: 30,
        durationFrames: 60,
        sourceStartFrame: 6,
        settings: {
          gain: 1.5,
          fadeInFrames: 6,
          fadeOutFrames: 9,
          gainPoints: [
            { frame: 0, value: 1, interpolation: "curve", curve: 0.5 },
            { frame: 30, value: 0.8, interpolation: "hold" },
            { frame: 45, value: 0.8, interpolation: "linear" },
            { frame: 60, value: 0.2, interpolation: "linear" },
          ],
        },
      },
      {
        id: "audio-repeat",
        type: "audio",
        trackId: "audio-main",
        asset: "assets/samples/generated-silence.wav",
        startFrame: 90,
        durationFrames: 30,
        sourceStartFrame: 30,
        settings: { gain: 0.5 },
      },
      {
        id: "audio-hidden-item",
        type: "audio",
        trackId: "audio-hidden",
        asset: "assets/samples/generated-silence.wav",
        startFrame: 0,
        durationFrames: 30,
        sourceStartFrame: 0,
        settings: { gain: 2 },
      },
      {
        id: "audio-muted-item",
        type: "audio",
        trackId: "audio-muted",
        asset: "assets/samples/generated-silence.wav",
        startFrame: 0,
        durationFrames: 30,
        sourceStartFrame: 0,
        settings: { gain: 2 },
      },
      {
        id: "audio-zero-item",
        type: "audio",
        trackId: "audio-main",
        asset: "assets/samples/generated-silence.wav",
        startFrame: 0,
        durationFrames: 30,
        sourceStartFrame: 0,
        settings: { gain: 0 },
      },
    ],
  };

  const sourceBefore = structuredClone(plan);
  const prepared = await prepareRenderPlan(plan);
  assert.deepEqual(prepared.plan, sourceBefore);
  assert.equal(prepared.renderPlan.audioExpected, true);
  assert.deepEqual(
    prepared.renderPlan.audioClips.map((clip) => ({
      itemId: clip.itemId,
      asset: clip.asset,
      startFrame: clip.startFrame,
      durationFrames: clip.durationFrames,
      sourceStartFrame: clip.sourceStartFrame,
      volume: clip.volume,
      ...(clip.fadeInFrames === undefined ? {} : { fadeInFrames: clip.fadeInFrames }),
      ...(clip.fadeOutFrames === undefined ? {} : { fadeOutFrames: clip.fadeOutFrames }),
    })),
    [
      {
        itemId: "audio-boosted",
        asset: "assets/samples/generated-silence.wav",
        startFrame: 30,
        durationFrames: 60,
        sourceStartFrame: 6,
        volume: 3,
        fadeInFrames: 6,
        fadeOutFrames: 9,
      },
      {
        itemId: "audio-repeat",
        asset: "assets/samples/generated-silence.wav",
        startFrame: 90,
        durationFrames: 30,
        sourceStartFrame: 30,
        volume: 1,
      },
    ],
  );
  assert.ok(prepared.renderPlan.audioClips[0].volume > 1);
  assert.ok(prepared.renderPlan.audioClips[0].volume <= MAX_HYPERFRAMES_AUDIO_VOLUME);
  assert.deepEqual(prepared.renderPlan.audioClips[0].gainPoints, plan.items[1].settings.gainPoints);

  const html = renderPlanHtml(prepared.renderPlan, "landscape");
  assert.match(
    html,
    /id="audio-audio-boosted"[^>]+data-start="1" data-duration="2"[^>]+data-media-start="0\.2" data-volume="3" data-fade-in="0\.2" data-fade-out="0\.3"/,
  );
  assert.match(
    html,
    /id="audio-audio-boosted"[^>]+data-automation="\{&quot;version&quot;:1,&quot;lanes&quot;:\[\{&quot;target&quot;:&quot;volume&quot;,&quot;points&quot;:/,
  );
  assert.match(html, /&quot;t&quot;:1\.499999,&quot;v&quot;:0\.8/);
  assert.match(html, /&quot;t&quot;:0,&quot;v&quot;:1,&quot;curve&quot;:0\.5/);
  assert.match(
    html,
    /id="audio-audio-repeat"[^>]+data-start="3" data-duration="1"[^>]+data-media-start="1" data-volume="1"/,
  );
  assert.doesNotMatch(html, /audio-hidden-item|audio-muted-item|audio-zero-item/);

  const silentPlan = structuredClone(plan);
  silentPlan.tracks.find((track) => track.id === "audio-main").muted = true;
  const silent = (await prepareRenderPlan(silentPlan)).renderPlan;
  assert.equal(silent.audioClips.length, 0);
  assert.equal(silent.audioExpected, false);
  assert.doesNotMatch(renderPlanHtml(silent, "landscape"), /<audio /);
});

test("V2 audio omits clips whose effective gain is not positive", async () => {
  const plan = {
    schemaVersion: 2,
    id: "v2-audio-negative-gain-render",
    fps: 30,
    tracks: [
      { id: "audio", type: "audio", order: 0, visible: true, locked: false, gain: 2, muted: false },
    ],
    items: [
      {
        id: "audio-negative-item",
        type: "audio",
        trackId: "audio",
        asset: "assets/samples/generated-silence.wav",
        startFrame: 0,
        durationFrames: 30,
        sourceStartFrame: 0,
        settings: { gain: -0.5 },
      },
    ],
  };
  const renderPlan = createV2RenderPlan(
    plan,
    {
      background: "#000000",
      accent: "#ffffff",
      captionColor: "#000000",
      captionPlate: "#ffffff",
      captionFont: "sans",
      captionWeight: 400,
      captionOutline: "0",
      titleFont: "sans",
    },
    {
      nativeVisuals: [],
      transitions: [],
      transitionDiagnostics: [],
      effectSegments: [],
      hasNativeItems: false,
      durationFrames: 30,
    },
  );
  assert.deepEqual(renderPlan.audioClips, []);
});

test("V2 audio above HyperFrames +12 dB previews but export preparation fails with the item path", async () => {
  const projectId = `v2-audio-over-cap-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const source = {
    schemaVersion: 2,
    id: projectId,
    fps: 30,
    style: "youtuber",
    tracks: [
      {
        id: "audio",
        type: "audio",
        order: 0,
        visible: true,
        locked: false,
        gain: 2.1,
        muted: false,
      },
    ],
    items: [
      {
        id: "boosted-clip",
        type: "audio",
        trackId: "audio",
        asset: "assets/samples/generated-silence.wav",
        startFrame: 0,
        durationFrames: 30,
        sourceStartFrame: 0,
        settings: { gain: 2 },
      },
    ],
  };

  const previewPlan = await prepareRenderPlan(source);
  assert.equal(previewPlan.renderPlan.audioClips[0].volume, 4.2);
  assert.match(renderPlanHtml(previewPlan.renderPlan, "landscape"), /data-volume="4\.2"/);

  const projectDirectory = path.join(dataRoot, "projects", projectId);
  const projectPlanPath = path.join(projectDirectory, "edit-plan.json");
  await fs.mkdir(projectDirectory);
  try {
    await fs.writeFile(projectPlanPath, `${JSON.stringify(source, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    await assert.rejects(
      buildProject(projectId),
      (error) =>
        error instanceof V1ProjectionError &&
        error.code === "UNSUPPORTED_V2_STATE" &&
        error.path === "items.boosted-clip.settings.gain" &&
        /\+12 dB/.test(error.message),
    );
  } finally {
    await fs.rm(projectDirectory, { recursive: true, force: true });
    await fs.rm(path.join(dataRoot, "output", ".work", projectId), {
      recursive: true,
      force: true,
    });
  }
  assert.equal(source.items[0].settings.gain, 2);
  assert.equal(source.tracks[0].gain, 2.1);
});

test("V2 audio export rejects keyframe lane values and effective keyframe gains above +12 dB", async () => {
  const projectId = `v2-audio-keyframe-cap-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const projectDirectory = path.join(dataRoot, "projects", projectId);
  const projectPlanPath = path.join(projectDirectory, "edit-plan.json");
  const source = {
    schemaVersion: 2,
    id: projectId,
    fps: 30,
    style: "youtuber",
    tracks: [
      { id: "audio", type: "audio", order: 0, visible: true, locked: false, gain: 1, muted: false },
    ],
    items: [
      {
        id: "keyframed-clip",
        type: "audio",
        trackId: "audio",
        asset: "assets/samples/generated-silence.wav",
        startFrame: 0,
        durationFrames: 30,
        sourceStartFrame: 0,
        settings: {
          gain: 1,
          gainPoints: [
            { frame: 10, value: MAX_HYPERFRAMES_AUDIO_VOLUME + 0.1, interpolation: "linear" },
          ],
        },
      },
    ],
  };

  await fs.mkdir(projectDirectory);
  try {
    await fs.writeFile(projectPlanPath, `${JSON.stringify(source, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    await assert.rejects(
      buildProject(projectId),
      (error) =>
        error instanceof V1ProjectionError &&
        error.code === "UNSUPPORTED_V2_STATE" &&
        error.path === "items.keyframed-clip.settings.gainPoints[0].value" &&
        /レーン上限/.test(error.message),
    );

    source.tracks[0].gain = 2.1;
    source.items[0].settings.gainPoints[0].value = 2;
    await fs.writeFile(projectPlanPath, `${JSON.stringify(source, null, 2)}\n`);
    await assert.rejects(
      buildProject(projectId),
      (error) =>
        error instanceof V1ProjectionError &&
        error.code === "UNSUPPORTED_V2_STATE" &&
        error.path === "items.keyframed-clip.settings.gainPoints[0].value" &&
        /実効音量/.test(error.message),
    );
  } finally {
    await fs.rm(projectDirectory, { recursive: true, force: true });
    await fs.rm(path.join(dataRoot, "output", ".work", projectId), {
      recursive: true,
      force: true,
    });
  }
});

test("V2 audio-only intervals render over black after the legacy scene ends", async () => {
  const source = {
    schemaVersion: 1,
    id: "legacy-scene-audio-tail",
    fps: 30,
    style: "youtuber",
    scenes: [
      {
        id: "visual-scene",
        type: "video",
        asset: "assets/samples/generated-video.mp4",
        durationFrames: 30,
        sourceStartFrame: 0,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing: {
          landscape: { x: 0.5, y: 0.5 },
          portrait: { x: 0.5, y: 0.5 },
        },
      },
    ],
  };
  const plan = migrateV1(source);
  plan.tracks.push({
    id: "audio-tail-track",
    type: "audio",
    order: Math.max(...plan.tracks.map((track) => track.order)) + 1,
    visible: true,
    locked: false,
    gain: 1,
    muted: false,
  });
  plan.items.push({
    id: "audio-tail",
    type: "audio",
    trackId: "audio-tail-track",
    asset: "assets/samples/generated-silence.wav",
    startFrame: 60,
    durationFrames: 30,
    sourceStartFrame: 0,
    settings: { gain: 1 },
  });

  const prepared = await prepareRenderPlan(plan);
  assert.equal(prepared.renderPlan.isV2, true);
  assert.equal(prepared.renderPlan.hasNativeItems, false);
  assert.equal(prepared.renderPlan.legacyDurationFrames, 30);
  assert.equal(prepared.renderPlan.durationFrames, 90);
  const html = renderPlanHtml(prepared.renderPlan, "landscape");
  assert.match(html, /#root \{[^}]*background: #000/);
  assert.match(html, /id="legacy-composition"/);
  assert.match(html, /tl\.set\("#legacy-composition", \{ autoAlpha: 0 \}, 1\)/);
  assert.match(html, /id="audio-audio-tail"[^>]+data-start="2" data-duration="1"/);

  const audioOnlyPlan = {
    schemaVersion: 2,
    id: "audio-only-render",
    fps: 30,
    style: "youtuber",
    tracks: [
      { id: "audio", type: "audio", order: 0, visible: true, locked: false, gain: 1, muted: false },
    ],
    items: [
      {
        id: "audio-only-item",
        type: "audio",
        trackId: "audio",
        asset: "assets/samples/generated-silence.wav",
        startFrame: 0,
        durationFrames: 30,
        sourceStartFrame: 0,
        settings: { gain: 1 },
      },
    ],
  };
  const audioOnly = (await prepareRenderPlan(audioOnlyPlan)).renderPlan;
  assert.equal(audioOnly.hasNativeItems, false);
  assert.equal(audioOnly.isV2, true);
  assert.match(renderPlanHtml(audioOnly, "landscape"), /#root \{[^}]*background: #000/);
});

test("loadPlan projects a stored v2 fixture and validate CLI keeps its project argument", async () => {
  const projectId = `render-plan-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const projectDirectory = path.join(dataRoot, "projects", projectId);
  const projectPlanPath = path.join(projectDirectory, "edit-plan.json");
  const v1 = await readPlan("fixture-travel");
  v1.id = projectId;
  const v2 = migrateV1(v1);

  await fs.mkdir(projectDirectory);
  try {
    await fs.writeFile(projectPlanPath, `${JSON.stringify(v2, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    assert.deepEqual((await loadPlan(projectId)).plan, (await prepareRenderPlan(v2)).plan);

    const result = spawnSync(process.execPath, ["scripts/validate.mjs", "fixture-travel"], {
      cwd: sourceRoot,
      encoding: "utf8",
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /"id": "fixture-travel"/);
  } finally {
    await fs.rm(projectDirectory, { recursive: true, force: true });
  }
});

test("mixed v2 plans render native image/video outside legacy composition and use full item duration", async () => {
  const projectId = `native-render-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const projectDirectory = path.join(dataRoot, "projects", projectId);
  const projectPlanPath = path.join(projectDirectory, "edit-plan.json");
  const source = await readPlan("fixture-travel");
  const plan = nativeVisualPlan(source, projectId);

  await fs.mkdir(projectDirectory);
  try {
    await fs.writeFile(projectPlanPath, `${JSON.stringify(plan, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    const prepared = await prepareRenderPlan(plan);
    assert.equal(prepared.renderPlan.durationFrames, 720);
    assert.equal(prepared.renderPlan.legacyDurationFrames, 582);
    assert.equal(prepared.renderPlan.hasNativeVisuals, true);
    assert.equal(
      prepared.renderPlan.visualNodes.filter((node) => node.kind === "native-media").length,
      3,
    );
    for (const aspect of ["landscape", "portrait"]) {
      const html = renderPlanHtml(prepared.renderPlan, aspect);
      assert.match(html, new RegExp(`data-composition-id="${projectId}-${aspect}"`));
      assert.match(html, /data-duration="24"/);
      assert.match(html, /background: #000/);
      assert.ok(
        html.indexOf('id="native-native-back-image"') < html.indexOf('id="legacy-composition"'),
      );
      assert.ok(
        html.indexOf('id="legacy-composition"') < html.indexOf('id="native-native-front-video"'),
      );
      assert.ok(html.includes('id="native-native-front-repeat"'));
      assert.ok(!html.includes('id="native-native-hidden-image"'));
      assert.match(
        html,
        /id="native-native-front-video"[^>]+data-start="4" data-duration="2"[^>]+data-media-start="0\.4" data-volume="0" data-render-item-id="native-front-video" muted/,
      );
      assert.doesNotMatch(html, /id="native-native-front-video"[^>]*data-has-audio/);
      assert.match(html, /data-transition-item-id="native-back-image"[^>]+z-index:101/);
      assert.match(html, /data-transition-item-id="native-front-video"[^>]+z-index:20001/);
      assert.match(html, /tl\.set\("#legacy-composition", \{ autoAlpha: 0 \}, 19\.4\)/);
      assert.match(html, /id="native-native-front-video"[^>]+object-fit:cover/);
      assert.match(
        html,
        /tl\.fromTo\("#native-native-front-video", \{ scale: 1 \}, \{ scale: 1\.2, duration: 1\.5/,
      );
      assert.match(
        html,
        aspect === "landscape" ? /object-position:40% 50%/ : /object-position:60% 45%/,
      );
      if (aspect === "portrait") assert.match(html, /left:20%;top:10%;width:60%;height:80%/);
    }

    const built = await buildProject(projectId);
    for (const aspect of ["landscape", "portrait"]) {
      const builtHtml = await fs.readFile(path.join(built.workRoot, aspect, "index.html"), "utf8");
      assert.match(builtHtml, /id="native-native-front-video"/);
      assert.match(builtHtml, /data-duration="24"/);
    }
    await fs.rm(built.workRoot, { recursive: true, force: true });

    const validateResult = spawnSync(process.execPath, ["scripts/validate.mjs", projectId], {
      cwd: sourceRoot,
      encoding: "utf8",
    });
    assert.equal(validateResult.error, undefined);
    assert.equal(validateResult.status, 0, `${validateResult.stdout}\n${validateResult.stderr}`);
    assert.match(validateResult.stdout, /"durationFrames": 720/);
    assert.match(validateResult.stdout, /"nativeVisualCount": 3/);

    const nativeOnlyPlan = {
      schemaVersion: 2,
      id: `${projectId}-gaps`,
      fps: 30,
      style: plan.style,
      tracks: [{ id: "visuals", type: "video", order: 0, visible: true, locked: false }],
      items: [
        {
          id: "leading-image",
          type: "image",
          trackId: "visuals",
          asset: "assets/samples/generated-image.svg",
          startFrame: 30,
          durationFrames: 30,
          sourceStartFrame: 0,
          settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
        },
        {
          id: "after-middle-gap-image",
          type: "image",
          trackId: "visuals",
          asset: "assets/samples/generated-image.svg",
          startFrame: 90,
          durationFrames: 30,
          sourceStartFrame: 0,
          settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
        },
      ],
    };
    nativeOnlyPlan.tracks.push({
      id: "hidden-tail",
      type: "video",
      order: 1,
      visible: false,
      locked: false,
    });
    nativeOnlyPlan.items.push({
      id: "hidden-tail-image",
      type: "image",
      trackId: "hidden-tail",
      asset: "assets/samples/generated-image.svg",
      startFrame: 150,
      durationFrames: 30,
      sourceStartFrame: 0,
      settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
    });
    const nativeOnly = (await prepareRenderPlan(nativeOnlyPlan)).renderPlan;
    assert.equal(nativeOnly.durationFrames, 180);
    assert.equal(nativeOnly.visualNodes.filter((node) => node.kind === "native-media").length, 2);
    assert.equal(nativeOnly.audioExpected, false);
    const gapProbe = {
      format: { duration: "6", size: "1234" },
      streams: [
        {
          codec_type: "video",
          codec_name: "h264",
          width: 1920,
          height: 1080,
          avg_frame_rate: "30/1",
          nb_read_frames: "180",
        },
      ],
    };
    assert.equal(validateProbeResult(gapProbe, nativeOnly, "landscape").frames, 180);
    assert.throws(
      () =>
        validateProbeResult(
          { ...gapProbe, format: { ...gapProbe.format, duration: "5" } },
          nativeOnly,
          "landscape",
        ),
      /尺が違います/,
    );
    for (const aspect of ["landscape", "portrait"]) {
      const html = renderPlanHtml(nativeOnly, aspect);
      assert.match(html, /#root \{[^}]*background: #000/);
      assert.match(html, /data-duration="6"/);
      assert.match(html, /id="native-leading-image"[^>]+data-start="1" data-duration="1"/);
      assert.match(html, /id="native-after-middle-gap-image"[^>]+data-start="3" data-duration="1"/);
      assert.doesNotMatch(html, /native-hidden-tail-image/);
    }

    const betweenPlan = nativeVisualPlan(source, projectId);
    betweenPlan.tracks.push({
      id: "native-between",
      type: "video",
      order: 20,
      visible: true,
      locked: false,
    });
    const base = betweenPlan.items.find((item) => item.id === "native-front-video");
    assert.ok(base);
    betweenPlan.items.push({
      ...structuredClone(base),
      id: "native-between-video",
      trackId: "native-between",
    });
    await assert.rejects(
      prepareRenderPlan(betweenPlan),
      (error) => error instanceof V1ProjectionError && error.path === "tracks.native-between.order",
    );
  } finally {
    await fs.rm(projectDirectory, { recursive: true, force: true });
    await fs.rm(path.join(dataRoot, "output", ".work", projectId), {
      recursive: true,
      force: true,
    });
  }
});
