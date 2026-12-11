import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vite-plus/test";
import {
  categorizedLegacyAudioExceedsProjectEnd,
  legacySceneTimelineEndFrame,
  legacyWrappersByTimelinePosition,
  migrateV1,
  parseV2,
  projectedSceneDurationFrames,
  type AudioSettingsV2,
  type EditPlanV2,
} from "./edit-plan-v2";

const projectIds = ["fixture-composite", "fixture-travel"];

it("normalizes reversed legacy wrapper storage into chronological order", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  const expected = plan.legacyV1!.sceneWrappers.map((wrapper) => wrapper.baseItemId);
  plan.legacyV1!.sceneWrappers.reverse();

  const parsed = parseV2(plan);
  expect(parsed.legacyV1!.sceneWrappers.map((wrapper) => wrapper.baseItemId)).toEqual(expected);
  expect(legacyWrappersByTimelinePosition(parsed).map((wrapper) => wrapper.baseItemId)).toEqual(
    expected,
  );
});

it("parses and preserves media playback speed and audio pitch preservation", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  const video = plan.items.find((item) => item.type === "video");
  const audio = plan.items.find((item) => item.type === "audio");
  if (video?.type !== "video" || audio?.type !== "audio") {
    throw new Error("media fixtures are missing");
  }
  video.settings.speed = 0.25;
  audio.settings.speed = 10;
  audio.settings.preservePitch = false;
  const parsed = parseV2(JSON.parse(JSON.stringify(plan)));
  expect(parsed.items.find((item) => item.id === video.id)).toMatchObject({
    settings: { speed: 0.25 },
  });
  expect(parsed.items.find((item) => item.id === audio.id)).toMatchObject({
    settings: { speed: 10, preservePitch: false },
  });

  const invalid = structuredClone(plan);
  const invalidVideo = invalid.items.find((item) => item.id === video.id);
  if (invalidVideo?.type !== "video") throw new Error("video fixture is missing");
  invalidVideo.settings.speed = 10.01;
  expect(() => parseV2(invalid)).toThrow(/0.25〜10/);
});

it("stores per-utterance generation metadata on strict V2 audio items", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  const trackId = "narration-generated";
  plan.tracks.push({
    id: trackId,
    type: "audio",
    order: 99,
    visible: true,
    locked: false,
    gain: 1,
    muted: false,
  });
  plan.items.push({
    id: "generated-utterance",
    trackId,
    type: "audio",
    asset: "assets/audio/generated.wav",
    startFrame: 30,
    durationFrames: 60,
    sourceStartFrame: 0,
    settings: {
      gain: 1,
      voiceGeneration: {
        engine: "elevenlabs",
        speaker: "Narrator",
        model: "eleven_multilingual_v2",
        voiceId: "voice-1",
        text: "Hello",
      },
    },
  });
  const parsed = parseV2(plan);
  const item = parsed.items.find((candidate) => candidate.id === "generated-utterance");
  expect(item?.type === "audio" ? item.settings.voiceGeneration : undefined).toEqual({
    engine: "elevenlabs",
    speaker: "Narrator",
    model: "eleven_multilingual_v2",
    voiceId: "voice-1",
    text: "Hello",
  });

  const secretMetadata = structuredClone(plan);
  const secretItem = secretMetadata.items.find(
    (candidate) => candidate.id === "generated-utterance",
  );
  if (secretItem?.type !== "audio" || !secretItem.settings.voiceGeneration)
    throw new Error("generated audio metadata is missing");
  (secretItem.settings.voiceGeneration as unknown as Record<string, unknown>).apiKey =
    "must not persist";
  expect(() => parseV2(secretMetadata)).toThrow();
  const unsupportedInstructions = structuredClone(plan);
  const unsupportedAudio = unsupportedInstructions.items.find(
    (candidate) => candidate.id === "generated-utterance",
  );
  if (unsupportedAudio?.type !== "audio" || !unsupportedAudio.settings.voiceGeneration)
    throw new Error("generated audio metadata is missing");
  (unsupportedAudio.settings.voiceGeneration as unknown as Record<string, unknown>).instructions =
    "whisper";
  expect(() => parseV2(unsupportedInstructions)).toThrow(/instructions/);

  const unknownModel = structuredClone(plan);
  const unknownModelAudio = unknownModel.items.find(
    (candidate) => candidate.id === "generated-utterance",
  );
  if (unknownModelAudio?.type !== "audio" || !unknownModelAudio.settings.voiceGeneration)
    throw new Error("generated audio metadata is missing");
  unknownModelAudio.settings.voiceGeneration.model = "unregistered-model";
  expect(() => parseV2(unknownModel)).toThrow(/未登録のElevenLabsモデル/);
  const credential = structuredClone(plan);
  const credentialAudio = credential.items.find(
    (candidate) => candidate.id === "generated-utterance",
  );
  if (credentialAudio?.type !== "audio" || !credentialAudio.settings.voiceGeneration)
    throw new Error("generated audio metadata is missing");
  credentialAudio.settings.voiceGeneration.voiceId = "voice sk_test_12345678901234567890";
  expect(() => parseV2(credential)).toThrow(/認証情報は設定できません/);
});

it("projects scene duration and categorized audio boundaries for legacy transition types", () => {
  for (const [type, expectedDuration] of [
    ["dip", 200],
    ["crossfade", 180],
    ["slide-left", 180],
  ] as const) {
    const plan = migrateV1({
      schemaVersion: 1,
      id: `audio-end-${type}`,
      fps: 30,
      style: "default",
      scenes: [
        {
          id: "first",
          type: "image",
          asset: "assets/first.png",
          durationFrames: 100,
          transitionOut: { type: "crossfade", durationFrames: 20 },
          framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
        },
        {
          id: "last",
          type: "image",
          asset: "assets/last.png",
          durationFrames: 100,
          transitionOut: { type: "cut", durationFrames: 0 },
          framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
        },
      ],
    });
    const audioTrackId = "audio-test";
    plan.tracks.push({
      id: audioTrackId,
      type: "audio",
      order: Math.max(...plan.tracks.map((track) => track.order)) + 1,
      visible: true,
      locked: false,
      gain: 1,
      muted: false,
    });
    plan.items.push({
      id: "music-test",
      trackId: audioTrackId,
      type: "audio",
      asset: "assets/music.wav",
      startFrame: 0,
      durationFrames: expectedDuration,
      sourceStartFrame: 0,
      settings: { gain: 1 },
    });
    plan.legacyV1!.audioItems.musicItemId = "music-test";
    const transition = plan.items.find((item) => item.type === "transition");
    if (!transition || transition.type !== "transition") throw new Error("transitionがありません");
    transition.settings =
      type === "dip"
        ? { type, edgeDurationFrames: 10 }
        : type === "crossfade"
          ? { type, animationDurationFrames: 20 }
          : { type };

    expect(projectedSceneDurationFrames(plan)).toBe(expectedDuration);
    const music = plan.items.find((item) => item.id === "music-test");
    if (!music || music.type !== "audio") throw new Error("music itemがありません");
    music.durationFrames = legacySceneTimelineEndFrame(plan);
    expect(categorizedLegacyAudioExceedsProjectEnd(plan)).toBe(false);
    music.durationFrames += 1;
    expect(categorizedLegacyAudioExceedsProjectEnd(plan)).toBe(true);
  }
});

it("keeps absolute legacy scene end separate from the contiguous V1 projection", () => {
  const plan = migrateV1({
    schemaVersion: 1,
    id: "absolute-scene-end",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "image",
        asset: "assets/first.png",
        durationFrames: 100,
        framing: centerFraming,
      },
      {
        id: "last",
        type: "image",
        asset: "assets/last.png",
        durationFrames: 100,
        framing: centerFraming,
      },
    ],
  });
  const [first, last] = plan.legacyV1!.sceneWrappers;
  if (!first || !last) throw new Error("legacy wrappers are missing");
  plan.items.find((item) => item.id === first.baseItemId)!.startFrame = 500;
  plan.items.find((item) => item.id === last.baseItemId)!.startFrame = 650;

  expect(projectedSceneDurationFrames(plan)).toBe(200);
  expect(legacySceneTimelineEndFrame(plan)).toBe(750);

  plan.items.find((item) => item.id === last.baseItemId)!.startFrame = 550;
  expect(legacySceneTimelineEndFrame(plan)).toBe(650);
});

const centerFraming = {
  landscape: { x: 0.5, y: 0.5 },
  portrait: { x: 0.5, y: 0.5 },
};

function readPlan(projectId: string): Record<string, unknown> {
  const file = path.join(process.env.VIDEO_STUDIO_TEST_ROOT ?? process.cwd(), "projects", projectId, "edit-plan.json");
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

function findItem(plan: EditPlanV2, id: string) {
  const item = plan.items.find((candidate) => candidate.id === id);
  if (!item) throw new Error(`アイテムが見つかりません: ${id}`);
  return item;
}

function sameSourceVideoGroup(): EditPlanV2 {
  const plan = migrateV1(readPlan("fixture-travel"));
  delete plan.legacyV1;
  const video = plan.items.find((item) => item.type === "video");
  if (!video || video.type !== "video") throw new Error("テスト用動画がありません");
  const groupId = "same-source-test-group";
  video.groupId = groupId;
  video.settings.sourceAudio = { hasAudio: true, gain: 1 };
  const secondVideo = structuredClone(video);
  secondVideo.id = "same-source-second-video";
  secondVideo.startFrame += secondVideo.durationFrames;
  plan.items.push(secondVideo);

  const order = Math.max(...plan.tracks.map((track) => track.order)) + 1;
  plan.tracks.push({
    id: "same-source-test-audio-track",
    type: "audio",
    order,
    visible: true,
    locked: false,
    gain: 1,
    muted: false,
  });
  plan.items.push({
    id: "same-source-test-audio",
    type: "audio",
    trackId: "same-source-test-audio-track",
    asset: video.asset,
    startFrame: video.startFrame,
    durationFrames: video.durationFrames,
    sourceStartFrame: video.sourceStartFrame,
    groupId,
    settings: { gain: 1 },
  });
  return plan;
}

it("migrates every current V1 project without mutating input and produces independent deterministic output", () => {
  for (const projectId of projectIds) {
    const input = readPlan(projectId);
    const before = JSON.stringify(input);
    const first = migrateV1(input);
    const second = migrateV1(input);

    expect(first).toEqual(second);
    expect(first.schemaVersion).toBe(2);
    expect(parseV2(first)).toEqual(first);
    expect(JSON.stringify(input)).toBe(before);
    expect(first).not.toBe(input);
    expect(first.items).not.toBe(input.scenes);
    expect(first.tracks.every((track) => track.visible && !track.locked)).toBe(true);
    expect(
      first.tracks
        .filter((track) => track.type === "audio")
        .every((track) => track.gain === 1 && !track.muted),
    ).toBe(true);

    const originalItemCount = first.items.length;
    first.items[0]!.startFrame += 1;
    expect(migrateV1(input).items).toHaveLength(originalItemCount);
  }
});

it("rejects prototype-related keys in effect parameters", () => {
  for (const key of ["__proto__", "constructor", "prototype"]) {
    const plan = migrateV1(readPlan("fixture-travel"));
    plan.tracks.push({
      id: "effects",
      type: "effect",
      order: Math.max(...plan.tracks.map((track) => track.order)) + 1,
      visible: true,
      locked: false,
    });
    plan.items.push({
      id: "unsafe-effect",
      trackId: "effects",
      type: "effect",
      startFrame: 0,
      durationFrames: 1,
      settings: {
        effectType: "glow",
        parameters: JSON.parse(`{"${key}":{"polluted":true}}`) as Record<string, never>,
      },
    });

    expect(() => parseV2(plan)).toThrow(/items\[\d+\]\.settings\.parameters/);
  }
});

it("validates clip-local zoom keyframes and keeps legacy zoom separate", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  delete plan.legacyV1;
  const video = plan.items.find((item) => item.type === "video");
  if (!video || video.type !== "video") throw new Error("テスト用動画がありません");
  delete video.settings.zoom;
  video.settings.zoomAnimation = {
    keyframes: [
      { frame: 0, magnification: 1, pivot: { x: 0.5, y: 0.5 }, interpolation: "linear" },
      {
        frame: video.durationFrames,
        magnification: 1.5,
        pivot: { x: 0.7, y: 0.3 },
        interpolation: "hold",
      },
    ],
  };

  expect(parseV2(plan).items.find((item) => item.id === video.id)).toMatchObject({
    settings: { zoomAnimation: video.settings.zoomAnimation },
  });
  video.settings.zoom = { from: 1, to: 1.1, durationFrames: 10 };
  expect(() => parseV2(plan)).toThrow(/zoomとzoomAnimationは同時に指定できません/);
  delete video.settings.zoom;
  video.settings.zoomAnimation.keyframes[1]!.frame = video.durationFrames + 1;
  expect(() => parseV2(plan)).toThrow(/durationFrames以下/);
  video.settings.zoomAnimation.keyframes[1]!.frame = 0;
  expect(() => parseV2(plan)).toThrow(/昇順で重複/);
  video.settings.zoomAnimation.keyframes[1]!.frame = 1.5;
  expect(() => parseV2(plan)).toThrow(/整数が必要/);
});

it("limits zoom animation keyframes to 512 with a path-specific error", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  delete plan.legacyV1;
  const video = plan.items.find((item) => item.type === "video");
  if (!video || video.type !== "video") throw new Error("テスト用動画がありません");
  delete video.settings.zoom;
  video.durationFrames = 512;
  const keyframes = (count: number) =>
    Array.from({ length: count }, (_, frame) => ({
      frame,
      magnification: 1,
      pivot: { x: 0.5, y: 0.5 },
      interpolation: "linear" as const,
    }));
  video.settings.zoomAnimation = { keyframes: keyframes(512) };

  expect(parseV2(plan).items.find((item) => item.id === video.id)).toMatchObject({
    settings: { zoomAnimation: { keyframes: { length: 512 } } },
  });

  video.settings.zoomAnimation.keyframes = keyframes(513);
  expect(() => parseV2(plan)).toThrow(
    /items\[.*\]\.settings\.zoomAnimation\.keyframes: ズームキーフレームは512個以下/,
  );
});

it("allows arbitrary same-source video and audio items in one group", () => {
  const plan = sameSourceVideoGroup();
  expect(parseV2(plan)).toEqual(plan);
  expect(parseV2(JSON.parse(JSON.stringify(plan)))).toEqual(plan);
});

it("rejects an explicit source-audio link that does not match its video", () => {
  const input = readPlan("fixture-travel");
  const scenes = structuredClone(input.scenes) as Array<Record<string, unknown>>;
  scenes[0]!.hasAudio = true;
  input.scenes = scenes;
  const plan = migrateV1(input);
  const audio = plan.items.find((item) => item.type === "audio" && item.sourceVideoItemId);
  if (!audio || audio.type !== "audio") throw new Error("動画音声ペアがありません");
  audio.startFrame += 1;
  expect(() => parseV2(plan)).toThrow(/自動動画音声ペアの時刻と素材内開始位置/);
});

it("preserves legacy wrapper order, layers, caption anchors, music length, and repeated asset references", () => {
  const composite = migrateV1(readPlan("fixture-composite"));
  expect(composite.legacyV1?.sceneWrappers).toHaveLength(2);
  expect(composite.legacyV1?.sceneWrappers[0]?.layerItemIds).toHaveLength(1);
  expect(
    composite.items.filter(
      (item) => item.type === "video" && item.asset === "assets/samples/generated-video.mp4",
    ),
  ).toHaveLength(3);

  const captions = migrateV1(readPlan("fixture-travel")).items.filter(
    (item) => item.type === "caption",
  );
  expect(captions.length).toBeGreaterThan(0);
  for (const caption of captions) {
    if (caption.type !== "caption") continue;
    expect(caption.settings.placement).toEqual({
      landscape: { mode: "legacy-v1" },
      portrait: { mode: "legacy-v1" },
    });
  }

  const travel = readPlan("fixture-travel");
  const scenes = travel.scenes as Array<Record<string, unknown>>;
  let expectedDuration = 0;
  for (const [index, scene] of scenes.entries()) {
    const transition = scene.transitionOut as
      | { type?: string; durationFrames?: number }
      | undefined;
    const duration = scene.durationFrames as number;
    expectedDuration += duration;
    if (transition?.type === "crossfade" && index < scenes.length - 1)
      expectedDuration -= transition.durationFrames ?? 0;
  }
  const music = migrateV1(travel).items.find(
    (item) => item.type === "audio" && item.id === "legacy-v1-audio-music-0",
  );
  expect(music?.durationFrames).toBe(expectedDuration);
});

it("fills partial v1 framing with centered defaults for each aspect", () => {
  const input = readPlan("fixture-composite");
  const scenes = structuredClone(input.scenes) as Array<Record<string, unknown>>;
  const firstScene = scenes[0]!;
  firstScene.framing = { landscape: { x: 0.2, y: 0.3 } };
  const firstLayer = (firstScene.layers as Array<Record<string, unknown>>)[0];
  if (!firstLayer) throw new Error("レイヤーがありません");
  firstLayer.framing = {};
  input.scenes = scenes;

  const result = migrateV1(input);
  const base = findItem(result, result.legacyV1!.sceneWrappers[0]!.baseItemId);
  const layer = findItem(result, result.legacyV1!.sceneWrappers[0]!.layerItemIds[0]!);

  if (base.type !== "video" && base.type !== "image")
    throw new Error("主映像アイテムではありません");
  if (layer.type !== "video" && layer.type !== "image")
    throw new Error("レイヤーアイテムではありません");
  expect(base.settings.framing).toEqual({
    landscape: { x: 0.2, y: 0.3 },
    portrait: { x: 0.5, y: 0.5 },
  });
  expect(layer.settings.framing).toEqual({
    landscape: { x: 0.5, y: 0.5 },
    portrait: { x: 0.5, y: 0.5 },
  });
});

it("migrates a video audio pair and dip transition without flattening scene timing", () => {
  const input = readPlan("fixture-travel");
  const scenes = structuredClone(input.scenes) as Array<Record<string, unknown>>;
  const firstScene = scenes[0]!;
  firstScene.hasAudio = true;
  firstScene.volume = 0.42;
  firstScene.transitionOut = { type: "dip", durationFrames: 6 };
  input.scenes = scenes;

  const result = migrateV1(input);
  const wrapper = result.legacyV1?.sceneWrappers[0];
  const base = findItem(result, wrapper!.baseItemId);
  const audio = result.items.find((item) => item.type === "audio" && item.groupId === base.groupId);
  const transition = result.items.find((item) => item.id === wrapper?.transitionOutItemId);

  if (base.type !== "video") throw new Error("映像アイテムが動画ではありません");
  expect(base.settings.sourceAudio).toEqual({ hasAudio: true, gain: 0.42 });
  expect(audio).toMatchObject({
    type: "audio",
    asset: base.asset,
    sourceVideoItemId: base.id,
    startFrame: base.startFrame,
    durationFrames: base.durationFrames,
    sourceStartFrame: base.sourceStartFrame,
    settings: { gain: 0.42 },
  });
  expect(base.groupId).toBe(audio?.groupId);
  expect(transition).toMatchObject({
    type: "transition",
    startFrame: base.startFrame + base.durationFrames - 6,
    durationFrames: 12,
    settings: { type: "dip", edgeDurationFrames: 6, targetTrackId: base.trackId },
  });
});

it("migrates unique linked audio pairs from unmarked v2 plans", () => {
  const input = readPlan("fixture-travel");
  const scenes = structuredClone(input.scenes) as Array<Record<string, unknown>>;
  scenes[0]!.hasAudio = true;
  input.scenes = scenes;

  const oldPlan = migrateV1(input);
  delete oldPlan.sourceAudioLinksVersion;
  const audio = oldPlan.items.find((item) => item.type === "audio" && item.sourceVideoItemId);
  if (!audio || audio.type !== "audio") throw new Error("動画音声ペアがありません");
  const videoId = audio.sourceVideoItemId!;
  delete audio.sourceVideoItemId;
  delete oldPlan.legacyV1;

  const migrated = parseV2(JSON.parse(JSON.stringify(oldPlan)));
  expect(migrated.sourceAudioLinksVersion).toBe(1);
  expect(migrated.items.find((item) => item.id === audio.id)).toMatchObject({
    sourceVideoItemId: videoId,
  });
});

it("allows a video-sourced audio item to unlink and edit timing independently", () => {
  const input = readPlan("fixture-travel");
  const scenes = structuredClone(input.scenes) as Array<Record<string, unknown>>;
  scenes[0]!.hasAudio = true;
  scenes[0]!.volume = 0.5;
  input.scenes = scenes;

  const migrated = migrateV1(input);
  const wrapper = migrated.legacyV1!.sceneWrappers[0]!;
  const video = findItem(migrated, wrapper.baseItemId);
  const audio = findItem(migrated, wrapper.sourceAudioItemId!);
  if (video.type !== "video" || audio.type !== "audio") throw new Error("映像/音声ペアが必要です");

  delete video.groupId;
  delete audio.groupId;
  delete audio.sourceVideoItemId;
  audio.startFrame += 3;
  audio.durationFrames -= 2;
  audio.sourceStartFrame += 1;

  const parsed = parseV2(migrated);
  const parsedAudio = findItem(parsed, audio.id);
  expect(parsedAudio).toMatchObject({
    type: "audio",
    asset: video.asset,
    startFrame: audio.startFrame,
    durationFrames: audio.durationFrames,
    sourceStartFrame: audio.sourceStartFrame,
  });
  expect(parsedAudio?.groupId).toBeUndefined();
});

it("allows a video-backed audio item to unlink and trim independently", () => {
  const input = readPlan("fixture-travel");
  const scenes = structuredClone(input.scenes) as Array<Record<string, unknown>>;
  scenes[0]!.hasAudio = true;
  input.scenes = scenes;

  const plan = migrateV1(input);
  const wrapper = plan.legacyV1!.sceneWrappers[0]!;
  const video = findItem(plan, wrapper.baseItemId);
  if (video.type !== "video") throw new Error("主映像アイテムが動画ではありません");
  const audio = plan.items.find((item) => item.type === "audio" && item.groupId === video.groupId);
  if (!audio || audio.type !== "audio") throw new Error("リンク音声がありません");

  const linkedPlan = structuredClone(plan);
  const linkedAudio = linkedPlan.items.find(
    (item) => item.type === "audio" && item.groupId === video.groupId,
  );
  if (!linkedAudio || linkedAudio.type !== "audio") throw new Error("リンク音声がありません");
  linkedAudio.startFrame += 1;
  expect(() => parseV2(linkedPlan)).toThrow(/時刻と素材内開始位置/);

  delete video.groupId;
  delete audio.groupId;
  delete audio.sourceVideoItemId;
  audio.startFrame = 6;
  audio.durationFrames = 24;
  audio.sourceStartFrame = 3;

  const parsed = parseV2(plan);
  expect(parsed.items.find((item) => item.id === audio.id)).toMatchObject({
    type: "audio",
    asset: video.asset,
    startFrame: 6,
    durationFrames: 24,
    sourceStartFrame: 3,
  });
});

it("allows video-backed audio in an arbitrary group without a linked source video", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  delete plan.legacyV1;
  const nextOrder = Math.max(...plan.tracks.map((track) => track.order)) + 1;
  plan.tracks.push(
    {
      id: "audio-independent",
      type: "audio",
      order: nextOrder,
      visible: true,
      locked: false,
      gain: 1,
      muted: false,
    },
    {
      id: "captions-independent",
      type: "caption",
      order: nextOrder + 1,
      visible: true,
      locked: false,
    },
  );
  plan.items.push(
    {
      id: "audio-unlinked",
      type: "audio",
      trackId: "audio-independent",
      asset: "assets/samples/generated-video.mp4",
      startFrame: 6,
      durationFrames: 24,
      sourceStartFrame: 3,
      groupId: "free-group",
      settings: { gain: 0.8 },
    },
    {
      id: "caption-grouped-with-audio",
      type: "caption",
      trackId: "captions-independent",
      startFrame: 6,
      durationFrames: 24,
      groupId: "free-group",
      settings: {
        text: "独立した音声",
        placement: { landscape: { mode: "legacy-v1" }, portrait: { mode: "legacy-v1" } },
      },
    },
  );

  const parsed = parseV2(plan);
  expect(parsed.items.find((item) => item.id === "audio-unlinked")).toMatchObject({
    type: "audio",
    asset: "assets/samples/generated-video.mp4",
    startFrame: 6,
    durationFrames: 24,
    sourceStartFrame: 3,
    groupId: "free-group",
  });
});

it("clips a migrated dip at the original timeline end", () => {
  const input = readPlan("fixture-composite");
  const scenes = structuredClone(input.scenes) as Array<Record<string, unknown>>;
  const firstScene = scenes[0]!;
  const lastScene = scenes[1]!;
  firstScene.durationFrames = 120;
  firstScene.transitionOut = { type: "dip", durationFrames: 30 };
  firstScene.layers = [];
  firstScene.captions = [];
  delete firstScene.zoom;
  lastScene.durationFrames = 10;
  lastScene.layers = [];
  lastScene.captions = [];
  delete lastScene.zoom;
  input.scenes = scenes;
  input.audio = null;

  const result = migrateV1(input);
  const transition = result.items.find((item) => item.type === "transition");

  expect(transition).toMatchObject({
    type: "transition",
    startFrame: 90,
    durationFrames: 40,
    settings: { type: "dip", edgeDurationFrames: 30 },
  });
  expect(Math.max(...result.items.map((item) => item.startFrame + item.durationFrames))).toBe(130);
});

it("clips every migrated crossfade scene item at the original timeline end", () => {
  const input = readPlan("fixture-composite");
  const scenes = structuredClone(input.scenes) as Array<Record<string, unknown>>;
  const firstScene = scenes[0]!;
  const lastScene = scenes[1]!;
  firstScene.durationFrames = 120;
  firstScene.transitionOut = { type: "crossfade", durationFrames: 30 };
  firstScene.hasAudio = true;
  firstScene.volume = 0.42;
  firstScene.zoom = { from: 1, to: 1.2, durationFrames: 120 };
  const layer = (firstScene.layers as Array<Record<string, unknown>>)[0]!;
  layer.startFrame = 80;
  layer.durationFrames = 40;
  (firstScene.layers as Array<Record<string, unknown>>).push({
    ...layer,
    id: "past-project-end",
    startFrame: 100,
    durationFrames: 20,
  });
  firstScene.captions = [{ text: "終端で切る", startFrame: 80, durationFrames: 40 }];
  lastScene.durationFrames = 10;
  lastScene.layers = [];
  lastScene.captions = [];
  delete lastScene.zoom;
  input.scenes = scenes;
  input.audio = null;

  const result = migrateV1(input);
  const wrapper = result.legacyV1!.sceneWrappers[0]!;
  const base = findItem(result, wrapper.baseItemId);
  const overlay = findItem(result, wrapper.layerItemIds[0]!);
  const audio = result.items.find((item) => item.type === "audio" && item.groupId === base.groupId);
  const caption = result.items.find((item) => item.type === "caption");
  const transition = findItem(result, wrapper.transitionOutItemId!);

  expect(base).toMatchObject({ startFrame: 0, durationFrames: 100 });
  if (base.type !== "video") throw new Error("主映像アイテムが動画ではありません");
  expect(base.settings.zoom).toEqual({ from: 1, to: 1.2, durationFrames: 120 });
  expect(overlay).toMatchObject({ startFrame: 80, durationFrames: 20 });
  expect(wrapper.sourceLayerIds).toEqual([layer.id]);
  expect(audio).toMatchObject({ startFrame: 0, durationFrames: 100 });
  expect(caption).toMatchObject({
    startFrame: 80,
    durationFrames: 20,
    settings: { animationDurationFrames: 40 },
  });
  expect(transition).toMatchObject({
    startFrame: 90,
    durationFrames: 10,
    settings: { type: "crossfade", animationDurationFrames: 30 },
  });
  const parsed = parseV2(result);
  expect(parsed).toEqual(result);
  const parsedCaption = findItem(parsed, caption!.id);
  expect(parsedCaption).toMatchObject({
    startFrame: 80,
    durationFrames: 20,
    settings: { animationDurationFrames: 40 },
  });
  const parsedTransition = findItem(parsed, transition.id);
  expect(parsedTransition).toMatchObject({
    startFrame: 90,
    durationFrames: 10,
    settings: { type: "crossfade", animationDurationFrames: 30 },
  });
  const parsedBase = findItem(parsed, base.id);
  if (parsedBase.type !== "video") throw new Error("主映像アイテムではありません");
  expect(parsedBase.settings.zoom).toEqual({ from: 1, to: 1.2, durationFrames: 120 });
  expect(Math.max(...result.items.map((item) => item.startFrame + item.durationFrames))).toBe(100);
});

it("validates v2 references, frame values, asset paths, effect values, and caption geometry", () => {
  const base = migrateV1(readPlan("fixture-travel"));

  const missingTrack = structuredClone(base);
  missingTrack.items[0]!.trackId = "missing-track";
  expect(() => parseV2(missingTrack)).toThrow(/trackId/);

  const badFrame = structuredClone(base);
  badFrame.items[0]!.startFrame = -1;
  expect(() => parseV2(badFrame)).toThrow(/startFrame/);

  const unsafeTimelineEnd = structuredClone(base);
  unsafeTimelineEnd.items[0]!.startFrame = Number.MAX_SAFE_INTEGER - 5;
  unsafeTimelineEnd.items[0]!.durationFrames = 10;
  expect(() => parseV2(unsafeTimelineEnd)).toThrow(/安全な整数/);

  const unsafeSourceEnd = structuredClone(base);
  const sourceMedia = unsafeSourceEnd.items.find(
    (item) => item.type === "video" || item.type === "image",
  );
  if (!sourceMedia || (sourceMedia.type !== "video" && sourceMedia.type !== "image"))
    throw new Error("映像アイテムがありません");
  sourceMedia.sourceStartFrame = Number.MAX_SAFE_INTEGER - 5;
  sourceMedia.durationFrames = 10;
  expect(() => parseV2(unsafeSourceEnd)).toThrow(/安全な整数/);

  const unsafeAsset = structuredClone(base);
  const visual = unsafeAsset.items.find((item) => item.type === "video" || item.type === "image");
  if (!visual || (visual.type !== "video" && visual.type !== "image"))
    throw new Error("映像アイテムがありません");
  visual.asset = "assets/../outside.mp4";
  expect(() => parseV2(unsafeAsset)).toThrow(/assets/);

  const unknownField = structuredClone(base) as EditPlanV2 & { unexpected?: boolean };
  unknownField.unexpected = true;
  expect(() => parseV2(unknownField)).toThrow(/未対応/);

  const effectPlan = structuredClone(base);
  delete effectPlan.legacyV1;
  effectPlan.tracks.push({
    id: "effects",
    type: "effect",
    order: 300,
    visible: true,
    locked: false,
  });
  effectPlan.items.push({
    id: "effect-test",
    type: "effect",
    trackId: "effects",
    startFrame: 0,
    durationFrames: 12,
    settings: { effectType: "blur", parameters: { radius: 4, enabled: true, curve: [0, 1] } },
  });
  expect(parseV2(effectPlan).items.at(-1)).toEqual(effectPlan.items.at(-1));

  const invalidEffect = structuredClone(effectPlan);
  const effect = invalidEffect.items.at(-1);
  if (!effect || effect.type !== "effect") throw new Error("effectアイテムがありません");
  effect.settings.parameters.radius = Number.NaN;
  expect(() => parseV2(invalidEffect)).toThrow(/有限/);

  const centerCaptionPlan = structuredClone(base);
  const caption = centerCaptionPlan.items.find((item) => item.type === "caption");
  if (!caption || caption.type !== "caption") throw new Error("字幕アイテムがありません");
  caption.settings.placement = {
    landscape: { mode: "center", x: 0.5, y: 0.8, width: 0.6, lineBreaks: [2] },
    portrait: { mode: "center", x: 0.5, y: 0.7, width: 0.8, lineBreaks: [] },
  };
  expect(parseV2(centerCaptionPlan).items.find((item) => item.id === caption.id)).toEqual({
    ...caption,
    settings: { ...caption.settings, narrationText: caption.settings.text },
  });

  const clippedCaption = structuredClone(centerCaptionPlan);
  const clipped = clippedCaption.items.find((item) => item.type === "caption");
  if (!clipped || clipped.type !== "caption") throw new Error("字幕アイテムがありません");
  clipped.settings.placement.landscape = {
    mode: "center",
    x: 0.1,
    y: 0.8,
    width: 0.4,
    lineBreaks: [],
  };
  expect(() => parseV2(clippedCaption)).toThrow(/画面内/);
});

it("defaults legacy caption narration to its body and validates independent narration text", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  const migrated = plan.items.find((item) => item.type === "caption");
  expect(migrated?.type === "caption" ? migrated.settings.narrationText : undefined).toBe(
    migrated?.type === "caption" ? migrated.settings.text : undefined,
  );

  const legacyV2 = structuredClone(plan);
  const caption = legacyV2.items.find((item) => item.type === "caption");
  if (!caption || caption.type !== "caption") throw new Error("字幕アイテムがありません");
  delete caption.settings.narrationText;
  expect(parseV2(legacyV2).items.find((item) => item.id === caption.id)).toMatchObject({
    settings: { text: caption.settings.text, narrationText: caption.settings.text },
  });

  caption.settings.narrationText = "読み上げだけを変更";
  expect(parseV2(legacyV2).items.find((item) => item.id === caption.id)).toMatchObject({
    settings: { text: caption.settings.text, narrationText: "読み上げだけを変更" },
  });
  caption.settings.narrationText = 42 as unknown as string;
  expect(() => parseV2(legacyV2)).toThrow(/settings\.narrationText/);
});

it("validates item-local caption style overrides", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  const caption = plan.items.find((item) => item.type === "caption");
  if (caption?.type !== "caption") throw new Error("caption fixture is invalid");
  caption.settings.style = {
    font: "Noto Sans JP",
    textColor: "#ffffff",
    backgroundColor: "rgba(0, 0, 0, 0.8)",
  };
  expect(parseV2(plan).items.find((item) => item.id === caption.id)).toMatchObject({
    settings: { style: caption.settings.style },
  });
  caption.settings.style.textColor = "url(javascript:alert(1))";
  expect(() => parseV2(plan)).toThrow(/settings\.style\.textColor/);
});

it("validates common caption style overrides and rejects unsafe font or color values", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  plan.captionStyle = {
    fontSize: 84,
    font: "Noto Sans JP",
    textColor: "#123456",
    backgroundColor: "rgba(10, 20, 30, 0.75)",
  };
  expect(parseV2(plan).captionStyle).toEqual(plan.captionStyle);

  const unsafeFont = structuredClone(plan);
  unsafeFont.captionStyle!.font = "serif; } body { display:none }";
  expect(() => parseV2(unsafeFont)).toThrow(/フォント名/);
  const invalidColor = structuredClone(plan);
  invalidColor.captionStyle!.textColor = "#12zz00";
  expect(() => parseV2(invalidColor)).toThrow(/RRGGBB/);
});

it("round trips independent speaker presets and rejects invalid or secret fields", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  plan.speakerPresets = [
    {
      id: "speaker-zundamon",
      displayName: "ずんだもん",
      voice: {
        engine: "elevenlabs",
        speaker: "ずんだもん",
        model: "eleven_multilingual_v2",
        voiceId: "voice-1",
        voiceSettings: { stability: 0.5 },
      },
      captionStyle: {
        font: "Noto Sans JP",
        textColor: "#00FF00",
        backgroundColor: "rgba(0, 0, 0, 0.75)",
      },
    },
  ];
  const parsed = parseV2(plan);
  expect(parsed.speakerPresets).toEqual(plan.speakerPresets);
  expect(parsed.speakerPresets).not.toBe(plan.speakerPresets);
  expect(parsed.speakerPresets?.[0]).not.toBe(plan.speakerPresets[0]);

  const invalidColor = structuredClone(plan);
  invalidColor.speakerPresets![0]!.captionStyle.textColor = "red";
  expect(() => parseV2(invalidColor)).toThrow(/RRGGBB/);
  const unsafeFont = structuredClone(plan);
  unsafeFont.speakerPresets![0]!.captionStyle.font = "serif; body { display:none }";
  expect(() => parseV2(unsafeFont)).toThrow(/フォント名/);
  const secret = structuredClone(plan) as EditPlanV2 & {
    speakerPresets: Array<Record<string, unknown>>;
  };
  secret.speakerPresets[0]!.apiKey = "secret";
  expect(() => parseV2(secret)).toThrow(/未対応の項目/);
  const oversized = structuredClone(plan);
  oversized.speakerPresets![0]!.displayName = "話者".repeat(51);
  expect(() => parseV2(oversized)).toThrow(/100文字以内/);
  const credential = structuredClone(plan);
  credential.speakerPresets![0]!.voice.voiceId = "voice sk_test_12345678901234567890";
  expect(() => parseV2(credential)).toThrow(/認証情報は設定できません/);
  const credentialInId = structuredClone(plan);
  credentialInId.speakerPresets![0]!.id = "sk_test_12345678901234567890";
  expect(() => parseV2(credentialInId)).toThrow(/認証情報は設定できません/);
  const credentialInFont = structuredClone(plan);
  credentialInFont.speakerPresets![0]!.captionStyle.font = "sk_test_12345678901234567890";
  expect(() => parseV2(credentialInFont)).toThrow(/認証情報は設定できません/);
  for (const field of ["speaker", "model", "voiceId"] as const) {
    const emptyVoiceField = structuredClone(plan);
    emptyVoiceField.speakerPresets![0]!.voice[field] = "";
    expect(() => parseV2(emptyVoiceField)).toThrow(/文字列が必要です/);
  }
});

it("validates audio edge fades as nonnegative integer frames within the clip duration", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  const audio = plan.items.find((item) => item.type === "audio");
  if (!audio || audio.type !== "audio") throw new Error("音声アイテムがありません");

  audio.settings.fadeInFrames = 12;
  audio.settings.fadeOutFrames = 18;
  expect(parseV2(plan).items.find((item) => item.id === audio.id)).toMatchObject({
    settings: { gain: audio.settings.gain, fadeInFrames: 12, fadeOutFrames: 18 },
  });

  const negative = structuredClone(plan);
  const negativeAudio = negative.items.find((item) => item.type === "audio");
  if (!negativeAudio || negativeAudio.type !== "audio") throw new Error("音声アイテムがありません");
  negativeAudio.settings.fadeInFrames = -1;
  expect(() => parseV2(negative)).toThrow(/settings\.fadeInFrames/);

  const fractional = structuredClone(plan);
  const fractionalAudio = fractional.items.find((item) => item.type === "audio");
  if (!fractionalAudio || fractionalAudio.type !== "audio")
    throw new Error("音声アイテムがありません");
  fractionalAudio.settings.fadeOutFrames = 0.5;
  expect(() => parseV2(fractional)).toThrow(/settings\.fadeOutFrames/);

  const overlong = structuredClone(plan);
  const overlongAudio = overlong.items.find((item) => item.type === "audio");
  if (!overlongAudio || overlongAudio.type !== "audio") throw new Error("音声アイテムがありません");
  overlongAudio.settings.fadeInFrames = overlongAudio.durationFrames;
  overlongAudio.settings.fadeOutFrames = 1;
  expect(() => parseV2(overlong)).toThrow(/フェードの合計.*尺/);
});

it("enforces voice generation metadata limits and ElevenLabs setting ranges in saved V2 plans", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  const audio = plan.items.find((item) => item.type === "audio");
  if (!audio || audio.type !== "audio") throw new Error("音声アイテムがありません");
  audio.settings.voiceGeneration = {
    engine: "elevenlabs",
    speaker: "Narrator",
    model: "eleven_multilingual_v2",
    voiceId: "voice-id",
    text: "Hello",
    voiceSettings: {
      stability: 0.5,
      similarityBoost: 0.75,
      style: 0,
      useSpeakerBoost: true,
      speed: 1,
    },
  };
  expect(parseV2(plan).items.find((item) => item.id === audio.id)).toMatchObject({
    settings: { voiceGeneration: audio.settings.voiceGeneration },
  });
  for (const [field, value] of [
    ["speaker", "s".repeat(101)],
    ["model", "m".repeat(101)],
    ["voiceId", "v".repeat(257)],
    ["text", "x".repeat(5001)],
  ] as const) {
    const invalid = structuredClone(plan);
    const target = invalid.items.find((item) => item.type === "audio");
    if (!target || target.type !== "audio" || !target.settings.voiceGeneration)
      throw new Error("音声メタデータがありません");
    target.settings.voiceGeneration[field] = value;
    expect(() => parseV2(invalid)).toThrow(/voiceGeneration/);
  }
  const badSetting = structuredClone(plan);
  const target = badSetting.items.find((item) => item.type === "audio");
  if (!target || target.type !== "audio" || !target.settings.voiceGeneration?.voiceSettings)
    throw new Error("voiceSettingsがありません");
  target.settings.voiceGeneration.voiceSettings.speed = 1.3;
  expect(() => parseV2(badSetting)).toThrow(/0\.7〜1\.2/);
  const unsupportedV3Setting = structuredClone(plan);
  const v3Target = unsupportedV3Setting.items.find((item) => item.type === "audio");
  if (!v3Target || v3Target.type !== "audio" || !v3Target.settings.voiceGeneration?.voiceSettings)
    throw new Error("voiceSettingsがありません");
  v3Target.settings.voiceGeneration.model = "eleven_v3";
  expect(() => parseV2(unsupportedV3Setting)).toThrow(/eleven_v3/);
  const unsupportedV4Setting = structuredClone(plan);
  const v4Target = unsupportedV4Setting.items.find((item) => item.type === "audio");
  if (!v4Target || v4Target.type !== "audio" || !v4Target.settings.voiceGeneration?.voiceSettings)
    throw new Error("voiceSettingsがありません");
  v4Target.settings.voiceGeneration.model = "eleven_v4";
  v4Target.settings.voiceGeneration.voiceSettings.speed = 1;
  expect(() => parseV2(unsupportedV4Setting)).toThrow(/eleven_v4/);
  const supportedV4Setting = structuredClone(plan);
  const supportedV4Target = supportedV4Setting.items.find((item) => item.type === "audio");
  if (
    !supportedV4Target ||
    supportedV4Target.type !== "audio" ||
    !supportedV4Target.settings.voiceGeneration
  )
    throw new Error("voiceSettingsがありません");
  supportedV4Target.settings.voiceGeneration.model = "eleven_v4";
  supportedV4Target.settings.voiceGeneration.voiceSettings = {
    stability: 0.4,
    similarityBoost: 0.8,
  };
  expect(() => parseV2(supportedV4Setting)).not.toThrow();
  const unsupportedConversationalModel = structuredClone(plan);
  const conversationalTarget = unsupportedConversationalModel.items.find(
    (item) => item.type === "audio",
  );
  if (
    !conversationalTarget ||
    conversationalTarget.type !== "audio" ||
    !conversationalTarget.settings.voiceGeneration
  )
    throw new Error("音声メタデータがありません");
  conversationalTarget.settings.voiceGeneration.model = "eleven_v3_conversational";
  expect(() => parseV2(unsupportedConversationalModel)).toThrow(/eleven_v3_conversational/);
  const perCaption = structuredClone(plan);
  const caption = perCaption.items.find((item) => item.type === "caption");
  if (!caption || caption.type !== "caption") throw new Error("字幕アイテムがありません");
  caption.settings.voiceGeneration = structuredClone(audio.settings.voiceGeneration);
  expect(parseV2(perCaption).items.find((item) => item.id === caption.id)).toMatchObject({
    settings: { voiceGeneration: audio.settings.voiceGeneration },
  });
  const invalidCaptionSettings = structuredClone(perCaption);
  const invalidCaption = invalidCaptionSettings.items.find((item) => item.type === "caption");
  if (
    !invalidCaption ||
    invalidCaption.type !== "caption" ||
    !invalidCaption.settings.voiceGeneration?.voiceSettings
  )
    throw new Error("字幕のvoiceSettingsがありません");
  invalidCaption.settings.voiceGeneration.voiceSettings.speed = 1.3;
  expect(() => parseV2(invalidCaptionSettings)).toThrow(/voiceGeneration/);
});

it("validates clip-local gain points, interpolation modes, order, range, and HyperFrames expansion limits", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  const audio = plan.items.find((item) => item.type === "audio");
  if (!audio || audio.type !== "audio") throw new Error("音声アイテムがありません");
  audio.durationFrames = 600;
  audio.settings.gainPoints = [
    { frame: 0, value: 1, interpolation: "linear" },
    { frame: 300, value: 0.5, interpolation: "curve", curve: 0.4 },
    { frame: 600, value: 0, interpolation: "hold" },
  ];
  expect(parseV2(plan).items.find((item) => item.id === audio.id)).toMatchObject({
    settings: { gainPoints: audio.settings.gainPoints },
  });

  const invalidPlans: Array<[string, (settings: AudioSettingsV2) => void]> = [
    [
      "negative frame",
      (settings) => {
        settings.gainPoints![0]!.frame = -1;
      },
    ],
    [
      "outside clip",
      (settings) => {
        settings.gainPoints![0]!.frame = 601;
      },
    ],
    [
      "duplicate frame",
      (settings) => {
        settings.gainPoints![1]!.frame = 0;
      },
    ],
    [
      "unsorted frame",
      (settings) => {
        settings.gainPoints![1]!.frame = 500;
        settings.gainPoints![2]!.frame = 400;
      },
    ],
    [
      "negative value",
      (settings) => {
        settings.gainPoints![0]!.value = -0.1;
      },
    ],
    [
      "curve out of range",
      (settings) => {
        settings.gainPoints![1]!.curve = 1.1;
      },
    ],
    [
      "curve on linear",
      (settings) => {
        settings.gainPoints![0]!.curve = 0.5;
      },
    ],
    [
      "unknown interpolation",
      (settings) => {
        settings.gainPoints![0]!.interpolation = "ease" as "linear";
      },
    ],
  ];
  for (const [name, mutate] of invalidPlans) {
    const invalid = structuredClone(plan);
    const invalidAudio = invalid.items.find((item) => item.id === audio.id);
    if (!invalidAudio || invalidAudio.type !== "audio") throw new Error("音声アイテムがありません");
    mutate(invalidAudio.settings);
    expect(() => parseV2(invalid), name).toThrow(/items\[.*\]\.settings\.gainPoints/);
  }

  const tooMany = structuredClone(plan);
  const tooManyAudio = tooMany.items.find((item) => item.id === audio.id);
  if (!tooManyAudio || tooManyAudio.type !== "audio") throw new Error("音声アイテムがありません");
  tooManyAudio.settings.gainPoints = Array.from({ length: 513 }, (_, frame) => ({
    frame,
    value: 1,
    interpolation: "linear" as const,
  }));
  expect(() => parseV2(tooMany)).toThrow(/512個以下/);

  tooManyAudio.settings.gainPoints = Array.from({ length: 257 }, (_, frame) => ({
    frame,
    value: 1,
    interpolation: "hold" as const,
  }));
  expect(() => parseV2(tooMany)).toThrow(/書き出し時に512個以下/);
});

it("allows independent native items while keeping legacy metadata limited to its referenced tracks", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  const videoAsset = "assets/samples/native-test.mp4";
  const nativeTracks: EditPlanV2["tracks"] = [
    { id: "native-video", type: "video", order: 200, visible: true, locked: false },
    {
      id: "native-audio",
      type: "audio",
      order: 201,
      visible: true,
      locked: false,
      gain: 1,
      muted: false,
    },
    { id: "native-caption", type: "caption", order: 202, visible: true, locked: false },
    { id: "native-transition", type: "transition", order: 203, visible: true, locked: false },
    { id: "native-effect", type: "effect", order: 204, visible: true, locked: false },
  ];
  plan.tracks.push(...nativeTracks);
  plan.items.push(
    {
      id: "native-video-item",
      type: "video",
      trackId: "native-video",
      asset: videoAsset,
      startFrame: 30,
      durationFrames: 60,
      sourceStartFrame: 12,
      groupId: "native-av-link",
      settings: {
        framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
        sourceAudio: { hasAudio: true, gain: 0.8 },
      },
    },
    {
      id: "native-audio-item",
      type: "audio",
      trackId: "native-audio",
      asset: videoAsset,
      startFrame: 30,
      durationFrames: 60,
      sourceStartFrame: 12,
      groupId: "native-av-link",
      settings: { gain: 0.8 },
    },
    {
      id: "native-caption-item",
      type: "caption",
      trackId: "native-caption",
      startFrame: 32,
      durationFrames: 24,
      settings: {
        text: "native caption",
        narrationText: "native caption",
        placement: {
          landscape: { mode: "center", x: 0.5, y: 0.8, width: 0.6, lineBreaks: [] },
          portrait: { mode: "center", x: 0.5, y: 0.7, width: 0.8, lineBreaks: [] },
        },
      },
    },
    {
      id: "native-transition-item",
      type: "transition",
      trackId: "native-transition",
      startFrame: 35,
      durationFrames: 12,
      settings: { type: "slide-left", targetTrackId: "native-video" },
    },
    {
      id: "native-effect-item",
      type: "effect",
      trackId: "native-effect",
      startFrame: 35,
      durationFrames: 18,
      settings: { effectType: "blur", parameters: { radius: 3 } },
    },
  );

  const parsed = parseV2(plan);
  expect(parsed).toEqual(plan);
  expect(parsed.legacyV1?.trackOrderIds).toEqual(plan.legacyV1?.trackOrderIds);

  const oldNativeTransition = structuredClone(plan);
  const oldTransition = oldNativeTransition.items.find(
    (item) => item.id === "native-transition-item",
  );
  if (!oldTransition || oldTransition.type !== "transition") {
    throw new Error("native transition fixture is incomplete");
  }
  delete oldTransition.settings.targetTrackId;
  expect(
    parseV2(oldNativeTransition).items.find((item) => item.id === oldTransition.id),
  ).toMatchObject({ type: "transition", settings: { type: "slide-left" } });

  const invalidTarget = structuredClone(plan);
  const invalidTransition = invalidTarget.items.find(
    (item) => item.id === "native-transition-item",
  );
  if (!invalidTransition || invalidTransition.type !== "transition") {
    throw new Error("native transition fixture is incomplete");
  }
  invalidTransition.settings.targetTrackId = "native-audio";
  expect(() => parseV2(invalidTarget)).toThrow(/対象の映像トラックが必要です/);

  const duplicateOrder = structuredClone(plan);
  duplicateOrder.legacyV1!.trackOrderIds.push(duplicateOrder.legacyV1!.trackOrderIds[0]!);
  expect(() => parseV2(duplicateOrder)).toThrow(/trackOrderIds/);

  const nativeInLegacyOrder = structuredClone(plan);
  nativeInLegacyOrder.legacyV1!.trackOrderIds.push("native-video");
  expect(() => parseV2(nativeInLegacyOrder)).toThrow(/trackOrderIds/);

  const missingLegacyOrder = structuredClone(plan);
  missingLegacyOrder.legacyV1!.trackOrderIds.pop();
  expect(() => parseV2(missingLegacyOrder)).toThrow(/trackOrderIds/);
});

it("preserves independent caption animation timing when the visible caption is clipped", () => {
  const input40 = readPlan("fixture-composite");
  const scenes40 = structuredClone(input40.scenes) as Array<Record<string, unknown>>;
  scenes40[0]!.durationFrames = 120;
  scenes40[0]!.transitionOut = { type: "crossfade", durationFrames: 30 };
  scenes40[0]!.layers = [];
  scenes40[0]!.captions = [{ text: "40フレーム字幕", startFrame: 80, durationFrames: 40 }];
  scenes40[1]!.durationFrames = 10;
  scenes40[1]!.transitionOut = { type: "cut", durationFrames: 0 };
  scenes40[1]!.layers = [];
  scenes40[1]!.captions = [];
  input40.scenes = scenes40;

  const result40 = migrateV1(input40);
  const caption40 = result40.items.find((item) => item.type === "caption");
  expect(caption40).toMatchObject({
    startFrame: 80,
    durationFrames: 20,
    settings: { animationDurationFrames: 40 },
  });
  expect(() => parseV2(result40)).not.toThrow();

  const input20 = structuredClone(input40);
  (input20.scenes as Array<Record<string, unknown>>)[0]!.captions = [
    { text: "20フレーム字幕", startFrame: 80, durationFrames: 20 },
  ];
  const result20 = migrateV1(input20);
  const caption20 = result20.items.find((item) => item.type === "caption");
  expect(caption20).toMatchObject({
    startFrame: 80,
    durationFrames: 20,
  });
  if (!caption20 || caption20.type !== "caption") throw new Error("字幕がありません");
  expect(caption20.settings.animationDurationFrames).toBeUndefined();

  const nonClippedInput = structuredClone(input20);
  (nonClippedInput.scenes as Array<Record<string, unknown>>)[0]!.captions = [
    { text: "途中で終わる字幕", startFrame: 20, durationFrames: 20 },
  ];
  const nonClipped = migrateV1(nonClippedInput);
  const nonClippedCaption = nonClipped.items.find((item) => item.type === "caption");
  if (!nonClippedCaption || nonClippedCaption.type !== "caption")
    throw new Error("字幕がありません");
  nonClippedCaption.settings.animationDurationFrames = 40;
  expect(() => parseV2(nonClipped)).not.toThrow();

  const badCaption = structuredClone(result40);
  const badItem = badCaption.items.find((item) => item.type === "caption");
  if (!badItem || badItem.type !== "caption") throw new Error("字幕がありません");
  badItem.settings.animationDurationFrames = badItem.durationFrames - 1;
  expect(() => parseV2(badCaption)).toThrow(/表示尺より短くできません/);
});

it("returns a validated deep copy and rejects unknown v1 fields rather than dropping them", () => {
  const v2 = migrateV1(readPlan("fixture-travel"));
  const parsed = parseV2(v2);
  expect(parsed).not.toBe(v2);
  expect(parsed.items[0]).not.toBe(v2.items[0]);
  expect(parsed.items[0]?.settings).not.toBe(v2.items[0]?.settings);

  const legacy = readPlan("fixture-travel");
  (legacy.scenes as Array<Record<string, unknown>>)[0]!.unexpected = "preserve me";
  expect(() => migrateV1(legacy)).toThrow(/未対応/);
});

it("validates aspect-specific caption position, width, and manual line breaks", () => {
  const plan = migrateV1(readPlan("fixture-travel"));
  const caption = plan.items.find((item) => item.type === "caption");
  if (!caption || caption.type !== "caption") throw new Error("字幕がありません");
  caption.settings.placement.landscape = {
    mode: "center",
    x: 0.5,
    y: 0.72,
    width: 0.6,
    lineBreaks: [2],
  };
  caption.settings.placement.portrait = {
    mode: "center",
    x: 0.5,
    y: 0.65,
    width: 0.8,
    lineBreaks: [],
  };
  expect(parseV2(plan).items.find((item) => item.id === caption.id)).toMatchObject({
    settings: { placement: { landscape: { y: 0.72 }, portrait: { width: 0.8 } } },
  });
  const outside = structuredClone(plan);
  const outsideCaption = outside.items.find((item) => item.type === "caption");
  if (!outsideCaption || outsideCaption.type !== "caption") throw new Error("字幕がありません");
  outsideCaption.settings.placement.portrait = {
    mode: "center",
    x: 0.9,
    y: 0.65,
    width: 0.8,
    lineBreaks: [],
  };
  expect(() => parseV2(outside)).toThrow(/画面内/);
});
