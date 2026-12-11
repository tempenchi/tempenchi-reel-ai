import { expect, it } from "vite-plus/test";
import { migrateV1, parseV2, type EditPlanV2 } from "../shared/edit-plan-v2";
import { projectMigratedV2ToV1 } from "../shared/project-v2-to-v1";
import { evaluateZoomAnimation } from "../shared/zoom-animation";
import {
  removeAudioGainPoint,
  setAudioGainPoints,
  setAudioFadeFrames,
  setMediaSourceEndFrame,
  setMediaSourceStartFrame,
  setMediaPlaybackSpeed,
  updateAudioGainPoint,
  upsertAudioGainPoint,
} from "./edit-plan-operations";

const framing = {
  landscape: { x: 0.5, y: 0.5 },
  portrait: { x: 0.5, y: 0.5 },
};
const layout = {
  landscape: { x: 0, y: 0, width: 1, height: 1 },
  portrait: { x: 0, y: 0, width: 1, height: 1 },
};

function legacyPlan(): EditPlanV2 {
  return migrateV1({
    schemaVersion: 1,
    id: "trim-legacy",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "video",
        asset: "assets/first.mp4",
        sourceStartFrame: 10,
        durationFrames: 100,
        transitionOut: { type: "crossfade", durationFrames: 20 },
        framing,
        zoom: { from: 1, to: 1.2, durationFrames: 95 },
        hasAudio: true,
        volume: 0.5,
        layers: [
          {
            id: "first-layer",
            type: "video",
            asset: "assets/first-layer.mp4",
            startFrame: 30,
            durationFrames: 70,
            sourceStartFrame: 50,
            framing,
            layout,
          },
        ],
        captions: [{ text: "first caption", startFrame: 40, durationFrames: 60 }],
      },
      {
        id: "second",
        type: "video",
        asset: "assets/second.mp4",
        durationFrames: 100,
        transitionOut: { type: "dip", durationFrames: 5 },
        framing,
        hasAudio: true,
        volume: 0.5,
        layers: [
          {
            id: "second-layer",
            type: "image",
            asset: "assets/second-layer.png",
            startFrame: 20,
            durationFrames: 20,
            sourceStartFrame: 0,
            framing,
            layout,
          },
        ],
        captions: [{ text: "second caption", startFrame: 30, durationFrames: 30 }],
      },
      {
        id: "third",
        type: "video",
        asset: "assets/third.mp4",
        durationFrames: 80,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
}

it("changes playback speed, timeline duration, and linked video audio together", () => {
  const plan = legacyPlan();
  const video = plan.items.find((item) => item.type === "video");
  if (video?.type !== "video") throw new Error("video fixture is missing");
  const audio = plan.items.find(
    (item) => item.type === "audio" && item.sourceVideoItemId === video.id,
  );
  if (audio?.type !== "audio") throw new Error("linked audio fixture is missing");
  audio.settings.preservePitch = false;
  expect(projectMigratedV2ToV1(setMediaPlaybackSpeed(plan, video.id, 2)).scenes[0]).toMatchObject({
    speed: 2,
    preservePitch: false,
  });
  audio.settings.fadeInFrames = 80;
  audio.settings.gainPoints = [
    { frame: 0, value: 1, interpolation: "linear" },
    { frame: 100, value: 0.5, interpolation: "hold" },
  ];
  const changed = setMediaPlaybackSpeed(plan, video.id, 2);
  const changedVideo = changed.items.find((item) => item.id === video.id);
  const changedAudio = changed.items.find((item) => item.id === audio.id);
  expect(changedVideo).toMatchObject({ durationFrames: 50, settings: { speed: 2 } });
  expect(changedAudio).toMatchObject({ durationFrames: 50, settings: { speed: 2 } });
  if (changedAudio?.type !== "audio") throw new Error("changed audio fixture is missing");
  expect(changedAudio.settings.fadeInFrames).toBe(40);
  expect(changedAudio.settings.gainPoints?.map((point) => point.frame)).toEqual([0, 50]);
  expect(plan.items.find((item) => item.id === video.id)).toMatchObject({ durationFrames: 100 });
  expect(() => setMediaPlaybackSpeed(plan, video.id, 10.01)).toThrow(/0.25〜10/);
});

it("retimes video zoom animation with playback speed and restores it when speed returns", () => {
  const plan = simplePlan();
  const video = findItem(plan, "video-one");
  if (video.type !== "video") throw new Error("video fixture is missing");
  video.settings.zoomAnimation = {
    keyframes: [
      { frame: 0, magnification: 1, pivot: { x: 0.5, y: 0.5 }, interpolation: "linear" },
      { frame: 100, magnification: 2, pivot: { x: 0.5, y: 0.5 }, interpolation: "hold" },
    ],
  };
  const fast = setMediaPlaybackSpeed(plan, video.id, 2);
  const fastVideo = findItem(fast, video.id);
  if (fastVideo.type !== "video" || !fastVideo.settings.zoomAnimation)
    throw new Error("speed-adjusted zoom animation is missing");
  expect(fastVideo.durationFrames).toBe(50);
  expect(fastVideo.settings.zoomAnimation.keyframes.map((point) => point.frame)).toEqual([0, 50]);
  expect(evaluateZoomAnimation(fastVideo.settings.zoomAnimation, 25)?.magnification).toBeCloseTo(
    1.5,
  );

  const restored = setMediaPlaybackSpeed(fast, video.id, 1);
  const restoredVideo = findItem(restored, video.id);
  if (restoredVideo.type !== "video" || !restoredVideo.settings.zoomAnimation)
    throw new Error("restored zoom animation is missing");
  expect(restoredVideo.durationFrames).toBe(100);
  expect(restoredVideo.settings.zoomAnimation.keyframes.map((point) => point.frame)).toEqual([
    0, 100,
  ]);
  expect(
    evaluateZoomAnimation(restoredVideo.settings.zoomAnimation, 50)?.magnification,
  ).toBeCloseTo(1.5);
});

it("preserves and persists the source span across repeated speed changes", () => {
  let plan = legacyPlan();
  const video = plan.items.find(
    (item) => item.type === "video" && item.asset === "assets/third.mp4",
  );
  if (video?.type !== "video") throw new Error("video fixture is missing");
  for (let speed = 1.25; speed <= 10; speed += 0.25) {
    plan = setMediaPlaybackSpeed(plan, video.id, speed);
  }
  const fastVideo = findItem(plan, video.id);
  expect(fastVideo).toMatchObject({ durationFrames: 8, settings: { sourceSpanFrames: 80 } });

  const restored = migrateV1(projectMigratedV2ToV1(plan));
  const restoredVideo = findItem(restored, video.id);
  expect(restoredVideo).toMatchObject({ durationFrames: 8, settings: { sourceSpanFrames: 80 } });
  expect(
    setMediaPlaybackSpeed(restored, video.id, 1).items.find((item) => item.id === video.id),
  ).toMatchObject({ durationFrames: 80 });
});

it("keeps legacy zoom animation at least one frame when speeding up", () => {
  const plan = simplePlan();
  const video = findItem(plan, "video-one");
  if (video.type !== "video") throw new Error("video fixture is missing");
  video.settings.zoom = { from: 1, to: 1.2, durationFrames: 2 };
  const changed = setMediaPlaybackSpeed(plan, video.id, 10);
  const changedVideo = findItem(changed, video.id);
  if (changedVideo.type !== "video") throw new Error("changed video fixture is missing");
  expect(changedVideo.durationFrames).toBe(10);
  expect(changedVideo.settings.zoom?.durationFrames).toBe(1);
});

it("converts a source-in trim offset to timeline frames before trimming zoom", () => {
  const plan = simplePlan();
  const video = findItem(plan, "video-one");
  if (video.type !== "video") throw new Error("video fixture is missing");
  video.settings.speed = 2;
  video.settings.zoomAnimation = {
    keyframes: [
      { frame: 0, magnification: 1, pivot: { x: 0.5, y: 0.5 }, interpolation: "linear" },
      { frame: 100, magnification: 2, pivot: { x: 0.5, y: 0.5 }, interpolation: "hold" },
    ],
  };
  const original = video.settings.zoomAnimation;
  const trimmed = setMediaSourceStartFrame(plan, video.id, 30);
  const trimmedVideo = findItem(trimmed, video.id);
  if (trimmedVideo.type !== "video" || !trimmedVideo.settings.zoomAnimation)
    throw new Error("trimmed zoom animation is missing");
  expect(trimmedVideo.durationFrames).toBe(90);
  expect(evaluateZoomAnimation(trimmedVideo.settings.zoomAnimation, 20)?.magnification).toBeCloseTo(
    evaluateZoomAnimation(original, 30)!.magnification,
  );
});

it("rounds sped-up duration to keep the source trim within one frame", () => {
  const plan = simplePlan();
  const changed = setMediaPlaybackSpeed(plan, "audio-one", 6);
  const audio = findItem(changed, "audio-one");
  if (audio.type !== "audio") throw new Error("audio fixture is missing");
  expect(audio).toMatchObject({ durationFrames: 16, settings: { speed: 6 } });
  expect(
    audio.sourceStartFrame + audio.durationFrames * (audio.settings.speed ?? 1),
  ).toBeLessThanOrEqual(5 + 100 + 1);
});

function findItem(plan: EditPlanV2, id: string) {
  const item = plan.items.find((candidate) => candidate.id === id);
  if (!item) throw new Error(`アイテムが見つかりません: ${id}`);
  return item;
}

function simplePlan(): EditPlanV2 {
  const plan = parseV2({
    schemaVersion: 2,
    id: "generic-link",
    fps: 30,
    style: "default",
    tracks: [
      { id: "video", type: "video", order: 0, visible: true, locked: false },
      { id: "audio", type: "audio", order: 1, visible: true, locked: false, gain: 1, muted: false },
    ],
    items: [
      {
        id: "video-one",
        trackId: "video",
        type: "video",
        asset: "assets/video.mp4",
        sourceStartFrame: 10,
        startFrame: 0,
        durationFrames: 100,
        groupId: "generic-group",
        settings: { framing },
      },
      {
        id: "audio-one",
        trackId: "audio",
        type: "audio",
        asset: "assets/audio.wav",
        sourceStartFrame: 5,
        startFrame: 0,
        durationFrames: 100,
        groupId: "generic-group",
        settings: { gain: 1 },
      },
    ],
  });
  return plan;
}

function dipPlan(): EditPlanV2 {
  return migrateV1({
    schemaVersion: 1,
    id: "trim-dip",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "dip-scene",
        type: "video",
        asset: "assets/dip-scene.mp4",
        durationFrames: 40,
        transitionOut: { type: "dip", durationFrames: 5 },
        framing,
      },
      {
        id: "last-scene",
        type: "video",
        asset: "assets/last-scene.mp4",
        durationFrames: 20,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
}

function ambiguousAutoPairPlan(): EditPlanV2 {
  const groupId = "shared-group";
  const video = (id: string) => ({
    id,
    trackId: "video",
    type: "video" as const,
    asset: "assets/shared.mp4",
    sourceStartFrame: 10,
    startFrame: 0,
    durationFrames: 90,
    groupId,
    settings: { framing, sourceAudio: { hasAudio: true, gain: 1 } },
  });
  const audio = (id: string, sourceVideoItemId: string) => ({
    id,
    trackId: "audio",
    type: "audio" as const,
    asset: "assets/shared.mp4",
    sourceVideoItemId,
    sourceStartFrame: 10,
    startFrame: 0,
    durationFrames: 90,
    groupId,
    settings: { gain: 1 },
  });
  const plan = parseV2({
    schemaVersion: 2,
    id: "ambiguous-pair",
    fps: 30,
    style: "default",
    tracks: [
      { id: "video", type: "video", order: 0, visible: true, locked: false },
      { id: "audio", type: "audio", order: 1, visible: true, locked: false, gain: 1, muted: false },
    ],
    items: [video("video-one"), audio("audio-one", "video-one")],
  });
  plan.items.push(video("video-two"), audio("audio-two", "video-two"));
  return plan;
}

function uniqueAutoPairPlan(): EditPlanV2 {
  const ambiguous = ambiguousAutoPairPlan();
  ambiguous.items = ambiguous.items.filter(
    (item) => item.id === "video-one" || item.id === "audio-one",
  );
  return parseV2(ambiguous);
}

function repeatedAssetAutoPairPlan(): EditPlanV2 {
  const plan = uniqueAutoPairPlan();
  const firstVideo = findItem(plan, "video-one");
  const firstAudio = findItem(plan, "audio-one");
  const video = structuredClone(firstVideo);
  const audio = structuredClone(firstAudio);
  video.id = "video-two";
  video.groupId = "shared-asset-link-two";
  video.startFrame = 120;
  audio.id = "audio-two";
  audio.groupId = "shared-asset-link-two";
  audio.startFrame = 120;
  if (audio.type !== "audio") throw new Error("expected audio");
  audio.sourceVideoItemId = video.id;
  plan.items.push(video, audio);
  return parseV2(plan);
}

function legacyPlanWithGroupedNarration(): EditPlanV2 {
  const plan = legacyPlan();
  const secondWrapper = plan.legacyV1!.sceneWrappers[1]!;
  const secondBase = findItem(plan, secondWrapper.baseItemId);
  if (!secondBase.groupId) throw new Error("grouped base item has no group id");
  const order = Math.max(...plan.tracks.map((track) => track.order)) + 1;
  plan.tracks.push({
    id: "audio-voice",
    type: "audio",
    order,
    visible: true,
    locked: false,
    gain: 1,
    muted: false,
  });
  plan.items.push({
    id: "linked-narration",
    trackId: "audio-voice",
    type: "audio",
    asset: "assets/narration.wav",
    startFrame: secondBase.startFrame + 10,
    durationFrames: 30,
    sourceStartFrame: 0,
    groupId: secondBase.groupId,
    settings: { gain: 1 },
  });
  plan.legacyV1!.audioItems.voiceItemId = "linked-narration";
  plan.legacyV1!.trackOrderIds = [...plan.tracks]
    .sort((left, right) => left.order - right.order)
    .map((track) => track.id);
  return parseV2(plan);
}

it("changes source-in while preserving the exclusive source-out and does not mutate the plan", () => {
  const plan = simplePlan();
  const before = structuredClone(plan);
  const next = setMediaSourceStartFrame(plan, "video-one", 20);

  expect(findItem(next, "video-one")).toMatchObject({
    sourceStartFrame: 20,
    durationFrames: 90,
  });
  expect(plan).toEqual(before);
  expect(next).not.toBe(plan);
});

it("uses an exclusive source-out and rejects empty, negative, or fractional ranges", () => {
  const plan = simplePlan();
  const trimmed = setMediaSourceEndFrame(plan, "video-one", 75);
  expect(findItem(trimmed, "video-one")).toMatchObject({
    sourceStartFrame: 10,
    durationFrames: 65,
  });

  expect(() => setMediaSourceEndFrame(plan, "video-one", 10)).toThrow(/素材終端/);
  expect(() => setMediaSourceEndFrame(plan, "video-one", -1)).toThrow(/整数フレーム/);
  expect(() => setMediaSourceStartFrame(plan, "video-one", 10.5)).toThrow(/整数フレーム/);
  expect(() => setMediaSourceStartFrame(plan, "video-one", 110)).toThrow(/素材終端/);
});

it("keeps rounded source-out edits within one frame of the selected range", () => {
  const plan = simplePlan();
  const video = findItem(plan, "video-one");
  if (video.type !== "video") throw new Error("video fixture is missing");
  video.settings.speed = 6;
  const trimmed = setMediaSourceEndFrame(plan, video.id, 75);
  expect(trimmed.items.find((item) => item.id === video.id)).toMatchObject({
    sourceStartFrame: 10,
    durationFrames: 11,
    settings: { speed: 6 },
  });
  expect(10 + 11 * 6).toBeLessThanOrEqual(75 + 1);
});

it("keeps the exact source-out when source-in changes after a rounded speed trim", () => {
  const plan = simplePlan();
  const video = findItem(plan, "video-one");
  if (video.type !== "video") throw new Error("video fixture is missing");
  video.settings.speed = 6;
  const sourceOutSet = setMediaSourceEndFrame(plan, video.id, 75);
  const movedIn = setMediaSourceStartFrame(sourceOutSet, video.id, 20);
  expect(findItem(movedIn, video.id)).toMatchObject({
    sourceStartFrame: 20,
    durationFrames: 9,
    settings: { sourceSpanFrames: 55 },
  });
});

it("preserves the zoom animation when source-out is shortened to 40 frames", () => {
  const current = simplePlan();
  const video = findItem(current, "video-one");
  if (video.type !== "video") throw new Error("動画アイテムがありません");
  video.settings.zoomAnimation = {
    keyframes: [
      { frame: 0, magnification: 1, pivot: { x: 0.2, y: 0.3 }, interpolation: "linear" },
      { frame: 60, magnification: 2, pivot: { x: 0.8, y: 0.7 }, interpolation: "hold" },
    ],
  };
  const original = video.settings.zoomAnimation;

  const trimmed = setMediaSourceEndFrame(current, video.id, 50);
  const resized = findItem(trimmed, video.id);
  if (resized.type !== "video" || !resized.settings.zoomAnimation)
    throw new Error("トリム後のズームアニメーションがありません");
  expect(resized.durationFrames).toBe(40);
  expect(resized.settings.zoomAnimation.keyframes.at(-1)?.frame).toBe(40);
  for (let frame = 0; frame <= 40; frame += 1) {
    const actual = evaluateZoomAnimation(resized.settings.zoomAnimation, frame)!;
    const expected = evaluateZoomAnimation(original, frame)!;
    expect(actual.magnification).toBeCloseTo(expected.magnification, 12);
    expect(actual.pivot.x).toBeCloseTo(expected.pivot.x, 12);
    expect(actual.pivot.y).toBeCloseTo(expected.pivot.y, 12);
  }
});

it("keeps the initial zoom state when source-out precedes the first keyframe", () => {
  const current = simplePlan();
  const video = findItem(current, "video-one");
  if (video.type !== "video") throw new Error("動画アイテムがありません");
  video.settings.zoomAnimation = {
    keyframes: [
      { frame: 50, magnification: 1.2, pivot: { x: 0.2, y: 0.3 }, interpolation: "linear" },
      { frame: 60, magnification: 1.5, pivot: { x: 0.8, y: 0.7 }, interpolation: "hold" },
    ],
  };

  const trimmed = setMediaSourceEndFrame(current, video.id, 50);
  const resized = findItem(trimmed, video.id);
  if (resized.type !== "video" || !resized.settings.zoomAnimation)
    throw new Error("トリム後のズームアニメーションがありません");
  expect(resized.durationFrames).toBe(40);
  expect(resized.settings.zoomAnimation.keyframes).toEqual([
    { frame: 0, magnification: 1.2, pivot: { x: 0.2, y: 0.3 }, interpolation: "linear" },
    { frame: 40, magnification: 1.2, pivot: { x: 0.2, y: 0.3 }, interpolation: "hold" },
  ]);
});

it("preserves the retained zoom animation when source-in advances by 20 frames", () => {
  const current = simplePlan();
  const video = findItem(current, "video-one");
  if (video.type !== "video") throw new Error("動画アイテムがありません");
  video.sourceStartFrame = 0;
  video.durationFrames = 60;
  video.settings.zoomAnimation = {
    keyframes: [
      { frame: 0, magnification: 1, pivot: { x: 0.2, y: 0.3 }, interpolation: "linear" },
      { frame: 60, magnification: 2, pivot: { x: 0.8, y: 0.7 }, interpolation: "hold" },
    ],
  };
  const original = video.settings.zoomAnimation;

  const trimmed = setMediaSourceStartFrame(current, video.id, 20);
  const resized = findItem(trimmed, video.id);
  if (resized.type !== "video" || !resized.settings.zoomAnimation)
    throw new Error("トリム後のズームアニメーションがありません");
  expect(resized).toMatchObject({ sourceStartFrame: 20, durationFrames: 40 });
  expect(resized.settings.zoomAnimation.keyframes[0]?.frame).toBe(0);
  expect(resized.settings.zoomAnimation.keyframes.at(-1)?.frame).toBe(40);
  for (let frame = 0; frame <= 40; frame += 1) {
    const actual = evaluateZoomAnimation(resized.settings.zoomAnimation, frame)!;
    const expected = evaluateZoomAnimation(original, frame + 20)!;
    expect(actual.magnification).toBeCloseTo(expected.magnification, 12);
    expect(actual.pivot.x).toBeCloseTo(expected.pivot.x, 12);
    expect(actual.pivot.y).toBeCloseTo(expected.pivot.y, 12);
  }
});

it("preserves curved zoom values after source-in advances into the curve", () => {
  const current = simplePlan();
  const video = findItem(current, "video-one");
  if (video.type !== "video") throw new Error("動画アイテムがありません");
  video.sourceStartFrame = 0;
  video.durationFrames = 60;
  video.settings.zoomAnimation = {
    keyframes: [
      {
        frame: 0,
        magnification: 1,
        pivot: { x: 0.2, y: 0.3 },
        interpolation: "curve",
        curve: 0.5,
      },
      { frame: 60, magnification: 2, pivot: { x: 0.8, y: 0.7 }, interpolation: "hold" },
    ],
  };
  const original = video.settings.zoomAnimation;

  const trimmed = setMediaSourceStartFrame(current, video.id, 20);
  const resized = findItem(trimmed, video.id);
  if (resized.type !== "video" || !resized.settings.zoomAnimation)
    throw new Error("トリム後のズームアニメーションがありません");
  for (let frame = 0; frame <= 40; frame += 1) {
    const actual = evaluateZoomAnimation(resized.settings.zoomAnimation, frame)!;
    const expected = evaluateZoomAnimation(original, frame + 20)!;
    expect(actual.magnification).toBeCloseTo(expected.magnification, 12);
    expect(actual.pivot.x).toBeCloseTo(expected.pivot.x, 12);
    expect(actual.pivot.y).toBeCloseTo(expected.pivot.y, 12);
  }
});

it("synchronizes an auto-linked video/audio pair and rejects edits when either peer track is locked", () => {
  const plan = legacyPlan();
  const wrapper = plan.legacyV1!.sceneWrappers[0]!;
  const audio = findItem(plan, wrapper.sourceAudioItemId!);
  const trimmed = setMediaSourceEndFrame(plan, wrapper.baseItemId, 80);

  expect(findItem(trimmed, wrapper.baseItemId)).toMatchObject({
    sourceStartFrame: 10,
    durationFrames: 70,
  });
  expect(findItem(trimmed, audio.id)).toMatchObject({ sourceStartFrame: 10, durationFrames: 70 });

  const lockedPeer = structuredClone(plan);
  const audioTrack = lockedPeer.tracks.find((track) => track.id === audio.trackId);
  if (!audioTrack || audioTrack.type !== "audio") throw new Error("動画音声トラックがありません");
  audioTrack.locked = true;
  expect(() => setMediaSourceEndFrame(lockedPeer, wrapper.baseItemId, 80)).toThrow(/ロック中/);
});

it("rejects shortening a linked video/audio pair when its audio fades no longer fit", () => {
  const plan = uniqueAutoPairPlan();
  const audioId = "audio-one";
  const firstFade = setAudioFadeFrames(plan, audioId, "fadeInFrames", 20);
  const faded = setAudioFadeFrames(firstFade, audioId, "fadeOutFrames", 20);
  const before = structuredClone(faded);

  expect(() => setMediaSourceEndFrame(faded, "video-one", 40)).toThrow(
    /フェードを調整してから尺を短くしてください/,
  );
  expect(faded).toEqual(before);
  expect(findItem(faded, "video-one")).toMatchObject({ durationFrames: 90 });
  expect(findItem(faded, audioId)).toMatchObject({ durationFrames: 90 });
  expect(findItem(faded, audioId)).toMatchObject({
    settings: { fadeInFrames: 20, fadeOutFrames: 20 },
  });

  const locked = structuredClone(faded);
  const audioTrack = locked.tracks.find((track) => track.id === "audio");
  if (!audioTrack || audioTrack.type !== "audio") throw new Error("音声トラックがありません");
  audioTrack.locked = true;
  expect(() => setAudioFadeFrames(locked, audioId, "fadeInFrames", 10)).toThrow(/ロック中/);
});

it("adds, updates, and removes gain points while preserving strict frame order", () => {
  const plan = uniqueAutoPairPlan();
  const first = upsertAudioGainPoint(plan, "audio-one", {
    frame: 60,
    value: 0.4,
    interpolation: "curve",
    curve: 0.5,
  });
  const inserted = upsertAudioGainPoint(first, "audio-one", {
    frame: 20,
    value: 0.8,
    interpolation: "hold",
  });
  expect(findItem(inserted, "audio-one")).toMatchObject({
    settings: {
      gainPoints: [
        { frame: 20, value: 0.8, interpolation: "hold" },
        { frame: 60, value: 0.4, interpolation: "curve", curve: 0.5 },
      ],
    },
  });

  const updated = updateAudioGainPoint(inserted, "audio-one", 0, {
    frame: 20,
    value: 0.6,
    interpolation: "linear",
  });
  expect(findItem(updated, "audio-one")).toMatchObject({
    settings: {
      gainPoints: [
        { frame: 20, value: 0.6, interpolation: "linear" },
        { frame: 60, value: 0.4, interpolation: "curve", curve: 0.5 },
      ],
    },
  });
  const removed = removeAudioGainPoint(updated, "audio-one", 0);
  expect(findItem(removed, "audio-one")).toMatchObject({
    settings: { gainPoints: [{ frame: 60, value: 0.4, interpolation: "curve", curve: 0.5 }] },
  });

  const invalidOrder = structuredClone(inserted);
  expect(() =>
    updateAudioGainPoint(invalidOrder, "audio-one", 0, {
      frame: 70,
      value: 1,
      interpolation: "linear",
    }),
  ).toThrow(/昇順/);

  const locked = structuredClone(plan);
  const track = locked.tracks.find((candidate) => candidate.id === "audio");
  if (!track || track.type !== "audio") throw new Error("audio track is missing");
  track.locked = true;
  expect(() => setAudioGainPoints(locked, "audio-one", [])).toThrow(/ロック中/);
});

it("rejects trimming a linked pair when it would cut off an audio gain point", () => {
  const plan = uniqueAutoPairPlan();
  const withPoints = setAudioGainPoints(plan, "audio-one", [
    { frame: 20, value: 1, interpolation: "linear" },
    { frame: 80, value: 0.2, interpolation: "linear" },
  ]);
  const before = structuredClone(withPoints);

  expect(() => setMediaSourceEndFrame(withPoints, "video-one", 50)).toThrow(
    /音声クリップ尺の範囲内/,
  );
  expect(withPoints).toEqual(before);
  expect(findItem(withPoints, "video-one")).toMatchObject({ durationFrames: 90 });
  expect(findItem(withPoints, "audio-one")).toMatchObject({
    durationFrames: 90,
    settings: { gainPoints: [{ frame: 20 }, { frame: 80 }] },
  });
});

it("keeps a unique v2 auto-pair synchronized and still rejects a mismatched unique pair", () => {
  const plan = uniqueAutoPairPlan();
  const trimmed = setMediaSourceEndFrame(plan, "video-one", 60);
  expect(findItem(trimmed, "video-one")).toMatchObject({ durationFrames: 50 });
  expect(findItem(trimmed, "audio-one")).toMatchObject({ durationFrames: 50 });

  const mismatched = structuredClone(plan);
  const audio = findItem(mismatched, "audio-one");
  if (audio.type !== "audio") throw new Error("audio item is missing");
  audio.durationFrames -= 1;
  expect(() => parseV2(mismatched)).toThrow(/時刻と素材内開始位置を一致/);

  const noVideoCandidate = structuredClone(ambiguousAutoPairPlan());
  noVideoCandidate.items = noVideoCandidate.items.filter((item) => item.type === "audio");
  for (const item of noVideoCandidate.items) {
    if (item.type === "audio") delete item.sourceVideoItemId;
  }
  const audioTrimmed = setMediaSourceEndFrame(noVideoCandidate, "audio-one", 60);
  expect(findItem(audioTrimmed, "audio-one")).toMatchObject({ durationFrames: 50 });
  expect(findItem(audioTrimmed, "audio-two")).toMatchObject({ durationFrames: 90 });

  const manuallyUnlinked = uniqueAutoPairPlan();
  const manuallyUnlinkedAudio = findItem(manuallyUnlinked, "audio-one");
  if (manuallyUnlinkedAudio.type !== "audio") throw new Error("audio item is missing");
  delete manuallyUnlinkedAudio.sourceVideoItemId;
  const videoTrimmed = setMediaSourceEndFrame(manuallyUnlinked, "video-one", 60);
  expect(findItem(videoTrimmed, "video-one")).toMatchObject({ durationFrames: 50 });
  expect(findItem(videoTrimmed, "audio-one")).toMatchObject({ durationFrames: 90 });
});

it("keeps repeated uses of one asset independently editable when each pair is unique", () => {
  const plan = repeatedAssetAutoPairPlan();
  const trimmed = setMediaSourceEndFrame(plan, "video-two", 60);

  expect(findItem(trimmed, "video-one")).toMatchObject({ startFrame: 0, durationFrames: 90 });
  expect(findItem(trimmed, "audio-one")).toMatchObject({ startFrame: 0, durationFrames: 90 });
  expect(findItem(trimmed, "video-two")).toMatchObject({ startFrame: 120, durationFrames: 50 });
  expect(findItem(trimmed, "audio-two")).toMatchObject({ startFrame: 120, durationFrames: 50 });
});

it("keeps a legacy scene projectable while trimming children, transition, linked audio, and later scenes", () => {
  const plan = legacyPlan();
  const [first, second, third] = plan.legacyV1!.sceneWrappers;
  if (!first || !second || !third) throw new Error("legacy scene wrappers are missing");
  const sourceAudio = findItem(plan, first.sourceAudioItemId!);
  const firstLayer = findItem(plan, first.layerItemIds[0]!);
  const firstCaption = findItem(plan, first.captionItemIds[0]!);
  const firstTransition = findItem(plan, first.transitionOutItemId!);
  const secondBase = findItem(plan, second.baseItemId);
  const secondLayer = findItem(plan, second.layerItemIds[0]!);
  const secondCaption = findItem(plan, second.captionItemIds[0]!);
  const secondAudio = findItem(plan, second.sourceAudioItemId!);
  const secondTransition = findItem(plan, second.transitionOutItemId!);
  const thirdBase = findItem(plan, third.baseItemId);

  const trimmed = setMediaSourceEndFrame(plan, first.baseItemId, 80);

  expect(findItem(trimmed, first.baseItemId)).toMatchObject({ durationFrames: 70 });
  expect(findItem(trimmed, sourceAudio.id)).toMatchObject({
    durationFrames: 70,
    sourceStartFrame: 10,
  });
  expect(findItem(trimmed, firstLayer.id)).toMatchObject({ startFrame: 30, durationFrames: 40 });
  expect(findItem(trimmed, firstCaption.id)).toMatchObject({ startFrame: 40, durationFrames: 30 });
  expect(findItem(trimmed, firstTransition.id)).toMatchObject({
    startFrame: 50,
    durationFrames: 20,
  });
  expect(findItem(trimmed, secondBase.id)).toMatchObject({ startFrame: 50 });
  expect(findItem(trimmed, secondLayer.id)).toMatchObject({ startFrame: 70 });
  expect(findItem(trimmed, secondCaption.id)).toMatchObject({ startFrame: 80 });
  expect(findItem(trimmed, secondAudio.id)).toMatchObject({ startFrame: 50 });
  expect(findItem(trimmed, secondTransition.id)).toMatchObject({ startFrame: 145 });
  expect(findItem(trimmed, thirdBase.id)).toMatchObject({ startFrame: 150 });
  expect(findItem(trimmed, first.baseItemId)).toMatchObject({
    settings: { zoom: { durationFrames: 70 } },
  });
  expect(plan.items).not.toEqual(trimmed.items);
});

it("ripple-moves arbitrary group members with later legacy wrappers and honors their track locks", () => {
  const plan = legacyPlanWithGroupedNarration();
  const firstWrapper = plan.legacyV1!.sceneWrappers[0]!;
  const narration = findItem(plan, "linked-narration");
  expect(narration.startFrame).toBe(90);

  const trimmed = setMediaSourceEndFrame(plan, firstWrapper.baseItemId, 80);
  expect(findItem(trimmed, "linked-narration")).toMatchObject({ startFrame: 60 });

  const locked = structuredClone(plan);
  const narrationTrack = locked.tracks.find((track) => track.id === narration.trackId);
  if (!narrationTrack || narrationTrack.type !== "audio") {
    throw new Error("linked narration track is missing");
  }
  narrationTrack.locked = true;
  expect(() => setMediaSourceEndFrame(locked, firstWrapper.baseItemId, 80)).toThrow(/ロック中/);
});

it("rejects a scene shorter than its outgoing transition and leaves the input unchanged", () => {
  const plan = legacyPlan();
  const before = structuredClone(plan);
  const first = plan.legacyV1!.sceneWrappers[0]!;

  expect(() => setMediaSourceEndFrame(plan, first.baseItemId, 25)).toThrow(/切り替え効果/);
  expect(() => setMediaSourceEndFrame(plan, first.baseItemId, 50)).toThrow(/開始位置が範囲外/);
  expect(plan).toEqual(before);
});

it("trims legacy scenes in chronological order when wrapper storage is reversed", () => {
  const plan = legacyPlan();
  const first = plan.legacyV1!.sceneWrappers.find((wrapper) => wrapper.sourceSceneId === "first")!;
  const second = plan.legacyV1!.sceneWrappers.find(
    (wrapper) => wrapper.sourceSceneId === "second",
  )!;
  const third = plan.legacyV1!.sceneWrappers.find((wrapper) => wrapper.sourceSceneId === "third")!;
  plan.legacyV1!.sceneWrappers.reverse();

  const trimmed = setMediaSourceEndFrame(plan, first.baseItemId, 90);

  expect(findItem(trimmed, second.baseItemId).startFrame).toBe(60);
  expect(findItem(trimmed, third.baseItemId).startFrame).toBe(160);
});

it("bounds a legacy trim against an incoming slide transition", () => {
  const plan = legacyPlan();
  const first = plan.legacyV1!.sceneWrappers[0]!;
  const second = plan.legacyV1!.sceneWrappers[1]!;
  const transition = findItem(plan, first.transitionOutItemId!);
  if (transition.type !== "transition") throw new Error("transition is missing");
  transition.settings = { type: "slide-left" };
  plan.items = plan.items.filter(
    (item) => !second.layerItemIds.includes(item.id) && !second.captionItemIds.includes(item.id),
  );
  second.layerItemIds = [];
  second.captionItemIds = [];

  expect(() => setMediaSourceEndFrame(plan, second.baseItemId, 20)).toThrow(
    /前シーンの切り替え効果/,
  );
});

it("uses the dip edge length as the minimum scene duration", () => {
  const plan = dipPlan();
  const [first, second] = plan.legacyV1!.sceneWrappers;
  if (!first || !second) throw new Error("legacy scene wrappers are missing");
  const transitionId = first.transitionOutItemId!;

  const trimmed = setMediaSourceEndFrame(plan, first.baseItemId, 8);
  expect(findItem(trimmed, first.baseItemId)).toMatchObject({ durationFrames: 8 });
  expect(findItem(trimmed, transitionId)).toMatchObject({ startFrame: 3, durationFrames: 10 });
  expect(findItem(trimmed, second.baseItemId)).toMatchObject({ startFrame: 8 });
  expect(() => setMediaSourceEndFrame(plan, first.baseItemId, 5)).toThrow(/切り替え効果/);
});

it("clamps an incoming dip transition to the shortened project end and honors transition track lock", () => {
  const plan = dipPlan();
  const [first, second] = plan.legacyV1!.sceneWrappers;
  if (!first || !second) throw new Error("legacy scene wrappers are missing");
  const transitionId = first.transitionOutItemId!;

  const trimmed = setMediaSourceEndFrame(plan, second.baseItemId, 1);
  expect(findItem(trimmed, second.baseItemId)).toMatchObject({ durationFrames: 1 });
  expect(findItem(trimmed, transitionId)).toMatchObject({ startFrame: 35, durationFrames: 6 });

  const projected = projectMigratedV2ToV1(trimmed);
  expect(projected.scenes[0]!.durationFrames).toBe(40);
  expect(projected.scenes[1]!.durationFrames).toBe(1);

  const locked = structuredClone(plan);
  const transitionTrack = locked.tracks.find((track) => track.id === "transitions");
  if (!transitionTrack) throw new Error("transitions track is missing");
  transitionTrack.locked = true;
  expect(() => setMediaSourceEndFrame(locked, second.baseItemId, 1)).toThrow(/ロック中/);
});

it("rejects a layer trim that would extend beyond its owning legacy scene", () => {
  const plan = legacyPlan();
  const layerId = plan.legacyV1!.sceneWrappers[0]!.layerItemIds[0]!;
  const layer = findItem(plan, layerId);
  if (layer.type !== "video") throw new Error("動画レイヤーがありません");

  expect(() => setMediaSourceStartFrame(plan, layerId, 40)).toThrow(/所有するシーン/);
});

it("does not propagate source trims to generic group members", () => {
  const plan = simplePlan();
  const trimmed = setMediaSourceEndFrame(plan, "video-one", 75);

  expect(findItem(trimmed, "video-one")).toMatchObject({ durationFrames: 65 });
  expect(findItem(trimmed, "audio-one")).toMatchObject({
    sourceStartFrame: 5,
    durationFrames: 100,
  });
});

it("uses explicit references to trim the correct pair when a group reuses one source", () => {
  const plan = ambiguousAutoPairPlan();
  const firstTrim = setMediaSourceEndFrame(plan, "video-one", 60);
  expect(findItem(firstTrim, "video-one")).toMatchObject({ durationFrames: 50 });
  expect(findItem(firstTrim, "audio-one")).toMatchObject({ durationFrames: 50 });
  expect(findItem(firstTrim, "video-two")).toMatchObject({ durationFrames: 90 });
  expect(findItem(firstTrim, "audio-two")).toMatchObject({ durationFrames: 90 });

  const secondTrim = setMediaSourceEndFrame(firstTrim, "audio-two", 80);
  expect(findItem(secondTrim, "video-two")).toMatchObject({ durationFrames: 70 });
  expect(findItem(secondTrim, "audio-two")).toMatchObject({ durationFrames: 70 });
  expect(findItem(secondTrim, "video-one")).toMatchObject({ durationFrames: 50 });
  expect(findItem(secondTrim, "audio-one")).toMatchObject({ durationFrames: 50 });
});

it("supports source-in and source-out edits on standalone audio items", () => {
  const plan = setAudioGainPoints(simplePlan(), "audio-one", [
    { frame: 10, value: 0.8, interpolation: "linear" },
  ]);
  const movedIn = setMediaSourceStartFrame(plan, "audio-one", 25);
  expect(findItem(movedIn, "audio-one")).toMatchObject({
    sourceStartFrame: 25,
    durationFrames: 80,
    settings: { gainPoints: [{ frame: 10, value: 0.8, interpolation: "linear" }] },
  });

  const movedOut = setMediaSourceEndFrame(movedIn, "audio-one", 65);
  expect(findItem(movedOut, "audio-one")).toMatchObject({
    sourceStartFrame: 25,
    durationFrames: 40,
    settings: { gainPoints: [{ frame: 10, value: 0.8, interpolation: "linear" }] },
  });
});

function incomingCrossfadePlan(): EditPlanV2 {
  return migrateV1({
    schemaVersion: 1,
    id: "trim-incoming-crossfade",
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
        id: "second",
        type: "video",
        asset: "assets/second.mp4",
        durationFrames: 100,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
}

function musicPlan(musicDurationFrames?: number): EditPlanV2 {
  return migrateV1({
    schemaVersion: 1,
    id: "trim-music",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "music-scene",
        type: "video",
        asset: "assets/music-scene.mp4",
        durationFrames: 100,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
    audio: {
      music: {
        asset: "assets/bgm.wav",
        startFrame: 0,
        sourceStartFrame: 0,
        volume: 0.8,
        ...(musicDurationFrames === undefined ? {} : { durationFrames: musicDurationFrames }),
      },
    },
  });
}

it("rejects a main scene trim that leaves full-length categorized music beyond the new project end", () => {
  const plan = musicPlan();
  const before = structuredClone(plan);
  const wrapper = plan.legacyV1!.sceneWrappers[0]!;

  expect(() => setMediaSourceEndFrame(plan, wrapper.baseItemId, 70)).toThrow(/音声クリップ/);
  expect(plan).toEqual(before);
  expect(() => projectMigratedV2ToV1(plan)).not.toThrow();
});

it("allows a main scene trim when categorized music fits within the new project end", () => {
  const plan = musicPlan(50);
  const wrapper = plan.legacyV1!.sceneWrappers[0]!;

  const trimmed = setMediaSourceEndFrame(plan, wrapper.baseItemId, 70);
  expect(findItem(trimmed, wrapper.baseItemId)).toMatchObject({ durationFrames: 70 });
  expect(findItem(trimmed, plan.legacyV1!.audioItems.musicItemId!)).toMatchObject({
    startFrame: 0,
    durationFrames: 50,
  });
  expect(() => projectMigratedV2ToV1(trimmed)).not.toThrow();
});

it("rejects a direct music trim that would leave the clip beyond the project end", () => {
  const plan = musicPlan(50);
  const musicId = plan.legacyV1!.audioItems.musicItemId!;
  const before = structuredClone(plan);

  expect(() => setMediaSourceEndFrame(plan, musicId, 120)).toThrow(/音声範囲|音声クリップ/);
  expect(plan).toEqual(before);
});

it("allows a direct music trim that stays within the project end", () => {
  const plan = musicPlan(50);
  const musicId = plan.legacyV1!.audioItems.musicItemId!;

  const trimmed = setMediaSourceEndFrame(plan, musicId, 75);
  expect(findItem(trimmed, musicId)).toMatchObject({ durationFrames: 75 });
  expect(() => projectMigratedV2ToV1(trimmed)).not.toThrow();
});

it("rejects a scene trim that is no longer than the preceding scene's crossfade", () => {
  const plan = incomingCrossfadePlan();
  const [, second] = plan.legacyV1!.sceneWrappers;
  const before = structuredClone(plan);

  expect(findItem(plan, second!.baseItemId).startFrame).toBe(80);
  expect(() => setMediaSourceEndFrame(plan, second!.baseItemId, 5)).toThrow(
    /前シーンの切り替え効果/,
  );
  expect(plan).toEqual(before);
});

it("allows a scene trim that stays longer than the preceding scene's crossfade", () => {
  const plan = incomingCrossfadePlan();
  const [, second] = plan.legacyV1!.sceneWrappers;

  const trimmed = setMediaSourceEndFrame(plan, second!.baseItemId, 25);
  expect(findItem(trimmed, second!.baseItemId)).toMatchObject({ durationFrames: 25 });
  expect(() => projectMigratedV2ToV1(trimmed)).not.toThrow();
});
