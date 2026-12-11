import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vite-plus/test";
import { migrateV1, type EditPlanV2 } from "./edit-plan-v2";
import { projectMigratedV2ToV1, V1ProjectionError } from "./project-v2-to-v1";

// @ts-expect-error Existing renderer stays in JavaScript during the staged TypeScript migration.
import { renderHtml } from "../../render-html.mjs";
// @ts-expect-error Existing timeline calculator stays in JavaScript during the staged TypeScript migration.
import { getTimeline } from "../../timeline.mjs";

const projectIds = [
  "fixture-composite",
  "fixture-travel",
];
const presets = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), "src/styles/presets.json"), "utf8"),
) as Record<string, unknown>;

function readPlan(projectId: string): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(process.env.VIDEO_STUDIO_TEST_ROOT ?? process.cwd(), "projects", projectId, "edit-plan.json"), "utf8"),
  ) as Record<string, unknown>;
}

function pureRenderInputs(plan: Record<string, unknown>) {
  const timeline = getTimeline(plan);
  const sourceAudio = (plan.audio ?? {}) as Record<string, unknown>;
  const normalize = (raw: unknown, fallbackDuration?: number) => {
    if (raw === undefined || raw === null) return undefined;
    const track = raw as Record<string, unknown>;
    return {
      ...track,
      startFrame: track.startFrame ?? 0,
      durationFrames: track.durationFrames ?? fallbackDuration,
      sourceStartFrame: track.sourceStartFrame ?? 0,
      volume: track.volume ?? 1,
    };
  };
  const music = normalize(sourceAudio.music, timeline.durationFrames);
  const voice = normalize(sourceAudio.voice);
  const sfx = ((sourceAudio.sfx ?? []) as unknown[])
    .map((track) => normalize(track))
    .filter(Boolean);
  return { timeline, styles: presets[plan.style as string], audio: { music, voice, sfx } };
}

function expectProjectionRejects(
  plan: unknown,
  code?: V1ProjectionError["code"],
): V1ProjectionError {
  try {
    projectMigratedV2ToV1(plan);
  } catch (error) {
    expect(error).toBeInstanceOf(V1ProjectionError);
    const typed = error as V1ProjectionError;
    expect(typed.code).toBeTruthy();
    expect(typed.path).toBeTruthy();
    if (code) expect(typed.code).toBe(code);
    return typed;
  }
  throw new Error("Unsupported plan was projected successfully");
}

it("preserves generated v1 HTML for every migrated fixture and aspect ratio", () => {
  for (const projectId of projectIds) {
    const original = readPlan(projectId);
    const projected = projectMigratedV2ToV1(migrateV1(original));
    const originalChecked = pureRenderInputs(original);
    const projectedChecked = pureRenderInputs(projected as unknown as Record<string, unknown>);
    for (const aspect of ["landscape", "portrait"] as const) {
      expect(renderHtml(projected, projectedChecked, aspect)).toBe(
        renderHtml(original, originalChecked, aspect),
      );
    }
  }
});

it("rejects v2 plans without v1 migration metadata", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  delete plan.legacyV1;
  expectProjectionRejects(plan, "MISSING_LEGACY_METADATA");
});

it("rejects slides, arbitrary effects, and explicit caption positions", () => {
  const source = migrateV1(readPlan("fixture-travel"));

  const slide = structuredClone(source);
  const transition = slide.items.find((item) => item.type === "transition");
  if (!transition || transition.type !== "transition") throw new Error("transitionがありません");
  transition.settings.type = "slide-left";
  expectProjectionRejects(slide);

  const explicitCaption = structuredClone(source);
  const caption = explicitCaption.items.find((item) => item.type === "caption");
  if (!caption || caption.type !== "caption") throw new Error("字幕がありません");
  caption.settings.placement.landscape = {
    mode: "center",
    x: 0.5,
    y: 0.8,
    width: 0.6,
    lineBreaks: [],
  };
  expectProjectionRejects(explicitCaption);

  const effect = structuredClone(source);
  effect.tracks.push({ id: "effects", type: "effect", order: 100, visible: true, locked: false });
  effect.items.push({
    id: "effect-test",
    type: "effect",
    trackId: "effects",
    startFrame: 0,
    durationFrames: 12,
    settings: { effectType: "blur", parameters: { radius: 4 } },
  });
  expect(expectProjectionRejects(effect).path).toBe("items.effect-test");
});

it("rejects broken scene continuity and mismatched linked video audio", () => {
  const brokenSequence = migrateV1(readPlan("fixture-travel"));
  const nextSceneId = brokenSequence.legacyV1!.sceneWrappers[1]!.baseItemId;
  const nextScene = brokenSequence.items.find((item) => item.id === nextSceneId);
  if (!nextScene) throw new Error("2つ目のシーンがありません");
  nextScene.startFrame += 1;
  const nextWrapper = brokenSequence.legacyV1!.sceneWrappers[1]!;
  if (nextWrapper.transitionOutItemId) {
    const outgoing = brokenSequence.items.find(
      (item) => item.id === nextWrapper.transitionOutItemId,
    );
    if (!outgoing || outgoing.type !== "transition") throw new Error("2つ目の切替がありません");
    outgoing.startFrame += 1;
  }
  expectProjectionRejects(brokenSequence, "UNSUPPORTED_V2_STATE");

  const source = readPlan("fixture-travel");
  const scenes = source.scenes as Array<Record<string, unknown>>;
  const videoScene = scenes.find((scene) => scene.type === "video");
  if (!videoScene) throw new Error("videoシーンがありません");
  videoScene.hasAudio = true;
  videoScene.volume = 0.4;
  const linked = migrateV1(source);
  const audioItemId = linked.legacyV1!.sceneWrappers.find(
    (wrapper) => wrapper.sourceAudioItemId,
  )?.sourceAudioItemId;
  const audioItem = linked.items.find((item) => item.id === audioItemId);
  if (!audioItem || audioItem.type !== "audio") throw new Error("動画音声アイテムがありません");
  audioItem.sourceStartFrame += 1;
  expectProjectionRejects(linked);
});

it("rejects effective gains and hidden visual tracks that v1 cannot represent", () => {
  const tooLoud = migrateV1(readPlan("fixture-travel"));
  const music = tooLoud.items.find(
    (item) => item.type === "audio" && item.trackId === "audio-music",
  );
  const musicTrack = tooLoud.tracks.find((track) => track.id === "audio-music");
  if (!music || music.type !== "audio" || !musicTrack || musicTrack.type !== "audio")
    throw new Error("musicがありません");
  music.settings.gain = 0.8;
  musicTrack.gain = 1.5;
  expectProjectionRejects(tooLoud, "UNSUPPORTED_V2_STATE");

  const hidden = migrateV1(readPlan("fixture-composite"));
  const videoTrack = hidden.tracks.find((track) => track.type === "video");
  if (!videoTrack || videoTrack.type === "audio") throw new Error("映像トラックがありません");
  videoTrack.visible = false;
  expectProjectionRejects(hidden, "UNSUPPORTED_V2_STATE");
});

it("projects linked video audio using the effective edited item and track gain", () => {
  const source = readPlan("fixture-travel");
  const scenes = source.scenes as Array<Record<string, unknown>>;
  const videoScene = scenes.find((scene) => scene.type === "video");
  if (!videoScene) throw new Error("videoシーンがありません");
  videoScene.hasAudio = true;
  videoScene.volume = 0.4;
  const plan = migrateV1(source);
  const wrapper = plan.legacyV1!.sceneWrappers.find((candidate) => candidate.sourceAudioItemId);
  const audio = plan.items.find((item) => item.id === wrapper?.sourceAudioItemId);
  const track = plan.tracks.find((candidate) => candidate.id === "audio-video");
  if (!audio || audio.type !== "audio" || !track || track.type !== "audio")
    throw new Error("動画音声ペアがありません");
  audio.settings.gain = 0.6;
  track.gain = 0.5;

  const projected = projectMigratedV2ToV1(plan);
  const scene = projected.scenes.find((candidate) => candidate.id === wrapper?.sourceSceneId);
  expect(scene?.volume).toBeCloseTo(0.3);
});

it("ignores render-irrelevant generic groups while preserving them in V2", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  const video = plan.items.find((item) => item.type === "video");
  const caption = plan.items.find((item) => item.type === "caption");
  if (!video || video.type !== "video" || !caption || caption.type !== "caption")
    throw new Error("video/captionがありません");
  video.groupId = "feature9-group";
  caption.groupId = "feature9-group";

  expect(projectMigratedV2ToV1(plan).scenes.length).toBeGreaterThan(0);
  expect(plan.items.find((item) => item.id === video.id)?.groupId).toBe("feature9-group");
  expect(plan.items.find((item) => item.id === caption.id)?.groupId).toBe("feature9-group");

  const imagePlan = migrateV1(readPlan("fixture-travel"));
  const image = imagePlan.items.find((item) => item.type === "image");
  const imageCaption = imagePlan.items.find((item) => item.type === "caption");
  if (!image || image.type !== "image" || !imageCaption)
    throw new Error("静止画の主映像/字幕がありません");
  image.groupId = "feature9-image-group";
  imageCaption.groupId = "feature9-image-group";
  expect(projectMigratedV2ToV1(imagePlan).scenes.length).toBeGreaterThan(0);

  const layerPlan = migrateV1(readPlan("fixture-composite"));
  const layerId = layerPlan.legacyV1!.sceneWrappers[0]!.layerItemIds[0]!;
  const layer = layerPlan.items.find((item) => item.id === layerId);
  if (!layer || (layer.type !== "video" && layer.type !== "image"))
    throw new Error("映像レイヤーがありません");
  const layerBase = layerPlan.items.find(
    (item) => item.id === layerPlan.legacyV1!.sceneWrappers[0]!.baseItemId,
  );
  if (!layerBase) throw new Error("主映像がありません");
  layer.groupId = "feature9-layer-group";
  layerBase.groupId = "feature9-layer-group";
  expect(projectMigratedV2ToV1(layerPlan).scenes[0]?.layers?.length).toBeGreaterThan(0);

  const source = readPlan("fixture-travel");
  (source.audio as Record<string, unknown>).voice = {
    asset: "assets/samples/generated-silence.wav",
    startFrame: 0,
    durationFrames: 60,
    volume: 0.5,
  };
  const audioPlan = migrateV1(source);
  const audioItems = audioPlan.items.filter((item) => item.type === "audio");
  for (const item of audioItems) item.groupId = "feature9-audio-group";
  expect(projectMigratedV2ToV1(audioPlan).audio?.sfx?.length).toBeGreaterThan(0);
  expect(
    audioPlan.items
      .filter((item) => item.type === "audio")
      .every((item) => item.groupId === "feature9-audio-group"),
  ).toBe(true);
});

it("projects legacy source audio without inferring pairs from generic groups", () => {
  const source = readPlan("fixture-travel");
  const scenes = source.scenes as Array<Record<string, unknown>>;
  const videoScene = scenes.find((scene) => scene.type === "video");
  if (!videoScene) throw new Error("videoシーンがありません");
  videoScene.hasAudio = true;
  const plan = migrateV1(source);
  const wrapper = plan.legacyV1!.sceneWrappers.find((candidate) => candidate.sourceAudioItemId);
  const base = plan.items.find((item) => item.id === wrapper?.baseItemId);
  const sourceAudio = plan.items.find((item) => item.id === wrapper?.sourceAudioItemId);
  const caption = plan.items.find((item) => item.type === "caption");
  const music = plan.items.find((item) => item.type === "audio" && item.trackId === "audio-music");
  if (!base || (base.type !== "video" && base.type !== "image"))
    throw new Error("主映像がありません");
  if (!sourceAudio || sourceAudio.type !== "audio") throw new Error("動画音声がありません");
  if (!caption || !music) throw new Error("字幕/音楽がありません");
  delete sourceAudio.sourceVideoItemId;
  base.groupId = "feature9-video-group";
  caption.groupId = "feature9-video-group";
  sourceAudio.groupId = "feature9-audio-group";
  music.groupId = "feature9-audio-group";
  expect(
    projectMigratedV2ToV1(plan).scenes.find((scene) => scene.id === wrapper?.sourceSceneId)
      ?.hasAudio,
  ).toBe(true);
  expect(base.groupId).not.toBe(sourceAudio.groupId);
});

it("rejects audio fades in the legacy v1 projection with the item settings path", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  const audio = plan.items.find((item) => item.type === "audio");
  if (!audio || audio.type !== "audio") throw new Error("音声アイテムがありません");
  audio.settings.fadeInFrames = 1;

  const error = expectProjectionRejects(plan, "UNSUPPORTED_V2_STATE");
  expect(error.path).toBe(`items.${audio.id}.settings.fadeInFrames`);
});

it("rejects audio gain points in the legacy v1 projection with the item settings path", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  const audio = plan.items.find((item) => item.type === "audio");
  if (!audio || audio.type !== "audio") throw new Error("音声アイテムがありません");
  audio.settings.gainPoints = [{ frame: 1, value: 0.5, interpolation: "linear" }];

  const error = expectProjectionRejects(plan, "UNSUPPORTED_V2_STATE");
  expect(error.path).toBe(`items.${audio.id}.settings.gainPoints`);
});

it("stores source wrapper references independently from user group IDs", () => {
  const plan: EditPlanV2 = migrateV1(readPlan("fixture-composite"));
  const wrapper = plan.legacyV1!.sceneWrappers[0]!;
  expect(wrapper.sourceSceneId).toBe("picture-overlay");
  expect(wrapper.sourceLayerIds).toEqual(["coffee-picture"]);
  expect(wrapper.layerItemIds[0]).not.toBe(wrapper.sourceLayerIds[0]);
});

it("projects retained layers after earlier layers are clipped from the timeline", () => {
  const source = readPlan("fixture-composite");
  const scenes = source.scenes as Array<Record<string, unknown>>;
  const first = scenes[0]!;
  const last = scenes[1]!;
  const layer = (first.layers as Array<Record<string, unknown>>)[0]!;
  first.durationFrames = 120;
  first.transitionOut = { type: "crossfade", durationFrames: 30 };
  first.layers = [
    { ...layer, id: "past-project-end", startFrame: 100, durationFrames: 20 },
    { ...layer, id: "retained-layer", startFrame: 80, durationFrames: 40 },
  ];
  last.durationFrames = 10;
  last.layers = [];
  last.captions = [];
  delete last.zoom;
  source.scenes = scenes;
  source.audio = null;

  const plan = migrateV1(source);
  const wrapper = plan.legacyV1!.sceneWrappers[0]!;
  const retained = plan.items.find((item) => item.id === wrapper.layerItemIds[0]);
  const transition = plan.items.find((item) => item.type === "transition");
  if (!retained || (retained.type !== "video" && retained.type !== "image"))
    throw new Error("保持されたレイヤーがありません");
  if (!transition || transition.type !== "transition") throw new Error("transitionがありません");
  expect(wrapper.sourceLayerIds).toEqual(["retained-layer"]);
  expect(retained.trackId).toBe("video-overlay-1");
  expect(plan.tracks.some((track) => track.id === "video-overlay-2")).toBe(false);
  delete transition.settings.animationDurationFrames;
  expect(projectMigratedV2ToV1(plan).scenes[0]?.layers?.map((candidate) => candidate.id)).toEqual([
    "retained-layer",
  ]);
});

it("leaves extended captions to the V2 timeline projection", () => {
  const source = migrateV1({
    schemaVersion: 1,
    id: "extended-caption-projection",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "image",
        asset: "assets/first.png",
        durationFrames: 100,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
        captions: [{ text: "延長字幕", startFrame: 80, durationFrames: 20 }],
      },
      {
        id: "scene-two",
        type: "image",
        asset: "assets/second.png",
        durationFrames: 100,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
      },
    ],
  });
  const plan = source;
  const caption = plan.items.find((item) => item.type === "caption");
  if (!caption || caption.type !== "caption") throw new Error("字幕がありません");
  caption.settings.animationDurationFrames = 40;
  const projected = projectMigratedV2ToV1(plan);
  expect(projected.scenes[0]?.captions).toBeUndefined();
  expect(() =>
    renderHtml(
      projected,
      pureRenderInputs(projected as unknown as Record<string, unknown>),
      "landscape",
    ),
  ).not.toThrow();

  const transitionSource = readPlan("fixture-composite");
  const scenes = transitionSource.scenes as Array<Record<string, unknown>>;
  scenes[0]!.durationFrames = 120;
  scenes[0]!.transitionOut = { type: "crossfade", durationFrames: 30 };
  scenes[0]!.captions = [{ text: "終端で切られる字幕", startFrame: 80, durationFrames: 40 }];
  scenes[1]!.durationFrames = 10;
  scenes[1]!.layers = [];
  scenes[1]!.captions = [];
  delete scenes[1]!.zoom;
  transitionSource.scenes = scenes;
  const transitionPlan = migrateV1(transitionSource);
  const transition = transitionPlan.items.find((item) => item.type === "transition");
  const transitionError = expectProjectionRejects(transitionPlan, "UNSUPPORTED_V2_STATE");
  if (!transition || transition.type !== "transition") throw new Error("transitionがありません");
  expect(transitionError.path).toBe(`items.${transition.id}.settings.animationDurationFrames`);
});

it("rejects moving a scene base into an overlay video track", () => {
  const plan = migrateV1(readPlan("fixture-composite"));
  const baseId = plan.legacyV1!.sceneWrappers[0]!.baseItemId;
  const base = plan.items.find((item) => item.id === baseId);
  if (!base || (base.type !== "video" && base.type !== "image"))
    throw new Error("主映像がありません");
  base.trackId = "video-overlay-1";
  expectProjectionRejects(plan, "UNSUPPORTED_V2_STATE");
});

it("rejects nonzero source trim on still image scenes and layers", () => {
  const imageSource = readPlan("fixture-travel");
  const imageScene = (imageSource.scenes as Array<Record<string, unknown>>).find(
    (scene) => scene.type === "image",
  );
  if (!imageScene) throw new Error("静止画シーンがありません");
  imageScene.transitionOut = { type: "cut", durationFrames: 0 };
  imageSource.scenes = [structuredClone(imageScene)];
  const scenePlan = migrateV1(imageSource);
  const sceneBaseId = scenePlan.legacyV1!.sceneWrappers[0]!.baseItemId;
  const sceneBase = scenePlan.items.find((item) => item.id === sceneBaseId);
  if (!sceneBase || sceneBase.type !== "image") throw new Error("静止画の主映像がありません");
  sceneBase.sourceStartFrame = 1;
  const sceneError = expectProjectionRejects(scenePlan, "UNSUPPORTED_V2_STATE");
  expect(sceneError.path).toBe(`items.${sceneBase.id}.sourceStartFrame`);

  const layerPlan = migrateV1(readPlan("fixture-composite"));
  const layerId = layerPlan.legacyV1!.sceneWrappers[0]!.layerItemIds[0]!;
  const layer = layerPlan.items.find((item) => item.id === layerId);
  if (!layer || layer.type !== "image") throw new Error("静止画レイヤーがありません");
  layer.sourceStartFrame = 1;
  const layerError = expectProjectionRejects(layerPlan, "UNSUPPORTED_V2_STATE");
  expect(layerError.path).toBe(`items.${layer.id}.sourceStartFrame`);
});

it("does not duplicate the V1 projection path in invalid-plan messages", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  const baseId = plan.legacyV1!.sceneWrappers[0]!.baseItemId;
  const base = plan.items.find((item) => item.id === baseId);
  if (!base || (base.type !== "video" && base.type !== "image"))
    throw new Error("主映像がありません");
  base.durationFrames = 0;
  const error = expectProjectionRejects(plan, "INVALID_V2_PLAN");
  expect(error.message.split(error.path)).toHaveLength(2);
});

it("rejects v1 projections of animated and panned zoom with item-specific paths", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  const wrapper = plan.legacyV1!.sceneWrappers[0]!;
  const base = plan.items.find((item) => item.id === wrapper.baseItemId);
  if (!base || (base.type !== "video" && base.type !== "image"))
    throw new Error("主映像がありません");
  delete base.settings.zoom;
  base.settings.zoomAnimation = {
    keyframes: [
      { frame: 0, magnification: 1, pivot: { x: 0.5, y: 0.5 }, interpolation: "linear" },
      {
        frame: base.durationFrames,
        magnification: 1.2,
        pivot: { x: 0.5, y: 0.5 },
        interpolation: "hold",
      },
    ],
  };
  const animated = expectProjectionRejects(plan, "UNSUPPORTED_V2_STATE");
  expect(animated.path).toBe(`items.${base.id}.settings.zoomAnimation`);

  base.settings.zoomAnimation.keyframes[1]!.pivot.x = 0.6;
  const panned = expectProjectionRejects(plan, "UNSUPPORTED_V2_STATE");
  expect(panned.path).toBe(`items.${base.id}.settings.zoomAnimation.keyframes[1].pivot`);
});

it("rejects zoom on a v1 overlay layer with its item path", () => {
  const plan = migrateV1(readPlan("fixture-composite"));
  const layerId = plan.legacyV1!.sceneWrappers[0]!.layerItemIds[0]!;
  const layer = plan.items.find((item) => item.id === layerId);
  if (!layer || (layer.type !== "video" && layer.type !== "image"))
    throw new Error("レイヤーがありません");
  layer.settings.zoomAnimation = {
    keyframes: [{ frame: 0, magnification: 1, pivot: { x: 0.5, y: 0.5 }, interpolation: "hold" }],
  };
  const error = expectProjectionRejects(plan, "UNSUPPORTED_V2_STATE");
  expect(error.path).toBe(`items.${layer.id}.settings.zoomAnimation`);
});
