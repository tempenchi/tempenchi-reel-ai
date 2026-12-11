import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vite-plus/test";
import { migrateV1, parseV2, type EditPlanV2 } from "./edit-plan-v2";
import { projectMigratedV2ToV1 } from "./project-v2-to-v1";
// @ts-expect-error The shared preview/CLI entry point remains JavaScript.
import { prepareRenderPlan } from "../../../scripts/project-utils.mjs";
import { renderPlanHtml } from "../../render-plan-html.mjs";
import {
  createClipPreviewPlan,
  createV1RenderPlan,
  createV2RenderPlan,
  type RenderScene,
  partitionV2RenderPlan,
  type RenderStyle,
} from "./render-plan";
import {
  addTimelineItem,
  linkTimelineItems,
  moveTimelineItem,
  resizeTimelineItem,
  setLegacySceneTransition,
  splitTimelineItem,
} from "./timeline-edit-operations";

const renderStyle: RenderStyle = {
  background: "#000",
  accent: "#fff",
  captionColor: "#fff",
  captionPlate: "#000",
  captionFont: "sans-serif",
  captionWeight: 700,
  captionOutline: "none",
  captionRadius: 0,
  titleFont: "sans-serif",
};

it("renders only the linked audio partner with a standalone video preview", () => {
  const plan = parseV2({
    schemaVersion: 2,
    id: "preview",
    fps: 30,
    style: "default",
    tracks: [
      { id: "video", type: "video", order: 0, visible: true, locked: false },
      { id: "audio", type: "audio", order: 1, visible: true, locked: false, gain: 1, muted: false },
      { id: "captions", type: "caption", order: 2, visible: true, locked: false },
    ],
    items: [
      {
        id: "video-item",
        trackId: "video",
        type: "video",
        asset: "assets/clip.mp4",
        sourceStartFrame: 0,
        startFrame: 30,
        durationFrames: 60,
        groupId: "linked-video-audio",
        settings: {
          framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
          sourceAudio: { hasAudio: true, gain: 1 },
          speed: 2,
        },
      },
      {
        id: "audio-item",
        trackId: "audio",
        type: "audio",
        asset: "assets/clip.mp4",
        sourceVideoItemId: "video-item",
        sourceStartFrame: 0,
        startFrame: 30,
        durationFrames: 60,
        groupId: "linked-video-audio",
        settings: { gain: 1, speed: 0.5, preservePitch: false },
      },
      {
        id: "unrelated-group-member",
        trackId: "captions",
        type: "caption",
        startFrame: 30,
        durationFrames: 60,
        groupId: "linked-video-audio",
        settings: {
          text: "not part of the audio pair",
          placement: { landscape: { mode: "legacy-v1" }, portrait: { mode: "legacy-v1" } },
        },
      },
    ],
  });

  const preview = createClipPreviewPlan(plan, "video-item");
  expect(preview).toBeDefined();
  const parsed = parseV2(preview!.plan);
  expect(parsed.items.map((item) => item.id)).toEqual(["video-item", "audio-item"]);
  expect(parsed.items.every((item) => item.groupId === undefined)).toBe(true);
  expect(parsed.items.find((item) => item.id === "audio-item")).not.toHaveProperty(
    "sourceVideoItemId",
  );
  expect(preview?.offset).toBe(30);
  const partition = partitionV2RenderPlan(parsed);
  const rendered = createV2RenderPlan(parsed, renderStyle, partition);
  expect(rendered.audioClips.map((clip) => clip.itemId)).toEqual(["audio-item"]);
  expect(rendered.audioClips[0]).toMatchObject({ speed: 0.5, preservePitch: false });
  const html = renderPlanHtml(rendered, "landscape");
  expect(html).toContain('data-playback-rate="2"');
  expect(html).toContain('data-playback-rate="0.5" data-preserve-pitch="false"');

  const audioPreview = createClipPreviewPlan(plan, "audio-item");
  expect(audioPreview?.plan.items.map((item) => item.id)).toEqual(["audio-item"]);
  const audioOnlyPlan = parseV2(audioPreview!.plan);
  expect(audioOnlyPlan.items[0]).not.toHaveProperty("sourceVideoItemId");
  const audioOnlyPartition = partitionV2RenderPlan(audioOnlyPlan);
  expect(
    createV2RenderPlan(audioOnlyPlan, renderStyle, audioOnlyPartition).audioClips,
  ).toHaveLength(1);
});

it("renders split video and linked audio as separate source ranges", () => {
  const source = parseV2({
    schemaVersion: 2,
    id: "split-render",
    fps: 30,
    style: "default",
    tracks: [
      { id: "video", type: "video", order: 0, visible: true, locked: false },
      { id: "audio", type: "audio", order: 1, visible: true, locked: false, gain: 1, muted: false },
    ],
    items: [
      {
        id: "video-source",
        trackId: "video",
        type: "video",
        asset: "assets/clip.mp4",
        startFrame: 20,
        durationFrames: 60,
        sourceStartFrame: 10,
        groupId: "source-pair",
        settings: {
          framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
          sourceAudio: { hasAudio: true, gain: 1 },
        },
      },
      {
        id: "audio-source",
        trackId: "audio",
        type: "audio",
        asset: "assets/clip.mp4",
        sourceVideoItemId: "video-source",
        startFrame: 20,
        durationFrames: 60,
        sourceStartFrame: 10,
        groupId: "source-pair",
        settings: { gain: 1 },
      },
    ],
  });
  let sequence = 0;
  const split = splitTimelineItem(
    source,
    "video-source",
    45,
    (kind) => `split-${kind}-${++sequence}`,
  );
  const rendered = createV2RenderPlan(split, renderStyle, partitionV2RenderPlan(split));

  expect(
    rendered.visualNodes.filter((node) => node.kind === "native-media").map((node) => node.itemId),
  ).toEqual(["video-source", "split-item-1"]);
  expect(rendered.audioClips.map((clip) => clip.itemId)).toEqual(["audio-source", "split-item-2"]);
  expect(
    rendered.audioClips.map((clip) => [
      clip.startFrame,
      clip.durationFrames,
      clip.sourceStartFrame,
    ]),
  ).toEqual([
    [20, 25, 10],
    [45, 35, 35],
  ]);
});

it("does not add an entrance fade at an internal legacy video split", () => {
  const plan = migrateV1({
    schemaVersion: 1,
    id: "legacy-split-entrance",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
      },
    ],
  });
  const wrapper = plan.legacyV1!.sceneWrappers[0]!;
  let sequence = 0;
  const split = splitTimelineItem(plan, wrapper.baseItemId, 45, () => `split-${++sequence}`);
  const partition = partitionV2RenderPlan(split);
  const html = renderPlanHtml(
    createV2RenderPlan(
      split,
      renderStyle,
      partition,
      compatibilityRenderPlan(partition.legacyPlan!),
    ),
    "landscape",
  );

  expect(html).toContain('tl.set("#scene-frame-1", { opacity: 1 },');
  expect(html).not.toContain('tl.to("#scene-frame-1", { opacity: 1, duration:');
});

it("restores the entrance fade when a real transition is added after a legacy split", () => {
  const plan = migrateV1({
    schemaVersion: 1,
    id: "legacy-split-transition-entrance",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
      },
    ],
  });
  let sequence = 0;
  const split = splitTimelineItem(
    plan,
    plan.legacyV1!.sceneWrappers[0]!.baseItemId,
    45,
    () => `split-${++sequence}`,
  );
  const [outgoing, incoming] = split.legacyV1!.sceneWrappers;
  const transitioned = setLegacySceneTransition(
    split,
    outgoing!.baseItemId,
    "crossfade",
    10,
    () => `transition-${++sequence}`,
  );
  const transitionedIncoming = transitioned.legacyV1!.sceneWrappers.find(
    (wrapper) => wrapper.baseItemId === incoming!.baseItemId,
  );
  const partition = partitionV2RenderPlan(transitioned);
  const html = renderPlanHtml(
    createV2RenderPlan(
      transitioned,
      renderStyle,
      partition,
      compatibilityRenderPlan(partition.legacyPlan!),
    ),
    "landscape",
  );

  expect(incoming!.suppressEntranceAnimation).toBe(true);
  expect(transitionedIncoming?.suppressEntranceAnimation).toBeUndefined();
  expect(html).toContain('tl.to("#scene-frame-1", { opacity: 1, duration:');
});

it("keeps a native transition's adjacent visuals in clip preview", () => {
  const framing = { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } };
  const plan = parseV2({
    schemaVersion: 2,
    id: "native-transition-preview",
    fps: 30,
    style: "default",
    tracks: [
      { id: "video", type: "video", order: 0, visible: true, locked: false },
      { id: "transitions", type: "transition", order: 1, visible: true, locked: false },
      { id: "other-video", type: "video", order: 2, visible: true, locked: false },
    ],
    items: [
      {
        id: "from",
        trackId: "video",
        type: "image",
        asset: "assets/first.png",
        sourceStartFrame: 0,
        startFrame: 1000,
        durationFrames: 60,
        settings: { framing },
      },
      {
        id: "to",
        trackId: "video",
        type: "image",
        asset: "assets/second.png",
        sourceStartFrame: 0,
        startFrame: 1045,
        durationFrames: 60,
        settings: { framing },
      },
      {
        id: "unrelated",
        trackId: "other-video",
        type: "image",
        asset: "assets/other.png",
        sourceStartFrame: 0,
        startFrame: 1000,
        durationFrames: 60,
        settings: { framing },
      },
      {
        id: "transition",
        trackId: "transitions",
        type: "transition",
        startFrame: 1045,
        durationFrames: 15,
        settings: { type: "crossfade", targetTrackId: "video" },
      },
    ],
  });

  const preview = createClipPreviewPlan(plan, "transition");
  expect(preview).toMatchObject({ offset: 1000, durationFrames: 105 });
  const previewPlan = parseV2(preview!.plan);
  expect(previewPlan.tracks.map((track) => track.id)).toEqual(["video", "transitions"]);
  expect(previewPlan.items.map((item) => [item.id, item.startFrame])).toEqual([
    ["transition", 45],
    ["from", 0],
    ["to", 45],
  ]);
  expect(partitionV2RenderPlan(previewPlan).transitions).toMatchObject([
    { itemId: "transition", fromItemId: "from", toItemId: "to" },
  ]);
});

it("keeps only lower overlapping visuals in an effect clip preview", () => {
  const framing = { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } };
  const plan = parseV2({
    schemaVersion: 2,
    id: "native-effect-preview",
    fps: 30,
    style: "default",
    tracks: [
      { id: "video", type: "video", order: 0, visible: true, locked: false },
      { id: "effects", type: "effect", order: 1, visible: true, locked: false },
      { id: "upper-video", type: "video", order: 2, visible: true, locked: false },
    ],
    items: [
      {
        id: "affected",
        trackId: "video",
        type: "image",
        asset: "assets/first.png",
        startFrame: 1000,
        durationFrames: 60,
        sourceStartFrame: 0,
        settings: { framing },
      },
      {
        id: "nonoverlapping",
        trackId: "video",
        type: "image",
        asset: "assets/second.png",
        startFrame: 1100,
        durationFrames: 60,
        sourceStartFrame: 0,
        settings: { framing },
      },
      {
        id: "above-effect",
        trackId: "upper-video",
        type: "image",
        asset: "assets/first.png",
        startFrame: 1000,
        durationFrames: 60,
        sourceStartFrame: 0,
        settings: { framing },
      },
      {
        id: "effect",
        trackId: "effects",
        type: "effect",
        startFrame: 1005,
        durationFrames: 20,
        settings: { effectType: "blur", parameters: { radius: 4 } },
      },
    ],
  });

  const preview = createClipPreviewPlan(plan, "effect");
  expect(preview).toMatchObject({ offset: 1000, durationFrames: 60 });
  const previewPlan = parseV2(preview!.plan);
  expect(previewPlan.tracks.map((track) => track.id)).toEqual(["video", "effects"]);
  expect(previewPlan.items.map((item) => [item.id, item.startFrame])).toEqual([
    ["effect", 5],
    ["affected", 0],
  ]);
  expect(partitionV2RenderPlan(previewPlan).effectSegments).toMatchObject([
    { itemId: "affected", startFrame: 0, styles: { filter: "none" } },
    { itemId: "affected", startFrame: 5, styles: { filter: "blur(4px)" } },
    { itemId: "affected", startFrame: 25, styles: { filter: "none" } },
  ]);
});

function legacyImagePlan(withTransition = false, withLayer = false, withVideoAudio = false) {
  return migrateV1({
    schemaVersion: 1,
    id: "preview",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: withVideoAudio ? "video" : "image",
        asset: withVideoAudio ? "assets/first.mp4" : "assets/first.png",
        durationFrames: 90,
        sourceStartFrame: 0,
        ...(withVideoAudio ? { hasAudio: true } : {}),
        transitionOut: withTransition
          ? { type: "crossfade", durationFrames: 15 }
          : { type: "cut", durationFrames: 0 },
        framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
        ...(withLayer
          ? {
              layers: [
                {
                  id: "scene-one-overlay",
                  type: "image",
                  asset: "assets/overlay.png",
                  startFrame: 30,
                  durationFrames: 30,
                  layout: {
                    landscape: { x: 0.7, y: 0.1, width: 0.2, height: 0.2 },
                    portrait: { x: 0.7, y: 0.1, width: 0.2, height: 0.2 },
                  },
                },
              ],
            }
          : {}),
        captions: [{ text: "既存字幕", startFrame: 15, durationFrames: 30 }],
      },
      {
        id: "scene-two",
        type: "image",
        asset: "assets/second.png",
        durationFrames: 60,
        sourceStartFrame: 0,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
      },
    ],
  });
}

it("projects and renders legacy scenes in timeline order when wrapper storage is reversed", () => {
  const plan = legacyImagePlan(false);
  const compatibility = compatibilityRenderPlan(plan);
  const expectedTimelineOrder = plan.legacyV1!.sceneWrappers.map(
    (wrapper) => wrapper.sourceSceneId,
  );
  const expectedSemanticOrder = expectedTimelineOrder;
  plan.legacyV1!.sceneWrappers.reverse();

  const partition = partitionV2RenderPlan(plan);
  expect(
    partition.legacyPlan!.legacyV1!.sceneWrappers.map((wrapper) => wrapper.sourceSceneId),
  ).toEqual(expectedSemanticOrder);
  expect(projectMigratedV2ToV1(partition.legacyPlan).scenes.map((scene) => scene.id)).toEqual(
    expectedSemanticOrder,
  );
  const rendered = createV2RenderPlan(plan, renderStyle, partition, compatibility);
  expect(
    rendered.visualNodes.map((node) => (node.kind === "legacy-scene" ? node.scene.id : "native")),
  ).toEqual(expectedTimelineOrder);
});

function compatibilityRenderPlan(plan: EditPlanV2) {
  const projected = projectMigratedV2ToV1(plan);
  let nextStartFrame = 0;
  const scenes = projected.scenes.map((scene, index) => {
    const startFrame = nextStartFrame;
    nextStartFrame += scene.durationFrames;
    return {
      ...scene,
      startFrame,
      endFrame: nextStartFrame,
      trackIndex: index,
      layers: scene.layers?.map((layer) => ({
        ...layer,
        absoluteStartFrame: startFrame + layer.startFrame,
        absoluteEndFrame: startFrame + layer.startFrame + layer.durationFrames,
      })),
    } as RenderScene;
  });
  return createV1RenderPlan(
    { id: projected.id, fps: projected.fps },
    {
      timeline: { scenes, durationFrames: nextStartFrame },
      styles: renderStyle,
      audio: { sfx: [] },
    },
  );
}

it("keeps cut, crossfade, and dip boundaries aligned in the renderer plan", () => {
  for (const type of ["cut", "crossfade", "dip"] as const) {
    const durationFrames = type === "crossfade" ? 15 : type === "dip" ? 6 : 0;
    const plan = migrateV1({
      schemaVersion: 1,
      id: `transition-${type}`,
      fps: 30,
      style: "default",
      scenes: [
        {
          id: "first",
          type: "image",
          asset: "assets/first.png",
          durationFrames: 90,
          transitionOut: { type, durationFrames },
          framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
        },
        {
          id: "second",
          type: "image",
          asset: "assets/second.png",
          durationFrames: 60,
          transitionOut: { type: "cut", durationFrames: 0 },
          framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
        },
      ],
    });
    const rendered = createV2RenderPlan(
      plan,
      renderStyle,
      partitionV2RenderPlan(plan),
      compatibilityRenderPlan(plan),
    );
    const scenes = rendered.visualNodes.filter((node) => node.kind === "legacy-scene");
    const first = scenes[0]!.scene;
    const second = scenes[1]!.scene;
    const transition = plan.legacyV1!.sceneWrappers[0]!.transitionOutItemId
      ? plan.items.find((item) => item.id === plan.legacyV1!.sceneWrappers[0]!.transitionOutItemId)
      : undefined;

    expect(first.startFrame).toBe(0);
    expect(first.endFrame).toBe(90);
    expect(second.startFrame).toBe(type === "crossfade" ? 75 : 90);
    expect(first.transitionOut).toEqual({ type, durationFrames });
    if (type === "crossfade")
      expect(transition).toMatchObject({ startFrame: 75, durationFrames: 15 });
    if (type === "dip") expect(transition).toMatchObject({ startFrame: 84, durationFrames: 12 });
    if (type === "cut") expect(transition).toBeUndefined();
  }
});

it("keeps slide transitions out of pure V1 projection and renders both sides in all directions", async () => {
  const source = JSON.parse(
    readFileSync(
      resolve(
        process.env.VIDEO_STUDIO_TEST_ROOT ?? process.cwd(),
        "projects/fixture-travel/edit-plan.json",
      ),
      "utf8",
    ),
  ) as { scenes: Array<Record<string, unknown>> };
  source.scenes[0]!.transitionOut = { type: "crossfade", durationFrames: 15 };
  const directions = [
    ["slide-left", "xPercent: -100", "xPercent: 100"],
    ["slide-right", "xPercent: 100", "xPercent: -100"],
    ["slide-up", "yPercent: -100", "yPercent: 100"],
    ["slide-down", "yPercent: 100", "yPercent: -100"],
  ] as const;
  for (const [type, outgoing, incoming] of directions) {
    const plan = migrateV1(structuredClone(source));
    const transitionId = plan.legacyV1!.sceneWrappers[0]!.transitionOutItemId!;
    const transition = plan.items.find((item) => item.id === transitionId);
    if (!transition || transition.type !== "transition")
      throw new Error("transition item is missing");
    transition.settings = { type };
    expect(() => projectMigratedV2ToV1(plan)).toThrow(
      new RegExp(`items\\.${transitionId}\\.settings\\.type`),
    );
    const html = renderPlanHtml((await prepareRenderPlan(plan)).renderPlan, "landscape");
    expect(html).toContain(`tl.to("#scene-frame-0", { ${outgoing}, duration:`);
    expect(html).toContain(
      `tl.fromTo("#scene-frame-1", { ${incoming} }, { xPercent: 0, yPercent: 0, duration:`,
    );
  }
});

it("renders native transitions and applies effect segments only to lower overlapping video tracks", () => {
  for (const type of [
    "crossfade",
    "slide-left",
    "slide-right",
    "slide-up",
    "slide-down",
    "dip",
  ] as const) {
    const plan = legacyImagePlan(false);
    plan.tracks.push(
      { id: "native-lower", type: "video", order: 100, visible: true, locked: false },
      { id: "native-effects", type: "effect", order: 101, visible: true, locked: false },
      { id: "native-upper", type: "video", order: 102, visible: true, locked: false },
      { id: "native-transitions", type: "transition", order: 103, visible: true, locked: false },
    );
    const framing = { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } };
    const isDip = type === "dip";
    const incomingStartFrame = isDip ? 1060 : 1045;
    const transitionStartFrame = isDip ? 1050 : incomingStartFrame;
    const transitionDurationFrames = isDip ? 20 : 15;
    plan.items.push(
      {
        id: "native-lower-from",
        trackId: "native-lower",
        type: "image",
        asset: "assets/first.png",
        startFrame: 1000,
        durationFrames: 60,
        sourceStartFrame: 0,
        settings: { framing },
      },
      {
        id: "native-lower-to",
        trackId: "native-lower",
        type: "image",
        asset: "assets/second.png",
        startFrame: incomingStartFrame,
        durationFrames: 60,
        sourceStartFrame: 0,
        settings: { framing },
      },
      {
        id: "native-upper-visual",
        trackId: "native-upper",
        type: "image",
        asset: "assets/first.png",
        startFrame: 1000,
        durationFrames: 80,
        sourceStartFrame: 0,
        settings: { framing },
      },
      {
        id: "native-transition",
        trackId: "native-transitions",
        type: "transition",
        startFrame: transitionStartFrame,
        durationFrames: transitionDurationFrames,
        settings:
          type === "dip"
            ? { type, targetTrackId: "native-lower", edgeDurationFrames: 10 }
            : { type, targetTrackId: "native-lower" },
      },
      {
        id: "native-effect",
        trackId: "native-effects",
        type: "effect",
        startFrame: 1030,
        durationFrames: 45,
        settings: { effectType: "blur", parameters: { radius: 4 } },
      },
    );

    const partition = partitionV2RenderPlan(plan);
    const rendered = createV2RenderPlan(
      plan,
      renderStyle,
      partition,
      compatibilityRenderPlan(partition.legacyPlan!),
    );
    expect(partition.transitions).toMatchObject([
      {
        itemId: "native-transition",
        type,
        fromItemId: "native-lower-from",
        toItemId: "native-lower-to",
      },
    ]);
    expect(
      partition.effectSegments.filter((segment) => segment.itemId === "native-upper-visual"),
    ).toEqual([]);
    expect(
      partition.effectSegments.some(
        (segment) =>
          segment.itemId === "native-lower-from" &&
          segment.startFrame === 1030 &&
          segment.styles.filter === "blur(4px)",
      ),
    ).toBe(true);
    expect(
      partition.effectSegments.filter((segment) => segment.itemId === "native-lower-to"),
    ).toMatchObject([
      { startFrame: incomingStartFrame, styles: { filter: "blur(4px)" } },
      { startFrame: 1075, styles: { filter: "none" } },
    ]);

    const html = renderPlanHtml(rendered, "landscape");
    expect(html).toContain('data-render-item-id="native-lower-from"');
    expect(html).toContain('data-render-item-id="native-upper-visual"');
    expect(html).toContain('{"filter":"blur(4px)"}');
    if (type === "dip") {
      expect(html).toContain('id="dip-native-transition-out"');
      expect(html).toContain('id="dip-native-transition-in"');
      expect(html).toContain('tl.fromTo("#dip-native-transition-out"');
    } else if (type.startsWith("slide-")) {
      expect(html).toContain("xPercent:");
      expect(html).toContain("yPercent:");
    } else {
      expect(html).toContain("opacity: 0, duration: 0.5");
    }

    const invalid = structuredClone(plan);
    const effect = invalid.items.find((item) => item.id === "native-effect");
    if (!effect || effect.type !== "effect") throw new Error("effect item is missing");
    effect.settings = { effectType: "glow", parameters: {} };
    expect(() => partitionV2RenderPlan(invalid)).toThrow(/items\.native-effect\.settings/);
    effect.settings = { effectType: "blur", parameters: { radius: 101 } };
    expect(() => partitionV2RenderPlan(invalid)).toThrow(/items\.native-effect\.settings/);
  }
});

it("requires a native transition to fit within its incoming visual", () => {
  const plan = legacyImagePlan(false);
  plan.tracks.push(
    { id: "native-video", type: "video", order: 100, visible: true, locked: false },
    { id: "native-transitions", type: "transition", order: 101, visible: true, locked: false },
  );
  const framing = { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } };
  plan.items.push(
    {
      id: "outgoing",
      trackId: "native-video",
      type: "image",
      asset: "assets/first.png",
      startFrame: 1000,
      durationFrames: 100,
      sourceStartFrame: 0,
      settings: { framing },
    },
    {
      id: "incoming",
      trackId: "native-video",
      type: "image",
      asset: "assets/second.png",
      startFrame: 1050,
      durationFrames: 20,
      sourceStartFrame: 0,
      settings: { framing },
    },
    {
      id: "transition",
      trackId: "native-transitions",
      type: "transition",
      startFrame: 1050,
      durationFrames: 50,
      settings: { type: "crossfade", targetTrackId: "native-video" },
    },
  );

  expect(() => partitionV2RenderPlan(parseV2(plan))).toThrow(/隣接クリップとトランジション区間/);

  const incoming = plan.items.find((item) => item.id === "incoming");
  if (!incoming || incoming.type !== "image") throw new Error("incoming visual is missing");
  incoming.durationFrames = 50;
  expect(partitionV2RenderPlan(parseV2(plan)).transitions).toMatchObject([
    { itemId: "transition", fromItemId: "outgoing", toItemId: "incoming" },
  ]);
});

it("matches native transition clips only in renderer-sorted consecutive pairs", () => {
  const plan = legacyImagePlan(false);
  plan.tracks.push(
    { id: "native-video", type: "video", order: 100, visible: true, locked: false },
    { id: "native-transitions", type: "transition", order: 101, visible: true, locked: false },
  );
  const framing = { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } };
  plan.items.push(
    {
      id: "outgoing",
      trackId: "native-video",
      type: "image",
      asset: "assets/first.png",
      startFrame: 0,
      durationFrames: 60,
      sourceStartFrame: 0,
      settings: { framing },
    },
    {
      id: "intervening",
      trackId: "native-video",
      type: "image",
      asset: "assets/intervening.png",
      startFrame: 15,
      durationFrames: 15,
      sourceStartFrame: 0,
      settings: { framing },
    },
    {
      id: "incoming",
      trackId: "native-video",
      type: "image",
      asset: "assets/second.png",
      startFrame: 60,
      durationFrames: 60,
      sourceStartFrame: 0,
      settings: { framing },
    },
    {
      id: "transition",
      trackId: "native-transitions",
      type: "transition",
      startFrame: 48,
      durationFrames: 24,
      settings: { type: "dip", targetTrackId: "native-video", edgeDurationFrames: 12 },
    },
  );

  expect(() => partitionV2RenderPlan(parseV2(plan))).toThrow(/隣接クリップとトランジション区間/);
  plan.items = plan.items.filter((item) => item.id !== "intervening");
  expect(partitionV2RenderPlan(parseV2(plan)).transitions).toMatchObject([
    { itemId: "transition", fromItemId: "outgoing", toItemId: "incoming" },
  ]);
  const transition = plan.items.find((item) => item.id === "transition");
  if (transition?.type !== "transition") throw new Error("transition item is missing");
  transition.durationFrames = 12;
  expect(() => partitionV2RenderPlan(parseV2(plan))).toThrow(/隣接クリップとトランジション区間/);
});

it("loads an old native transition without a target but rejects rendering it", () => {
  const plan = legacyImagePlan(false);
  plan.tracks.push(
    { id: "native-video", type: "video", order: 100, visible: true, locked: false },
    { id: "native-transitions", type: "transition", order: 101, visible: true, locked: false },
  );
  const framing = { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } };
  plan.items.push(
    {
      id: "outgoing",
      trackId: "native-video",
      type: "image",
      asset: "assets/first.png",
      startFrame: 0,
      durationFrames: 30,
      sourceStartFrame: 0,
      settings: { framing },
    },
    {
      id: "incoming",
      trackId: "native-video",
      type: "image",
      asset: "assets/second.png",
      startFrame: 15,
      durationFrames: 30,
      sourceStartFrame: 0,
      settings: { framing },
    },
    {
      id: "native-transition",
      trackId: "native-transitions",
      type: "transition",
      startFrame: 15,
      durationFrames: 15,
      settings: { type: "crossfade" },
    },
  );

  const parsed = parseV2(plan);
  expect(parsed.items.find((item) => item.id === "native-transition")).toMatchObject({
    type: "transition",
    settings: { type: "crossfade" },
  });
  expect(() => partitionV2RenderPlan(parsed)).toThrow(/settings\.targetTrackId/);
});

it("rejects V1 projection when a moved scene becomes final with an outgoing transition", () => {
  const plan = legacyImagePlan(true, true, true);
  plan.tracks.push({
    id: "voice-extra",
    type: "audio",
    order: Math.max(...plan.tracks.map((track) => track.order)) + 1,
    visible: true,
    locked: false,
    gain: 1,
    muted: false,
  });
  plan.items.push({
    id: "linked-audio-extra",
    trackId: "voice-extra",
    type: "audio",
    asset: "assets/extra.wav",
    sourceStartFrame: 0,
    startFrame: 45,
    durationFrames: 30,
    settings: { gain: 1 },
  });
  const wrapper = plan.legacyV1!.sceneWrappers[0]!;
  const layer = plan.items.find((item) => item.id === wrapper.layerItemIds[0])!;
  const sourceAudioId = wrapper.sourceAudioItemId!;
  const linked = linkTimelineItems(
    plan,
    [wrapper.baseItemId, "linked-audio-extra"],
    (kind) => `linked-${kind}`,
  );
  const moved = moveTimelineItem(linked, wrapper.baseItemId, { startFrame: 180 });
  const reloaded = parseV2(JSON.parse(JSON.stringify(moved)));
  const base = reloaded.items.find((item) => item.id === wrapper.baseItemId)!;
  const caption = reloaded.items.find((item) => item.id === wrapper.captionItemIds[0])!;
  const transition = reloaded.items.find((item) => item.id === wrapper.transitionOutItemId)!;
  const movedLayer = reloaded.items.find((item) => item.id === wrapper.layerItemIds[0])!;

  expect(base).toMatchObject({ startFrame: 180, trackId: "video-main" });
  expect(caption.startFrame - base.startFrame).toBe(15);
  expect(movedLayer.startFrame).toBe(layer.startFrame + 180);
  expect(reloaded.items.find((item) => item.id === sourceAudioId)).toMatchObject({
    startFrame: 180,
    trackId: "audio-video",
  });
  expect(transition).toMatchObject({ startFrame: 255, trackId: "transitions" });
  expect(reloaded.items.find((item) => item.id === "linked-audio-extra")).toMatchObject({
    startFrame: 225,
    trackId: "voice-extra",
  });
  expect(reloaded.legacyV1?.sceneWrappers.map((wrapper) => wrapper.sourceSceneId)).toEqual([
    "scene-two",
    "scene-one",
  ]);

  const partition = partitionV2RenderPlan(reloaded);
  expect(partition.legacyPlan!.legacyV1!.sceneWrappers.map((entry) => entry.sourceSceneId)).toEqual(
    ["scene-two", "scene-one"],
  );
  expect(() => projectMigratedV2ToV1(partition.legacyPlan!)).toThrow(/最後のシーンはcut/);
  expect(createV2RenderPlan(reloaded, renderStyle, partition).audioClips).toContainEqual(
    expect.objectContaining({ itemId: "linked-audio-extra", startFrame: 225 }),
  );
});

it("keeps grouped migrated image scenes renderable through the legacy projection", () => {
  const plan = legacyImagePlan();
  const imageIds = plan.legacyV1!.sceneWrappers.map((wrapper) => wrapper.baseItemId);
  const linked = linkTimelineItems(plan, imageIds, (kind) => `${kind}-image-link`);
  const legacyProjection = partitionV2RenderPlan(linked).legacyPlan;
  expect(legacyProjection).toBeDefined();
  expect(legacyProjection?.items.every((item) => item.groupId === undefined)).toBe(true);
  expect(() => compatibilityRenderPlan(legacyProjection!)).not.toThrow();
});

it("preserves a selected legacy caption wrapper and its legacy placement", () => {
  const plan = legacyImagePlan();
  const captionId = plan.legacyV1!.sceneWrappers[0]!.captionItemIds[0]!;
  const preview = createClipPreviewPlan(plan, captionId);
  expect(preview).toBeDefined();
  const parsed = parseV2(preview!.plan);
  expect(parsed.legacyV1?.sceneWrappers).toHaveLength(1);
  expect(parsed.legacyV1?.sceneWrappers[0]?.captionItemIds).toEqual([captionId]);
  const projected = projectMigratedV2ToV1(partitionV2RenderPlan(parsed).legacyPlan);
  expect(projected.scenes[0]?.captions?.map((caption) => caption.text)).toEqual(["既存字幕"]);
});

it("keeps overlapping V2 captions and carries both aspect layouts to rendering", () => {
  const plan = legacyImagePlan();
  const firstId = plan.legacyV1!.sceneWrappers[0]!.captionItemIds[0]!;
  const first = plan.items.find((item) => item.id === firstId);
  if (!first || first.type !== "caption") throw new Error("字幕がありません");
  first.settings.placement.landscape = {
    mode: "center",
    x: 0.36,
    y: 0.7,
    width: 0.42,
    lineBreaks: [2],
  };
  first.settings.placement.portrait = {
    mode: "center",
    x: 0.55,
    y: 0.58,
    width: 0.72,
    lineBreaks: [1],
  };
  const captionTrackId = "overlapping-caption-track";
  plan.tracks.push({
    id: captionTrackId,
    type: "caption",
    order: Math.max(...plan.tracks.map((track) => track.order)) + 1,
    visible: true,
    locked: false,
  });
  plan.items.push({
    ...structuredClone(first),
    id: "overlapping-caption",
    trackId: captionTrackId,
  });
  const parsed = parseV2(plan);
  const partition = partitionV2RenderPlan(parsed);
  const rendered = createV2RenderPlan(parsed, renderStyle, partition);
  expect(rendered.captions).toHaveLength(2);
  expect(rendered.captions?.[0]?.placement).toEqual({
    landscape: { mode: "center", x: 0.36, y: 0.7, width: 0.42, lineBreaks: [2] },
    portrait: { mode: "center", x: 0.55, y: 0.58, width: 0.72, lineBreaks: [1] },
  });
  const landscapeHtml = renderPlanHtml(rendered, "landscape");
  expect(landscapeHtml).toContain(
    "left:36%;top:70%;right:auto;bottom:auto;width:42%;transform:translate(-50%,-50%)",
  );
  expect(landscapeHtml).toContain('data-caption-width="0.42" data-caption-line-breaks="2"');
  expect(landscapeHtml).toContain(
    "const storedWidth = explicit ? Number(node.dataset.captionWidth)",
  );
  expect(landscapeHtml).toContain("const lineBreaks = explicit && node.dataset.captionLineBreaks");
  expect(landscapeHtml).toContain("box.height > rootRect.height");
  expect(renderPlanHtml(rendered, "portrait")).toContain(
    "left:55%;top:58%;right:auto;bottom:auto;width:72%;transform:translate(-50%,-50%)",
  );
});

it("orders mixed captions and native media from one ordered track sequence", () => {
  const nativeOnly = parseV2({
    schemaVersion: 2,
    id: "native-caption-stack",
    fps: 30,
    style: "default",
    tracks: [
      { id: "video", type: "video", order: 0, visible: true, locked: false },
      { id: "captions", type: "caption", order: 1, visible: true, locked: false },
      { id: "video-top", type: "video", order: 2, visible: true, locked: false },
    ],
    items: [
      {
        id: "video-one",
        trackId: "video",
        type: "video",
        asset: "assets/clip.mp4",
        sourceStartFrame: 0,
        startFrame: 0,
        durationFrames: 60,
        settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
      },
      {
        id: "caption-one",
        trackId: "captions",
        type: "caption",
        startFrame: 0,
        durationFrames: 60,
        settings: {
          text: "字幕",
          placement: {
            landscape: { mode: "center", x: 0.5, y: 0.8, width: 0.8, lineBreaks: [] },
            portrait: { mode: "center", x: 0.5, y: 0.7, width: 0.8, lineBreaks: [] },
          },
        },
      },
      {
        id: "caption-two",
        trackId: "captions",
        type: "caption",
        startFrame: 0,
        durationFrames: 60,
        settings: {
          text: "重なる字幕",
          placement: {
            landscape: { mode: "center", x: 0.5, y: 0.7, width: 0.8, lineBreaks: [] },
            portrait: { mode: "center", x: 0.5, y: 0.6, width: 0.8, lineBreaks: [] },
          },
        },
      },
      {
        id: "video-two",
        trackId: "video-top",
        type: "video",
        asset: "assets/clip.mp4",
        sourceStartFrame: 0,
        startFrame: 0,
        durationFrames: 60,
        settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
      },
    ],
  });
  const nativeRender = createV2RenderPlan(
    nativeOnly,
    renderStyle,
    partitionV2RenderPlan(nativeOnly),
  );
  const nativeHtml = renderPlanHtml(nativeRender, "landscape");
  const zIndexFor = (id: string) =>
    Number(
      nativeHtml.match(
        new RegExp(
          `(?:data-transition-item-id="${id}"|data-caption-item-id="${id}")[^>]+(?:style="[^"]*z-index:)(\\d+)`,
        ),
      )?.[1],
    );
  expect(zIndexFor("video-one")).toBeLessThan(zIndexFor("caption-one"));
  expect(zIndexFor("caption-one")).toBeLessThan(zIndexFor("caption-two"));
  expect(zIndexFor("caption-two")).toBeLessThan(zIndexFor("video-two"));

  const mixed = legacyImagePlan();
  for (const track of mixed.tracks) track.order += 10;
  mixed.tracks.push({ id: "native-back", type: "video", order: 0, visible: true, locked: false });
  mixed.tracks.push({
    id: "native-back-middle",
    type: "video",
    order: 1,
    visible: true,
    locked: false,
  });
  mixed.tracks.push({
    id: "native-front",
    type: "video",
    order: Math.max(...mixed.tracks.map((track) => track.order)) + 10,
    visible: true,
    locked: false,
  });
  mixed.items.push({
    id: "native-back-video",
    trackId: "native-back",
    type: "video",
    asset: "assets/clip.mp4",
    sourceStartFrame: 0,
    startFrame: 0,
    durationFrames: 90,
    settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
  });
  mixed.items.push({
    id: "native-back-middle-video",
    trackId: "native-back-middle",
    type: "video",
    asset: "assets/clip.mp4",
    sourceStartFrame: 0,
    startFrame: 0,
    durationFrames: 90,
    settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
  });
  mixed.items.push({
    id: "native-front-video",
    trackId: "native-front",
    type: "video",
    asset: "assets/clip.mp4",
    sourceStartFrame: 0,
    startFrame: 0,
    durationFrames: 90,
    settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
  });
  const sourceCaption = mixed.items.find((item) => item.type === "caption");
  if (!sourceCaption || sourceCaption.type !== "caption") throw new Error("字幕がありません");
  const secondLegacyCaptionTrack = "legacy-caption-two-track";
  mixed.tracks.push({
    id: secondLegacyCaptionTrack,
    type: "caption",
    order: mixed.tracks.find((track) => track.id === "native-front")!.order - 1,
    visible: true,
    locked: false,
  });
  mixed.items.push({
    ...structuredClone(sourceCaption),
    id: "legacy-caption-two",
    trackId: secondLegacyCaptionTrack,
  });
  const mixedPlan = parseV2(mixed);
  const mixedPartition = partitionV2RenderPlan(mixedPlan);
  const mixedRender = createV2RenderPlan(
    mixedPlan,
    renderStyle,
    mixedPartition,
    compatibilityRenderPlan(mixedPartition.legacyPlan!),
  );
  const mixedHtml = renderPlanHtml(mixedRender, "landscape");
  const legacyCaptionId = mixedPlan.legacyV1!.sceneWrappers[0]!.captionItemIds[0]!;
  const secondLegacyCaptionId = mixedPlan.items.find(
    (item) => item.id === "legacy-caption-two",
  )!.id;
  const legacyCaptionZ = Number(
    mixedHtml.match(
      new RegExp(`data-caption-item-id="${legacyCaptionId}"[^>]+style="z-index:(\\d+)`),
    )?.[1],
  );
  const legacyCompositionZ = Number(
    mixedHtml.match(/id="legacy-composition"[^>]+z-index:(\d+)/)?.[1],
  );
  const backVideoZ = Number(
    mixedHtml.match(
      /data-transition-item-id="native-back-video"[^>]+style="[^"]*z-index:(\d+)/,
    )?.[1],
  );
  const middleBackVideoZ = Number(
    mixedHtml.match(
      /data-transition-item-id="native-back-middle-video"[^>]+style="[^"]*z-index:(\d+)/,
    )?.[1],
  );
  const secondLegacyCaptionZ = Number(
    mixedHtml.match(
      new RegExp(`data-caption-item-id="${secondLegacyCaptionId}"[^>]+style="z-index:(\\d+)`),
    )?.[1],
  );
  const frontVideoZ = Number(
    mixedHtml.match(
      /data-transition-item-id="native-front-video"[^>]+style="[^"]*z-index:(\d+)/,
    )?.[1],
  );
  expect(backVideoZ).toBeLessThan(middleBackVideoZ);
  expect(middleBackVideoZ).toBeLessThan(legacyCaptionZ);
  expect(legacyCaptionZ).toBeLessThan(secondLegacyCaptionZ);
  expect(secondLegacyCaptionZ).toBeLessThan(frontVideoZ);
  expect(legacyCaptionZ).toBeGreaterThan(legacyCompositionZ);
});

it("rejects an independent caption between legacy base and overlay tracks", () => {
  const plan = migrateV1({
    schemaVersion: 1,
    id: "legacy-caption-boundary",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "image",
        asset: "assets/first.png",
        durationFrames: 90,
        sourceStartFrame: 0,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
        layers: [
          {
            id: "overlay",
            type: "image",
            asset: "assets/overlay.png",
            startFrame: 0,
            durationFrames: 90,
            sourceStartFrame: 0,
            layout: {
              landscape: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
              portrait: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
            },
          },
        ],
      },
    ],
  });
  plan.tracks.find((track) => track.id === "video-overlay-1")!.order = 2;
  plan.tracks.push({
    id: "independent-captions",
    type: "caption",
    order: 1,
    visible: true,
    locked: false,
  });
  expect(plan.tracks.find((track) => track.id === "video-main")?.order).toBe(0);
  expect(plan.tracks.find((track) => track.id === "independent-captions")?.order).toBe(1);
  expect(plan.tracks.find((track) => track.id === "video-overlay-1")?.order).toBe(2);
  plan.items.push({
    id: "independent-caption",
    trackId: "independent-captions",
    type: "caption",
    startFrame: 0,
    durationFrames: 30,
    settings: {
      text: "境界の字幕",
      placement: {
        landscape: { mode: "legacy-v1" },
        portrait: { mode: "legacy-v1" },
      },
    },
  });
  const parsed = parseV2(plan);
  expect(() => partitionV2RenderPlan(parsed)).toThrow(
    "独立字幕トラックはlegacy scene合成の途中へ配置できません",
  );
});

it("rejects an independent caption at the legacy stack's maximum track order", () => {
  const plan = migrateV1({
    schemaVersion: 1,
    id: "legacy-caption-max-boundary",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "image",
        asset: "assets/first.png",
        durationFrames: 90,
        sourceStartFrame: 0,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
        captions: [{ text: "legacy", startFrame: 0, durationFrames: 30 }],
      },
    ],
  });
  const wrapper = plan.legacyV1!.sceneWrappers[0]!;
  const legacyCaption = plan.items.find((item) => item.id === wrapper.captionItemIds[0]);
  if (!legacyCaption || legacyCaption.type !== "caption") throw new Error("字幕がありません");
  const captionTrack = plan.tracks.find((track) => track.id === legacyCaption.trackId);
  if (!captionTrack) throw new Error("字幕トラックがありません");
  plan.items.push({ ...structuredClone(legacyCaption), id: "independent-max-caption" });
  expect(() => partitionV2RenderPlan(parseV2(plan))).toThrow(
    "独立字幕トラックはlegacy scene合成の途中へ配置できません",
  );
});

it("wraps the legacy composition when a caption track sits below it", () => {
  const plan = legacyImagePlan();
  const sourceCaption = plan.items.find((item) => item.type === "caption");
  if (!sourceCaption || sourceCaption.type !== "caption") throw new Error("字幕がありません");
  for (const track of plan.tracks) track.order += 1;
  plan.tracks.push({
    id: "caption-behind",
    type: "caption",
    order: 0,
    visible: true,
    locked: false,
  });
  plan.items.push({
    ...structuredClone(sourceCaption),
    id: "caption-behind-item",
    trackId: "caption-behind",
  });
  const parsed = parseV2(plan);
  const partition = partitionV2RenderPlan(parsed);
  const rendered = createV2RenderPlan(
    parsed,
    renderStyle,
    partition,
    compatibilityRenderPlan(partition.legacyPlan!),
  );
  const html = renderPlanHtml(rendered, "landscape");
  expect(html).toContain('id="legacy-composition"');
  expect(html).toContain("video-studio-clear-caption-edit");
  expect(html).toContain("node.onpointerdown = null");
  const captionZ = Number(
    html.match(/data-caption-item-id="caption-behind-item"[^>]+style="z-index:(\d+)/)?.[1],
  );
  expect(captionZ).toBeLessThan(10000);
});

it("renders common caption style overrides while keeping them shared across aspects", () => {
  const plan = legacyImagePlan();
  const caption = plan.items.find((item) => item.type === "caption");
  if (!caption || caption.type !== "caption") throw new Error("字幕アイテムがありません");
  caption.settings.narrationText = "読み上げ専用テキスト";
  plan.captionStyle = {
    fontSize: 84,
    font: "serif",
    textColor: "#123456",
    backgroundColor: "rgba(10, 20, 30, 0.75)",
  };
  const parsed = parseV2(plan);
  const partition = partitionV2RenderPlan(parsed);
  const rendered = createV2RenderPlan(parsed, renderStyle, partition);

  expect(rendered.captions?.[0]).toMatchObject({ text: caption.settings.text });
  expect(rendered.captions?.[0]).not.toHaveProperty("narrationText");

  expect(rendered.style).toMatchObject({
    background: "#000",
    captionFontSize: 84,
    captionFont: "serif",
    captionColor: "#123456",
    captionPlate: "rgba(10, 20, 30, 0.75)",
  });
  for (const aspect of ["landscape", "portrait"] as const) {
    const html = renderPlanHtml(rendered, aspect);
    expect(html).toContain("--caption: #123456; --plate: rgba(10, 20, 30, 0.75)");
    expect(html).toContain('font-family: "serif", sans-serif; font-size: 84px');
    expect(html).toContain("video-studio-caption-plan-measured");
  }
});

it("renders a copied speaker preset style on only its caption item", () => {
  const plan = legacyImagePlan();
  const caption = plan.items.find((item) => item.type === "caption");
  if (caption?.type !== "caption") throw new Error("caption fixture is invalid");
  caption.settings.style = {
    font: "serif",
    fontSize: 20,
    textColor: "#123456",
    backgroundColor: "#abcdef",
  };
  plan.captionStyle = { font: "Noto Sans JP", textColor: "#ffffff", backgroundColor: "#000000" };
  const parsed = parseV2(plan);
  const rendered = createV2RenderPlan(parsed, renderStyle, partitionV2RenderPlan(parsed));

  expect(rendered.captions?.[0]?.style).toEqual(caption.settings.style);
  const html = renderPlanHtml(rendered, "landscape");
  expect(html).toContain(
    "--caption:#123456;--plate:#abcdef;font-family:'serif',sans-serif;font-size:20px",
  );
  expect(html).toContain("--caption: #ffffff; --plate: #000000");
});

it("uses the shared default caption font size when no size is stored", () => {
  const plan = legacyImagePlan();
  delete plan.captionStyle;
  plan.speakerPresets = [
    {
      id: "speaker-one",
      displayName: "話者一",
      voice: { engine: "voicevox", speaker: "1", model: "voicevox", voiceId: "1" },
      captionStyle: { font: "Noto Sans JP", textColor: "#00FF00", backgroundColor: "#000000" },
    },
  ];
  const parsed = parseV2(plan);
  const partition = partitionV2RenderPlan(parsed);
  const rendered = createV2RenderPlan(parsed, renderStyle, partition);

  expect(rendered.style.captionFontSize).toBe(72);
  for (const aspect of ["landscape", "portrait"] as const) {
    expect(renderPlanHtml(rendered, aspect)).toContain(
      'font-family: "sans-serif", sans-serif; font-size: 72px',
    );
  }
});

it("preserves the portrait caption font size fallback for V1 renders", () => {
  const rendered = compatibilityRenderPlan(legacyImagePlan());
  expect(renderPlanHtml(rendered, "portrait")).toContain(
    'font-family: "sans-serif", sans-serif; font-size: 68px',
  );
});

it("keeps the original caption exit point when the visible item is clipped by the work boundary", () => {
  const plan = migrateV1({
    schemaVersion: 1,
    id: "clipped-caption-animation",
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
        framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
        captions: [{ text: "境界で切られる字幕", startFrame: 80, durationFrames: 40 }],
      },
      {
        id: "scene-two",
        type: "image",
        asset: "assets/second.png",
        durationFrames: 10,
        sourceStartFrame: 0,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
      },
    ],
  });
  const caption = plan.items.find((item) => item.type === "caption");
  if (!caption || caption.type !== "caption") throw new Error("字幕がありません");
  expect(caption.durationFrames).toBe(20);
  expect(caption.settings.animationDurationFrames).toBe(40);

  const partition = partitionV2RenderPlan(plan);
  const rendered = createV2RenderPlan(plan, renderStyle, partition);
  const html = renderPlanHtml(rendered, "landscape");
  expect(html).toContain(
    `tl.to("#v2-caption-${caption.id} .caption-text", { opacity: 0, y: -5, duration: 0.12, ease: "power2.in" }, 3.866667);`,
  );
});

it("renders a scene-clipped caption through its independent animation lifetime", () => {
  const plan = migrateV1({
    schemaVersion: 1,
    id: "scene-clipped-caption",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "image",
        asset: "assets/first.png",
        durationFrames: 100,
        sourceStartFrame: 0,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
        captions: [{ text: "遷移を越える字幕", startFrame: 80, durationFrames: 20 }],
      },
      {
        id: "scene-two",
        type: "image",
        asset: "assets/second.png",
        durationFrames: 100,
        sourceStartFrame: 0,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
      },
    ],
  });
  const wrapper = plan.legacyV1!.sceneWrappers[0]!;
  const captionId = wrapper.captionItemIds[0]!;
  const sourceCaption = plan.items.find((item) => item.id === captionId);
  if (!sourceCaption || sourceCaption.type !== "caption") throw new Error("字幕がありません");
  sourceCaption.settings.animationDurationFrames = 40;
  const resized = resizeTimelineItem(plan, wrapper.baseItemId, 90);
  const caption = resized.items.find((item) => item.id === captionId);
  if (!caption || caption.type !== "caption") throw new Error("字幕がありません");

  const partition = partitionV2RenderPlan(resized);
  const rendered = createV2RenderPlan(
    resized,
    renderStyle,
    partition,
    compatibilityRenderPlan(partition.legacyPlan!),
  );
  const renderCaption = rendered.captions?.find((item) => item.id === captionId);
  const html = renderPlanHtml(rendered, "landscape");

  expect(caption).toMatchObject({ durationFrames: 10, settings: { animationDurationFrames: 40 } });
  expect(renderCaption).toMatchObject({ startFrame: 80, durationFrames: 40 });
  expect(html).toContain(`data-caption-item-id="${captionId}"`);
  expect(html).toContain(`data-start="2.666667" data-duration="1.333333"`);
});

it("renders an owner-clipped caption globally after appending media without duplicating its V1 caption", () => {
  const plan = migrateV1({
    schemaVersion: 1,
    id: "appended-owner-clipped-caption",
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
        captions: [{ text: "owner clip", startFrame: 80, durationFrames: 20 }],
      },
    ],
  });
  const caption = plan.items.find((item) => item.type === "caption");
  if (!caption || caption.type !== "caption") throw new Error("字幕がありません");
  caption.settings.animationDurationFrames = 40;
  const videoOrder = Math.max(...plan.tracks.map((track) => track.order)) + 1;
  plan.tracks.push({
    id: "native-video",
    type: "video",
    order: videoOrder,
    visible: true,
    locked: false,
  });
  const appended = addTimelineItem(parseV2(plan), {
    asset: "assets/appended.mp4",
    type: "video",
    startFrame: 100,
    durationFrames: 30,
    trackId: "native-video",
    idFactory: (kind) => `${kind}-appended`,
  });
  const partition = partitionV2RenderPlan(appended);
  const legacyPlan = projectMigratedV2ToV1(partition.legacyPlan!);
  const rendered = createV2RenderPlan(
    appended,
    renderStyle,
    partition,
    compatibilityRenderPlan(partition.legacyPlan!),
  );
  const captionNodes = rendered.captions?.filter((item) => item.id === caption.id) ?? [];
  const html = renderPlanHtml(rendered, "landscape");

  expect(legacyPlan.scenes[0]?.captions).toBeUndefined();
  expect(captionNodes).toHaveLength(1);
  expect(captionNodes[0]).toMatchObject({ startFrame: 80, durationFrames: 40 });
  expect(html.match(new RegExp(`data-caption-item-id="${caption.id}"`, "g"))).toHaveLength(1);
});

it("keeps legacy-v1 caption anchoring for migrated and untouched plans in both aspects", () => {
  const plan = legacyImagePlan();
  const captionId = plan.legacyV1!.sceneWrappers[0]!.captionItemIds[0]!;
  const parsed = parseV2(plan);
  const migratedPartition = partitionV2RenderPlan(parsed);
  const migratedRender = createV2RenderPlan(
    parsed,
    renderStyle,
    migratedPartition,
    compatibilityRenderPlan(migratedPartition.legacyPlan!),
  );
  const untouchedRender = createV1RenderPlan(
    { id: "untouched-v1", fps: 30 },
    {
      timeline: {
        durationFrames: 30,
        scenes: [
          {
            id: "scene-one",
            type: "image",
            asset: "assets/first.png",
            durationFrames: 30,
            sourceStartFrame: 0,
            framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
            startFrame: 0,
            endFrame: 30,
            trackIndex: 0,
            captions: [{ text: "既存字幕", startFrame: 0, durationFrames: 30 }],
          },
        ],
      },
      styles: renderStyle,
      audio: { sfx: [] },
    },
  );
  for (const aspect of ["landscape", "portrait"] as const) {
    const migratedHtml = renderPlanHtml(migratedRender, aspect);
    const untouchedHtml = renderPlanHtml(untouchedRender, aspect);
    expect(migratedHtml).toContain(
      `data-caption-item-id="${captionId}" data-caption-placement="legacy-v1"`,
    );
    expect(untouchedHtml).not.toContain("data-caption-item-id");
    expect(migratedHtml).toContain("left: 4%; right: 4%; bottom:");
    expect(untouchedHtml).toContain("left: 4%; right: 4%; bottom:");
    const migratedCaptionTag =
      migratedHtml.match(new RegExp(`<div id="${captionId}"[^>]+>`))?.[0] ?? "";
    expect(migratedCaptionTag).not.toContain("right:auto");
    expect(untouchedHtml.match(/<div id="caption-0-0"[^>]+>/)?.[0]).not.toContain("right:auto");
    expect(migratedHtml).toContain(aspect === "portrait" ? "bottom: 34%" : "bottom: 7%");
    expect(untouchedHtml).toContain(aspect === "portrait" ? "bottom: 34%" : "bottom: 7%");
  }
});

it("preserves adjacent legacy scenes and the selected transition", () => {
  const plan = legacyImagePlan(true);
  const transitionId = plan.legacyV1!.sceneWrappers[0]!.transitionOutItemId!;
  const preview = createClipPreviewPlan(plan, transitionId);
  expect(preview).toBeDefined();
  const parsed = parseV2(preview!.plan);
  expect(parsed.legacyV1?.sceneWrappers).toHaveLength(2);
  const projected = projectMigratedV2ToV1(partitionV2RenderPlan(parsed).legacyPlan);
  expect(projected.scenes).toHaveLength(2);
  expect(projected.scenes[0]?.transitionOut).toEqual({ type: "crossfade", durationFrames: 15 });
});

it("previews a moved legacy transition against its chronological neighbor", () => {
  const plan = migrateV1({
    schemaVersion: 1,
    id: "legacy-transition-preview-after-move",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 60,
        sourceStartFrame: 0,
        hasAudio: true,
        transitionOut: { type: "crossfade", durationFrames: 10 },
        framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
      },
      {
        id: "scene-two",
        type: "image",
        asset: "assets/second.png",
        durationFrames: 60,
        sourceStartFrame: 0,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
      },
    ],
  });
  const [first, second] = plan.legacyV1!.sceneWrappers;
  if (!first || !second || !first.transitionOutItemId) {
    throw new Error("legacy transition preview fixture is incomplete");
  }

  const moved = moveTimelineItem(plan, first.baseItemId, { startFrame: 180 });
  const preview = createClipPreviewPlan(moved, first.transitionOutItemId);
  expect(preview).toBeDefined();
  expect(preview?.offset).toBe(50);
  const parsed = parseV2(preview!.plan);
  expect(parsed.legacyV1?.sceneWrappers.map((wrapper) => wrapper.sourceSceneId)).toEqual([
    "scene-two",
    "scene-one",
  ]);
  expect(parsed.items.find((item) => item.id === second.baseItemId)?.startFrame).toBe(0);
  expect(parsed.items.find((item) => item.id === first.baseItemId)?.startFrame).toBe(130);
  expect(parsed.items.find((item) => item.id === first.transitionOutItemId)?.startFrame).toBe(180);
});

it("clips native zoomed media to its viewport and uses identical preview/export zoom output", () => {
  const plan = parseV2({
    schemaVersion: 2,
    id: "zoom-parity",
    fps: 30,
    style: "default",
    tracks: [{ id: "video", type: "video", order: 0, visible: true, locked: false }],
    items: [
      {
        id: "zoom-video",
        trackId: "video",
        type: "video",
        asset: "assets/clip.mp4",
        sourceStartFrame: 0,
        startFrame: 0,
        durationFrames: 60,
        settings: {
          framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
          layout: {
            landscape: { x: 0.5, y: 0, width: 0.5, height: 1 },
            portrait: { x: 0, y: 0.5, width: 1, height: 0.5 },
          },
          zoomAnimation: {
            keyframes: [
              { frame: 0, magnification: 1, pivot: { x: 0.5, y: 0.5 }, interpolation: "linear" },
              { frame: 30, magnification: 1.5, pivot: { x: 0.25, y: 0.75 }, interpolation: "hold" },
            ],
          },
        },
      },
    ],
  });
  const render = createV2RenderPlan(plan, renderStyle, partitionV2RenderPlan(plan));
  const exportHtml = renderPlanHtml(render, "landscape");
  const previewPlan = createClipPreviewPlan(plan, "zoom-video")!;
  const preview = createV2RenderPlan(
    parseV2(previewPlan.plan),
    renderStyle,
    partitionV2RenderPlan(parseV2(previewPlan.plan)),
  );
  const previewHtml = renderPlanHtml(preview, "landscape");

  expect(exportHtml).toContain('class="native-viewport"');
  expect(exportHtml).toContain("overflow:hidden");
  expect(exportHtml).toContain("data-zoom-keyframes=");
  expect(exportHtml).toContain("const frame = Math.round(state.frame)");
  const inlineScript = [...exportHtml.matchAll(/<script>\s*([\s\S]*?)<\/script>/g)].at(-1)?.[1];
  expect(inlineScript).toBeDefined();
  expect(() => new Function(inlineScript!)).not.toThrow();
  expect(exportHtml.match(/data-zoom-keyframes="([^"]+)"/)?.[1]).toBe(
    previewHtml.match(/data-zoom-keyframes="([^"]+)"/)?.[1],
  );
});

it("keeps the existing no-zoom native media HTML output hash stable", () => {
  const html = renderPlanHtml(
    {
      id: "hash-fixture",
      title: "Stable output",
      fps: 30,
      durationFrames: 30,
      legacyDurationFrames: 30,
      style: renderStyle,
      visualNodes: [
        {
          kind: "native-media",
          id: "native-stable",
          itemId: "stable",
          trackId: "video",
          trackOrder: 0,
          itemOrder: 0,
          mediaType: "image",
          asset: "assets/stable.png",
          startFrame: 0,
          durationFrames: 30,
          sourceStartFrame: 0,
          framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
          layout: {
            landscape: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
            portrait: { x: 0, y: 0.25, width: 1, height: 0.5 },
          },
        },
      ],
      audioClips: [],
      audioExpected: false,
      hasNativeVisuals: true,
      hasNativeItems: true,
      isV2: true,
    },
    "landscape",
  );
  expect(createHash("sha256").update(html).digest("hex")).toBe(
    "89183896c3815119de81125bbd832b661afba9d743232480f14602e494d7d6e4",
  );
});
