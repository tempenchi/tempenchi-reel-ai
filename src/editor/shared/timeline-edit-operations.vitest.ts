import { expect, it } from "vite-plus/test";
import {
  migrateV1,
  parseV2,
  type AudioItemV2,
  type EditPlanV2,
  type VisualItemV2,
} from "./edit-plan-v2.js";
import { createV2RenderPlan, partitionV2RenderPlan } from "./render-plan.js";
import { projectMigratedV2ToV1 } from "./project-v2-to-v1.js";
import {
  addNativeTransitionAtCut,
  addTimelineItem,
  deleteTimelineItem,
  duplicateTimelineItem,
  linkTimelineItems,
  moveTimelineItem,
  resizeTimelineItem,
  snapTimelineFrame,
  splitTimelineItem,
  timelineGapAt,
  trimTimelineGap,
  setLegacySceneTransition,
  setTransitionDuration,
  setTransitionAudioCrossfade,
  setTransitionTargetTrack,
  setTransitionType,
  unlinkTimelineItem,
} from "./timeline-edit-operations.js";
import { evaluateZoomAnimation } from "./zoom-animation.js";

let sequence = 0;
function idFactory(kind: "item" | "track" | "group"): string {
  sequence += 1;
  return `${kind}-${sequence}`;
}

const framing = {
  landscape: { x: 0.5, y: 0.5 },
  portrait: { x: 0.5, y: 0.5 },
};

function plan(): EditPlanV2 {
  sequence = 0;
  return parseV2({
    schemaVersion: 2,
    id: "timeline-test",
    fps: 30,
    style: "default",
    tracks: [
      { id: "video", type: "video", order: 0, visible: true, locked: false },
      { id: "audio", type: "audio", order: 1, visible: true, locked: false, gain: 1, muted: false },
      { id: "captions", type: "caption", order: 2, visible: true, locked: false },
    ],
    items: [
      {
        id: "video-one",
        trackId: "video",
        type: "video",
        asset: "assets/clip.mp4",
        startFrame: 0,
        durationFrames: 60,
        sourceStartFrame: 10,
        settings: { framing },
      },
      {
        id: "caption-one",
        trackId: "captions",
        type: "caption",
        startFrame: 90,
        durationFrames: 30,
        settings: {
          text: "caption",
          placement: { landscape: { mode: "legacy-v1" }, portrait: { mode: "legacy-v1" } },
        },
      },
    ],
  });
}

it("trims the gap from the playhead and ripples every later timeline item", () => {
  const fixture = plan();
  fixture.items.push({
    id: "later-effect",
    trackId: "effects",
    type: "effect",
    startFrame: 180,
    durationFrames: 30,
    settings: { effectType: "blur", parameters: {} },
  });
  fixture.tracks.push({ id: "effects", type: "effect", order: 3, visible: true, locked: false });

  expect(timelineGapAt(fixture, 75)).toEqual({ startFrame: 60, endFrame: 90 });
  const trimmed = trimTimelineGap(fixture, 75);
  expect(trimmed.items.find((item) => item.id === "caption-one")?.startFrame).toBe(75);
  expect(trimmed.items.find((item) => item.id === "later-effect")?.startFrame).toBe(165);
  expect(fixture.items.find((item) => item.id === "caption-one")?.startFrame).toBe(90);
  expect(timelineGapAt(fixture, 60)).toEqual({ startFrame: 60, endFrame: 90 });
  expect(timelineGapAt(fixture, 90)).toBeUndefined();
});

function nativeTransitionPlan(
  overlapFrames = 0,
  includeAudio = true,
  includeThird = false,
): EditPlanV2 {
  const secondStart = 300 - overlapFrames;
  const thirdStart = secondStart + 300 - overlapFrames;
  const videos = [
    { id: "video-one", startFrame: 0 },
    { id: "video-two", startFrame: secondStart },
    ...(includeThird ? [{ id: "video-three", startFrame: thirdStart }] : []),
  ];
  const items: EditPlanV2["items"] = videos.map((video) => ({
    id: video.id,
    trackId: "video",
    type: "video",
    asset: "assets/clip.mp4",
    startFrame: video.startFrame,
    durationFrames: 300,
    sourceStartFrame: 0,
    ...(includeAudio ? { groupId: `link-${video.id}` } : {}),
    settings: {
      framing,
      ...(includeAudio ? { sourceAudio: { hasAudio: true, gain: 1 } } : {}),
    },
  }));
  if (includeAudio) {
    for (const video of videos) {
      items.push({
        id: `audio-${video.id}`,
        trackId: "audio",
        type: "audio",
        asset: "assets/clip.mp4",
        startFrame: video.startFrame,
        durationFrames: 300,
        sourceStartFrame: 0,
        sourceVideoItemId: video.id,
        groupId: `link-${video.id}`,
        settings: { gain: 0.8, fadeInFrames: 6, fadeOutFrames: 9 },
      });
    }
  }
  items.push(
    {
      id: "independent-caption",
      trackId: "captions",
      type: "caption",
      startFrame: 320,
      durationFrames: 30,
      settings: {
        text: "independent",
        placement: {
          landscape: { mode: "legacy-v1" },
          portrait: { mode: "legacy-v1" },
        },
      },
    },
    {
      id: "independent-audio",
      trackId: "audio",
      type: "audio",
      asset: "assets/voice.wav",
      startFrame: 330,
      durationFrames: 40,
      sourceStartFrame: 0,
      settings: { gain: 0.5 },
    },
    {
      id: "transition-one",
      trackId: "transitions",
      type: "transition",
      startFrame: overlapFrames > 0 ? secondStart : 288,
      durationFrames: overlapFrames > 0 ? overlapFrames : 24,
      settings:
        overlapFrames > 0
          ? { type: "crossfade", targetTrackId: "video" }
          : { type: "dip", targetTrackId: "video", edgeDurationFrames: 12 },
    },
  );
  if (includeThird && overlapFrames > 0) {
    items.push({
      id: "transition-two",
      trackId: "transitions",
      type: "transition",
      startFrame: thirdStart,
      durationFrames: overlapFrames,
      settings: { type: "crossfade", targetTrackId: "video" },
    });
  }
  return parseV2({
    schemaVersion: 2,
    sourceAudioLinksVersion: 1,
    id: "native-transition-test",
    fps: 30,
    style: "default",
    tracks: [
      { id: "video", type: "video", order: 0, visible: true, locked: false },
      { id: "audio", type: "audio", order: 1, visible: true, locked: false, gain: 1, muted: false },
      { id: "captions", type: "caption", order: 2, visible: true, locked: false },
      { id: "transitions", type: "transition", order: 3, visible: true, locked: false },
    ],
    items,
  });
}

it("stores the video track target on a standalone transition", () => {
  const current = nativeTransitionPlan();

  const updated = setTransitionTargetTrack(current, "transition-one", "video");
  const transition = updated.items.find((item) => item.id === "transition-one");
  expect(transition?.type === "transition" ? transition.settings.targetTrackId : undefined).toBe(
    "video",
  );
  expect(current.items.find((item) => item.id === "transition-one")?.type).toBe("transition");
});

it("preserves the target video track when changing standalone transition type or duration", () => {
  const current = nativeTransitionPlan();
  const initialTransition = itemById(current, "transition-one");
  if (initialTransition.type !== "transition") throw new Error("transition missing");
  initialTransition.startFrame = 288;
  initialTransition.durationFrames = 12;
  initialTransition.settings = { type: "crossfade", targetTrackId: "video" };

  const changedType = setTransitionType(current, "transition-one", "slide-left");
  const changedDuration = setTransitionDuration(current, "transition-one", 15);
  const changedToDip = setTransitionType(current, "transition-one", "dip");

  for (const result of [changedType, changedDuration, changedToDip]) {
    const transition = result.items.find((item) => item.id === "transition-one");
    expect(transition?.type === "transition" ? transition.settings.targetTrackId : undefined).toBe(
      "video",
    );
    expect(() => parseV2(result)).not.toThrow();
  }
  expect(changedType.items.find((item) => item.id === "transition-one")).toMatchObject({
    settings: { type: "slide-left", targetTrackId: "video" },
  });
  expect(changedDuration.items.find((item) => item.id === "transition-one")).toMatchObject({
    durationFrames: 15,
    settings: { type: "crossfade", targetTrackId: "video" },
  });
  expect(changedToDip.items.find((item) => item.id === "transition-one")).toMatchObject({
    settings: { type: "dip", targetTrackId: "video", edgeDurationFrames: 12 },
  });
});

it("ripples only transition-owned overlap for 19, 19.5, and 20 second timelines", () => {
  const initial = nativeTransitionPlan();
  initial.items = initial.items.filter((item) => item.id !== "transition-one");
  const created = addNativeTransitionAtCut(initial, "video-one", idFactory);
  const crossfade = setTransitionType(created.plan, created.itemId, "crossfade");
  const oneSecond = setTransitionDuration(crossfade, created.itemId, 30);
  const audioEnabled = setTransitionAudioCrossfade(oneSecond, created.itemId, true);
  expect(itemById(audioEnabled, created.itemId)).toMatchObject({
    settings: { audioCrossfade: true },
  });
  expect(Math.max(...oneSecond.items.map((item) => item.startFrame + item.durationFrames))).toBe(
    570,
  );

  const halfSecond = setTransitionDuration(oneSecond, created.itemId, 15);
  expect(Math.max(...halfSecond.items.map((item) => item.startFrame + item.durationFrames))).toBe(
    585,
  );
  expect(itemById(halfSecond, "independent-caption").startFrame).toBe(320);
  expect(itemById(halfSecond, "independent-audio").startFrame).toBe(330);

  const deleted = deleteTimelineItem(halfSecond, created.itemId);
  expect(Math.max(...deleted.items.map((item) => item.startFrame + item.durationFrames))).toBe(600);
  expect(itemById(deleted, "video-two").startFrame).toBe(300);
});

it("does not restore a configured duration when no exact transition overlap exists", () => {
  const noOverlap = nativeTransitionPlan(0, false);
  const transition = itemById(noOverlap, "transition-one");
  if (transition.type !== "transition") throw new Error("transition missing");
  transition.startFrame = 288;
  transition.durationFrames = 12;
  transition.settings = { type: "crossfade", targetTrackId: "video" };
  const deletedCut = deleteTimelineItem(noOverlap, transition.id);
  expect(itemById(deletedCut, "video-two").startFrame).toBe(300);

  const manualOverlap = nativeTransitionPlan(15, false);
  const manualTransition = itemById(manualOverlap, "transition-one");
  if (manualTransition.type !== "transition") throw new Error("transition missing");
  manualTransition.startFrame = 288;
  manualTransition.durationFrames = 12;
  const deletedManual = deleteTimelineItem(manualOverlap, manualTransition.id);
  expect(itemById(deletedManual, "video-two").startFrame).toBe(285);
});

it("moves following transitions and linked audio in one atomic ripple while preserving unrelated items", () => {
  const current = nativeTransitionPlan(30, true, true);
  const deleted = deleteTimelineItem(current, "transition-one");
  expect(itemById(deleted, "video-two").startFrame).toBe(300);
  expect(itemById(deleted, "audio-video-two")).toMatchObject({
    startFrame: 300,
    durationFrames: 300,
    sourceStartFrame: 0,
  });
  expect(itemById(deleted, "video-three").startFrame).toBe(570);
  expect(itemById(deleted, "transition-two").startFrame).toBe(570);
  expect(itemById(deleted, "independent-caption").startFrame).toBe(320);
  expect(itemById(deleted, "independent-audio").startFrame).toBe(330);
});

it("ripples legacy wrapper children with their base when changing a native boundary transition", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "native-transition-legacy-ripple",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 100,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
      {
        id: "last",
        type: "video",
        asset: "assets/last.mp4",
        durationFrames: 100,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        hasAudio: true,
        layers: [
          {
            id: "last-layer",
            type: "image",
            asset: "assets/last-layer.png",
            startFrame: 10,
            durationFrames: 20,
            framing,
            layout: {
              landscape: { x: 0, y: 0, width: 1, height: 1 },
              portrait: { x: 0, y: 0, width: 1, height: 1 },
            },
          },
        ],
        captions: [{ text: "last caption", startFrame: 80, durationFrames: 20 }],
      },
    ],
  });
  const [first, last] = current.legacyV1!.sceneWrappers;
  if (!first || !last) throw new Error("legacy scene fixture is incomplete");

  const added = addNativeTransitionAtCut(current, first.baseItemId, idFactory);
  const crossfade = setTransitionType(added.plan, added.itemId, "crossfade");

  expect(itemById(crossfade, last.baseItemId).startFrame).toBe(88);
  expect(itemById(crossfade, last.layerItemIds[0]!).startFrame).toBe(98);
  expect(itemById(crossfade, last.captionItemIds[0]!).startFrame).toBe(168);
  expect(itemById(crossfade, last.sourceAudioItemId!).startFrame).toBe(88);
  const legacyRenderPlan = partitionV2RenderPlan(crossfade).legacyPlan;
  expect(legacyRenderPlan).toBeDefined();
  expect(() => projectMigratedV2ToV1(legacyRenderPlan)).not.toThrow();
});

it("rejects a locked ripple without changing the original plan", () => {
  const current = nativeTransitionPlan();
  const transition = itemById(current, "transition-one");
  if (transition.type !== "transition") throw new Error("transition missing");
  const before = structuredClone(current);
  current.tracks.find((track) => track.id === "video")!.locked = true;
  const lockedBefore = structuredClone(current);
  expect(() => setTransitionType(current, transition.id, "crossfade")).toThrow(/ロック中/);
  expect(current).toEqual(lockedBefore);
  expect(before.items.find((item) => item.id === "video-two")?.startFrame).toBe(300);
});

it("retargets a transition by restoring its old track and consuming overlap on the new track", () => {
  const current = nativeTransitionPlan(30, true);
  current.tracks.push({ id: "video-alt", type: "video", order: 4, visible: true, locked: false });
  current.items.push(
    {
      id: "alt-one",
      trackId: "video-alt",
      type: "image",
      asset: "assets/clip.png",
      startFrame: 0,
      durationFrames: 300,
      sourceStartFrame: 0,
      settings: { framing },
    },
    {
      id: "alt-two",
      trackId: "video-alt",
      type: "image",
      asset: "assets/clip.png",
      startFrame: 300,
      durationFrames: 300,
      sourceStartFrame: 0,
      settings: { framing },
    },
  );
  const retargeted = setTransitionTargetTrack(current, "transition-one", "video-alt");
  expect(itemById(retargeted, "video-two").startFrame).toBe(300);
  expect(itemById(retargeted, "audio-video-two").startFrame).toBe(300);
  expect(itemById(retargeted, "alt-two").startFrame).toBe(270);
  expect(itemById(retargeted, "transition-one")).toMatchObject({
    startFrame: 270,
    durationFrames: 30,
    settings: { type: "crossfade", targetTrackId: "video-alt" },
  });
});

function legacyRipplePlan(): EditPlanV2 {
  return migrateV1({
    schemaVersion: 1,
    id: "legacy-ripple",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 100,
        transitionOut: { type: "crossfade", durationFrames: 20 },
        framing,
        hasAudio: true,
        layers: [
          {
            id: "first-layer",
            type: "image",
            asset: "assets/first.png",
            startFrame: 30,
            durationFrames: 70,
            framing,
            layout: {
              landscape: { x: 0, y: 0, width: 1, height: 1 },
              portrait: { x: 0, y: 0, width: 1, height: 1 },
            },
          },
        ],
        captions: [{ text: "first caption", startFrame: 40, durationFrames: 60 }],
      },
      {
        id: "middle",
        type: "video",
        asset: "assets/middle.mp4",
        durationFrames: 100,
        transitionOut: { type: "dip", durationFrames: 5 },
        framing,
        hasAudio: true,
      },
      {
        id: "last",
        type: "video",
        asset: "assets/last.mp4",
        durationFrames: 80,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        hasAudio: true,
        layers: [
          {
            id: "last-layer",
            type: "image",
            asset: "assets/last.png",
            startFrame: 20,
            durationFrames: 30,
            framing,
            layout: {
              landscape: { x: 0, y: 0, width: 1, height: 1 },
              portrait: { x: 0, y: 0, width: 1, height: 1 },
            },
          },
        ],
        captions: [{ text: "last caption", startFrame: 10, durationFrames: 20 }],
      },
    ],
  });
}

it("advances a normal-speed video layer source when splitting its owning scene", () => {
  const current = legacyRipplePlan();
  const wrapper = current.legacyV1!.sceneWrappers[0]!;
  const layer = itemById(current, wrapper.layerItemIds[0]!);
  if (layer.type !== "image") throw new Error("layer fixture is missing");
  layer.type = "video";
  layer.asset = "assets/first-layer.mp4";
  layer.sourceStartFrame = 10;
  const split = splitTimelineItem(parseV2(current), wrapper.baseItemId, 50, idFactory);
  const rightLayer = split.items.find(
    (item) =>
      item.type === "video" && item.startFrame === 50 && item.asset === "assets/first-layer.mp4",
  );
  expect(rightLayer).toMatchObject({ sourceStartFrame: 30, durationFrames: 50 });
});

it("updates a speed-adjusted layer source span when its scene is shortened", () => {
  const current = legacyRipplePlan();
  const wrapper = current.legacyV1!.sceneWrappers[0]!;
  const layer = itemById(current, wrapper.layerItemIds[0]!);
  if (layer.type !== "image") throw new Error("layer fixture is missing");
  layer.type = "video";
  layer.asset = "assets/first-layer.mp4";
  layer.sourceStartFrame = 10;
  layer.settings.speed = 2;
  layer.settings.sourceSpanFrames = 140;
  const shortened = resizeTimelineItem(parseV2(current), wrapper.baseItemId, 60);
  expect(itemById(shortened, layer.id)).toMatchObject({
    durationFrames: 30,
    settings: { speed: 2, sourceSpanFrames: 60 },
  });
});

function shortLegacyTransitionPlan(firstTransition: "dip" | "crossfade"): EditPlanV2 {
  return migrateV1({
    schemaVersion: 1,
    id: "transition-ripple-dip-end",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 100,
        transitionOut: {
          type: firstTransition,
          durationFrames: firstTransition === "dip" ? 90 : 20,
        },
        framing,
      },
      {
        id: "middle",
        type: "video",
        asset: "assets/middle.mp4",
        durationFrames: 30,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
      {
        id: "last",
        type: "video",
        asset: "assets/last.mp4",
        durationFrames: 30,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
}

it("edits legacy transition kinds and durations while preserving scene overlap and rejecting unsupported slides", () => {
  const current = legacyRipplePlan();
  const wrapper = current.legacyV1!.sceneWrappers[0]!;
  const transitionId = wrapper.transitionOutItemId!;
  const nextWrapper = current.legacyV1!.sceneWrappers[1]!;

  const resized = setTransitionDuration(current, transitionId, 30);
  expect(resized.items.find((item) => item.id === transitionId)).toMatchObject({
    startFrame: 70,
    durationFrames: 30,
  });
  expect(resized.items.find((item) => item.id === nextWrapper.baseItemId)?.startFrame).toBe(70);
  expect(() => projectMigratedV2ToV1(resized)).not.toThrow();

  const dipped = setTransitionType(current, transitionId, "dip");
  expect(dipped.items.find((item) => item.id === transitionId)).toMatchObject({
    startFrame: 80,
    durationFrames: 40,
    settings: { type: "dip", edgeDurationFrames: 20 },
  });
  expect(dipped.items.find((item) => item.id === nextWrapper.baseItemId)?.startFrame).toBe(100);
  expect(() => projectMigratedV2ToV1(dipped)).not.toThrow();

  const slide = setTransitionType(current, transitionId, "slide-left");
  expect(slide.items.find((item) => item.id === transitionId)).toMatchObject({
    startFrame: 80,
    settings: { type: "slide-left" },
  });
  expect(() => projectMigratedV2ToV1(slide)).toThrow(/items\..*settings\.type/);

  const cut = setTransitionType(current, transitionId, "cut");
  expect(cut.items.some((item) => item.id === transitionId)).toBe(false);
  expect(cut.legacyV1!.sceneWrappers[0]!.transitionOutItemId).toBeUndefined();
  expect(cut.items.find((item) => item.id === nextWrapper.baseItemId)?.startFrame).toBe(100);
  expect(() => projectMigratedV2ToV1(cut)).not.toThrow();

  const restored = setLegacySceneTransition(
    cut,
    wrapper.baseItemId,
    "crossfade",
    10,
    (kind) => `${kind}-new-transition`,
  );
  const restoredId = restored.legacyV1!.sceneWrappers[0]!.transitionOutItemId;
  expect(restored.items.find((item) => item.id === restoredId)).toMatchObject({
    startFrame: 90,
    durationFrames: 10,
    settings: { type: "crossfade" },
  });
  expect(restored.items.find((item) => item.id === nextWrapper.baseItemId)?.startFrame).toBe(90);
  expect(() => projectMigratedV2ToV1(restored)).not.toThrow();

  const revertedSlide = setTransitionType(slide, transitionId, "cut");
  expect(revertedSlide.items.find((item) => item.id === nextWrapper.baseItemId)?.startFrame).toBe(
    100,
  );
  expect(() => projectMigratedV2ToV1(revertedSlide)).not.toThrow();
});

it("bounds dip edges by the outgoing scene while allowing a shorter incoming scene", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "dip-outgoing-bound",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "outgoing",
        type: "image",
        asset: "assets/first.png",
        durationFrames: 100,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
      {
        id: "incoming",
        type: "image",
        asset: "assets/second.png",
        durationFrames: 10,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const outgoing = current.legacyV1!.sceneWrappers[0]!;
  const dipped = setLegacySceneTransition(current, outgoing.baseItemId, "dip", 20, idFactory);
  const transitionId = dipped.legacyV1!.sceneWrappers[0]!.transitionOutItemId!;
  expect(dipped.items.find((item) => item.id === transitionId)).toMatchObject({
    startFrame: 80,
    durationFrames: 30,
    settings: { type: "dip", edgeDurationFrames: 20 },
  });
  expect(() => projectMigratedV2ToV1(dipped)).not.toThrow();
});

it("adds a dip to moved scenes using their absolute V2 end", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "moved-scenes-dip-end",
    fps: 30,
    style: "default",
    scenes: [
      { id: "first", type: "image", asset: "assets/first.png", durationFrames: 100, framing },
      { id: "last", type: "image", asset: "assets/last.png", durationFrames: 100, framing },
    ],
  });
  const [first, last] = current.legacyV1!.sceneWrappers;
  if (!first || !last) throw new Error("legacy wrappers are missing");
  itemById(current, first.baseItemId).startFrame = 500;
  itemById(current, last.baseItemId).startFrame = 600;
  const moved = parseV2(current);

  const dipped = setLegacySceneTransition(moved, first.baseItemId, "dip", 20, idFactory);
  const dipId = dipped.legacyV1!.sceneWrappers[0]!.transitionOutItemId!;
  expect(itemById(dipped, dipId)).toMatchObject({ startFrame: 580, durationFrames: 40 });
});

it("resizes the end scene with a dip and categorized audio inside the absolute end", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "moved-scenes-dip-audio-resize",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "image",
        asset: "assets/first.png",
        durationFrames: 100,
        transitionOut: { type: "dip", durationFrames: 20 },
        framing,
      },
      { id: "last", type: "image", asset: "assets/last.png", durationFrames: 100, framing },
    ],
  });
  const [first, last] = current.legacyV1!.sceneWrappers;
  if (!first?.transitionOutItemId || !last) throw new Error("legacy dip fixture is incomplete");
  itemById(current, first.baseItemId).startFrame = 500;
  itemById(current, first.transitionOutItemId).startFrame = 580;
  itemById(current, last.baseItemId).startFrame = 600;

  const audioTrackId = "audio-music";
  if (!current.tracks.some((track) => track.id === audioTrackId)) {
    current.tracks.push({
      id: audioTrackId,
      type: "audio",
      order: Math.max(...current.tracks.map((track) => track.order)) + 1,
      visible: true,
      locked: false,
      gain: 1,
      muted: false,
    });
  }
  current.items.push({
    id: "music-after-move",
    trackId: audioTrackId,
    type: "audio",
    asset: "assets/music.wav",
    startFrame: 500,
    durationFrames: 180,
    sourceStartFrame: 0,
    settings: { gain: 1 },
  });
  current.legacyV1!.audioItems.musicItemId = "music-after-move";
  if (!current.legacyV1!.trackOrderIds.includes(audioTrackId)) {
    current.legacyV1!.trackOrderIds.push(audioTrackId);
  }
  const moved = parseV2(current);

  const resized = resizeTimelineItem(moved, last.baseItemId, 90);
  expect(itemById(resized, last.baseItemId)).toMatchObject({ startFrame: 600, durationFrames: 90 });
  expect(itemById(resized, first.transitionOutItemId)).toMatchObject({ durationFrames: 40 });
});

it("rejects a transition duration increase that moves categorized audio past the legacy project end", () => {
  const plan = migrateV1({
    schemaVersion: 1,
    id: "transition-audio-guard",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 100,
        transitionOut: { type: "crossfade", durationFrames: 20 },
        framing,
      },
      {
        id: "last",
        type: "video",
        asset: "assets/last.mp4",
        durationFrames: 100,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
    audio: {
      music: {
        asset: "assets/music.wav",
        startFrame: 0,
        sourceStartFrame: 0,
        durationFrames: 180,
        volume: 0.8,
      },
    },
  });
  const transitionId = plan.legacyV1!.sceneWrappers[0]!.transitionOutItemId!;

  expect(() => setTransitionDuration(plan, transitionId, 30)).toThrow(/音声クリップ/);
  expect(plan.items.find((item) => item.id === transitionId)).toMatchObject({ durationFrames: 20 });
});

it("bounds overlapping transitions by the incoming scene length", () => {
  const plan = migrateV1({
    schemaVersion: 1,
    id: "incoming-transition-bound",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "image",
        asset: "assets/first.png",
        durationFrames: 100,
        transitionOut: { type: "crossfade", durationFrames: 10 },
        framing,
      },
      {
        id: "short",
        type: "image",
        asset: "assets/short.png",
        durationFrames: 5,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
      {
        id: "last",
        type: "image",
        asset: "assets/last.png",
        durationFrames: 40,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const transitionId = plan.legacyV1!.sceneWrappers[0]!.transitionOutItemId!;

  expect(() => setTransitionDuration(plan, transitionId, 30)).toThrow(/前後のシーン尺/);
  expect(() => setTransitionType(plan, transitionId, "slide-left")).toThrow(/前後のシーン尺/);
});

it("keeps crossfade animation settings valid when changing transition duration or type", () => {
  let plan = legacyRipplePlan();
  const transitionId = plan.legacyV1!.sceneWrappers[0]!.transitionOutItemId!;
  const transition = itemById(plan, transitionId);
  if (transition.type !== "transition") throw new Error("transition fixture is invalid");
  transition.settings.animationDurationFrames = transition.durationFrames;

  expect(
    setTransitionType(plan, transitionId, "crossfade").items.find(
      (item) => item.id === transitionId,
    ),
  ).toMatchObject({
    settings: { type: "crossfade", animationDurationFrames: transition.durationFrames },
  });
  expect(
    setTransitionType(plan, transitionId, "slide-left").items.find(
      (item) => item.id === transitionId,
    ),
  ).toMatchObject({ settings: { type: "slide-left" } });
  expect(
    setTransitionDuration(plan, transitionId, 10).items.find((item) => item.id === transitionId),
  ).toMatchObject({ settings: { type: "crossfade", animationDurationFrames: 10 } });
});

it("uses slide overlap for render projection timing while keeping dip at zero overlap", () => {
  const slidePlan = legacyRipplePlan();
  const first = slidePlan.legacyV1!.sceneWrappers[0]!;
  const second = slidePlan.legacyV1!.sceneWrappers[1]!;
  const transition = slidePlan.items.find((item) => item.id === first.transitionOutItemId)!;
  if (transition.type !== "transition") throw new Error("transition is missing");
  transition.settings = { type: "slide-left" };
  const slidePartition = partitionV2RenderPlan(parseV2(slidePlan));
  expect(
    slidePartition.legacyPlan?.items.find((item) => item.id === second.baseItemId)?.startFrame,
  ).toBe(80);

  transition.settings = { type: "dip", edgeDurationFrames: 20 };
  const dipPartition = partitionV2RenderPlan(parseV2(slidePlan));
  expect(
    dipPartition.legacyPlan?.items.find((item) => item.id === second.baseItemId)?.startFrame,
  ).toBe(100);
});

it("creates a dip from cut without overlap and reverts to a valid cut plan on the canonical track", () => {
  let allCut = legacyRipplePlan();
  for (const wrapper of [...allCut.legacyV1!.sceneWrappers].reverse()) {
    const transitionId = allCut.legacyV1!.sceneWrappers.find(
      (candidate) => candidate.baseItemId === wrapper.baseItemId,
    )?.transitionOutItemId;
    if (transitionId) allCut = setTransitionType(allCut, transitionId, "cut");
  }

  const wrapper = allCut.legacyV1!.sceneWrappers[0]!;
  const nextBaseId = allCut.legacyV1!.sceneWrappers[1]!.baseItemId;
  const previousStart = allCut.items.find((item) => item.id === nextBaseId)?.startFrame;
  const dipped = setLegacySceneTransition(
    allCut,
    wrapper.baseItemId,
    "dip",
    5,
    (kind) => `${kind}-new-transition`,
  );
  const transitionId = dipped.legacyV1!.sceneWrappers[0]!.transitionOutItemId!;
  expect(dipped.tracks.find((track) => track.id === "transitions")?.type).toBe("transition");
  expect(dipped.items.find((item) => item.id === nextBaseId)?.startFrame).toBe(previousStart);
  expect(dipped.items.find((item) => item.id === transitionId)).toMatchObject({
    settings: { type: "dip", edgeDurationFrames: 5 },
    startFrame: 95,
    durationFrames: 10,
  });
  expect(() => projectMigratedV2ToV1(dipped)).not.toThrow();

  const cut = setLegacySceneTransition(
    dipped,
    wrapper.baseItemId,
    "cut",
    5,
    (kind) => `${kind}-unused`,
  );
  expect(cut.items.find((item) => item.id === nextBaseId)?.startFrame).toBe(previousStart);
  expect(cut.legacyV1!.sceneWrappers[0]!.transitionOutItemId).toBeUndefined();
  expect(() => projectMigratedV2ToV1(cut)).not.toThrow();
});

it("reflows legacy slide overlap when deleting a transition or cascading a scene delete", () => {
  const plan = legacyRipplePlan();
  const first = plan.legacyV1!.sceneWrappers[0]!;
  const middle = plan.legacyV1!.sceneWrappers[1]!;
  const last = plan.legacyV1!.sceneWrappers[2]!;
  const firstTransition = itemById(plan, first.transitionOutItemId!);
  if (firstTransition.type !== "transition") throw new Error("transition is missing");
  firstTransition.settings = { type: "slide-left" };
  const withSlide = parseV2(plan);

  const transitionDeleted = deleteTimelineItem(withSlide, first.transitionOutItemId!);
  expect(itemById(transitionDeleted, middle.baseItemId).startFrame).toBe(100);

  const sceneDeleted = deleteTimelineItem(withSlide, middle.baseItemId, {
    cascadeLegacyWrapper: true,
  });
  expect(itemById(sceneDeleted, last.baseItemId).startFrame).toBe(80);
});

it("bounds a legacy scene resize against an incoming slide transition", () => {
  const plan = legacyRipplePlan();
  const first = plan.legacyV1!.sceneWrappers[0]!;
  const second = plan.legacyV1!.sceneWrappers[1]!;
  const transition = itemById(plan, first.transitionOutItemId!);
  if (transition.type !== "transition") throw new Error("transition is missing");
  transition.settings = { type: "slide-right" };

  expect(() => resizeTimelineItem(parseV2(plan), second.baseItemId, 20)).toThrow(/切り替え効果/);
});

it("rejects splitting during an incoming legacy slide transition", () => {
  const plan = legacyRipplePlan();
  const outgoing = plan.legacyV1!.sceneWrappers[0]!;
  const slide = setTransitionType(plan, outgoing.transitionOutItemId!, "slide-left");
  const incoming = slide.legacyV1!.sceneWrappers[1]!;
  const incomingBase = itemById(slide, incoming.baseItemId);
  const before = structuredClone(slide);

  expect(() =>
    splitTimelineItem(slide, incoming.baseItemId, incomingBase.startFrame + 10, idFactory),
  ).toThrow(/スライド切り替え中/);
  expect(slide).toEqual(before);
});

it("uses timeline chronology for final-scene transition eligibility with reversed wrapper storage", () => {
  const plan = legacyRipplePlan();
  plan.legacyV1!.sceneWrappers.reverse();
  const finalSemantic = [...plan.legacyV1!.sceneWrappers]
    .sort(
      (left, right) =>
        itemById(plan, left.baseItemId).startFrame - itemById(plan, right.baseItemId).startFrame,
    )
    .at(-1)!;

  expect(() =>
    setLegacySceneTransition(
      plan,
      finalSemantic.baseItemId,
      "crossfade",
      5,
      (kind) => `${kind}-new-transition`,
    ),
  ).toThrow(/最後のシーン/);
});

it("cascade-deletes the chronological final scene transition when wrapper storage is reversed", () => {
  const plan = legacyRipplePlan();
  plan.legacyV1!.sceneWrappers.reverse();
  const [chronologicalFirst, chronologicalMiddle, chronologicalLast] = [
    ...plan.legacyV1!.sceneWrappers,
  ].sort(
    (left, right) =>
      itemById(plan, left.baseItemId).startFrame - itemById(plan, right.baseItemId).startFrame,
  );
  if (!chronologicalFirst || !chronologicalMiddle || !chronologicalLast)
    throw new Error("legacy wrappers are missing");
  const predecessorTransitionId = chronologicalMiddle.transitionOutItemId!;

  const deleted = deleteTimelineItem(plan, chronologicalLast.baseItemId, {
    cascadeLegacyWrapper: true,
  });

  expect(deleted.legacyV1!.sceneWrappers).toHaveLength(2);
  expect(deleted.items.some((item) => item.id === predecessorTransitionId)).toBe(false);
  expect(
    deleted.legacyV1!.sceneWrappers.find(
      (wrapper) => wrapper.baseItemId === chronologicalMiddle.baseItemId,
    )?.transitionOutItemId,
  ).toBeUndefined();
  expect(() => projectMigratedV2ToV1(deleted)).not.toThrow();
});

it("rejects track insertion when shifting an order would exceed safe integers", () => {
  const current = plan();
  current.tracks.find((track) => track.id === "video")!.order = Number.MAX_SAFE_INTEGER;
  const safeOrderPlan = parseV2(current);

  expect(() =>
    addTimelineItem(safeOrderPlan, {
      asset: "assets/overlay.png",
      type: "image",
      startFrame: 30,
      trackId: "video",
      idFactory,
    }),
  ).toThrow(/安全な整数/);
});

it("inserts the first transition track inside the legacy stack when an independent video track exists", () => {
  let allCut = legacyRipplePlan();
  for (const wrapper of [...allCut.legacyV1!.sceneWrappers].reverse()) {
    const transitionId = allCut.legacyV1!.sceneWrappers.find(
      (candidate) => candidate.baseItemId === wrapper.baseItemId,
    )?.transitionOutItemId;
    if (transitionId) allCut = setTransitionType(allCut, transitionId, "cut");
  }
  allCut.tracks = allCut.tracks.filter((track) => track.id !== "transitions");
  allCut = parseV2(allCut);
  const withIndependentVideo = addTimelineItem(allCut, {
    asset: "assets/independent.png",
    type: "image",
    startFrame: 300,
    durationFrames: 30,
    idFactory,
  });
  const independent = withIndependentVideo.items.find(
    (item) => item.type === "image" && item.asset === "assets/independent.png",
  )!;
  const first = withIndependentVideo.legacyV1!.sceneWrappers[0]!;

  const edited = setLegacySceneTransition(
    withIndependentVideo,
    first.baseItemId,
    "dip",
    5,
    idFactory,
  );
  const partition = partitionV2RenderPlan(edited);
  const range = partition.legacyStackTrackRange!;
  expect(edited.tracks.find((track) => track.id === independent.trackId)!.order).toBeGreaterThan(
    range.maxOrder,
  );
  expect(edited.tracks.find((track) => track.id === "transitions")?.order).toBeLessThan(
    edited.tracks.find((track) => track.id === independent.trackId)!.order,
  );
  expect(() => projectMigratedV2ToV1(partition.legacyPlan)).not.toThrow();
});

it("rejects an unsafe insertion order when creating a legacy transition track", () => {
  let plan = legacyRipplePlan();
  for (const wrapper of plan.legacyV1!.sceneWrappers) {
    if (wrapper.transitionOutItemId)
      plan = setTransitionType(plan, wrapper.transitionOutItemId, "cut");
  }
  plan.tracks = plan.tracks.filter((track) => track.id !== "transitions");
  const mainTrack = plan.tracks.find((track) => track.id === "video-main")!;
  mainTrack.order = Number.MAX_SAFE_INTEGER;
  plan = parseV2(plan);
  const first = plan.legacyV1!.sceneWrappers[0]!;

  expect(() => setLegacySceneTransition(plan, first.baseItemId, "dip", 5, idFactory)).toThrow(
    /安全な整数/,
  );
});

it("bounds crossfade and slide overlap against the incoming scene", () => {
  const plan = legacyRipplePlan();
  const incomingWrapper = plan.legacyV1!.sceneWrappers[1]!;
  const incoming = itemById(plan, incomingWrapper.baseItemId);
  incoming.durationFrames = 10;
  const linkedAudio = itemById(plan, incomingWrapper.sourceAudioItemId!);
  linkedAudio.durationFrames = 10;
  const outgoingTransition = itemById(plan, incomingWrapper.transitionOutItemId!);
  outgoingTransition.startFrame = incoming.startFrame + incoming.durationFrames - 5;
  const shortIncoming = parseV2(plan);
  const transitionId = shortIncoming.legacyV1!.sceneWrappers[0]!.transitionOutItemId!;

  expect(() => setTransitionDuration(shortIncoming, transitionId, 10)).toThrow(
    /前後のシーン尺より短く/,
  );
  expect(() => setTransitionType(shortIncoming, transitionId, "slide-left")).toThrow(
    /前後のシーン尺より短く/,
  );

  const cut = setTransitionType(shortIncoming, transitionId, "cut");
  expect(() =>
    setLegacySceneTransition(cut, incomingWrapper.baseItemId, "crossfade", 10, idFactory),
  ).toThrow(/シーン尺より短く/);
});

it("rejects a transition ripple that would move a grouped later item before frame zero", () => {
  const plan = legacyRipplePlan();
  const laterTransitionId = plan.legacyV1!.sceneWrappers[1]!.transitionOutItemId!;
  const independent = addTimelineItem(plan, {
    asset: "assets/independent.png",
    type: "image",
    startFrame: 10,
    durationFrames: 5,
    idFactory,
  });
  const item = independent.items.find(
    (candidate) => candidate.type === "image" && candidate.asset === "assets/independent.png",
  )!;
  itemById(independent, laterTransitionId).groupId = "ripple-group";
  item.groupId = "ripple-group";
  const grouped = parseV2(independent);
  const transitionId = grouped.legacyV1!.sceneWrappers[0]!.transitionOutItemId!;
  expect(() => setTransitionDuration(grouped, transitionId, 50)).toThrow(/frame|フレーム/);
});

it("rejects editing a scene transition when its base video track is locked", () => {
  const plan = legacyRipplePlan();
  const wrapper = plan.legacyV1!.sceneWrappers[0]!;
  const base = itemById(plan, wrapper.baseItemId);
  plan.tracks.find((track) => track.id === base.trackId)!.locked = true;

  expect(() =>
    setLegacySceneTransition(parseV2(plan), wrapper.baseItemId, "dip", 5, idFactory),
  ).toThrow(/ロック中/);
  expect(() => setTransitionDuration(parseV2(plan), wrapper.transitionOutItemId!, 30)).toThrow(
    /ロック中/,
  );
});

it("rejects transition ripple when a later group also contains an earlier wrapper item", () => {
  const plan = legacyRipplePlan();
  const firstWrapper = plan.legacyV1!.sceneWrappers[0]!;
  const secondWrapper = plan.legacyV1!.sceneWrappers[1]!;
  const firstTransition = plan.items.find((item) => item.id === firstWrapper.transitionOutItemId)!;
  const secondTransition = plan.items.find(
    (item) => item.id === secondWrapper.transitionOutItemId,
  )!;
  firstTransition.groupId = "cross-wrapper-group";
  secondTransition.groupId = "cross-wrapper-group";
  const grouped = parseV2(plan);
  expect(() => setTransitionDuration(grouped, firstWrapper.transitionOutItemId!, 30)).toThrow(
    /cross-wrapper-group.*前のlegacy scene wrapper/,
  );
});

function planWithIndependentCaption(trackId: string): EditPlanV2 {
  const current = legacyRipplePlan();
  current.tracks.push({
    id: "captions-middle",
    type: "caption",
    order: 2,
    visible: true,
    locked: false,
  });
  const source = current.items.find((item) => item.type === "caption");
  if (!source || source.type !== "caption") throw new Error("legacy caption is missing");
  current.items.push({
    ...structuredClone(source),
    id: "independent-caption",
    trackId,
  });
  return parseV2(current);
}

function boundaryClippedCaptionPlan(): EditPlanV2 {
  const current = migrateV1({
    schemaVersion: 1,
    id: "clipped-caption-edit",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "image",
        asset: "assets/first.png",
        durationFrames: 120,
        sourceStartFrame: 0,
        transitionOut: { type: "crossfade", durationFrames: 30 },
        framing,
        captions: [{ text: "clipped", startFrame: 80, durationFrames: 40 }],
      },
      {
        id: "scene-two",
        type: "image",
        asset: "assets/second.png",
        durationFrames: 10,
        sourceStartFrame: 0,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const order = Math.max(...current.tracks.map((track) => track.order)) + 1;
  current.tracks.push({ id: "native-video", type: "video", order, visible: true, locked: false });
  current.items.push({
    id: "native-video-item",
    trackId: "native-video",
    type: "video",
    asset: "assets/clip.mp4",
    sourceStartFrame: 0,
    startFrame: 50,
    durationFrames: 30,
    settings: { framing },
  });
  return parseV2(current);
}

function itemById(current: EditPlanV2, id: string) {
  const item = current.items.find((candidate) => candidate.id === id);
  if (!item) throw new Error(`missing item ${id}`);
  return item;
}

it("splits linked video/audio items at the playhead and preserves source ranges and settings", () => {
  const current = plan();
  const video = itemById(current, "video-one");
  if (video.type !== "video") throw new Error("test video is missing");
  video.startFrame = 30;
  video.durationFrames = 60;
  video.sourceStartFrame = 10;
  video.settings.sourceAudio = { hasAudio: true, gain: 0.6 };
  video.settings.zoom = { from: 1, to: 2, durationFrames: 20 };
  current.items.push({
    id: "video-audio",
    trackId: "audio",
    type: "audio",
    asset: video.asset,
    sourceVideoItemId: video.id,
    sourceStartFrame: 10,
    startFrame: 30,
    durationFrames: 60,
    settings: { gain: 0.7, fadeInFrames: 4 },
  });
  const linked = linkTimelineItems(current, [video.id, "video-audio"], idFactory);
  const split = splitTimelineItem(linked, video.id, 55, idFactory);
  const leftVideo = itemById(split, video.id);
  const leftAudio = itemById(split, "video-audio");
  const rightVideo = split.items.find((item) => item.type === "video" && item.startFrame === 55);
  const rightAudio = split.items.find((item) => item.type === "audio" && item.startFrame === 55);

  expect(leftVideo).toMatchObject({ startFrame: 30, durationFrames: 25, sourceStartFrame: 10 });
  expect(leftAudio).toMatchObject({ startFrame: 30, durationFrames: 25, sourceStartFrame: 10 });
  expect(rightVideo).toMatchObject({ startFrame: 55, durationFrames: 35, sourceStartFrame: 35 });
  expect(rightAudio).toMatchObject({
    startFrame: 55,
    durationFrames: 35,
    sourceStartFrame: 35,
    sourceVideoItemId: rightVideo?.id,
    settings: { gain: 0.7 },
  });
  if (leftVideo.type !== "video" || rightVideo?.type !== "video")
    throw new Error("split video is missing");
  expect(rightVideo.settings.zoom).toEqual({ from: 2, to: 2, durationFrames: 1 });
  expect({ ...rightVideo.settings, zoom: leftVideo.settings.zoom }).toEqual(leftVideo.settings);
  expect(rightVideo?.trackId).toBe(leftVideo.trackId);
  expect(rightAudio?.trackId).toBe(leftAudio.trackId);
  expect(rightVideo?.groupId).toBe(rightAudio?.groupId);
  expect(rightVideo?.groupId).not.toBe(leftVideo.groupId);
  expect(() => parseV2(JSON.parse(JSON.stringify(split)))).not.toThrow();
  expect(partitionV2RenderPlan(split).nativeVisuals.map((item) => item.itemId)).toContain(
    rightVideo?.id,
  );
});

it("splits clip-local gain and zoom automation at the playhead and keeps fade ranges valid", () => {
  const current = plan();
  const video = itemById(current, "video-one");
  if (video.type !== "video") throw new Error("test video is missing");
  video.durationFrames = 60;
  video.settings.sourceAudio = { hasAudio: true, gain: 1 };
  video.settings.zoomAnimation = {
    keyframes: [
      { frame: 0, magnification: 1, pivot: { x: 0.5, y: 0.5 }, interpolation: "linear" },
      { frame: 40, magnification: 2, pivot: { x: 0.75, y: 0.5 }, interpolation: "linear" },
      { frame: 60, magnification: 1, pivot: { x: 0.5, y: 0.5 }, interpolation: "hold" },
    ],
  };
  current.items.push({
    id: "audio-automation",
    trackId: "audio",
    type: "audio",
    asset: video.asset,
    sourceVideoItemId: video.id,
    sourceStartFrame: video.sourceStartFrame,
    startFrame: 0,
    durationFrames: 60,
    settings: {
      gain: 1,
      fadeInFrames: 20,
      fadeOutFrames: 20,
      gainPoints: [
        { frame: 0, value: 1, interpolation: "curve", curve: 1 },
        { frame: 60, value: 0.5, interpolation: "hold" },
      ],
    },
  });
  const linked = linkTimelineItems(current, [video.id, "audio-automation"], idFactory);
  const split = splitTimelineItem(linked, video.id, 30, idFactory);
  const leftVideo = itemById(split, video.id);
  const rightVideo = split.items.find((item) => item.type === "video" && item.startFrame === 30);
  const leftAudio = itemById(split, "audio-automation");
  const rightAudio = split.items.find((item) => item.type === "audio" && item.startFrame === 30);

  expect(leftVideo).toMatchObject({
    durationFrames: 30,
    settings: { zoomAnimation: { keyframes: [{ frame: 0 }, { frame: 30 }] } },
  });
  expect(rightVideo).toMatchObject({
    durationFrames: 30,
    settings: { zoomAnimation: { keyframes: [{ frame: 0 }, { frame: 10 }, { frame: 30 }] } },
  });
  expect(leftAudio).toMatchObject({ durationFrames: 30, settings: { fadeInFrames: 20 } });
  expect(rightAudio).toMatchObject({ durationFrames: 30, settings: { fadeOutFrames: 20 } });
  if (leftAudio.type !== "audio" || rightAudio?.type !== "audio")
    throw new Error("split audio automation is missing");
  expect(leftAudio.settings.gainPoints).toHaveLength(31);
  expect(leftAudio.settings.gainPoints?.[0]).toMatchObject({ frame: 0, value: 1 });
  expect(leftAudio.settings.gainPoints?.at(-1)).toMatchObject({ frame: 30, value: 0.96875 });
  expect(rightAudio.settings.gainPoints).toHaveLength(31);
  expect(rightAudio.settings.gainPoints?.[0]).toMatchObject({ frame: 0, value: 0.96875 });
  expect(rightAudio.settings.gainPoints?.at(-1)).toMatchObject({ frame: 30, value: 0.5 });
  expect(() => parseV2(split)).not.toThrow();
});

it("rejects a split inside either audio fade without changing the source plan", () => {
  const current = plan();
  current.items.push({
    id: "audio-fades",
    trackId: "audio",
    type: "audio",
    asset: "audio.wav",
    sourceStartFrame: 0,
    startFrame: 0,
    durationFrames: 60,
    settings: { gain: 1, fadeInFrames: 20, fadeOutFrames: 20 },
  });
  const before = structuredClone(current);

  expect(() => splitTimelineItem(current, "audio-fades", 10, idFactory)).toThrow(/フェード中/);
  expect(() => splitTimelineItem(current, "audio-fades", 50, idFactory)).toThrow(/フェード中/);
  expect(current).toEqual(before);
});

it("rejects split positions at clip endpoints and on locked tracks", () => {
  const current = plan();
  const before = structuredClone(current);
  for (const frame of [0, 60]) {
    expect(() => splitTimelineItem(current, "video-one", frame, idFactory)).toThrow(/開始と終了/);
  }
  expect(current).toEqual(before);

  const locked = structuredClone(current);
  locked.tracks.find((track) => track.id === "video")!.locked = true;
  expect(() => splitTimelineItem(locked, "video-one", 30, idFactory)).toThrow(/ロック中/);
});

it("rejects native transition splits while keeping outside splits renderable", () => {
  const current = plan();
  const first = itemById(current, "video-one");
  if (first.type !== "video") throw new Error("test video is missing");
  first.durationFrames = 90;
  current.tracks.push({
    id: "transitions",
    type: "transition",
    order: 3,
    visible: true,
    locked: false,
  });
  current.items.push(
    {
      id: "video-two",
      trackId: "video",
      type: "video",
      asset: "assets/clip-two.mp4",
      startFrame: 70,
      durationFrames: 90,
      sourceStartFrame: 0,
      settings: { framing },
    },
    {
      id: "native-crossfade",
      trackId: "transitions",
      type: "transition",
      startFrame: 70,
      durationFrames: 20,
      settings: { type: "crossfade", targetTrackId: "video" },
    },
  );
  const before = structuredClone(current);

  expect(() => splitTimelineItem(current, first.id, 80, idFactory)).toThrow(/ネイティブ遷移中/);
  expect(current).toEqual(before);
  expect(() => partitionV2RenderPlan(current)).not.toThrow();

  const outsideSplit = splitTimelineItem(current, first.id, 60, idFactory);
  expect(() => partitionV2RenderPlan(outsideSplit)).not.toThrow();
});

it("splits an independent audio item and advances only its source range", () => {
  const current = plan();
  current.items.push({
    id: "audio-independent",
    trackId: "audio",
    type: "audio",
    asset: "assets/music.wav",
    sourceStartFrame: 8,
    startFrame: 20,
    durationFrames: 40,
    settings: { gain: 0.4, fadeOutFrames: 6 },
  });
  const split = splitTimelineItem(current, "audio-independent", 35, idFactory);
  const right = split.items.find((item) => item.type === "audio" && item.startFrame === 35);
  expect(itemById(split, "audio-independent")).toMatchObject({
    durationFrames: 15,
    sourceStartFrame: 8,
  });
  expect(right).toMatchObject({
    startFrame: 35,
    durationFrames: 25,
    sourceStartFrame: 23,
    trackId: "audio",
    settings: { gain: 0.4, fadeOutFrames: 6 },
  });
});

it("splits a legacy scene wrapper and keeps crossing captions and layers renderable", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-split",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        sourceStartFrame: 5,
        hasAudio: true,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        layers: [
          {
            id: "layer-one",
            type: "image",
            asset: "assets/layer.png",
            startFrame: 20,
            durationFrames: 50,
            layout: {
              landscape: { x: 0, y: 0, width: 0.5, height: 1 },
              portrait: { x: 0, y: 0, width: 1, height: 0.5 },
            },
          },
        ],
        captions: [{ text: "caption", startFrame: 40, durationFrames: 20 }],
      },
    ],
  });
  const baseId = current.legacyV1!.sceneWrappers[0]!.baseItemId;
  const original = structuredClone(current);
  const split = splitTimelineItem(current, baseId, 45, idFactory);
  const wrappers = split.legacyV1!.sceneWrappers;

  expect(wrappers).toHaveLength(2);
  expect(itemById(split, baseId)).toMatchObject({ startFrame: 0, durationFrames: 45 });
  expect(wrappers[0]?.layerItemIds).toHaveLength(1);
  expect(wrappers[1]?.layerItemIds).toHaveLength(1);
  expect(wrappers[0]?.captionItemIds).toHaveLength(1);
  expect(wrappers[1]?.captionItemIds).toEqual([]);
  expect(wrappers[1]?.suppressEntranceAnimation).toBe(true);
  expect(current).toEqual(original);
  expect(() => projectMigratedV2ToV1(split)).not.toThrow();

  const locked = structuredClone(current);
  const layer = itemById(locked, locked.legacyV1!.sceneWrappers[0]!.layerItemIds[0]!);
  locked.tracks.find((track) => track.id === layer.trackId)!.locked = true;
  const lockedBefore = structuredClone(locked);
  expect(() => splitTimelineItem(locked, baseId, 45, idFactory)).toThrow(/ロック中/);
  expect(locked).toEqual(lockedBefore);
});

it("keeps a legacy video without source audio inside both scene wrappers after splitting", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-split-without-audio",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "silent-scene",
        type: "video",
        asset: "assets/silent.mp4",
        durationFrames: 60,
        hasAudio: false,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const baseId = current.legacyV1!.sceneWrappers[0]!.baseItemId;
  const split = splitTimelineItem(current, baseId, 30, idFactory);
  expect(split.legacyV1!.sceneWrappers).toHaveLength(2);
  expect(() => projectMigratedV2ToV1(split)).not.toThrow();
});

it("rejects splitting a legacy video after its wrapper source audio is unlinked", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-split-unlinked-audio",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        hasAudio: true,
        framing,
      },
    ],
  });
  const wrapper = current.legacyV1!.sceneWrappers[0]!;
  const sourceAudioId = wrapper.sourceAudioItemId;
  if (!sourceAudioId) throw new Error("legacy source audio is missing");
  const unlinked = unlinkTimelineItem(current, wrapper.baseItemId);
  const before = structuredClone(unlinked);

  expect(unlinked.legacyV1!.sceneWrappers[0]?.sourceAudioItemId).toBe(sourceAudioId);
  expect(itemById(unlinked, sourceAudioId)).toMatchObject({ startFrame: 0, durationFrames: 90 });
  expect(() => splitTimelineItem(unlinked, wrapper.baseItemId, 45, idFactory)).toThrow(
    /音声が独立している/,
  );
  expect(unlinked).toEqual(before);
  expect(() => partitionV2RenderPlan(unlinked)).not.toThrow();
  expect(() => projectMigratedV2ToV1(unlinked)).not.toThrow();
});

it("reindexes compacted legacy overlay layers in both split wrappers", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-split-reindex",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        framing,
        layers: [
          {
            id: "short-layer",
            type: "image",
            asset: "assets/short.png",
            startFrame: 0,
            durationFrames: 20,
            layout: {
              landscape: { x: 0, y: 0, width: 1, height: 1 },
              portrait: { x: 0, y: 0, width: 1, height: 1 },
            },
          },
          {
            id: "long-layer",
            type: "image",
            asset: "assets/long.png",
            startFrame: 0,
            durationFrames: 90,
            layout: {
              landscape: { x: 0, y: 0, width: 1, height: 1 },
              portrait: { x: 0, y: 0, width: 1, height: 1 },
            },
          },
        ],
      },
    ],
  });
  const wrapper = current.legacyV1!.sceneWrappers[0]!;
  const split = splitTimelineItem(current, wrapper.baseItemId, 45, idFactory);
  const [left, right] = split.legacyV1!.sceneWrappers;

  expect(left?.layerItemIds).toHaveLength(2);
  expect(right?.layerItemIds).toHaveLength(1);
  expect(itemById(split, left!.layerItemIds[0]!).trackId).toBe("video-overlay-1");
  expect(itemById(split, left!.layerItemIds[1]!).trackId).toBe("video-overlay-2");
  expect(itemById(split, right!.layerItemIds[0]!).trackId).toBe("video-overlay-1");
  expect(projectMigratedV2ToV1(split).scenes.map((scene) => scene.layers?.length ?? 0)).toEqual([
    2, 1,
  ]);
});

it("rejects overlay compaction that changes an effect track's scope", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-split-effect-scope",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        framing,
        layers: [
          {
            id: "short-layer",
            type: "image",
            asset: "assets/short.png",
            startFrame: 0,
            durationFrames: 20,
            layout: {
              landscape: { x: 0, y: 0, width: 1, height: 1 },
              portrait: { x: 0, y: 0, width: 1, height: 1 },
            },
          },
          {
            id: "long-layer",
            type: "image",
            asset: "assets/long.png",
            startFrame: 0,
            durationFrames: 90,
            layout: {
              landscape: { x: 0, y: 0, width: 1, height: 1 },
              portrait: { x: 0, y: 0, width: 1, height: 1 },
            },
          },
        ],
      },
    ],
  });
  const insertionOrder = current.tracks.find((track) => track.id === "video-overlay-2")!.order;
  for (const track of current.tracks) {
    if (track.order >= insertionOrder) track.order += 1;
  }
  current.tracks.push({
    id: "effect-between-overlays",
    type: "effect",
    order: insertionOrder,
    visible: true,
    locked: false,
  });
  current.items.push({
    id: "blur-between-overlays",
    trackId: "effect-between-overlays",
    type: "effect",
    startFrame: 0,
    durationFrames: 90,
    settings: { effectType: "blur", parameters: {} },
  });
  const wrapper = current.legacyV1!.sceneWrappers[0]!;
  const before = structuredClone(current);

  expect(() => splitTimelineItem(current, wrapper.baseItemId, 45, idFactory)).toThrow(
    /effect範囲を維持できない/,
  );
  expect(current).toEqual(before);
  expect(() => partitionV2RenderPlan(current)).not.toThrow();
});

it("rejects overlay layer compaction that changes shared track visibility", () => {
  const layout = {
    landscape: { x: 0, y: 0, width: 1, height: 1 },
    portrait: { x: 0, y: 0, width: 1, height: 1 },
  };
  const createPlan = (id: string, firstStart: number, firstDuration: number) => {
    const current = migrateV1({
      schemaVersion: 1,
      id,
      fps: 30,
      style: "default",
      scenes: [
        {
          id: "scene-one",
          type: "video",
          asset: "assets/scene.mp4",
          durationFrames: 90,
          framing,
          layers: [
            {
              id: "first-layer",
              type: "image",
              asset: "assets/first.png",
              startFrame: firstStart,
              durationFrames: firstDuration,
              layout,
            },
            {
              id: "second-layer",
              type: "image",
              asset: "assets/second.png",
              startFrame: 0,
              durationFrames: 90,
              layout,
            },
          ],
        },
      ],
    });
    current.tracks.find((track) => track.id === "video-overlay-1")!.visible = false;
    current.tracks.find((track) => track.id === "video-overlay-2")!.visible = true;
    return current;
  };

  for (const current of [
    createPlan("overlay-right-visibility", 0, 20),
    createPlan("overlay-left-visibility", 50, 10),
  ]) {
    const wrapper = current.legacyV1!.sceneWrappers[0]!;
    const before = structuredClone(current);
    expect(() => splitTimelineItem(current, wrapper.baseItemId, 45, idFactory)).toThrow(
      /表示状態を維持できない/,
    );
    expect(current).toEqual(before);
  }

  const sameVisibility = createPlan("overlay-same-visibility", 0, 20);
  sameVisibility.tracks.find((track) => track.id === "video-overlay-2")!.visible = false;
  const wrapper = sameVisibility.legacyV1!.sceneWrappers[0]!;
  const split = splitTimelineItem(sameVisibility, wrapper.baseItemId, 45, idFactory);
  const rightWrapper = split.legacyV1!.sceneWrappers[1]!;
  expect(itemById(split, rightWrapper.layerItemIds[0]!).trackId).toBe("video-overlay-1");
  expect(() => partitionV2RenderPlan(split)).not.toThrow();
});

it("rejects splitting a legacy zoom in progress and keeps its final zoom afterward", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-split-zoom",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 120,
        zoom: { from: 1, to: 2, durationFrames: 90 },
        framing,
      },
    ],
  });
  const wrapper = current.legacyV1!.sceneWrappers[0]!;
  const before = structuredClone(current);

  expect(() => splitTimelineItem(current, wrapper.baseItemId, 45, idFactory)).toThrow(/ズーム中/);
  expect(current).toEqual(before);

  const split = splitTimelineItem(current, wrapper.baseItemId, 90, idFactory);
  const right = split.items.find((item) => item.type === "video" && item.startFrame === 90);
  expect(right).toMatchObject({
    durationFrames: 30,
    settings: { zoom: { from: 2, to: 2, durationFrames: 1 } },
  });
  expect(() => projectMigratedV2ToV1(split)).not.toThrow();
});

it("rejects splitting during a legacy incoming crossfade without changing the plan", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-split-incoming-transition",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 90,
        transitionOut: { type: "crossfade", durationFrames: 20 },
        framing,
      },
      {
        id: "scene-two",
        type: "video",
        asset: "assets/second.mp4",
        durationFrames: 90,
        framing,
      },
    ],
  });
  const wrapper = current.legacyV1!.sceneWrappers[1]!;
  const before = structuredClone(current);

  expect(() => splitTimelineItem(current, wrapper.baseItemId, 80, idFactory)).toThrow(
    /クロスフェード中/,
  );
  expect(current).toEqual(before);
  expect(() => splitTimelineItem(current, wrapper.baseItemId, 90, idFactory)).not.toThrow();
});

it("rejects splitting during a legacy cut entrance fade", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-split-cut-entrance",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 90,
        framing,
      },
      {
        id: "scene-two",
        type: "video",
        asset: "assets/second.mp4",
        durationFrames: 90,
        framing,
      },
    ],
  });
  const wrapper = current.legacyV1!.sceneWrappers[1]!;
  const before = structuredClone(current);

  expect(() => splitTimelineItem(current, wrapper.baseItemId, 96, idFactory)).toThrow(
    /入口フェード中/,
  );
  expect(current).toEqual(before);
  expect(() => splitTimelineItem(current, wrapper.baseItemId, 102, idFactory)).not.toThrow();
});

it("keeps a crossing legacy caption as one V2 timeline item through a video split", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-split-caption-animation",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        framing,
        captions: [{ text: "caption", startFrame: 10, durationFrames: 80 }],
      },
    ],
  });
  const wrapper = current.legacyV1!.sceneWrappers[0]!;
  const captionId = wrapper.captionItemIds[0]!;
  const caption = itemById(current, captionId);
  if (caption.type !== "caption") throw new Error("caption is missing");

  const split = splitTimelineItem(current, wrapper.baseItemId, 45, idFactory);
  const [left, right] = split.legacyV1!.sceneWrappers;
  const retainedCaption = itemById(split, captionId);

  expect(left?.captionItemIds).toEqual([captionId]);
  expect(right?.captionItemIds).toEqual([]);
  expect(retainedCaption).toMatchObject({
    startFrame: 10,
    durationFrames: 35,
    settings: { animationDurationFrames: 80 },
  });
  expect(projectMigratedV2ToV1(split).scenes.flatMap((scene) => scene.captions ?? [])).toEqual([]);
  const rendered = createV2RenderPlan(
    split,
    {
      background: "#000",
      accent: "#fff",
      captionColor: "#fff",
      captionPlate: "#000",
      captionFont: "sans-serif",
      captionWeight: 700,
      captionOutline: "none",
      captionRadius: 0,
      titleFont: "sans-serif",
    },
    partitionV2RenderPlan(split),
  );
  expect(rendered.captions).toMatchObject([
    { id: captionId, startFrame: 10, durationFrames: 80, animationDurationFrames: 80 },
  ]);
});

it("rejects splitting a legacy video overlay before changing the plan", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-overlay-split",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        layers: [
          {
            id: "video-layer",
            type: "video",
            asset: "assets/layer.mp4",
            startFrame: 20,
            durationFrames: 50,
            sourceStartFrame: 3,
            layout: {
              landscape: { x: 0, y: 0, width: 0.5, height: 1 },
              portrait: { x: 0, y: 0, width: 1, height: 0.5 },
            },
          },
        ],
      },
    ],
  });
  const wrapper = current.legacyV1!.sceneWrappers[0]!;
  const layerId = wrapper.layerItemIds[0]!;
  const before = structuredClone(current);
  expect(() => splitTimelineItem(current, layerId, 45, idFactory)).toThrow(
    /映像レイヤーは個別分割できません/,
  );
  expect(current).toEqual(before);
});

it("rejects a legacy scene split that leaves too little room for its outgoing transition", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-transition-split",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        transitionOut: { type: "crossfade", durationFrames: 20 },
        framing,
      },
      {
        id: "scene-two",
        type: "video",
        asset: "assets/next.mp4",
        durationFrames: 60,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const baseId = current.legacyV1!.sceneWrappers[0]!.baseItemId;
  const before = structuredClone(current);
  expect(() => splitTimelineItem(current, baseId, 80, idFactory)).toThrow(/切り替え効果/);
  expect(current).toEqual(before);
  expect(() => projectMigratedV2ToV1(current)).not.toThrow();
});

it("adds independent uses with frame based default durations and reuses asset paths", () => {
  const current = plan();
  const still = addTimelineItem(current, {
    asset: "assets/still.png",
    type: "image",
    startFrame: 120,
    idFactory,
  });
  const image = still.items.find((item) => item.type === "image");
  expect(image).toMatchObject({ asset: "assets/still.png", startFrame: 120, durationFrames: 150 });

  const video = addTimelineItem(still, {
    asset: "assets/clip.mp4",
    type: "video",
    startFrame: 200,
    sourceDurationFrames: 300,
    hasAudio: true,
    idFactory,
  });
  const videoItem = video.items.find(
    (item) => item.type === "video" && item.asset === "assets/clip.mp4" && item.id !== "video-one",
  );
  const audioItem = video.items.find(
    (item) => item.type === "audio" && item.asset === "assets/clip.mp4",
  );
  expect(videoItem).toMatchObject({ startFrame: 200, durationFrames: 300, sourceStartFrame: 0 });
  expect(audioItem).toMatchObject({ startFrame: 200, durationFrames: 300, sourceStartFrame: 0 });
  expect(videoItem?.groupId).toBe(audioItem?.groupId);
  expect(audioItem).toMatchObject({ sourceVideoItemId: videoItem?.id });
  expect(videoItem?.groupId).toBeTruthy();
  expect(video.tracks).toHaveLength(4);
  expect(video.items.find((item): item is VisualItemV2 => item.id === "video-one")?.asset).toBe(
    "assets/clip.mp4",
  );
  expect(current.items).toHaveLength(2);
});

it("defaults trimmed video and audio uses to the remaining source duration", () => {
  const current = parseV2({
    schemaVersion: 2,
    id: "trimmed-media-add",
    fps: 30,
    style: "default",
    tracks: [
      { id: "video", type: "video", order: 0, visible: true, locked: false },
      { id: "audio", type: "audio", order: 1, visible: true, locked: false, gain: 1, muted: false },
    ],
    items: [],
  });
  const before = structuredClone(current);

  const video = addTimelineItem(current, {
    asset: "assets/trimmed.mp4",
    type: "video",
    startFrame: 0,
    sourceDurationFrames: 100,
    sourceStartFrame: 20,
    idFactory,
  });
  const videoItem = video.items.find((item) => item.type === "video");
  expect(videoItem).toMatchObject({ sourceStartFrame: 20, durationFrames: 80 });
  expect(parseV2(video)).toEqual(video);
  expect(partitionV2RenderPlan(video).durationFrames).toBe(80);

  const audio = addTimelineItem(current, {
    asset: "assets/trimmed.wav",
    type: "audio",
    startFrame: 0,
    sourceDurationFrames: 100,
    sourceStartFrame: 20,
    idFactory,
  });
  expect(audio.items.find((item) => item.type === "audio")).toMatchObject({
    sourceStartFrame: 20,
    durationFrames: 80,
  });
  expect(parseV2(audio)).toEqual(audio);

  expect(() =>
    addTimelineItem(current, {
      asset: "assets/empty.mp4",
      type: "video",
      startFrame: 0,
      sourceDurationFrames: 100,
      sourceStartFrame: 100,
      idFactory,
    }),
  ).toThrow(/尺/);
  expect(() =>
    addTimelineItem(current, {
      asset: "assets/empty.wav",
      type: "audio",
      startFrame: 0,
      sourceDurationFrames: 100,
      sourceStartFrame: 100,
      idFactory,
    }),
  ).toThrow(/尺/);
  expect(current).toEqual(before);
});

it("adds a new visual track behind an occupied lane and rejects unsafe source ranges", () => {
  const current = plan();
  const next = addTimelineItem(current, {
    asset: "assets/overlay.png",
    type: "image",
    startFrame: 30,
    trackId: "video",
    idFactory,
  });
  const image = next.items.find((item) => item.type === "image");
  expect(image?.trackId).not.toBe("video");
  expect(next.tracks.find((track) => track.id === image?.trackId)?.order).toBe(0);
  expect(next.tracks.find((track) => track.id === "video")?.order).toBe(1);
  expect(() =>
    addTimelineItem(current, {
      asset: "assets/short.mp4",
      type: "video",
      startFrame: 0,
      sourceDurationFrames: 30,
      durationFrames: 31,
      idFactory,
    }),
  ).toThrow(/素材範囲/);
});

it("adds native visuals outside a legacy stack and rejects explicit legacy-stack tracks", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-add-native-visual",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });

  const appended = addTimelineItem(current, {
    asset: "assets/appended.png",
    type: "image",
    startFrame: 90,
    idFactory,
  });
  const appendedImage = appended.items.find(
    (item): item is VisualItemV2 => item.type === "image" && item.asset === "assets/appended.png",
  );
  if (!appendedImage) throw new Error("native appended image is missing");
  const appendedTrack = appended.tracks.find((track) => track.id === appendedImage.trackId);
  if (!appendedTrack) throw new Error("native appended track is missing");
  expect(appendedTrack.order).toBe(1);
  expect(() => partitionV2RenderPlan(appended)).not.toThrow();

  expect(() =>
    addTimelineItem(current, {
      asset: "assets/invalid.png",
      type: "image",
      startFrame: 90,
      trackId: "video-main",
      idFactory,
    }),
  ).toThrow(/legacy scene合成トラック範囲/);

  const explicitlyPlaced = addTimelineItem(appended, {
    asset: "assets/explicit.png",
    type: "image",
    startFrame: 300,
    trackId: appendedTrack.id,
    idFactory,
  });
  expect(() => partitionV2RenderPlan(explicitlyPlaced)).not.toThrow();
});

it("keeps owner-clipped caption lengths when timeline edits extend the work boundary", () => {
  const appended = addTimelineItem(boundaryClippedCaptionPlan(), {
    asset: "assets/appended.png",
    type: "image",
    startFrame: 100,
    durationFrames: 30,
    idFactory,
  });
  const appendedCaption = appended.items.find((item) => item.type === "caption");
  if (!appendedCaption || appendedCaption.type !== "caption") throw new Error("caption is missing");
  expect(appendedCaption).toMatchObject({
    durationFrames: 20,
    settings: { animationDurationFrames: 40 },
  });

  const moved = moveTimelineItem(boundaryClippedCaptionPlan(), "native-video-item", {
    startFrame: 100,
    trackId: "native-video",
  });
  const movedCaption = moved.items.find((item) => item.type === "caption");
  if (!movedCaption || movedCaption.type !== "caption") throw new Error("caption is missing");
  expect(movedCaption.durationFrames).toBe(20);

  const duplicated = duplicateTimelineItem(boundaryClippedCaptionPlan(), "native-video-item", {
    startFrame: 100,
    idFactory,
  });
  const duplicatedCaption = duplicated.items.find((item) => item.type === "caption");
  if (!duplicatedCaption || duplicatedCaption.type !== "caption")
    throw new Error("caption is missing");
  expect(duplicatedCaption.durationFrames).toBe(20);

  const locked = boundaryClippedCaptionPlan();
  const lockedCaption = locked.items.find((item) => item.type === "caption");
  if (!lockedCaption || lockedCaption.type !== "caption") throw new Error("caption is missing");
  locked.tracks.find((track) => track.id === lockedCaption.trackId)!.locked = true;
  const before = structuredClone(locked);
  const appendedWhileLocked = addTimelineItem(locked, {
    asset: "assets/appended.png",
    type: "image",
    startFrame: 100,
    durationFrames: 30,
    idFactory,
  });
  expect(appendedWhileLocked.items.find((item) => item.id === lockedCaption.id)).toMatchObject({
    durationFrames: 20,
    settings: { animationDurationFrames: 40 },
  });
  expect(locked).toEqual(before);
});

it("keeps an appended legacy scene caption clipped to its owner while preserving animation lifetime", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "append-after-owner-clipped-caption",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "image",
        asset: "assets/first.png",
        durationFrames: 100,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        captions: [{ text: "owner clip", startFrame: 80, durationFrames: 20 }],
      },
    ],
  });
  const caption = current.items.find((item) => item.type === "caption");
  if (!caption || caption.type !== "caption") throw new Error("caption is missing");
  caption.settings.animationDurationFrames = 40;
  expect(() => projectMigratedV2ToV1(current)).not.toThrow();

  const order = Math.max(...current.tracks.map((track) => track.order)) + 1;
  current.tracks.push({ id: "native-video", type: "video", order, visible: true, locked: false });
  const appended = addTimelineItem(parseV2(current), {
    asset: "assets/appended.mp4",
    type: "video",
    startFrame: 100,
    durationFrames: 30,
    trackId: "native-video",
    idFactory,
  });
  const appendedCaption = appended.items.find((item) => item.type === "caption");
  if (!appendedCaption || appendedCaption.type !== "caption") throw new Error("caption is missing");

  expect(appendedCaption).toMatchObject({
    startFrame: 80,
    durationFrames: 20,
    settings: { animationDurationFrames: 40 },
  });
  const legacyPlan = partitionV2RenderPlan(appended).legacyPlan;
  expect(legacyPlan).toBeDefined();
  expect(() => projectMigratedV2ToV1(legacyPlan)).not.toThrow();
  expect(projectMigratedV2ToV1(legacyPlan).scenes[0]?.captions).toBeUndefined();
});

it("restores a clipped caption's full animation when it is moved earlier", () => {
  const current = boundaryClippedCaptionPlan();
  const caption = current.items.find((item) => item.type === "caption");
  if (!caption || caption.type !== "caption") throw new Error("caption is missing");
  expect(caption.durationFrames).toBeLessThan(caption.settings.animationDurationFrames!);

  const moved = moveTimelineItem(current, caption.id, { startFrame: 20 });

  expect(itemById(moved, caption.id)).toMatchObject({
    startFrame: 20,
    durationFrames: caption.settings.animationDurationFrames,
  });
});

it("restores a clipped caption's full animation when duplicated earlier", () => {
  const current = boundaryClippedCaptionPlan();
  const caption = current.items.find((item) => item.type === "caption");
  if (!caption || caption.type !== "caption") throw new Error("caption is missing");

  const duplicated = duplicateTimelineItem(current, caption.id, {
    startFrame: 20,
    idFactory,
  });
  const copy = duplicated.items.find((item) => item.type === "caption" && item.id !== caption.id);

  expect(copy).toMatchObject({
    startFrame: 20,
    durationFrames: caption.settings.animationDurationFrames,
    settings: { animationDurationFrames: caption.settings.animationDurationFrames },
  });
});

it("duplicates a linked video/audio usage as a new linked pair at the requested frame", () => {
  const current = addTimelineItem(plan(), {
    asset: "assets/paired.mp4",
    type: "video",
    startFrame: 0,
    sourceDurationFrames: 60,
    hasAudio: true,
    idFactory,
  });
  const original = current.items.find(
    (item) => item.type === "video" && item.asset === "assets/paired.mp4",
  );
  if (!original) throw new Error("missing original video");
  const duplicate = duplicateTimelineItem(current, original.id, { startFrame: 120, idFactory });
  const videos = duplicate.items.filter(
    (item): item is VisualItemV2 & { type: "video" } =>
      item.type === "video" && item.asset === "assets/paired.mp4",
  );
  const audios = duplicate.items.filter(
    (item): item is AudioItemV2 => item.type === "audio" && item.asset === "assets/paired.mp4",
  );
  expect(videos).toHaveLength(2);
  expect(audios).toHaveLength(2);
  expect(videos[1]).toMatchObject({ startFrame: 120 });
  expect(audios[1]).toMatchObject({ startFrame: 120 });
  expect(videos[1]?.groupId).toBe(audios[1]?.groupId);
  expect(videos[1]?.groupId).not.toBe(original.groupId);
  expect(audios[1]?.type === "audio" ? audios[1].sourceVideoItemId : undefined).toBe(videos[1]?.id);
  expect(audios[1]?.asset).toBe("assets/paired.mp4");
});

it("duplicates a legacy visual onto a native-compatible lane even without overlap", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-visual-duplicate",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "still",
        type: "image",
        asset: "assets/still.png",
        durationFrames: 90,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const sourceId = current.legacyV1!.sceneWrappers[0]!.baseItemId;
  const duplicate = duplicateTimelineItem(current, sourceId, { startFrame: 90, idFactory });
  const duplicateItem = duplicate.items.find(
    (item) => item.id !== sourceId && item.type === "image",
  );
  if (!duplicateItem) throw new Error("duplicated legacy visual is missing");
  const legacyRange = duplicate
    .legacyV1!.trackOrderIds.map(
      (trackId) => duplicate.tracks.find((track) => track.id === trackId)?.order,
    )
    .filter((order): order is number => order !== undefined);
  const nativeTrack = duplicate.tracks.find((track) => track.id === duplicateItem.trackId);
  expect(nativeTrack).toBeTruthy();
  expect(
    nativeTrack!.order < Math.min(...legacyRange) || nativeTrack!.order > Math.max(...legacyRange),
  ).toBe(true);
  expect(() => partitionV2RenderPlan(duplicate)).not.toThrow();
});

it("snaps to the nearest target with deterministic tie priority and inclusive tolerance", () => {
  const current = plan();
  const result = snapTimelineFrame(current, 91, { playheadFrame: 92, toleranceFrames: 1 });
  expect(result).toEqual({ frame: 92, snapped: true, target: { kind: "playhead" } });
  expect(snapTimelineFrame(current, 89, { toleranceFrames: 1 })).toEqual({
    frame: 90,
    snapped: true,
    target: { kind: "caption-edge", itemId: "caption-one" },
  });
  expect(snapTimelineFrame(current, 88, { toleranceFrames: 1 })).toEqual({
    frame: 88,
    snapped: false,
  });
});

it("moves every group member by the same delta and excludes its own edges from snapping", () => {
  const current = addTimelineItem(plan(), {
    asset: "assets/paired.mp4",
    type: "video",
    startFrame: 0,
    sourceDurationFrames: 60,
    hasAudio: true,
    idFactory,
  });
  const video = current.items.find(
    (item) => item.type === "video" && item.asset === "assets/paired.mp4",
  );
  const audio = current.items.find(
    (item) => item.type === "audio" && item.asset === "assets/paired.mp4",
  );
  if (!video || !audio) throw new Error("missing linked pair");
  const moved = moveTimelineItem(current, video.id, {
    startFrame: 89,
    playheadFrame: 90,
    snapToleranceFrames: 1,
  });
  expect(itemById(moved, video.id).startFrame).toBe(90);
  expect(itemById(moved, audio.id).startFrame).toBe(90);
  expect(moved.items.find((item) => item.id === "video-one")?.startFrame).toBe(0);
});

it("uses the closest group edge when snapping movement and snaps resized clip ends", () => {
  const current = addTimelineItem(plan(), {
    asset: "assets/paired.mp4",
    type: "video",
    startFrame: 0,
    sourceDurationFrames: 60,
    hasAudio: true,
    idFactory,
  });
  const video = current.items.find(
    (item) => item.type === "video" && item.asset === "assets/paired.mp4",
  );
  if (!video) throw new Error("missing linked video");
  const moved = moveTimelineItem(current, video.id, {
    startFrame: 80,
    playheadFrame: 139,
    snapToleranceFrames: 10,
  });
  expect(itemById(moved, video.id).startFrame).toBe(79);
  const resized = resizeTimelineItem(current, video.id, 89, { snapToleranceFrames: 1 });
  expect(itemById(resized, video.id).durationFrames).toBe(90);
  const selfEdgeExcluded = resizeTimelineItem(plan(), "video-one", 61, { snapToleranceFrames: 1 });
  expect(itemById(selfEdgeExcluded, "video-one").durationFrames).toBe(61);
});

it("moves overlapping video to a new lane behind the destination and rejects locked tracks", () => {
  const current = plan();
  current.items.push({
    ...structuredClone(itemById(current, "video-one")),
    id: "video-two",
    startFrame: 40,
  });
  const valid = parseV2(current);
  const moved = moveTimelineItem(valid, "video-one", {
    startFrame: 10,
    trackId: "video",
    idFactory,
  });
  expect(itemById(moved, "video-one").trackId).not.toBe("video");
  expect(
    moved.tracks.find((track) => track.id === itemById(moved, "video-one").trackId)?.order,
  ).toBe(0);
  const locked = structuredClone(valid);
  locked.tracks.find((track) => track.id === "video")!.locked = true;
  expect(() => moveTimelineItem(locked, "video-one", { startFrame: 10 })).toThrow(/ロック中/);
});

it("keeps a linked video/audio pair on its original tracks when moving it through audio", () => {
  const empty = structuredClone(plan());
  empty.items = [];
  const withFirst = addTimelineItem(parseV2(empty), {
    asset: "assets/first.mp4",
    type: "video",
    startFrame: 0,
    durationFrames: 60,
    hasAudio: true,
    idFactory,
  });
  const withBoth = addTimelineItem(withFirst, {
    asset: "assets/second.mp4",
    type: "video",
    startFrame: 60,
    durationFrames: 60,
    hasAudio: true,
    idFactory,
  });
  const firstVideo = withBoth.items.find(
    (item) => item.type === "video" && item.asset === "assets/first.mp4",
  );
  const secondVideo = withBoth.items.find(
    (item) => item.type === "video" && item.asset === "assets/second.mp4",
  );
  const secondAudio = withBoth.items.find(
    (item) => item.type === "audio" && item.asset === "assets/second.mp4",
  );
  if (!firstVideo || !secondVideo || !secondAudio) {
    throw new Error("linked video/audio fixtures are missing");
  }
  expect(firstVideo.trackId).toBe(secondVideo.trackId);
  expect(itemById(withBoth, secondAudio.id).startFrame).toBe(60);

  const beforePartition = partitionV2RenderPlan(withBoth);
  const beforeFirstNode = beforePartition.nativeVisuals.find(
    (node) => node.itemId === firstVideo.id,
  );
  const beforeSecondNode = beforePartition.nativeVisuals.find(
    (node) => node.itemId === secondVideo.id,
  );
  expect(beforeFirstNode?.trackOrder).toBe(beforeSecondNode?.trackOrder);

  const moved = moveTimelineItem(withBoth, secondAudio.id, { startFrame: 90, idFactory });
  const movedFirst = itemById(moved, firstVideo.id);
  const movedSecond = itemById(moved, secondVideo.id);
  const movedAudio = itemById(moved, secondAudio.id);
  expect(movedFirst).toMatchObject({ startFrame: 0, trackId: firstVideo.trackId });
  expect(movedSecond.startFrame).toBe(90);
  expect(movedSecond.trackId).toBe(secondVideo.trackId);
  expect(movedAudio).toMatchObject({ startFrame: 90, trackId: secondAudio.trackId });

  const afterPartition = partitionV2RenderPlan(moved);
  const afterFirstNode = afterPartition.nativeVisuals.find((node) => node.itemId === firstVideo.id);
  const afterSecondNode = afterPartition.nativeVisuals.find(
    (node) => node.itemId === secondVideo.id,
  );
  expect(afterSecondNode?.trackId).toBe(movedSecond.trackId);
  expect(afterSecondNode?.trackOrder).toBe(afterFirstNode?.trackOrder);
});

it("rejects moving a linked group into an occupied video lane without changing tracks", () => {
  const current = plan();
  current.items.push({
    ...structuredClone(itemById(current, "video-one")),
    id: "video-two",
    startFrame: 100,
  });
  current.tracks.push({
    id: "effects",
    type: "effect",
    order: 3,
    visible: true,
    locked: false,
  });
  current.items.push({
    id: "effect-one",
    trackId: "effects",
    type: "effect",
    startFrame: 120,
    durationFrames: 20,
    settings: { effectType: "blur", parameters: {} },
  });
  const linked = linkTimelineItems(parseV2(current), ["video-one", "effect-one"], idFactory);
  const before = structuredClone(linked);

  expect(() => moveTimelineItem(linked, "video-one", { startFrame: 50 })).toThrow(/重なる位置/);
  expect(linked).toEqual(before);
});

it("treats a legacy base no-op move as unchanged and rejects independent movement", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-base-move",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 90,
        transitionOut: { type: "crossfade", durationFrames: 15 },
        framing,
      },
      {
        id: "second",
        type: "video",
        asset: "assets/second.mp4",
        durationFrames: 60,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const baseItemId = current.legacyV1!.sceneWrappers[0]!.baseItemId;
  const before = structuredClone(current);

  const noOp = moveTimelineItem(current, baseItemId, {
    startFrame: 0,
    trackId: "video-main",
  });
  expect(noOp).toEqual(before);
  expect(() => projectMigratedV2ToV1(noOp)).not.toThrow();

  expect(() => moveTimelineItem(current, baseItemId, { startFrame: 10, idFactory })).toThrow(
    /legacy sceneの主映像は独立して移動できません/,
  );
  expect(current).toEqual(before);

  const withNativeTrack = structuredClone(current);
  withNativeTrack.tracks.push({
    id: "native-video",
    type: "video",
    order: Math.max(...withNativeTrack.tracks.map((track) => track.order)) + 1,
    visible: true,
    locked: false,
  });
  const validWithNativeTrack = parseV2(withNativeTrack);
  const nativeTrackBefore = structuredClone(validWithNativeTrack);
  expect(() =>
    moveTimelineItem(validWithNativeTrack, baseItemId, {
      startFrame: 0,
      trackId: "native-video",
      idFactory,
    }),
  ).toThrow(/video-main/);
  expect(validWithNativeTrack).toEqual(nativeTrackBefore);

  expect(() =>
    moveTimelineItem(current, baseItemId, { startFrame: 0, trackId: "transitions" }),
  ).toThrow(/トラックへ配置できません/);

  const locked = structuredClone(current);
  locked.tracks.find((track) => track.id === "video-main")!.locked = true;
  const lockedBefore = structuredClone(locked);
  expect(() => moveTimelineItem(locked, baseItemId, { startFrame: 0 })).toThrow(/ロック中/);
  expect(locked).toEqual(lockedBefore);
});

it("moves a linked legacy scene source audio pair with its wrapper", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-source-audio-move",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        hasAudio: true,
      },
    ],
  });
  const sourceAudioId = current.legacyV1!.sceneWrappers[0]!.sourceAudioItemId;
  if (!sourceAudioId) throw new Error("legacy source audio is missing");
  const wrapper = current.legacyV1!.sceneWrappers[0]!;
  const before = structuredClone(current);

  expect(
    moveTimelineItem(current, sourceAudioId, {
      startFrame: 0,
      trackId: "audio-video",
    }),
  ).toEqual(before);
  expect(() => projectMigratedV2ToV1(current)).not.toThrow();
  const moved = moveTimelineItem(current, sourceAudioId, { startFrame: 10, idFactory });
  expect(itemById(moved, wrapper.baseItemId).startFrame).toBe(10);
  expect(itemById(moved, sourceAudioId).startFrame).toBe(10);
  expect(itemById(moved, wrapper.baseItemId).trackId).toBe("video-main");
  expect(itemById(moved, sourceAudioId).trackId).toBe("audio-video");
  expect(() => projectMigratedV2ToV1(partitionV2RenderPlan(moved).legacyPlan)).not.toThrow();
  expect(current).toEqual(before);
});

it("moves a linked group containing a legacy scene base and keeps wrapper items aligned", () => {
  const migrated = migrateV1({
    schemaVersion: 1,
    id: "legacy-base-third-group-member-move",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        hasAudio: true,
      },
    ],
  });
  const wrapper = migrated.legacyV1!.sceneWrappers[0]!;
  const base = itemById(migrated, wrapper.baseItemId);
  if (!base.groupId || !wrapper.sourceAudioItemId) {
    throw new Error("legacy linked video/audio group is incomplete");
  }
  const withThirdMember = structuredClone(migrated);
  withThirdMember.items.push({
    id: "third-grouped-audio",
    type: "audio",
    trackId: "audio-video",
    asset: "assets/third.wav",
    startFrame: 0,
    durationFrames: 90,
    sourceStartFrame: 0,
    settings: { gain: 1 },
  });
  const current = linkTimelineItems(
    parseV2(withThirdMember),
    [base.id, "third-grouped-audio"],
    idFactory,
  );
  const before = structuredClone(current);
  expect(() => projectMigratedV2ToV1(partitionV2RenderPlan(current).legacyPlan)).not.toThrow();

  const noOp = moveTimelineItem(current, "third-grouped-audio", { startFrame: 0 });
  expect(noOp).toEqual(before);
  const moved = moveTimelineItem(current, "third-grouped-audio", { startFrame: 10 });
  expect(itemById(moved, wrapper.baseItemId).startFrame).toBe(10);
  expect(itemById(moved, wrapper.sourceAudioItemId).startFrame).toBe(10);
  expect(itemById(moved, "third-grouped-audio").startFrame).toBe(10);
  expect(itemById(moved, wrapper.baseItemId).trackId).toBe("video-main");
  expect(itemById(moved, wrapper.sourceAudioItemId).trackId).toBe("audio-video");
  expect(itemById(moved, "third-grouped-audio").trackId).toBe("audio-video");
  expect(() => projectMigratedV2ToV1(partitionV2RenderPlan(moved).legacyPlan)).not.toThrow();
  expect(current).toEqual(before);
});

it("moves linked partners of wrapper-owned captions with the legacy scene", () => {
  const migrated = migrateV1({
    schemaVersion: 1,
    id: "legacy-caption-external-link-move",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        hasAudio: true,
        captions: [{ text: "linked caption", startFrame: 10, durationFrames: 30 }],
      },
    ],
  });
  const wrapper = migrated.legacyV1!.sceneWrappers[0]!;
  if (!wrapper.sourceAudioItemId) throw new Error("legacy source audio is missing");
  const captionId = wrapper.captionItemIds[0];
  if (!captionId) throw new Error("legacy caption is missing");
  const withExternalAudio = structuredClone(migrated);
  withExternalAudio.items.push({
    id: "standalone-audio",
    type: "audio",
    trackId: "audio-video",
    asset: "assets/standalone.wav",
    startFrame: 10,
    durationFrames: 30,
    sourceStartFrame: 0,
    settings: { gain: 1 },
  });
  const linked = linkTimelineItems(
    parseV2(withExternalAudio),
    [captionId, "standalone-audio"],
    idFactory,
  );

  const moved = moveTimelineItem(linked, wrapper.baseItemId, { startFrame: 180 });
  expect(itemById(moved, wrapper.baseItemId).startFrame).toBe(180);
  expect(itemById(moved, wrapper.sourceAudioItemId).startFrame).toBe(180);
  expect(itemById(moved, captionId).startFrame).toBe(190);
  expect(itemById(moved, "standalone-audio").startFrame).toBe(190);
  expect(new Set(moved.items.map((item) => item.id)).size).toBe(moved.items.length);
  const reloaded = parseV2(JSON.parse(JSON.stringify(moved)));
  expect(itemById(reloaded, captionId).groupId).toBe(
    itemById(reloaded, "standalone-audio").groupId,
  );
  expect(() => projectMigratedV2ToV1(partitionV2RenderPlan(reloaded).legacyPlan)).not.toThrow();
});

it("rejects linked video moves atomically when they overlap a same-track visual", () => {
  const current = plan();
  current.items.push({
    id: "video-group-member",
    trackId: "video",
    type: "video",
    asset: "assets/member.mp4",
    startFrame: 120,
    durationFrames: 30,
    sourceStartFrame: 0,
    settings: { framing },
  });
  current.items.push({
    id: "video-obstacle",
    trackId: "video",
    type: "video",
    asset: "assets/obstacle.mp4",
    startFrame: 90,
    durationFrames: 50,
    sourceStartFrame: 0,
    settings: { framing },
  });
  const linked = linkTimelineItems(current, ["video-one", "video-group-member"], idFactory);
  const before = structuredClone(linked);

  expect(() => moveTimelineItem(linked, "video-one", { startFrame: 60 })).toThrow(
    /同じ映像トラック上の他の映像と重なる位置/,
  );
  expect(linked).toEqual(before);
});

it("rejects moving native visuals into the legacy scene track range", () => {
  const migrated = migrateV1({
    schemaVersion: 1,
    id: "native-visual-move-into-legacy-stack",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const withNativeVisual = addTimelineItem(migrated, {
    asset: "assets/native.mp4",
    type: "video",
    startFrame: 90,
    durationFrames: 30,
    idFactory,
  });
  const nativeId = withNativeVisual.items.find(
    (item) => item.type === "video" && item.asset === "assets/native.mp4",
  )?.id;
  if (!nativeId) throw new Error("native visual is missing");
  const before = structuredClone(withNativeVisual);
  expect(() => partitionV2RenderPlan(withNativeVisual)).not.toThrow();

  expect(() =>
    moveTimelineItem(withNativeVisual, nativeId, {
      startFrame: 90,
      trackId: "video-main",
      idFactory,
    }),
  ).toThrow(/legacy scene合成トラック範囲/);
  expect(withNativeVisual).toEqual(before);
});

it("rejects moving a standalone caption into the legacy scene stack", () => {
  const current = planWithIndependentCaption("captions");
  const before = structuredClone(current);
  expect(() =>
    moveTimelineItem(current, "independent-caption", {
      startFrame: itemById(current, "independent-caption").startFrame,
      trackId: "captions-middle",
    }),
  ).toThrow(/独立字幕トラックはlegacy scene合成の途中/);
  expect(current).toEqual(before);
});

it("rejects duplicating a standalone caption on an unsupported legacy stack track", () => {
  const current = planWithIndependentCaption("captions-middle");
  const before = structuredClone(current);
  expect(() =>
    duplicateTimelineItem(current, "independent-caption", {
      startFrame: 100,
      idFactory,
    }),
  ).toThrow(/独立字幕トラックはlegacy scene合成の途中/);
  expect(current).toEqual(before);
});

it("rejects moving or duplicating a standalone caption at the legacy stack's maximum order", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-caption-max-boundary-operations",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "image",
        asset: "assets/scene.png",
        durationFrames: 90,
        sourceStartFrame: 0,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        captions: [{ text: "legacy", startFrame: 0, durationFrames: 30 }],
      },
    ],
  });
  const legacyCaptionId = current.legacyV1!.sceneWrappers[0]!.captionItemIds[0]!;
  const legacyCaption = itemById(current, legacyCaptionId);
  if (legacyCaption.type !== "caption") throw new Error("legacy caption is missing");
  const maxOrderTrack = current.tracks.find((track) => track.id === legacyCaption.trackId);
  if (!maxOrderTrack) throw new Error("legacy caption track is missing");
  const independentTrackId = "independent-captions";
  current.tracks.push({
    id: independentTrackId,
    type: "caption",
    order: Math.max(...current.tracks.map((track) => track.order)) + 1,
    visible: true,
    locked: false,
  });
  const independentCaption = {
    ...structuredClone(legacyCaption),
    id: "independent-caption",
    trackId: independentTrackId,
    startFrame: 30,
  };
  current.items.push(independentCaption);
  const parsed = parseV2(current);

  expect(() =>
    moveTimelineItem(parsed, independentCaption.id, {
      startFrame: independentCaption.startFrame,
      trackId: maxOrderTrack.id,
    }),
  ).toThrow(/独立字幕トラックはlegacy scene合成の途中/);

  const atBoundary = structuredClone(parsed);
  const boundaryCaption = itemById(atBoundary, independentCaption.id);
  if (boundaryCaption.type !== "caption") throw new Error("independent caption is missing");
  boundaryCaption.trackId = maxOrderTrack.id;
  expect(() =>
    duplicateTimelineItem(parseV2(atBoundary), boundaryCaption.id, { startFrame: 40, idFactory }),
  ).toThrow(/独立字幕トラックはlegacy scene合成の途中/);
});

it("keeps moved legacy layers and captions inside their owner scene", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-child-move-boundary",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        layers: [
          {
            id: "layer-one",
            type: "image",
            asset: "assets/layer.png",
            startFrame: 10,
            durationFrames: 20,
            framing,
            layout: {
              landscape: { x: 0, y: 0, width: 1, height: 1 },
              portrait: { x: 0, y: 0, width: 1, height: 1 },
            },
          },
        ],
        captions: [{ text: "scene caption", startFrame: 40, durationFrames: 20 }],
      },
    ],
  });
  const wrapper = current.legacyV1!.sceneWrappers[0]!;
  const layerId = wrapper.layerItemIds[0]!;
  const captionId = wrapper.captionItemIds[0]!;
  const before = structuredClone(current);

  expect(() =>
    moveTimelineItem(current, layerId, {
      startFrame: 0,
      trackId: "video-main",
      idFactory,
    }),
  ).toThrow(/対応するvideo-overlayトラック/);
  expect(current).toEqual(before);

  const movedLayer = moveTimelineItem(current, layerId, {
    startFrame: 20,
    trackId: "video-overlay-1",
  });
  const movedCaption = moveTimelineItem(current, captionId, { startFrame: 50 });
  expect(itemById(movedLayer, layerId)).toMatchObject({
    startFrame: 20,
    trackId: "video-overlay-1",
  });
  expect(itemById(movedCaption, captionId).startFrame).toBe(50);
  expect(() => projectMigratedV2ToV1(movedLayer)).not.toThrow();
  expect(() => projectMigratedV2ToV1(movedCaption)).not.toThrow();

  expect(() => moveTimelineItem(current, layerId, { startFrame: 80 })).toThrow(
    /legacy sceneの範囲外/,
  );
  expect(current).toEqual(before);
  expect(() => moveTimelineItem(current, captionId, { startFrame: 80 })).toThrow(
    /legacy sceneの範囲外/,
  );
  expect(current).toEqual(before);
});

it("rejects splitting captions from one legacy scene across tracks", () => {
  const migrated = migrateV1({
    schemaVersion: 1,
    id: "legacy-caption-track-move",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "image",
        asset: "assets/scene.png",
        durationFrames: 90,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        captions: [
          { text: "first", startFrame: 10, durationFrames: 15 },
          { text: "second", startFrame: 40, durationFrames: 15 },
        ],
      },
    ],
  });
  const withSecondCaptionTrack = structuredClone(migrated);
  withSecondCaptionTrack.tracks.push({
    id: "captions-secondary",
    type: "caption",
    order: Math.max(...withSecondCaptionTrack.tracks.map((track) => track.order)) + 1,
    visible: true,
    locked: false,
  });
  const current = parseV2(withSecondCaptionTrack);
  const [firstCaptionId] = current.legacyV1!.sceneWrappers[0]!.captionItemIds;
  if (!firstCaptionId) throw new Error("legacy caption is missing");
  const before = structuredClone(current);
  expect(() => projectMigratedV2ToV1(partitionV2RenderPlan(current).legacyPlan)).not.toThrow();

  expect(() =>
    moveTimelineItem(current, firstCaptionId, {
      startFrame: 10,
      trackId: "captions-secondary",
    }),
  ).toThrow(/legacy scene字幕はcaptionsトラック/);
  expect(current).toEqual(before);
});

it("keeps a single legacy caption on the projector-supported captions track", () => {
  const migrated = migrateV1({
    schemaVersion: 1,
    id: "legacy-single-caption-track-move",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "image",
        asset: "assets/scene.png",
        durationFrames: 90,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        captions: [{ text: "only caption", startFrame: 10, durationFrames: 30 }],
      },
    ],
  });
  const withSecondaryTrack = structuredClone(migrated);
  withSecondaryTrack.tracks.push({
    id: "caption-two",
    type: "caption",
    order: Math.max(...withSecondaryTrack.tracks.map((track) => track.order)) + 1,
    visible: true,
    locked: false,
  });
  const current = parseV2(withSecondaryTrack);
  const captionId = current.legacyV1!.sceneWrappers[0]!.captionItemIds[0];
  if (!captionId) throw new Error("legacy caption is missing");
  const before = structuredClone(current);
  expect(() => projectMigratedV2ToV1(partitionV2RenderPlan(current).legacyPlan)).not.toThrow();

  expect(() =>
    moveTimelineItem(current, captionId, {
      startFrame: 10,
      trackId: "caption-two",
    }),
  ).toThrow(/legacy scene字幕はcaptionsトラック/);
  expect(current).toEqual(before);
});

it("registers duplicated legacy captions and keeps them inside the owner scene", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-caption-duplicate",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        captions: [{ text: "scene caption", startFrame: 40, durationFrames: 20 }],
      },
    ],
  });
  const wrapper = current.legacyV1!.sceneWrappers[0]!;
  const sourceCaptionId = wrapper.captionItemIds[0]!;
  const before = structuredClone(current);

  const duplicated = duplicateTimelineItem(current, sourceCaptionId, {
    startFrame: 50,
    idFactory,
  });
  const duplicatedWrapper = duplicated.legacyV1!.sceneWrappers[0]!;
  expect(duplicatedWrapper.captionItemIds).toHaveLength(2);
  const cloneId = duplicatedWrapper.captionItemIds.find((id) => id !== sourceCaptionId);
  if (!cloneId) throw new Error("duplicated caption ID is missing from its wrapper");
  expect(itemById(duplicated, cloneId)).toMatchObject({ startFrame: 50, durationFrames: 20 });
  expect(projectMigratedV2ToV1(duplicated).scenes[0]?.captions).toHaveLength(2);
  expect(current).toEqual(before);

  expect(() =>
    duplicateTimelineItem(current, sourceCaptionId, { startFrame: 80, idFactory }),
  ).toThrow(/legacy sceneの範囲内/);
  expect(current).toEqual(before);
});

it("clips a duplicated legacy caption to the owner's remaining duration", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-caption-duplicate-owner-clip",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "image",
        asset: "assets/first.png",
        durationFrames: 100,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        captions: [{ text: "owner clip", startFrame: 80, durationFrames: 20 }],
      },
    ],
  });
  const source = current.items.find((item) => item.type === "caption");
  if (!source || source.type !== "caption") throw new Error("caption is missing");
  source.settings.animationDurationFrames = 40;
  const parsed = parseV2(current);
  const wrapper = parsed.legacyV1!.sceneWrappers[0]!;
  const sourceId = wrapper.captionItemIds[0]!;
  const duplicated = duplicateTimelineItem(parsed, sourceId, { startFrame: 70, idFactory });
  const duplicatedWrapper = duplicated.legacyV1!.sceneWrappers[0]!;
  const duplicateId = duplicatedWrapper.captionItemIds.find((id) => id !== sourceId);
  if (!duplicateId) throw new Error("duplicate caption is missing from its wrapper");

  expect(itemById(duplicated, duplicateId)).toMatchObject({
    startFrame: 70,
    durationFrames: 30,
    settings: { animationDurationFrames: 40 },
  });
  expect(() => projectMigratedV2ToV1(duplicated)).not.toThrow();
  expect(projectMigratedV2ToV1(duplicated).scenes[0]?.captions).toBeUndefined();
});

it("rejects duplicating a legacy scene transition outside its wrapper", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-transition-duplicate",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "image",
        asset: "assets/first.png",
        durationFrames: 90,
        transitionOut: { type: "crossfade", durationFrames: 20 },
        framing,
      },
      {
        id: "second",
        type: "image",
        asset: "assets/second.png",
        durationFrames: 90,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const transitionId = current.legacyV1!.sceneWrappers[0]!.transitionOutItemId;
  if (!transitionId) throw new Error("legacy transition is missing");
  const before = structuredClone(current);
  expect(() => projectMigratedV2ToV1(partitionV2RenderPlan(current).legacyPlan)).not.toThrow();

  expect(() =>
    duplicateTimelineItem(current, transitionId, {
      startFrame: 70,
      idFactory,
    }),
  ).toThrow(/legacy sceneのトランジションは独立して複製できません/);
  expect(current).toEqual(before);
});

it("resizes linked media together and enforces positive safe frame lengths", () => {
  const current = addTimelineItem(plan(), {
    asset: "assets/paired.mp4",
    type: "video",
    startFrame: 120,
    sourceDurationFrames: 120,
    hasAudio: true,
    idFactory,
  });
  const video = current.items.find(
    (item) => item.type === "video" && item.asset === "assets/paired.mp4",
  );
  const audio = current.items.find(
    (item) => item.type === "audio" && item.asset === "assets/paired.mp4",
  );
  if (!video || !audio) throw new Error("missing linked pair");
  const resized = resizeTimelineItem(current, video.id, 45);
  expect(itemById(resized, video.id).durationFrames).toBe(45);
  expect(itemById(resized, audio.id).durationFrames).toBe(45);
  expect(() => resizeTimelineItem(current, video.id, 0)).toThrow(/1以上/);
  expect(() =>
    moveTimelineItem(current, video.id, { startFrame: Number.MAX_SAFE_INTEGER }),
  ).toThrow(/終端フレーム/);
});

it("trims clip-local zoom keyframes when a visual clip is shortened", () => {
  const current = plan();
  const video = itemById(current, "video-one");
  if (video.type !== "video") throw new Error("missing video");
  video.settings.zoomAnimation = {
    keyframes: [
      { frame: 50, magnification: 1, pivot: { x: 0.5, y: 0.5 }, interpolation: "linear" },
      { frame: 60, magnification: 1.2, pivot: { x: 0.5, y: 0.5 }, interpolation: "hold" },
    ],
  };

  const resized = resizeTimelineItem(current, video.id, 40);
  const parsed = parseV2(resized);
  const resizedVideo = itemById(parsed, video.id);
  if (resizedVideo.type !== "video") throw new Error("resized video is missing");
  expect(resizedVideo.settings.zoomAnimation?.keyframes).toEqual([
    { frame: 0, magnification: 1, pivot: { x: 0.5, y: 0.5 }, interpolation: "linear" },
  ]);
});

it("preserves interpolated zoom through a shortened clip boundary", () => {
  for (const interpolation of ["linear", "curve"] as const) {
    const current = plan();
    const video = itemById(current, "video-one");
    if (video.type !== "video") throw new Error("missing video");
    video.settings.zoomAnimation = {
      keyframes: [
        {
          frame: 0,
          magnification: 1,
          pivot: { x: 0.2, y: 0.3 },
          interpolation,
          ...(interpolation === "curve" ? { curve: 0.5 } : {}),
        },
        { frame: 60, magnification: 2, pivot: { x: 0.8, y: 0.7 }, interpolation: "hold" },
      ],
    };
    const original = video.settings.zoomAnimation;
    const expected = Array.from({ length: 41 }, (_, frame) =>
      evaluateZoomAnimation(original, frame),
    );

    const resized = resizeTimelineItem(current, video.id, 40);
    const resizedVideo = itemById(parseV2(resized), video.id);
    if (resizedVideo.type !== "video" || !resizedVideo.settings.zoomAnimation)
      throw new Error("resized zoom animation is missing");
    expect(resizedVideo.settings.zoomAnimation.keyframes.at(-1)?.frame).toBe(40);
    for (let frame = 0; frame <= 40; frame += 1) {
      const actual = evaluateZoomAnimation(resizedVideo.settings.zoomAnimation, frame)!;
      expect(actual.magnification).toBeCloseTo(expected[frame]!.magnification, 12);
      expect(actual.pivot.x).toBeCloseTo(expected[frame]!.pivot.x, 12);
      expect(actual.pivot.y).toBeCloseTo(expected[frame]!.pivot.y, 12);
    }
  }
});

it("keeps an existing zoom keyframe at the shortened clip boundary", () => {
  const current = plan();
  const video = itemById(current, "video-one");
  if (video.type !== "video") throw new Error("missing video");
  video.settings.zoomAnimation = {
    keyframes: [
      { frame: 0, magnification: 1, pivot: { x: 0.5, y: 0.5 }, interpolation: "linear" },
      { frame: 40, magnification: 1.4, pivot: { x: 0.4, y: 0.6 }, interpolation: "hold" },
      { frame: 60, magnification: 2, pivot: { x: 0.8, y: 0.2 }, interpolation: "hold" },
    ],
  };

  const resized = resizeTimelineItem(current, video.id, 40);
  const resizedVideo = itemById(parseV2(resized), video.id);
  if (resizedVideo.type !== "video") throw new Error("resized video is missing");
  expect(resizedVideo.settings.zoomAnimation?.keyframes).toHaveLength(2);
  expect(resizedVideo.settings.zoomAnimation?.keyframes.at(-1)).toMatchObject({
    frame: 40,
    magnification: 1.4,
  });
});

it("resizes moved legacy scenes by their current timeline order without rippling earlier scenes", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-resize-after-reorder",
    fps: 30,
    style: "default",
    scenes: ["first", "second", "third"].map((id) => ({
      id,
      type: "video" as const,
      asset: `assets/${id}.mp4`,
      durationFrames: 60,
      transitionOut: { type: "cut" as const, durationFrames: 0 },
      framing,
      hasAudio: true,
    })),
  });
  const [first, second, third] = current.legacyV1!.sceneWrappers;
  if (!first?.sourceAudioItemId || !second?.sourceAudioItemId || !third?.sourceAudioItemId) {
    throw new Error("legacy video/audio wrappers are incomplete");
  }

  const moved = moveTimelineItem(current, first.baseItemId, { startFrame: 240 });
  const resized = resizeTimelineItem(moved, first.baseItemId, 90);

  expect(itemById(resized, first.baseItemId)).toMatchObject({
    startFrame: 240,
    durationFrames: 90,
  });
  expect(itemById(resized, first.sourceAudioItemId)).toMatchObject({
    startFrame: 240,
    durationFrames: 90,
  });
  expect(itemById(resized, second.baseItemId)).toMatchObject({
    startFrame: 60,
    durationFrames: 60,
  });
  expect(itemById(resized, second.sourceAudioItemId)).toMatchObject({
    startFrame: 60,
    durationFrames: 60,
  });
  expect(itemById(resized, third.baseItemId)).toMatchObject({
    startFrame: 120,
    durationFrames: 60,
  });
  expect(itemById(resized, third.sourceAudioItemId)).toMatchObject({
    startFrame: 120,
    durationFrames: 60,
  });
  expect(() => parseV2(resized)).not.toThrow();
  expect(partitionV2RenderPlan(resized).durationFrames).toBe(330);
});

it("ripple-resizes non-final legacy bases with crossfade and dip transitions projectable", () => {
  const current = legacyRipplePlan();
  const [first, middle, last] = current.legacyV1!.sceneWrappers;
  if (!first || !middle || !last) throw new Error("legacy wrappers are missing");

  const crossfadeResize = resizeTimelineItem(current, first.baseItemId, 90);
  expect(itemById(crossfadeResize, first.baseItemId).durationFrames).toBe(90);
  expect(itemById(crossfadeResize, first.transitionOutItemId!)).toMatchObject({ startFrame: 70 });
  expect(itemById(crossfadeResize, middle.baseItemId).startFrame).toBe(70);
  expect(itemById(crossfadeResize, middle.sourceAudioItemId!).startFrame).toBe(70);
  expect(itemById(crossfadeResize, middle.transitionOutItemId!).startFrame).toBe(165);
  expect(itemById(crossfadeResize, last.baseItemId).startFrame).toBe(170);
  expect(itemById(crossfadeResize, last.layerItemIds[0]!).startFrame).toBe(190);
  expect(itemById(crossfadeResize, last.captionItemIds[0]!).startFrame).toBe(180);
  expect(() => projectMigratedV2ToV1(crossfadeResize)).not.toThrow();

  const dipResize = resizeTimelineItem(current, middle.baseItemId, 90);
  expect(itemById(dipResize, middle.baseItemId)).toMatchObject({
    startFrame: 80,
    durationFrames: 90,
  });
  expect(itemById(dipResize, middle.transitionOutItemId!)).toMatchObject({ startFrame: 165 });
  expect(itemById(dipResize, last.baseItemId).startFrame).toBe(170);
  expect(itemById(dipResize, last.layerItemIds[0]!).startFrame).toBe(190);
  expect(() => projectMigratedV2ToV1(dipResize)).not.toThrow();
});

it("clamps dip transition visibility to the resized project end and rejects locked transition tracks", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-dip-end-clamp",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 90,
        transitionOut: { type: "dip", durationFrames: 20 },
        framing,
      },
      {
        id: "last",
        type: "video",
        asset: "assets/last.mp4",
        durationFrames: 40,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const [first, last] = current.legacyV1!.sceneWrappers;
  if (!first || !last || !first.transitionOutItemId) {
    throw new Error("legacy dip fixture is incomplete");
  }
  const before = structuredClone(current);

  const resized = resizeTimelineItem(current, last.baseItemId, 10);
  expect(itemById(resized, first.transitionOutItemId)).toMatchObject({
    startFrame: 70,
    durationFrames: 30,
    settings: { type: "dip", edgeDurationFrames: 20 },
  });
  expect(partitionV2RenderPlan(resized).durationFrames).toBe(100);
  expect(() => projectMigratedV2ToV1(resized)).not.toThrow();
  expect(current).toEqual(before);

  const locked = structuredClone(current);
  locked.tracks.find((track) => track.id === "transitions")!.locked = true;
  const lockedBefore = structuredClone(locked);
  expect(() => resizeTimelineItem(locked, last.baseItemId, 10)).toThrow(/ロック中/);
  expect(locked).toEqual(lockedBefore);
});

it("reclamps an existing legacy dip after a transition ripple shortens the scene end", () => {
  const current = shortLegacyTransitionPlan("dip");
  const [first, middle] = current.legacyV1!.sceneWrappers;
  if (!first || !middle || !first.transitionOutItemId)
    throw new Error("transition fixture is incomplete");

  const updated = setLegacySceneTransition(current, middle.baseItemId, "crossfade", 20, idFactory);
  const dip = itemById(updated, first.transitionOutItemId);

  expect(dip).toMatchObject({ startFrame: 10, durationFrames: 130 });
  expect(partitionV2RenderPlan(updated).durationFrames).toBe(140);
});

it("keeps a legacy dip within twice its authored edge after a transition ripple", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-dip-ripple-edge-limit",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 100,
        transitionOut: { type: "dip", durationFrames: 20 },
        framing,
      },
      {
        id: "middle",
        type: "video",
        asset: "assets/middle.mp4",
        durationFrames: 100,
        transitionOut: { type: "crossfade", durationFrames: 10 },
        framing,
      },
      {
        id: "last",
        type: "video",
        asset: "assets/last.mp4",
        durationFrames: 100,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const [first, middle] = current.legacyV1!.sceneWrappers;
  if (!first?.transitionOutItemId || !middle) throw new Error("transition fixture is incomplete");

  const updated = setLegacySceneTransition(current, middle.baseItemId, "crossfade", 20, idFactory);

  expect(itemById(updated, first.transitionOutItemId)).toMatchObject({
    startFrame: 80,
    durationFrames: 40,
    settings: { type: "dip", edgeDurationFrames: 20 },
  });
});

it("allows an unrelated transition ripple when a locked dip duration stays unchanged", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-dip-ripple-locked-noop",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 100,
        transitionOut: { type: "dip", durationFrames: 20 },
        framing,
      },
      {
        id: "middle",
        type: "video",
        asset: "assets/middle.mp4",
        durationFrames: 100,
        transitionOut: { type: "crossfade", durationFrames: 10 },
        framing,
      },
      {
        id: "last",
        type: "video",
        asset: "assets/last.mp4",
        durationFrames: 100,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const [first, middle] = current.legacyV1!.sceneWrappers;
  if (!first?.transitionOutItemId || !middle) throw new Error("transition fixture is incomplete");
  const dipTrack = current.tracks.find((track) => track.id === "transitions")!;
  current.tracks.push({ ...dipTrack, id: "locked-dips", order: dipTrack.order + 1, locked: true });
  current.legacyV1!.trackOrderIds.push("locked-dips");
  itemById(current, first.transitionOutItemId).trackId = "locked-dips";
  const locked = parseV2(current);

  const updated = setLegacySceneTransition(locked, middle.baseItemId, "crossfade", 20, idFactory);

  expect(itemById(updated, first.transitionOutItemId)).toMatchObject({ durationFrames: 40 });
  expect(updated.legacyV1!.sceneWrappers[1]?.transitionOutItemId).toBeDefined();
});

it("extends an edited legacy dip to the final scene end after its overlap ripple", () => {
  const current = shortLegacyTransitionPlan("crossfade");
  const [first] = current.legacyV1!.sceneWrappers;
  if (!first || !first.transitionOutItemId) throw new Error("transition fixture is incomplete");

  const updated = setLegacySceneTransition(current, first.baseItemId, "dip", 40, idFactory);
  const dip = itemById(updated, first.transitionOutItemId);

  expect(dip).toMatchObject({
    startFrame: 60,
    durationFrames: 80,
    settings: { edgeDurationFrames: 40 },
  });
  expect(partitionV2RenderPlan(updated).durationFrames).toBe(160);
  expect(projectMigratedV2ToV1(updated).scenes[0]?.transitionOut).toMatchObject({
    type: "dip",
    durationFrames: 40,
  });
});

it("rejects clamping another legacy dip when its transition track is locked", () => {
  const current = shortLegacyTransitionPlan("dip");
  const [first, middle] = current.legacyV1!.sceneWrappers;
  if (!first || !middle || !first.transitionOutItemId)
    throw new Error("transition fixture is incomplete");
  current.tracks.push({
    id: "locked-transitions",
    type: "transition",
    order: 4,
    visible: true,
    locked: true,
  });
  current.legacyV1!.trackOrderIds = current.legacyV1!.trackOrderIds.filter(
    (id) => id !== "transitions",
  );
  current.legacyV1!.trackOrderIds.push("locked-transitions");
  itemById(current, first.transitionOutItemId).trackId = "locked-transitions";
  const lockedPlan = parseV2(current);
  const before = structuredClone(lockedPlan);

  expect(() =>
    setLegacySceneTransition(lockedPlan, middle.baseItemId, "crossfade", 20, idFactory),
  ).toThrow(/ロック中/);
  expect(lockedPlan).toEqual(before);
});

it("rejects directly resizing a legacy dip past the projected project end", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-direct-dip-resize-endpoint",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "image",
        asset: "assets/first.png",
        durationFrames: 90,
        transitionOut: { type: "dip", durationFrames: 20 },
        framing,
      },
      {
        id: "last",
        type: "image",
        asset: "assets/last.png",
        durationFrames: 10,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const dipId = current.legacyV1!.sceneWrappers[0]!.transitionOutItemId;
  if (!dipId) throw new Error("legacy dip transition is missing");
  const before = structuredClone(current);
  expect(partitionV2RenderPlan(current).durationFrames).toBe(100);
  expect(itemById(current, dipId)).toMatchObject({ startFrame: 70, durationFrames: 30 });
  expect(() => projectMigratedV2ToV1(current)).not.toThrow();

  expect(() => resizeTimelineItem(current, dipId, 40)).toThrow(/edgeDurationFramesから決まる/);
  expect(current).toEqual(before);
});

it("rejects changing a legacy dip duration directly but permits a renderable no-op", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-direct-dip-resize-unsupported",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "image",
        asset: "assets/first.png",
        durationFrames: 90,
        transitionOut: { type: "dip", durationFrames: 20 },
        framing,
      },
      {
        id: "last",
        type: "image",
        asset: "assets/last.png",
        durationFrames: 90,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const dipId = current.legacyV1!.sceneWrappers[0]!.transitionOutItemId;
  if (!dipId) throw new Error("legacy dip transition is missing");
  const before = structuredClone(current);
  const partition = partitionV2RenderPlan(current);
  expect(partition.durationFrames).toBe(180);
  expect(itemById(current, dipId)).toMatchObject({ startFrame: 70, durationFrames: 40 });
  expect(() => projectMigratedV2ToV1(partition.legacyPlan)).not.toThrow();

  const noOp = resizeTimelineItem(current, dipId, 40);
  expect(noOp).toEqual(before);
  expect(partitionV2RenderPlan(noOp).durationFrames).toBe(180);
  expect(() => projectMigratedV2ToV1(partitionV2RenderPlan(noOp).legacyPlan)).not.toThrow();

  expect(() => resizeTimelineItem(current, dipId, 10)).toThrow(/edgeDurationFramesから決まる/);
  expect(current).toEqual(before);
});

it("keeps a legacy transition on the canonical transitions track even for a same-frame move", () => {
  const migrated = migrateV1({
    schemaVersion: 1,
    id: "legacy-transition-track-move",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "image",
        asset: "assets/first.png",
        durationFrames: 90,
        transitionOut: { type: "dip", durationFrames: 20 },
        framing,
      },
      {
        id: "last",
        type: "image",
        asset: "assets/last.png",
        durationFrames: 40,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const withSecondaryTrack = structuredClone(migrated);
  withSecondaryTrack.tracks.push({
    id: "transitions-secondary",
    type: "transition",
    order: Math.max(...withSecondaryTrack.tracks.map((track) => track.order)) + 1,
    visible: true,
    locked: false,
  });
  const current = parseV2(withSecondaryTrack);
  const transitionId = current.legacyV1!.sceneWrappers[0]!.transitionOutItemId;
  if (!transitionId) throw new Error("legacy transition is missing");
  const transition = itemById(current, transitionId);
  const before = structuredClone(current);
  expect(() => projectMigratedV2ToV1(partitionV2RenderPlan(current).legacyPlan)).not.toThrow();

  expect(() =>
    moveTimelineItem(current, transitionId, {
      startFrame: transition.startFrame,
      trackId: "transitions-secondary",
    }),
  ).toThrow(/legacy scene transitionはtransitionsトラック/);
  expect(current).toEqual(before);
});

it("rejects a legacy ripple when a later wrapper item is on a locked track", () => {
  const current = legacyRipplePlan();
  const first = current.legacyV1!.sceneWrappers[0]!;
  const last = current.legacyV1!.sceneWrappers[2]!;
  const lockedItem = itemById(current, last.layerItemIds[0]!);
  const locked = structuredClone(current);
  locked.tracks.find((track) => track.id === lockedItem.trackId)!.locked = true;
  const before = structuredClone(locked);

  expect(() => resizeTimelineItem(locked, first.baseItemId, 90)).toThrow(/ロック中/);
  expect(locked).toEqual(before);
});

it("rejects a ripple group that reaches back into an earlier wrapper without changing the plan", () => {
  const current = legacyRipplePlan();
  const first = current.legacyV1!.sceneWrappers[0]!;
  const last = current.legacyV1!.sceneWrappers[2]!;
  itemById(current, first.layerItemIds[0]!).groupId = "cross-wrapper-group";
  itemById(current, last.layerItemIds[0]!).groupId = "cross-wrapper-group";
  const valid = parseV2(current);
  const before = structuredClone(valid);

  expect(() => resizeTimelineItem(valid, first.baseItemId, 90)).toThrow(/前のlegacy scene wrapper/);
  expect(valid).toEqual(before);
});

it("rejects a legacy ripple that shortens the project before categorized audio ends", () => {
  const current = legacyRipplePlan();
  const order = Math.max(...current.tracks.map((track) => track.order)) + 1;
  current.tracks.push({
    id: "audio-music",
    type: "audio",
    order,
    visible: true,
    locked: false,
    gain: 1,
    muted: false,
  });
  current.items.push({
    id: "music",
    trackId: "audio-music",
    type: "audio",
    asset: "assets/music.wav",
    startFrame: 0,
    durationFrames: 260,
    sourceStartFrame: 0,
    settings: { gain: 1 },
  });
  current.legacyV1!.audioItems.musicItemId = "music";
  current.legacyV1!.trackOrderIds.push("audio-music");
  const valid = parseV2(current);
  const first = valid.legacyV1!.sceneWrappers[0]!;
  const before = structuredClone(valid);

  expect(() => resizeTimelineItem(valid, first.baseItemId, 90)).toThrow(
    /新しい尺を超える音声クリップ/,
  );
  expect(valid).toEqual(before);
});

it("keeps same-source video and audio group members independent without explicit pairing", () => {
  const current = plan();
  const video = itemById(current, "video-one");
  if (video.type !== "video") throw new Error("expected video");
  video.groupId = "shared-group";
  video.settings.sourceAudio = { hasAudio: true, gain: 1 };
  current.items.push({
    id: "audio-one",
    trackId: "audio",
    type: "audio",
    asset: video.asset,
    startFrame: video.startFrame,
    durationFrames: video.durationFrames,
    sourceStartFrame: video.sourceStartFrame,
    groupId: "shared-group",
    settings: { gain: 1 },
  });
  const secondVideo = structuredClone(video);
  secondVideo.id = "video-two";
  const secondAudio = structuredClone(itemById(current, "audio-one"));
  secondAudio.id = "audio-two";
  current.items.push(secondVideo, secondAudio);
  const resized = resizeTimelineItem(current, "video-two", 30);
  expect(itemById(resized, "video-two")).toMatchObject({ durationFrames: 30 });
  expect(itemById(resized, "audio-one")).toMatchObject({ durationFrames: video.durationFrames });
  expect(itemById(resized, "audio-two")).toMatchObject({ durationFrames: video.durationFrames });

  const duplicated = duplicateTimelineItem(current, "video-two", { startFrame: 120, idFactory });
  expect(duplicated.items.filter((item) => item.type === "video")).toHaveLength(3);
  expect(duplicated.items.filter((item) => item.type === "audio")).toHaveLength(2);
});

it("rejects item IDs that collide with existing timeline items", () => {
  const current = plan();
  expect(() =>
    addTimelineItem(current, {
      asset: "assets/next.mp4",
      type: "video",
      startFrame: 120,
      sourceDurationFrames: 30,
      idFactory: () => "video-one",
    }),
  ).toThrow(/重複/);
});

it("removes legacy child references, clears a deleted linked source audio, and allows an empty plan", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-delete",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        framing,
        hasAudio: true,
        volume: 1,
        layers: [
          {
            id: "layer-one",
            type: "image",
            asset: "assets/layer.png",
            startFrame: 0,
            durationFrames: 30,
            framing,
            layout: {
              landscape: { x: 0, y: 0, width: 1, height: 1 },
              portrait: { x: 0, y: 0, width: 1, height: 1 },
            },
          },
        ],
        captions: [{ text: "hello", startFrame: 0, durationFrames: 30 }],
      },
    ],
  });
  const wrapper = current.legacyV1!.sceneWrappers[0]!;
  const afterLayer = deleteTimelineItem(current, wrapper.layerItemIds[0]!);
  expect(afterLayer.legacyV1?.sceneWrappers[0]?.layerItemIds).toEqual([]);
  expect(afterLayer.legacyV1?.sceneWrappers[0]?.sourceLayerIds).toEqual([]);

  const afterAudio = deleteTimelineItem(afterLayer, wrapper.sourceAudioItemId!);
  expect(afterAudio.legacyV1?.sceneWrappers[0]?.sourceAudioItemId).toBeUndefined();
  expect(itemById(afterAudio, wrapper.baseItemId)).toMatchObject({
    settings: { sourceAudio: { hasAudio: false } },
  });
  expect(() => deleteTimelineItem(afterAudio, wrapper.baseItemId)).toThrow(/cascadeLegacyWrapper/);
  const cascaded = deleteTimelineItem(afterLayer, wrapper.baseItemId, {
    cascadeLegacyWrapper: true,
  });
  expect(cascaded.items).toEqual([]);
  expect(cascaded.legacyV1).toBeUndefined();
  expect(parseV2(cascaded).items).toEqual([]);
});

it("turns a deleted legacy crossfade into a cut and ripples the following scene atomically", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-crossfade-delete",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 100,
        transitionOut: { type: "crossfade", durationFrames: 20 },
        framing,
      },
      {
        id: "last",
        type: "video",
        asset: "assets/last.mp4",
        durationFrames: 60,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        hasAudio: true,
        layers: [
          {
            id: "last-layer",
            type: "image",
            asset: "assets/last-layer.png",
            startFrame: 10,
            durationFrames: 20,
            framing,
            layout: {
              landscape: { x: 0, y: 0, width: 1, height: 1 },
              portrait: { x: 0, y: 0, width: 1, height: 1 },
            },
          },
        ],
        captions: [{ text: "last caption", startFrame: 20, durationFrames: 20 }],
      },
    ],
  });
  const [first, last] = current.legacyV1!.sceneWrappers;
  if (!first || !last || !first.transitionOutItemId || !last.sourceAudioItemId) {
    throw new Error("legacy crossfade fixture is incomplete");
  }
  const before = structuredClone(current);

  const withoutCrossfade = deleteTimelineItem(current, first.transitionOutItemId);
  expect(withoutCrossfade.legacyV1?.sceneWrappers[0]?.transitionOutItemId).toBeUndefined();
  expect(withoutCrossfade.items.some((item) => item.id === first.transitionOutItemId)).toBe(false);
  expect(itemById(withoutCrossfade, last.baseItemId).startFrame).toBe(100);
  expect(itemById(withoutCrossfade, last.sourceAudioItemId).startFrame).toBe(100);
  expect(itemById(withoutCrossfade, last.layerItemIds[0]!).startFrame).toBe(110);
  expect(itemById(withoutCrossfade, last.captionItemIds[0]!).startFrame).toBe(120);
  expect(withoutCrossfade.tracks.some((track) => track.id === "transitions")).toBe(false);
  expect(() => projectMigratedV2ToV1(withoutCrossfade)).not.toThrow();
  expect(current).toEqual(before);

  const locked = structuredClone(current);
  locked.tracks.find((track) => track.id === "video-overlay-1")!.locked = true;
  const lockedBefore = structuredClone(locked);
  expect(() => deleteTimelineItem(locked, first.transitionOutItemId!)).toThrow(/ロック中/);
  expect(locked).toEqual(lockedBefore);
});

it("extends a surviving dip after deleting a crossfade ripple", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-delete-crossfade-extends-dip",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 100,
        transitionOut: { type: "dip", durationFrames: 50 },
        framing,
      },
      {
        id: "middle",
        type: "video",
        asset: "assets/middle.mp4",
        durationFrames: 10,
        transitionOut: { type: "crossfade", durationFrames: 8 },
        framing,
      },
      {
        id: "last",
        type: "video",
        asset: "assets/last.mp4",
        durationFrames: 10,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const [first, middle] = current.legacyV1!.sceneWrappers;
  if (!first?.transitionOutItemId || !middle?.transitionOutItemId) {
    throw new Error("transition fixture is incomplete");
  }
  expect(itemById(current, first.transitionOutItemId).durationFrames).toBe(62);

  const updated = deleteTimelineItem(current, middle.transitionOutItemId);

  expect(itemById(updated, first.transitionOutItemId)).toMatchObject({
    startFrame: 50,
    durationFrames: 70,
    settings: { type: "dip", edgeDurationFrames: 50 },
  });
  expect(itemById(updated, updated.legacyV1!.sceneWrappers[2]!.baseItemId).startFrame).toBe(110);
});

it("deleting a moved legacy crossfade does not ripple its chronological predecessor", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-moved-crossfade-delete",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 60,
        transitionOut: { type: "crossfade", durationFrames: 10 },
        framing,
        hasAudio: true,
      },
      {
        id: "second",
        type: "video",
        asset: "assets/second.mp4",
        durationFrames: 60,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        hasAudio: true,
      },
    ],
  });
  const [first, second] = current.legacyV1!.sceneWrappers;
  if (!first?.transitionOutItemId || !first.sourceAudioItemId || !second?.sourceAudioItemId) {
    throw new Error("legacy moved crossfade fixture is incomplete");
  }

  const moved = moveTimelineItem(current, first.baseItemId, { startFrame: 180 });
  expect(itemById(moved, first.transitionOutItemId).startFrame).toBe(230);
  expect(itemById(moved, second.baseItemId).startFrame).toBe(50);
  expect(itemById(moved, second.sourceAudioItemId).startFrame).toBe(50);

  const withoutCrossfade = deleteTimelineItem(moved, first.transitionOutItemId);
  expect(withoutCrossfade.legacyV1?.sceneWrappers.map((wrapper) => wrapper.sourceSceneId)).toEqual([
    "second",
    "first",
  ]);
  expect(
    withoutCrossfade.legacyV1?.sceneWrappers.find((wrapper) => wrapper.sourceSceneId === "first")
      ?.transitionOutItemId,
  ).toBeUndefined();
  expect(itemById(withoutCrossfade, first.baseItemId).startFrame).toBe(180);
  expect(itemById(withoutCrossfade, first.sourceAudioItemId).startFrame).toBe(180);
  expect(itemById(withoutCrossfade, second.baseItemId).startFrame).toBe(50);
  expect(itemById(withoutCrossfade, second.sourceAudioItemId).startFrame).toBe(50);
  expect(() => parseV2(withoutCrossfade)).not.toThrow();
});

it("deleting a moved legacy crossfade ripples only chronologically later scenes and linked audio", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-moved-crossfade-delete-later-scene",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 60,
        transitionOut: { type: "crossfade", durationFrames: 10 },
        framing,
        hasAudio: true,
      },
      {
        id: "second",
        type: "video",
        asset: "assets/second.mp4",
        durationFrames: 60,
        transitionOut: { type: "crossfade", durationFrames: 10 },
        framing,
        hasAudio: true,
      },
      {
        id: "third",
        type: "video",
        asset: "assets/third.mp4",
        durationFrames: 60,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        hasAudio: true,
      },
    ],
  });
  const [, second, third] = current.legacyV1!.sceneWrappers;
  if (!second?.transitionOutItemId || !second.sourceAudioItemId || !third?.sourceAudioItemId) {
    throw new Error("legacy later-scene crossfade fixture is incomplete");
  }

  const movedSecond = moveTimelineItem(current, second.baseItemId, { startFrame: 180 });
  const movedThird = moveTimelineItem(movedSecond, third.baseItemId, { startFrame: 300 });
  const withoutCrossfade = deleteTimelineItem(movedThird, second.transitionOutItemId);

  expect(itemById(withoutCrossfade, third.baseItemId).startFrame).toBe(310);
  expect(itemById(withoutCrossfade, third.sourceAudioItemId).startFrame).toBe(310);
  expect(itemById(withoutCrossfade, second.baseItemId).startFrame).toBe(180);
  expect(itemById(withoutCrossfade, second.sourceAudioItemId).startFrame).toBe(180);
  expect(() => parseV2(withoutCrossfade)).not.toThrow();
});

it("deleting a dip transition keeps following scenes in place and rejects cross-wrapper groups", () => {
  const dipPlan = legacyRipplePlan();
  const middle = dipPlan.legacyV1!.sceneWrappers[1]!;
  const last = dipPlan.legacyV1!.sceneWrappers[2]!;
  if (!middle?.transitionOutItemId || !last) throw new Error("legacy dip fixture is incomplete");
  const originalLastStart = itemById(dipPlan, last.baseItemId).startFrame;
  const dipBefore = structuredClone(dipPlan);
  const withoutDip = deleteTimelineItem(dipPlan, middle.transitionOutItemId);
  expect(itemById(withoutDip, last.baseItemId).startFrame).toBe(originalLastStart);
  expect(() => projectMigratedV2ToV1(withoutDip)).not.toThrow();
  expect(dipPlan).toEqual(dipBefore);

  const conflict = migrateV1({
    schemaVersion: 1,
    id: "legacy-crossfade-delete-group-conflict",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 100,
        transitionOut: { type: "crossfade", durationFrames: 20 },
        framing,
      },
      {
        id: "last",
        type: "video",
        asset: "assets/last.mp4",
        durationFrames: 60,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const firstWrapper = conflict.legacyV1!.sceneWrappers[0]!;
  const lastWrapper = conflict.legacyV1!.sceneWrappers[1]!;
  itemById(conflict, firstWrapper.baseItemId).groupId = "cross-wrapper-ripple";
  itemById(conflict, lastWrapper.baseItemId).groupId = "cross-wrapper-ripple";
  const validConflict = parseV2(conflict);
  const conflictBefore = structuredClone(validConflict);
  expect(() => deleteTimelineItem(validConflict, firstWrapper.transitionOutItemId!)).toThrow(
    /前のlegacy scene wrapper/,
  );
  expect(validConflict).toEqual(conflictBefore);
});

it("reindexes remaining legacy layers after deletion and rejects locked source or destination tracks", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-layer-reindex",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        framing,
        layers: [
          {
            id: "layer-one",
            type: "image",
            asset: "assets/first-layer.png",
            startFrame: 0,
            durationFrames: 90,
            framing,
            layout: {
              landscape: { x: 0, y: 0, width: 1, height: 1 },
              portrait: { x: 0, y: 0, width: 1, height: 1 },
            },
          },
          {
            id: "layer-two",
            type: "image",
            asset: "assets/second-layer.png",
            startFrame: 10,
            durationFrames: 50,
            framing,
            layout: {
              landscape: { x: 0, y: 0, width: 1, height: 1 },
              portrait: { x: 0, y: 0, width: 1, height: 1 },
            },
          },
        ],
      },
    ],
  });
  const wrapper = current.legacyV1!.sceneWrappers[0]!;
  const [firstLayerId, secondLayerId] = wrapper.layerItemIds;
  if (!firstLayerId || !secondLayerId) throw new Error("legacy layer fixture is incomplete");
  const before = structuredClone(current);

  const withoutFirstLayer = deleteTimelineItem(current, firstLayerId);
  expect(withoutFirstLayer.legacyV1?.sceneWrappers[0]?.layerItemIds).toEqual([secondLayerId]);
  expect(itemById(withoutFirstLayer, secondLayerId).trackId).toBe("video-overlay-1");
  expect(withoutFirstLayer.legacyV1?.trackOrderIds).toContain("video-overlay-1");
  expect(withoutFirstLayer.legacyV1?.trackOrderIds).not.toContain("video-overlay-2");
  expect(projectMigratedV2ToV1(withoutFirstLayer).scenes[0]?.layers?.[0]?.asset).toBe(
    "assets/second-layer.png",
  );
  expect(current).toEqual(before);

  const lockedSource = structuredClone(current);
  lockedSource.tracks.find((track) => track.id === "video-overlay-2")!.locked = true;
  const lockedSourceBefore = structuredClone(lockedSource);
  expect(() => deleteTimelineItem(lockedSource, firstLayerId)).toThrow(/ロック中/);
  expect(lockedSource).toEqual(lockedSourceBefore);

  const lockedDestination = structuredClone(current);
  const tempTrackId = "video-overlay-temporary";
  lockedDestination.tracks.push({
    id: tempTrackId,
    type: "video",
    order: Math.max(...lockedDestination.tracks.map((track) => track.order)) + 1,
    visible: true,
    locked: false,
  });
  itemById(lockedDestination, firstLayerId).trackId = tempTrackId;
  lockedDestination.tracks.find((track) => track.id === "video-overlay-1")!.locked = true;
  const legacy = lockedDestination.legacyV1!;
  const referencedItemIds = new Set([
    ...legacy.sceneWrappers.flatMap((entry) => [
      entry.baseItemId,
      ...entry.layerItemIds,
      ...entry.captionItemIds,
      ...(entry.sourceAudioItemId ? [entry.sourceAudioItemId] : []),
      ...(entry.transitionOutItemId ? [entry.transitionOutItemId] : []),
    ]),
    legacy.audioItems.musicItemId,
    legacy.audioItems.voiceItemId,
    ...legacy.audioItems.sfxItemIds,
  ]);
  legacy.trackOrderIds = lockedDestination.tracks
    .filter((track) =>
      lockedDestination.items.some(
        (item) => referencedItemIds.has(item.id) && item.trackId === track.id,
      ),
    )
    .sort((left, right) => left.order - right.order)
    .map((track) => track.id);
  const validLockedDestination = parseV2(lockedDestination);
  const lockedDestinationBefore = structuredClone(validLockedDestination);
  expect(() => deleteTimelineItem(validLockedDestination, firstLayerId)).toThrow(/ロック中/);
  expect(validLockedDestination).toEqual(lockedDestinationBefore);
});

it("repositions remaining legacy scenes after deleting the first or middle wrapper", () => {
  const current = legacyRipplePlan();
  const [first, middle, last] = current.legacyV1!.sceneWrappers;
  if (!first || !middle || !last) throw new Error("legacy wrappers are missing");
  const before = structuredClone(current);

  const withoutFirst = deleteTimelineItem(current, first.baseItemId, {
    cascadeLegacyWrapper: true,
  });
  expect(withoutFirst.legacyV1?.sceneWrappers.map((wrapper) => wrapper.sourceSceneId)).toEqual([
    "middle",
    "last",
  ]);
  expect(itemById(withoutFirst, middle.baseItemId).startFrame).toBe(0);
  expect(itemById(withoutFirst, middle.sourceAudioItemId!).startFrame).toBe(0);
  expect(itemById(withoutFirst, middle.transitionOutItemId!).startFrame).toBe(95);
  expect(itemById(withoutFirst, last.baseItemId).startFrame).toBe(100);
  expect(itemById(withoutFirst, last.layerItemIds[0]!).startFrame).toBe(120);
  expect(itemById(withoutFirst, last.captionItemIds[0]!).startFrame).toBe(110);
  expect(() => projectMigratedV2ToV1(withoutFirst)).not.toThrow();

  const withoutMiddle = deleteTimelineItem(current, middle.baseItemId, {
    cascadeLegacyWrapper: true,
  });
  expect(withoutMiddle.legacyV1?.sceneWrappers.map((wrapper) => wrapper.sourceSceneId)).toEqual([
    "first",
    "last",
  ]);
  expect(itemById(withoutMiddle, first.transitionOutItemId!).startFrame).toBe(80);
  expect(itemById(withoutMiddle, last.baseItemId).startFrame).toBe(80);
  expect(itemById(withoutMiddle, last.sourceAudioItemId!).startFrame).toBe(80);
  expect(itemById(withoutMiddle, last.layerItemIds[0]!).startFrame).toBe(100);
  expect(itemById(withoutMiddle, last.captionItemIds[0]!).startFrame).toBe(90);
  expect(() => projectMigratedV2ToV1(withoutMiddle)).not.toThrow();
  expect(current).toEqual(before);
});

it("preserves moved legacy wrapper positions when another scene is deleted", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-delete-after-linked-move",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 60,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        hasAudio: true,
      },
      {
        id: "second",
        type: "image",
        asset: "assets/second.png",
        durationFrames: 60,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
      {
        id: "third",
        type: "image",
        asset: "assets/third.png",
        durationFrames: 60,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const [first, second, third] = current.legacyV1!.sceneWrappers;
  if (!first || !second || !third || !first.sourceAudioItemId) {
    throw new Error("legacy linked scene fixture is incomplete");
  }

  const moved = moveTimelineItem(current, first.baseItemId, { startFrame: 240 });
  expect(itemById(moved, first.baseItemId).startFrame).toBe(240);
  expect(itemById(moved, first.sourceAudioItemId).startFrame).toBe(240);

  const withoutSecond = deleteTimelineItem(moved, second.baseItemId, {
    cascadeLegacyWrapper: true,
  });
  expect(withoutSecond.legacyV1?.sceneWrappers.map((wrapper) => wrapper.sourceSceneId)).toEqual([
    "third",
    "first",
  ]);
  expect(itemById(withoutSecond, first.baseItemId).startFrame).toBe(240);
  expect(itemById(withoutSecond, first.sourceAudioItemId).startFrame).toBe(240);
  expect(itemById(withoutSecond, third.baseItemId).startFrame).toBe(120);
  expect(parseV2(withoutSecond).items).toHaveLength(withoutSecond.items.length);
  expect(() =>
    projectMigratedV2ToV1(partitionV2RenderPlan(withoutSecond).legacyPlan),
  ).not.toThrow();
});

it("cuts the semantic final wrapper after cascading a scene deletion from reversed storage", () => {
  const plan = legacyRipplePlan();
  plan.legacyV1!.sceneWrappers.reverse();
  const finalScene = [...plan.legacyV1!.sceneWrappers]
    .sort(
      (left, right) =>
        itemById(plan, left.baseItemId).startFrame - itemById(plan, right.baseItemId).startFrame,
    )
    .at(-1)!;
  const retainedFinal = plan.legacyV1!.sceneWrappers.find(
    (wrapper) => wrapper.sourceSceneId === "middle",
  )!;

  const result = deleteTimelineItem(plan, finalScene.baseItemId, { cascadeLegacyWrapper: true });
  expect(
    result.legacyV1!.sceneWrappers.find(
      (wrapper) => wrapper.baseItemId === retainedFinal.baseItemId,
    )?.transitionOutItemId,
  ).toBeUndefined();
  expect(() => projectMigratedV2ToV1(partitionV2RenderPlan(result).legacyPlan)).not.toThrow();
});

it("rejects deleting the later scene when the retained final scene is shorter than its incoming crossfade", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-delete-short-final-crossfade",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "image",
        asset: "assets/first.png",
        durationFrames: 100,
        transitionOut: { type: "crossfade", durationFrames: 20 },
        framing,
      },
      {
        id: "short",
        type: "image",
        asset: "assets/short.png",
        durationFrames: 10,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
      {
        id: "last",
        type: "image",
        asset: "assets/last.png",
        durationFrames: 40,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const retainedFinal = current.legacyV1!.sceneWrappers[1]!;
  const removedFinal = current.legacyV1!.sceneWrappers[2]!;
  const incomingCrossfadeId = current.legacyV1!.sceneWrappers[0]!.transitionOutItemId;
  if (!retainedFinal || !removedFinal || !incomingCrossfadeId) {
    throw new Error("legacy incoming crossfade fixture is incomplete");
  }
  const before = structuredClone(current);
  expect(() => projectMigratedV2ToV1(current)).not.toThrow();

  expect(() =>
    deleteTimelineItem(current, removedFinal.baseItemId, { cascadeLegacyWrapper: true }),
  ).toThrow(/次のシーン尺は前シーンのトランジション尺より長くしてください/);
  expect(itemById(current, retainedFinal.baseItemId).durationFrames).toBe(10);
  expect(itemById(current, incomingCrossfadeId).durationFrames).toBe(20);
  expect(current).toEqual(before);
});

it("clamps a surviving dip transition to the reflowed project end after scene deletion", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-delete-dip-clamp",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 90,
        transitionOut: { type: "dip", durationFrames: 20 },
        framing,
      },
      {
        id: "middle",
        type: "video",
        asset: "assets/middle.mp4",
        durationFrames: 90,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
      {
        id: "last",
        type: "video",
        asset: "assets/last.mp4",
        durationFrames: 10,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const [first, middle] = current.legacyV1!.sceneWrappers;
  if (!first || !middle || !first.transitionOutItemId) {
    throw new Error("legacy dip delete fixture is incomplete");
  }
  const before = structuredClone(current);

  const withoutMiddle = deleteTimelineItem(current, middle.baseItemId, {
    cascadeLegacyWrapper: true,
  });
  expect(itemById(withoutMiddle, first.transitionOutItemId)).toMatchObject({
    startFrame: 70,
    durationFrames: 30,
    settings: { type: "dip", edgeDurationFrames: 20 },
  });
  expect(partitionV2RenderPlan(withoutMiddle).durationFrames).toBe(100);
  expect(() => projectMigratedV2ToV1(withoutMiddle)).not.toThrow();
  expect(current).toEqual(before);

  const locked = structuredClone(current);
  locked.tracks.find((track) => track.id === "transitions")!.locked = true;
  const lockedBefore = structuredClone(locked);
  expect(() =>
    deleteTimelineItem(locked, middle.baseItemId, { cascadeLegacyWrapper: true }),
  ).toThrow(/ロック中/);
  expect(locked).toEqual(lockedBefore);
});

it("rejects deleting a scene when categorized audio would exceed the reflowed project end", () => {
  const current = legacyRipplePlan();
  const middle = current.legacyV1!.sceneWrappers[1]!;
  const audioTrackId = "audio-music";
  if (!current.tracks.some((track) => track.id === audioTrackId)) {
    current.tracks.push({
      id: audioTrackId,
      type: "audio",
      order: Math.max(...current.tracks.map((track) => track.order)) + 1,
      visible: true,
      locked: false,
      gain: 1,
      muted: false,
    });
  }
  current.items.push({
    id: "long-music",
    trackId: audioTrackId,
    type: "audio",
    asset: "assets/music.wav",
    startFrame: 0,
    durationFrames: 200,
    sourceStartFrame: 0,
    settings: { gain: 1 },
  });
  current.legacyV1!.audioItems.musicItemId = "long-music";
  current.legacyV1!.trackOrderIds = [
    ...new Set([...current.legacyV1!.trackOrderIds, audioTrackId]),
  ].sort((left, right) => {
    const leftOrder = current.tracks.find((track) => track.id === left)?.order ?? 0;
    const rightOrder = current.tracks.find((track) => track.id === right)?.order ?? 0;
    return leftOrder - rightOrder;
  });
  const valid = parseV2(current);
  const before = structuredClone(valid);
  expect(() => projectMigratedV2ToV1(valid)).not.toThrow();

  expect(() =>
    deleteTimelineItem(valid, middle.baseItemId, { cascadeLegacyWrapper: true }),
  ).toThrow(/音声クリップ/);
  expect(valid).toEqual(before);
});

it("cuts a new final wrapper and checks its transition track and group locks", () => {
  const current = legacyRipplePlan();
  const [first, middle, last] = current.legacyV1!.sceneWrappers;
  if (!first || !middle || !last) throw new Error("legacy wrappers are missing");
  const before = structuredClone(current);

  const lockedTransitionTrack = structuredClone(current);
  lockedTransitionTrack.tracks.find((track) => track.id === "transitions")!.locked = true;
  const lockedBefore = structuredClone(lockedTransitionTrack);
  expect(() =>
    deleteTimelineItem(lockedTransitionTrack, last.baseItemId, {
      cascadeLegacyWrapper: true,
    }),
  ).toThrow(/ロック中/);
  expect(lockedTransitionTrack).toEqual(lockedBefore);

  const groupedTransition = structuredClone(current);
  const terminalTransition = itemById(groupedTransition, middle.transitionOutItemId!);
  terminalTransition.groupId = "terminal-transition-group";
  groupedTransition.tracks.push({
    id: "effects",
    type: "effect",
    order: Math.max(...groupedTransition.tracks.map((track) => track.order)) + 1,
    visible: true,
    locked: true,
  });
  groupedTransition.items.push({
    id: "terminal-group-peer",
    trackId: "effects",
    type: "effect",
    startFrame: 0,
    durationFrames: 1,
    groupId: "terminal-transition-group",
    settings: { effectType: "test", parameters: {} },
  });
  const validGrouped = parseV2(groupedTransition);
  const groupedBefore = structuredClone(validGrouped);
  expect(() =>
    deleteTimelineItem(validGrouped, last.baseItemId, {
      cascadeLegacyWrapper: true,
    }),
  ).toThrow(/ロック中/);
  expect(validGrouped).toEqual(groupedBefore);

  const withoutLast = deleteTimelineItem(current, last.baseItemId, { cascadeLegacyWrapper: true });
  expect(withoutLast.legacyV1?.sceneWrappers.at(-1)?.transitionOutItemId).toBeUndefined();
  expect(withoutLast.items.some((item) => item.id === middle.transitionOutItemId)).toBe(false);
  expect(itemById(withoutLast, middle.baseItemId).startFrame).toBe(80);
  expect(() => projectMigratedV2ToV1(withoutLast)).not.toThrow();
  expect(current).toEqual(before);
});

it("clears legacy metadata after deleting the last wrapper and preserves remaining native audio", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-only-scene",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "only",
        type: "video",
        asset: "assets/only.mp4",
        durationFrames: 30,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
    audio: { music: { asset: "assets/music.wav", startFrame: 0, durationFrames: 30 } },
  });
  const wrapper = current.legacyV1!.sceneWrappers[0]!;
  const musicId = current.legacyV1!.audioItems.musicItemId!;

  const native = deleteTimelineItem(current, wrapper.baseItemId, { cascadeLegacyWrapper: true });
  expect(native.legacyV1).toBeUndefined();
  expect(native.items).toHaveLength(1);
  expect(itemById(native, musicId)).toMatchObject({ type: "audio", asset: "assets/music.wav" });
  expect(parseV2(native)).toEqual(native);
});

it("keeps legacy child items within a shortened scene and rejects changes on locked child tracks", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-resize",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        framing,
        layers: [
          {
            id: "layer-one",
            type: "image",
            asset: "assets/layer.png",
            startFrame: 40,
            durationFrames: 50,
            framing,
            layout: {
              landscape: { x: 0, y: 0, width: 1, height: 1 },
              portrait: { x: 0, y: 0, width: 1, height: 1 },
            },
          },
        ],
      },
    ],
  });
  const wrapper = current.legacyV1!.sceneWrappers[0]!;
  const unlocked = resizeTimelineItem(current, wrapper.baseItemId, 60);
  expect(itemById(unlocked, wrapper.layerItemIds[0]!).durationFrames).toBe(20);
  const locked = structuredClone(current);
  const layer = itemById(locked, wrapper.layerItemIds[0]!);
  locked.tracks.find((track) => track.id === layer.trackId)!.locked = true;
  expect(() => resizeTimelineItem(locked, wrapper.baseItemId, 60)).toThrow(/ロック中/);
});

it("keeps resized legacy captions within their owning scene", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-caption-resize-boundary",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        captions: [{ text: "scene caption", startFrame: 40, durationFrames: 40 }],
      },
    ],
  });
  const captionId = current.legacyV1!.sceneWrappers[0]!.captionItemIds[0]!;
  const before = structuredClone(current);

  const valid = resizeTimelineItem(current, captionId, 50);
  expect(itemById(valid, captionId)).toMatchObject({ startFrame: 40, durationFrames: 50 });
  expect(() => projectMigratedV2ToV1(valid)).not.toThrow();

  expect(() => resizeTimelineItem(current, captionId, 51)).toThrow(/範囲を超えます/);
  expect(current).toEqual(before);
});

it("preserves an explicit resize of a boundary-clipped caption", () => {
  const current = boundaryClippedCaptionPlan();
  const caption = current.items.find((item) => item.type === "caption");
  if (!caption || caption.type !== "caption") throw new Error("caption is missing");

  const resized = resizeTimelineItem(current, caption.id, 10);
  const resizedCaption = itemById(resized, caption.id);

  expect(resizedCaption.durationFrames).toBe(10);
  if (resizedCaption.type !== "caption") throw new Error("caption is missing");
  expect(resizedCaption.settings.animationDurationFrames).toBeUndefined();
});

it("preserves a valid animation extension when explicitly lengthening a caption", () => {
  const current = plan();
  const caption = itemById(current, "caption-one");
  if (caption.type !== "caption") throw new Error("caption is missing");
  caption.startFrame = 80;
  caption.durationFrames = 20;
  caption.settings.animationDurationFrames = 40;
  const boundaryPlan = parseV2(current);

  const resized = resizeTimelineItem(boundaryPlan, caption.id, 30);
  const resizedCaption = itemById(resized, caption.id);

  expect(resizedCaption).toMatchObject({
    startFrame: 80,
    durationFrames: 30,
    settings: { animationDurationFrames: 40 },
  });
  if (resizedCaption.type !== "caption") throw new Error("caption is missing");

  const lengthenedPastAnimation = resizeTimelineItem(boundaryPlan, caption.id, 50);
  const pastAnimationCaption = itemById(lengthenedPastAnimation, caption.id);
  expect(pastAnimationCaption).toMatchObject({ startFrame: 80, durationFrames: 50 });
  if (pastAnimationCaption.type !== "caption") throw new Error("caption is missing");
  expect(pastAnimationCaption.settings.animationDurationFrames).toBeUndefined();
});

it("keeps a clipped caption at its shortened scene boundary with an independent animation", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "independent-scene-caption",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "image",
        asset: "assets/first.png",
        durationFrames: 100,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
        captions: [{ text: "independent", startFrame: 80, durationFrames: 20 }],
      },
      {
        id: "scene-two",
        type: "image",
        asset: "assets/second.png",
        durationFrames: 100,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const wrapper = current.legacyV1!.sceneWrappers[0]!;
  const captionId = wrapper.captionItemIds[0]!;
  const sourceCaption = itemById(current, captionId);
  if (sourceCaption.type !== "caption") throw new Error("caption is missing");
  sourceCaption.settings.animationDurationFrames = 40;

  const resized = resizeTimelineItem(parseV2(current), wrapper.baseItemId, 90);
  const caption = itemById(resized, captionId);

  expect(caption).toMatchObject({
    startFrame: 80,
    durationFrames: 10,
    settings: { animationDurationFrames: 40 },
  });
  const projected = projectMigratedV2ToV1(resized);
  expect(projected.scenes[0]?.captions).toBeUndefined();
});

it("resizes a legacy scene through linked source audio and keeps the projection valid", () => {
  const current = migrateV1({
    schemaVersion: 1,
    id: "legacy-source-audio-resize",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        transitionOut: { type: "crossfade", durationFrames: 15 },
        framing,
        hasAudio: true,
        captions: [{ text: "scene caption", startFrame: 40, durationFrames: 50 }],
      },
      {
        id: "scene-two",
        type: "video",
        asset: "assets/next.mp4",
        durationFrames: 60,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
  const wrapper = current.legacyV1!.sceneWrappers[0]!;
  const sourceAudioItemId = wrapper.sourceAudioItemId;
  const captionItemId = wrapper.captionItemIds[0];
  const nextBaseItemId = current.legacyV1!.sceneWrappers[1]!.baseItemId;
  const before = structuredClone(current);
  if (!sourceAudioItemId || !captionItemId || !wrapper.transitionOutItemId) {
    throw new Error("legacy source audio fixture is incomplete");
  }

  const resized = resizeTimelineItem(current, sourceAudioItemId, 60);
  expect(itemById(resized, wrapper.baseItemId)).toMatchObject({ durationFrames: 60 });
  expect(itemById(resized, sourceAudioItemId)).toMatchObject({ durationFrames: 60 });
  expect(itemById(resized, captionItemId)).toMatchObject({ startFrame: 40, durationFrames: 20 });
  expect(itemById(resized, wrapper.transitionOutItemId)).toMatchObject({ startFrame: 45 });
  expect(itemById(resized, nextBaseItemId)).toMatchObject({ startFrame: 45 });
  expect(() => projectMigratedV2ToV1(resized)).not.toThrow();
  expect(current).toEqual(before);

  const locked = structuredClone(current);
  const caption = itemById(locked, captionItemId);
  locked.tracks.find((track) => track.id === caption.trackId)!.locked = true;
  const lockedBefore = structuredClone(locked);
  expect(() => resizeTimelineItem(locked, sourceAudioItemId, 60)).toThrow(/ロック中/);
  expect(locked).toEqual(lockedBefore);
});

it("clears orphan group membership on deletion and permits deleting the final item", () => {
  const current = parseV2({
    schemaVersion: 2,
    id: "group-delete",
    fps: 30,
    style: "default",
    tracks: [
      { id: "captions", type: "caption", order: 0, visible: true, locked: false },
      { id: "effects", type: "effect", order: 1, visible: true, locked: false },
    ],
    items: [
      {
        id: "caption",
        trackId: "captions",
        type: "caption",
        startFrame: 0,
        durationFrames: 30,
        groupId: "g",
        settings: {
          text: "x",
          placement: { landscape: { mode: "legacy-v1" }, portrait: { mode: "legacy-v1" } },
        },
      },
      {
        id: "effect",
        trackId: "effects",
        type: "effect",
        startFrame: 10,
        durationFrames: 20,
        groupId: "g",
        settings: { effectType: "blur", parameters: {} },
      },
    ],
  });
  const one = deleteTimelineItem(current, "caption");
  expect(one.items[0]).not.toHaveProperty("groupId");
  expect(deleteTimelineItem(one, "effect").items).toEqual([]);
});

it("links arbitrary items across tracks, preserves their offsets when moving, and unlinks one item", () => {
  const current = plan();
  current.tracks.push({
    id: "video-secondary",
    type: "video",
    order: 4,
    visible: true,
    locked: false,
  });
  const effectTrackId = "effects";
  current.tracks.push({
    id: effectTrackId,
    type: "effect",
    order: 3,
    visible: true,
    locked: false,
  });
  current.items.push({
    id: "effect-one",
    trackId: effectTrackId,
    type: "effect",
    startFrame: 120,
    durationFrames: 20,
    settings: { effectType: "blur", parameters: {} },
  });
  const linked = linkTimelineItems(current, ["video-one", "effect-one"], idFactory);
  const reloaded = parseV2(JSON.parse(JSON.stringify(linked)));
  const groupId = linked.items.find((item) => item.id === "video-one")!.groupId;
  expect(reloaded.items.find((item) => item.id === "effect-one")?.groupId).toBe(groupId);
  expect(
    linked.items.filter((item) => item.groupId === groupId).map((item) => item.trackId),
  ).toEqual(["video", effectTrackId]);
  const moved = moveTimelineItem(linked, "video-one", {
    startFrame: 30,
    trackId: "video-secondary",
  });
  expect(moved.items.find((item) => item.id === "video-one")?.startFrame).toBe(30);
  expect(moved.items.find((item) => item.id === "effect-one")?.startFrame).toBe(150);
  expect(moved.items.find((item) => item.id === "video-one")?.trackId).toBe("video");
  expect(moved.items.find((item) => item.id === "effect-one")?.trackId).toBe(effectTrackId);
  const unlinked = unlinkTimelineItem(moved, "effect-one");
  expect(unlinked.items.find((item) => item.id === "effect-one")).not.toHaveProperty("groupId");
  expect(unlinked.items.find((item) => item.id === "video-one")?.groupId).toBeUndefined();
});

it("preserves item offsets and trims when explicitly linking independent same-source items", () => {
  const current = plan();
  current.items.push({
    id: "audio-one",
    trackId: "audio",
    type: "audio",
    asset: "assets/clip.mp4",
    sourceStartFrame: 4,
    startFrame: 120,
    durationFrames: 30,
    settings: { gain: 1 },
  });
  const video = current.items.find((item) => item.id === "video-one")!;
  if (video.type !== "video") throw new Error("expected video");
  video.settings.sourceAudio = { hasAudio: true, gain: 1 };
  const linked = linkTimelineItems(current, ["video-one", "audio-one"], idFactory);
  expect(linked.items.find((item) => item.id === "audio-one")).toMatchObject({
    startFrame: 120,
    durationFrames: 30,
    sourceStartFrame: 4,
    groupId: itemById(linked, "video-one").groupId,
  });
  const moved = moveTimelineItem(linked, "video-one", { startFrame: 20 });
  expect(itemById(moved, "audio-one")).toMatchObject({
    startFrame: 140,
    durationFrames: 30,
    sourceStartFrame: 4,
  });
  const trimmed = resizeTimelineItem(moved, "video-one", 40);
  expect(itemById(trimmed, "audio-one")).toMatchObject({
    startFrame: 140,
    durationFrames: 30,
    sourceStartFrame: 4,
  });
});

it("links same-source videos when their embedded audio is not selected", () => {
  const current = plan();
  const firstVideo = itemById(current, "video-one");
  if (firstVideo.type !== "video") throw new Error("expected video");
  firstVideo.settings.sourceAudio = { hasAudio: true, gain: 1 };
  current.items.push({ ...structuredClone(firstVideo), id: "video-two", startFrame: 90 });

  const linked = linkTimelineItems(current, ["video-one", "video-two"], idFactory);
  expect(itemById(linked, "video-one").groupId).toBeTruthy();
  expect(itemById(linked, "video-two").groupId).toBe(itemById(linked, "video-one").groupId);
  expect(linked.items.some((item) => item.type === "audio")).toBe(false);
});

it("preserves embedded-audio pairs during regroup and syncs later trims", () => {
  const current = addTimelineItem(plan(), {
    asset: "assets/paired.mp4",
    type: "video",
    startFrame: 0,
    durationFrames: 60,
    hasAudio: true,
    idFactory,
  });
  current.tracks.push({
    id: "effects",
    type: "effect",
    order: Math.max(...current.tracks.map((track) => track.order)) + 1,
    visible: true,
    locked: false,
  });
  current.items.push({
    id: "effect-one",
    trackId: "effects",
    type: "effect",
    startFrame: 30,
    durationFrames: 30,
    settings: { effectType: "blur", parameters: {} },
  });
  const video = current.items.find(
    (item): item is VisualItemV2 & { type: "video" } =>
      item.type === "video" && item.asset === "assets/paired.mp4",
  );
  const audio = current.items.find(
    (item): item is AudioItemV2 => item.type === "audio" && item.asset === "assets/paired.mp4",
  );
  if (!video || !audio) throw new Error("missing embedded-audio pair");

  const regrouped = linkTimelineItems(current, [video.id, "effect-one"], idFactory);
  const groupId = itemById(regrouped, video.id).groupId;
  expect(groupId).toBeTruthy();
  expect(itemById(regrouped, audio.id).groupId).toBe(groupId);
  const trimmed = resizeTimelineItem(regrouped, video.id, 40);
  const trimmedVideo = itemById(trimmed, video.id);
  if (trimmedVideo.type !== "video") throw new Error("expected trimmed video");
  expect(itemById(trimmed, audio.id)).toMatchObject({
    durationFrames: 40,
    sourceStartFrame: trimmedVideo.sourceStartFrame,
  });
});

it("regroups repeated same-source automatic pairs without conflating their audio", () => {
  const current = addTimelineItem(plan(), {
    asset: "assets/paired.mp4",
    type: "video",
    startFrame: 0,
    durationFrames: 60,
    hasAudio: true,
    idFactory,
  });
  const withSecond = addTimelineItem(current, {
    asset: "assets/paired.mp4",
    type: "video",
    startFrame: 90,
    durationFrames: 60,
    hasAudio: true,
    idFactory,
  });
  const videos = withSecond.items.filter(
    (item): item is VisualItemV2 & { type: "video" } =>
      item.type === "video" && item.asset === "assets/paired.mp4",
  );
  const audios = withSecond.items.filter(
    (item): item is AudioItemV2 => item.type === "audio" && item.asset === "assets/paired.mp4",
  );
  expect(videos).toHaveLength(2);
  expect(audios).toHaveLength(2);

  const linked = linkTimelineItems(
    withSecond,
    videos.map((video) => video.id),
    idFactory,
  );
  const videoGroupId = itemById(linked, videos[0]!.id).groupId;
  expect(videoGroupId).toBeTruthy();
  expect(itemById(linked, videos[1]!.id).groupId).toBe(videoGroupId);
  for (const audio of audios) expect(itemById(linked, audio.id).groupId).toBe(videoGroupId);

  const resized = resizeTimelineItem(linked, videos[0]!.id, 40);
  expect(itemById(resized, audios[0]!.id)).toMatchObject({ durationFrames: 40 });
  expect(itemById(resized, audios[1]!.id)).toMatchObject({ durationFrames: 60 });
});

it("unlinking and ordinarily relinking an automatic pair disables synchronized trims", () => {
  const linked = addTimelineItem(plan(), {
    asset: "assets/paired.mp4",
    type: "video",
    startFrame: 0,
    durationFrames: 60,
    hasAudio: true,
    idFactory,
  });
  const video = linked.items.find(
    (item): item is VisualItemV2 & { type: "video" } =>
      item.type === "video" && item.asset === "assets/paired.mp4",
  )!;
  const audio = linked.items.find(
    (item): item is AudioItemV2 => item.type === "audio" && item.asset === video.asset,
  )!;
  const unlinked = unlinkTimelineItem(linked, video.id);
  expect(itemById(unlinked, audio.id)).not.toHaveProperty("sourceVideoItemId");
  const regrouped = linkTimelineItems(unlinked, [video.id, audio.id], idFactory);
  expect(regrouped.sourceAudioLinksVersion).toBe(1);
  const reloaded = parseV2(JSON.parse(JSON.stringify(regrouped)));
  const resized = resizeTimelineItem(reloaded, video.id, 40);
  expect(itemById(resized, video.id)).toMatchObject({ durationFrames: 40 });
  expect(itemById(resized, audio.id)).toMatchObject({ durationFrames: 60 });
});

it("keeps an ordinary video/audio link independent after save and reload", () => {
  const current = plan();
  const video = itemById(current, "video-one");
  if (video.type !== "video") throw new Error("動画アイテムがありません");
  video.settings.sourceAudio = { hasAudio: true, gain: 1 };
  const withAudio = addTimelineItem(current, {
    asset: video.asset,
    type: "audio",
    startFrame: video.startFrame,
    durationFrames: video.durationFrames,
    sourceStartFrame: video.sourceStartFrame,
    idFactory,
  });
  const audio = withAudio.items.find(
    (item): item is AudioItemV2 => item.type === "audio" && item.asset === video.asset,
  )!;

  const linked = linkTimelineItems(withAudio, [video.id, audio.id], idFactory);
  const reloaded = parseV2(JSON.parse(JSON.stringify(linked)));
  expect(reloaded.sourceAudioLinksVersion).toBe(1);
  expect(itemById(reloaded, audio.id)).not.toHaveProperty("sourceVideoItemId");
  const resized = resizeTimelineItem(reloaded, video.id, 40);
  expect(itemById(resized, video.id)).toMatchObject({ durationFrames: 40 });
  expect(itemById(resized, audio.id)).toMatchObject({ durationFrames: 60 });
});

it("removes an automatic pair reference when its video is deleted", () => {
  const current = addTimelineItem(plan(), {
    asset: "assets/paired.mp4",
    type: "video",
    startFrame: 0,
    durationFrames: 60,
    hasAudio: true,
    idFactory,
  });
  const video = current.items.find(
    (item): item is VisualItemV2 & { type: "video" } =>
      item.type === "video" && item.asset === "assets/paired.mp4",
  )!;
  const audio = current.items.find(
    (item): item is AudioItemV2 => item.type === "audio" && item.asset === video.asset,
  )!;

  const deleted = deleteTimelineItem(current, video.id);
  expect(deleted.items.some((item) => item.id === video.id)).toBe(false);
  expect(itemById(deleted, audio.id)).not.toHaveProperty("sourceVideoItemId");
  expect(itemById(deleted, audio.id)).not.toHaveProperty("groupId");
});

it("does not convert a duplicated arbitrary group member into an automatic pair", () => {
  const current = plan();
  const audio: AudioItemV2 = {
    id: "audio-independent",
    trackId: "audio",
    type: "audio",
    asset: "assets/clip.mp4",
    sourceStartFrame: 3,
    startFrame: 100,
    durationFrames: 30,
    settings: { gain: 1 },
  };
  const video = itemById(current, "video-one");
  if (video.type !== "video") throw new Error("expected video");
  video.settings.sourceAudio = { hasAudio: true, gain: 1 };
  current.items.push(audio);
  const linked = linkTimelineItems(current, [video.id, audio.id], idFactory);
  const duplicate = duplicateTimelineItem(linked, video.id, { startFrame: 180, idFactory });
  const duplicateVideo = duplicate.items.find(
    (item) => item.type === "video" && item.id !== video.id,
  );
  if (!duplicateVideo || duplicateVideo.type !== "video") throw new Error("missing duplicate");
  expect(duplicate.items.filter((item) => item.type === "audio")).toHaveLength(1);
  const resized = resizeTimelineItem(duplicate, duplicateVideo.id, 40);
  expect(itemById(resized, audio.id)).toMatchObject({ durationFrames: 30 });
});

it("preserves a caption-generated WAV when its source caption is deleted", () => {
  const current = plan();
  current.tracks.push({
    id: "audio-voice",
    type: "audio",
    order: 5,
    visible: true,
    locked: false,
    gain: 1,
    muted: false,
  });
  current.items.push({
    id: "caption-voice",
    trackId: "audio-voice",
    type: "audio",
    asset: "assets/audio/voice-123.wav",
    startFrame: 0,
    durationFrames: 30,
    sourceStartFrame: 0,
    sourceCaptionId: "caption-one",
    settings: { gain: 1 },
  });
  const loaded = parseV2(current);
  expect(itemById(loaded, "caption-voice")).toMatchObject({ sourceCaptionId: "caption-one" });
  const deleted = deleteTimelineItem(loaded, "caption-one");
  const audio = itemById(deleted, "caption-voice");
  expect(audio.type).toBe("audio");
  if (audio.type === "audio") {
    expect(audio.asset).toBe("assets/audio/voice-123.wav");
    expect(audio.sourceCaptionId).toBeUndefined();
  }
});
