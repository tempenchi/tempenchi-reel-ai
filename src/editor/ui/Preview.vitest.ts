import { flushSync, mount, unmount } from "svelte";
import { expect, it } from "vite-plus/test";
import {
  migrateV1,
  parseV2,
  type Aspect,
  type CaptionPlacementV2,
  type EditPlanV2,
} from "../shared/edit-plan-v2";
import { projectMigratedV2ToV1 } from "../shared/project-v2-to-v1";
import { partitionV2RenderPlan } from "../shared/render-plan";
import type { EditorPlanApi } from "./editor-plan-api";
import Preview from "./Preview.svelte";
import PreviewTestHarness from "./PreviewTestHarness.svelte";

const plan = parseV2({
  schemaVersion: 2,
  id: "fixture-travel",
  title: "旅行動画",
  fps: 30,
  style: "default",
  tracks: [{ id: "captions", type: "caption", order: 0, visible: true, locked: false }],
  items: [
    {
      id: "caption-one",
      trackId: "captions",
      type: "caption",
      startFrame: 0,
      durationFrames: 30,
      settings: {
        text: "サンプル字幕",
        placement: { landscape: { mode: "legacy-v1" }, portrait: { mode: "legacy-v1" } },
      },
    },
  ],
});

function createApi(preview: EditorPlanApi["preview"] = async () => "<html></html>") {
  const aspects: string[] = [];
  const previewPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => ({
      plan,
      revision: "r1",
      sourceSchemaVersion: 2,
      durationFrames: 120,
    }),
    save: async () => ({
      plan,
      revision: "r2",
      sourceSchemaVersion: 2,
      durationFrames: 120,
    }),
    preview: async (nextPlan, aspect) => {
      aspects.push(aspect);
      previewPlans.push(nextPlan);
      return preview(nextPlan, aspect);
    },
  };
  return { api, aspects, previewPlans };
}

function installPostMessageSpy() {
  const messages: Array<{ source: Window; data: unknown; targetOrigin: string }> = [];
  return {
    messages,
    sendPreviewMessage(source: Window, data: unknown, targetOrigin: string) {
      messages.push({ source, data, targetOrigin });
    },
  };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
  flushSync();
}

function render(
  api: EditorPlanApi,
  props: {
    mode?: "composition" | "clip";
    selectedItemId?: string;
    plan?: EditPlanV2;
    playheadFrame?: number;
    onSeek?: (frame: number) => void;
    captionPlanMeasurementRequest?: {
      requestId: number;
      plan: EditPlanV2;
      itemIds: string[];
      generation: number;
    };
    onCaptionPlanMeasurementRejected?: (requestId: number, message: string) => void;
    onCaptionPlacement?: (
      itemId: string,
      aspect: Aspect,
      placement: Extract<CaptionPlacementV2, { mode: "center" }>,
      boxHeight: number,
      planSnapshot: string,
      generation: number,
    ) => void;
    onCaptionMetrics?: (
      itemId: string,
      aspect: Aspect,
      boxHeight: number,
      placement: Extract<CaptionPlacementV2, { mode: "center" }>,
      planSnapshot: string,
      generation: number,
    ) => void;
  } = {},
) {
  const postMessageSpy = installPostMessageSpy();
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(Preview, {
    target,
    props: {
      api,
      plan,
      durationFrames: 120,
      playheadFrame: props.playheadFrame ?? 0,
      ...props,
      onSeek: props.onSeek ?? (() => {}),
      sendPreviewMessage: postMessageSpy.sendPreviewMessage,
    },
  });
  flushSync();
  return {
    target,
    dispose() {
      unmount(app);
      target.remove();
    },
    messages: postMessageSpy.messages,
  };
}

it("enables dragging the selected caption and forwards the measured aspect placement", async () => {
  const { api } = createApi();
  const metrics: [
    string,
    Aspect,
    number,
    Extract<CaptionPlacementV2, { mode: "center" }>,
    string,
    number,
  ][] = [];
  const updates: [
    string,
    Aspect,
    Extract<CaptionPlacementV2, { mode: "center" }>,
    number,
    string,
    number,
  ][] = [];
  const view = render(api, {
    selectedItemId: "caption-one",
    onCaptionPlacement: (...args) => updates.push(args),
    onCaptionMetrics: (...args) => metrics.push(args),
  });
  await settle();
  const iframe = view.target.querySelector("iframe");
  if (!iframe) throw new Error("プレビューiframeが見つかりません");
  iframe.dispatchEvent(new Event("load"));
  flushSync();
  expect(
    view.messages.some(
      (message) =>
        (message.data as { type?: string; itemId?: string }).type === "video-studio-edit-caption" &&
        (message.data as { itemId?: string }).itemId === "caption-one",
    ),
  ).toBe(true);
  sendFrameMessage(iframe, {
    type: "video-studio-caption-metrics",
    itemId: "caption-one",
    x: 0.4,
    y: 0.6,
    width: 0.5,
    boxHeight: 0.12,
    lineBreaks: [],
  });
  expect(metrics).toEqual([
    [
      "caption-one",
      "landscape",
      0.12,
      { mode: "center", x: 0.4, y: 0.6, width: 0.5, lineBreaks: [] },
      JSON.stringify(plan),
      0,
    ],
  ]);
  sendFrameMessage(iframe, {
    type: "video-studio-caption-placement",
    itemId: "caption-one",
    placement: { mode: "center", x: 0.4, y: 0.6, width: 0.5, boxHeight: 0.12, lineBreaks: [] },
  });
  expect(updates).toEqual([
    [
      "caption-one",
      "landscape",
      { mode: "center", x: 0.4, y: 0.6, width: 0.5, lineBreaks: [] },
      0.12,
      JSON.stringify(plan),
      0,
    ],
  ]);
  sendFrameMessage(iframe, {
    type: "video-studio-caption-placement-error",
    itemId: "caption-one",
    message: "字幕の表示枠が画面に収まりません。",
  });
  expect(view.target.querySelector('[role="alert"]')?.textContent).toContain(
    "字幕の表示枠が画面に収まりません",
  );
  view.dispose();
});

it("does not append a late measurement iframe after the other aspect rejects", async () => {
  let resolveLandscape!: (html: string) => void;
  const measuredPlan = structuredClone(plan);
  const api: EditorPlanApi = {
    load: async () => ({ plan, revision: "r1", sourceSchemaVersion: 2, durationFrames: 120 }),
    save: async () => ({ plan, revision: "r2", sourceSchemaVersion: 2, durationFrames: 120 }),
    preview: async (nextPlan, aspect) => {
      if (nextPlan !== measuredPlan) return "<html></html>";
      if (aspect === "landscape")
        return new Promise<string>((resolve) => {
          resolveLandscape = resolve;
        });
      throw new Error("portrait preview failed");
    },
  };
  const rejected: string[] = [];
  const view = render(api, {
    captionPlanMeasurementRequest: {
      requestId: 9,
      plan: measuredPlan,
      itemIds: ["caption-one"],
      generation: 0,
    },
    onCaptionPlanMeasurementRejected: (_requestId, message) => rejected.push(message),
  });
  await settle();
  expect(rejected).toEqual(["portrait preview failed"]);
  expect(document.querySelectorAll("iframe[title='字幕計測 landscape']")).toHaveLength(0);

  resolveLandscape("<html></html>");
  await settle();
  expect(document.querySelectorAll("iframe[title^='字幕計測 ']")).toHaveLength(0);
  view.dispose();
});

it("clears caption dragging when its track becomes locked", async () => {
  const selectedPlan = structuredClone(plan);
  selectedPlan.tracks[0]!.locked = true;
  const { api } = createApi();
  const postMessageSpy = installPostMessageSpy();
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(PreviewTestHarness, {
    target,
    props: {
      api,
      plan: selectedPlan,
      selectedItemId: "caption-one",
      sendPreviewMessage: postMessageSpy.sendPreviewMessage,
    },
  });
  await settle();
  const iframe = target.querySelector("iframe");
  if (!iframe) throw new Error("プレビューiframeが見つかりません");
  iframe.dispatchEvent(new Event("load"));
  flushSync();
  expect(
    postMessageSpy.messages.some(
      (message) => (message.data as { type?: string }).type === "video-studio-clear-caption-edit",
    ),
  ).toBe(true);
  expect(
    postMessageSpy.messages.some(
      (message) => (message.data as { type?: string }).type === "video-studio-edit-caption",
    ),
  ).toBe(false);
  postMessageSpy.messages.length = 0;

  target.querySelector<HTMLButtonElement>("[data-testid='toggle-caption-track-lock']")?.click();
  flushSync();
  expect(
    postMessageSpy.messages.some(
      (message) =>
        (message.data as { type?: string; itemId?: string }).type === "video-studio-edit-caption" &&
        (message.data as { itemId?: string }).itemId === "caption-one",
    ),
  ).toBe(true);

  target.querySelector<HTMLButtonElement>("[data-testid='toggle-caption-track-lock']")?.click();
  flushSync();
  expect(
    postMessageSpy.messages.some(
      (message) => (message.data as { type?: string }).type === "video-studio-clear-caption-edit",
    ),
  ).toBe(true);
  unmount(app);
  target.remove();
});

it("accepts opaque-origin caption measurements only from their srcdoc frame", async () => {
  const { api } = createApi();
  const postMessageSpy = installPostMessageSpy();
  const measurements: Array<{ requestId: number; value: unknown }> = [];
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(Preview, {
    target,
    props: {
      api,
      plan,
      durationFrames: 120,
      playheadFrame: 0,
      onSeek: () => {},
      onCaptionPlanMeasured: (requestId, value) => measurements.push({ requestId, value }),
      captionPlanMeasurementRequest: {
        requestId: 7,
        plan,
        itemIds: ["caption-one"],
        generation: 0,
      },
      sendPreviewMessage: postMessageSpy.sendPreviewMessage,
    },
  });
  await settle();

  const measurementFrames = [...document.querySelectorAll<HTMLIFrameElement>("iframe")].filter(
    (frame) => frame.title.startsWith("字幕計測 "),
  );
  expect(measurementFrames).toHaveLength(2);
  for (const frame of measurementFrames) {
    frame.dispatchEvent(new Event("load"));
  }

  const measurementMessages = postMessageSpy.messages.filter(
    (message) => (message.data as { type?: string }).type === "video-studio-measure-caption-plan",
  );
  expect(measurementMessages.length).toBeGreaterThanOrEqual(2);
  expect(
    measurementMessages.every((message) => message.targetOrigin === window.location.origin),
  ).toBe(true);
  const landscapeFrame = measurementFrames.find((frame) => frame.title.endsWith("landscape"));
  const portraitFrame = measurementFrames.find((frame) => frame.title.endsWith("portrait"));
  if (!landscapeFrame || !portraitFrame) throw new Error("字幕計測iframeが不足しています");
  const response = {
    type: "video-studio-caption-plan-measured",
    requestId: 7,
    aspect: "landscape",
    measurements: {
      "caption-one": {
        placement: { mode: "center", x: 0.5, y: 0.9, width: 0.8, lineBreaks: [] },
        boxHeight: 0.1,
      },
    },
  };
  sendFrameMessage(landscapeFrame, response, "null", window);
  expect(measurements).toHaveLength(0);
  sendFrameMessage(landscapeFrame, response, "null", landscapeFrame.contentWindow);
  sendFrameMessage(
    portraitFrame,
    { ...response, aspect: "portrait" },
    "null",
    portraitFrame.contentWindow,
  );
  await settle();
  expect(measurements).toHaveLength(1);
  expect(measurements[0]).toMatchObject({ requestId: 7 });
  unmount(app);
  target.remove();
});

it("clears caption editing when another item is selected", async () => {
  const videoPlan = parseV2({
    ...structuredClone(plan),
    tracks: [
      ...plan.tracks,
      { id: "video", type: "video", order: 1, visible: true, locked: false },
    ],
    items: [
      ...plan.items,
      {
        id: "video-one",
        trackId: "video",
        type: "video",
        asset: "assets/video.mp4",
        sourceStartFrame: 0,
        startFrame: 0,
        durationFrames: 30,
        settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
      },
    ],
  });
  const { api } = createApi();
  const view = render(api, { selectedItemId: "video-one", plan: videoPlan });
  await settle();
  const iframe = view.target.querySelector("iframe");
  if (!iframe) throw new Error("プレビューiframeが見つかりません");
  iframe.dispatchEvent(new Event("load"));
  flushSync();
  expect(
    view.messages.some(
      (message) => (message.data as { type?: string }).type === "video-studio-clear-caption-edit",
    ),
  ).toBe(true);
  view.dispose();
});

it("previews only the selected clip in an identifiable clip mode", async () => {
  const clipPlan = parseV2({
    schemaVersion: 2,
    id: "fixture-travel",
    fps: 30,
    style: "default",
    tracks: [
      { id: "video", type: "video", order: 0, visible: true, locked: false },
      { id: "captions", type: "caption", order: 1, visible: true, locked: false },
      { id: "audio", type: "audio", order: 2, visible: true, locked: false, gain: 1, muted: false },
    ],
    items: [
      {
        id: "video-later",
        trackId: "video",
        type: "video",
        asset: "assets/later.mp4",
        sourceStartFrame: 12,
        startFrame: 90,
        durationFrames: 45,
        groupId: "linked-source",
        settings: {
          framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
          sourceAudio: { hasAudio: true, gain: 1 },
        },
      },
      {
        id: "video-later-audio",
        trackId: "audio",
        type: "audio",
        asset: "assets/later.mp4",
        sourceStartFrame: 12,
        startFrame: 90,
        durationFrames: 45,
        groupId: "linked-source",
        sourceVideoItemId: "video-later",
        settings: { gain: 1 },
      },
      {
        id: "caption-overlay",
        trackId: "captions",
        type: "caption",
        startFrame: 90,
        durationFrames: 45,
        settings: {
          text: "overlay",
          placement: { landscape: { mode: "legacy-v1" }, portrait: { mode: "legacy-v1" } },
        },
      },
    ],
  });
  const { api, previewPlans } = createApi();
  const view = render(api, { mode: "clip", selectedItemId: "video-later", plan: clipPlan });
  await settle();

  expect(view.target.querySelector("[data-testid='preview-mode']")?.textContent).toContain(
    "選択クリップ単体",
  );
  expect(view.target.querySelector("iframe")?.title).toContain("選択クリップ単体");
  expect(previewPlans).toHaveLength(1);
  expect(previewPlans[0]?.items.map((item) => item.id)).toEqual([
    "video-later",
    "video-later-audio",
  ]);
  expect(previewPlans[0]?.items.every((item) => item.startFrame === 0)).toBe(true);
  expect(previewPlans[0]?.items.every((item) => item.groupId === undefined)).toBe(true);
  expect(previewPlans[0]?.tracks.map((track) => track.id)).toEqual(["video", "audio"]);
  expect(previewPlans[0]?.legacyV1).toBeUndefined();
  expect(parseV2(previewPlans[0]).items).toHaveLength(2);
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='clip-preview-seek']")?.max,
  ).toBe("45");
  view.dispose();
});

it("maps the selected clip seek range through its timeline offset without regenerating the preview", async () => {
  const clipPlan = parseV2({
    schemaVersion: 2,
    id: "fixture-travel",
    fps: 30,
    style: "default",
    tracks: [{ id: "video", type: "video", order: 0, visible: true, locked: false }],
    items: [
      {
        id: "video-later",
        trackId: "video",
        type: "video",
        asset: "assets/later.mp4",
        sourceStartFrame: 0,
        startFrame: 90,
        durationFrames: 45,
        settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
      },
    ],
  });
  const { api, previewPlans } = createApi();
  const seeks: number[] = [];
  const view = render(api, {
    mode: "clip",
    selectedItemId: "video-later",
    plan: clipPlan,
    playheadFrame: 90,
    onSeek: (frame) => seeks.push(frame),
  });
  await settle();
  const iframe = view.target.querySelector("iframe");
  if (!iframe) throw new Error("プレビューiframeが見つかりません");
  iframe.dispatchEvent(new Event("load"));
  flushSync();

  const range = view.target.querySelector<HTMLInputElement>("[data-testid='clip-preview-seek']");
  expect(range?.value).toBe("0");
  expect(range?.max).toBe("45");
  range!.value = "24";
  range!.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();

  expect(seeks).toEqual([114]);
  expect(previewPlans).toHaveLength(1);
  view.dispose();
});

function legacyImagePlan(transitionType: "cut" | "crossfade" = "cut"): EditPlanV2 {
  return migrateV1({
    schemaVersion: 1,
    id: "fixture-travel",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "image",
        asset: "assets/first.png",
        durationFrames: 90,
        sourceStartFrame: 0,
        transitionOut:
          transitionType === "cut"
            ? { type: "cut", durationFrames: 0 }
            : { type: transitionType, durationFrames: 15 },
        framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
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

it("keeps the legacy scene wrapper and caption layout when previewing a migrated caption", async () => {
  const legacyPlan = legacyImagePlan();
  const captionId = legacyPlan.legacyV1!.sceneWrappers[0]!.captionItemIds[0]!;
  const { api, previewPlans } = createApi();
  const view = render(api, { mode: "clip", selectedItemId: captionId, plan: legacyPlan });
  await settle();

  expect(previewPlans).toHaveLength(1);
  const previewPlan = parseV2(previewPlans[0]);
  expect(previewPlan.legacyV1?.sceneWrappers).toHaveLength(1);
  expect(previewPlan.legacyV1?.sceneWrappers[0]?.captionItemIds).toEqual([captionId]);
  const partition = partitionV2RenderPlan(previewPlan);
  const projected = projectMigratedV2ToV1(partition.legacyPlan);
  expect(projected.scenes[0]?.captions?.map((caption) => caption.text)).toEqual(["既存字幕"]);
  expect(previewPlan.items.find((item) => item.id === captionId)?.type).toBe("caption");
  view.dispose();
});

it("keeps the adjacent legacy scenes when previewing a migrated transition", async () => {
  const legacyPlan = legacyImagePlan("crossfade");
  const transitionId = legacyPlan.legacyV1!.sceneWrappers[0]!.transitionOutItemId!;
  const { api, previewPlans } = createApi();
  const view = render(api, { mode: "clip", selectedItemId: transitionId, plan: legacyPlan });
  await settle();

  expect(previewPlans).toHaveLength(1);
  const previewPlan = parseV2(previewPlans[0]);
  expect(previewPlan.legacyV1?.sceneWrappers).toHaveLength(2);
  const partition = partitionV2RenderPlan(previewPlan);
  const projected = projectMigratedV2ToV1(partition.legacyPlan);
  expect(projected.scenes).toHaveLength(2);
  expect(projected.scenes[0]?.transitionOut).toEqual({ type: "crossfade", durationFrames: 15 });
  view.dispose();
});

function sendFrameMessage(
  iframe: HTMLIFrameElement,
  data: unknown,
  origin = window.location.origin,
  source = iframe.contentWindow,
) {
  window.dispatchEvent(new MessageEvent("message", { data, origin, source }));
  flushSync();
}

it("retries a failed hidden preview on activation and stays in sync after hidden edits", async () => {
  const pending: Array<{ resolve: (html: string) => void; reject: (error: Error) => void }> = [];
  const { api, previewPlans } = createApi(
    () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
  );
  const postMessageSpy = installPostMessageSpy();
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(PreviewTestHarness, {
    target,
    props: { api, plan, sendPreviewMessage: postMessageSpy.sendPreviewMessage },
  });
  await settle();
  expect(previewPlans).toHaveLength(1);

  target.querySelector<HTMLButtonElement>("[data-testid='deactivate-preview']")!.click();
  flushSync();
  pending[0]!.reject(new Error("一時的なプレビュー生成エラー"));
  await settle();
  expect(previewPlans).toHaveLength(1);

  target.querySelector<HTMLButtonElement>("[data-testid='activate-preview']")!.click();
  flushSync();
  await settle();
  expect(previewPlans).toHaveLength(2);
  pending[1]!.resolve("<html>retry succeeded</html>");
  await settle();
  const firstFrame = target.querySelector<HTMLIFrameElement>("iframe");
  if (!firstFrame) throw new Error("再試行後のプレビューiframeが見つかりません");
  firstFrame.dispatchEvent(new Event("load"));
  flushSync();

  target.querySelector<HTMLButtonElement>("[data-testid='deactivate-preview']")!.click();
  flushSync();
  sendFrameMessage(firstFrame, { type: "video-studio-time", frame: 15 });
  expect(target.querySelector(".playhead-time")?.textContent).toBe("00:00:00:00");
  target.querySelector<HTMLButtonElement>("[data-testid='edit-preview-plan']")!.click();
  flushSync();
  await settle();
  expect(previewPlans).toHaveLength(2);

  target.querySelector<HTMLButtonElement>("[data-testid='activate-preview']")!.click();
  flushSync();
  await settle();
  expect(previewPlans).toHaveLength(3);
  pending[2]!.resolve("<html>updated composition</html>");
  await settle();
  const updatedFrame = target.querySelector<HTMLIFrameElement>("iframe");
  if (!updatedFrame) throw new Error("更新後のプレビューiframeが見つかりません");
  expect(updatedFrame).not.toBe(firstFrame);
  expect(updatedFrame.getAttribute("srcdoc")).toContain("updated composition");
  updatedFrame.dispatchEvent(new Event("load"));
  flushSync();
  sendFrameMessage(updatedFrame, { type: "video-studio-time", frame: 15 });
  expect(target.querySelector(".playhead-time")?.textContent).toBe("00:00:00:15");

  unmount(app);
  target.remove();
});

it("retries once when a hidden preview request fails after activation", async () => {
  const pending: Array<{ resolve: (html: string) => void; reject: (error: Error) => void }> = [];
  const { api, previewPlans } = createApi(
    () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
  );
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(PreviewTestHarness, {
    target,
    props: { api, plan, sendPreviewMessage: installPostMessageSpy().sendPreviewMessage },
  });
  await settle();
  expect(previewPlans).toHaveLength(1);

  target.querySelector<HTMLButtonElement>("[data-testid='deactivate-preview']")!.click();
  flushSync();
  target.querySelector<HTMLButtonElement>("[data-testid='activate-preview']")!.click();
  flushSync();
  pending[0]!.reject(new Error("一時的なプレビュー生成エラー"));
  await settle();

  expect(previewPlans).toHaveLength(2);
  expect(target.querySelector("[role='alert']")).toBeNull();
  pending[1]!.reject(new Error("再試行も失敗しました"));
  await settle();
  expect(previewPlans).toHaveLength(2);
  expect(target.querySelector("[role='alert']")?.textContent).toContain("再試行も失敗しました");

  unmount(app);
  target.remove();
});

it("selects a preview aspect and discards stale preview responses", async () => {
  const pending: Array<(html: string) => void> = [];
  const { api, aspects } = createApi(() => new Promise((resolve) => pending.push(resolve)));
  const view = render(api);
  await settle();

  const select = view.target.querySelector<HTMLSelectElement>(
    "select[aria-label='プレビュー画角']",
  );
  expect(select?.value).toBe("landscape");
  expect(aspects).toEqual(["landscape"]);

  if (!select) throw new Error("画角選択が見つかりません");
  select.value = "portrait";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await settle();
  expect(aspects).toEqual(["landscape", "portrait"]);

  pending[1]("<html>portrait</html>");
  await settle();
  expect(view.target.querySelector("iframe")?.getAttribute("srcdoc")).toContain("portrait");
  pending[0]("<html>landscape</html>");
  await settle();
  expect(view.target.querySelector("iframe")?.getAttribute("srcdoc")).toContain("portrait");
  view.dispose();
});

it("shows projection failures without hiding the timeline-facing preview shell", async () => {
  const { api } = createApi(async () => {
    throw new Error("items[caption-1]は現行プレビューで表現できません");
  });
  const view = render(api);
  await settle();

  expect(view.target.querySelector('[role="alert"]')?.textContent).toContain("items[caption-1]");
  expect(view.target.querySelector("[aria-label='プレビュー画角']")).not.toBeNull();
  view.dispose();
});

it("shows audio playback failures reported by its own preview iframe", async () => {
  const { api } = createApi();
  const view = render(api);
  await settle();

  const iframe = view.target.querySelector("iframe");
  if (!iframe) throw new Error("プレビューiframeが見つかりません");
  sendFrameMessage(iframe, {
    type: "video-studio-audio-error",
    message: "音声プレビューに失敗しました: AudioContextを利用できません",
  });
  expect(view.target.querySelector('[role="alert"]')?.textContent).toContain("AudioContext");

  sendFrameMessage(
    iframe,
    { type: "video-studio-audio-error", message: "untrusted" },
    "https://attacker.example",
  );
  expect(view.target.querySelector('[role="alert"]')?.textContent).toContain("AudioContext");
  view.dispose();
});

it("shows recoverable image preview failures reported by its own iframe", async () => {
  const { api } = createApi();
  const view = render(api);
  await settle();

  const iframe = view.target.querySelector("iframe");
  if (!iframe) throw new Error("プレビューiframeが見つかりません");
  sendFrameMessage(iframe, {
    type: "video-studio-image-error",
    message: "画像プレビューを読み込めません。HEIC/PNGの対応を確認してください。",
  });
  expect(view.target.querySelector('[role="alert"]')?.textContent).toContain("HEIC/PNG");
  view.dispose();
});

it("seeks on iframe load, handles playback, syncs trusted time messages, and rejects other sources", async () => {
  const { api } = createApi();
  const postMessageSpy = installPostMessageSpy();
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(PreviewTestHarness, {
    target,
    props: { api, plan, sendPreviewMessage: postMessageSpy.sendPreviewMessage },
  });
  await settle();

  const iframe = target.querySelector("iframe");
  if (!iframe) throw new Error("プレビューiframeが見つかりません");
  const messages = postMessageSpy.messages;
  expect(
    messages.some((message) => {
      const data = message.data as { type?: string; frame?: number };
      return (
        data.type === "video-studio-seek" &&
        data.frame === 0 &&
        message.targetOrigin === window.location.origin
      );
    }),
  ).toBe(true);

  target.querySelector<HTMLButtonElement>(".preview-controls button")?.click();
  flushSync();
  expect(messages.at(-1)?.data).toEqual({ type: "video-studio-play" });
  expect(
    target.querySelector<HTMLButtonElement>(".preview-controls button")?.getAttribute("aria-label"),
  ).toBe("一時停止");

  sendFrameMessage(iframe, { type: "video-studio-time", frame: 7 });
  await settle();
  expect(target.querySelector(".playhead-time")?.textContent).toBe("00:00:00:07");
  expect(
    messages.filter((message) => (message.data as { type?: string }).type === "video-studio-seek"),
  ).toHaveLength(1);

  target.querySelector<HTMLButtonElement>("[data-testid='external-seek']")?.click();
  flushSync();
  expect(messages.at(-1)?.data).toEqual({ type: "video-studio-seek", frame: 12 });

  sendFrameMessage(iframe, { type: "video-studio-time", frame: 30 }, "https://attacker.example");
  expect(target.querySelector(".playhead-time")?.textContent).toBe("00:00:00:12");
  sendFrameMessage(
    iframe,
    { type: "video-studio-time", frame: 30 },
    window.location.origin,
    window,
  );
  expect(target.querySelector(".playhead-time")?.textContent).toBe("00:00:00:12");

  target.querySelector<HTMLButtonElement>(".preview-controls button")?.click();
  flushSync();
  expect(messages.at(-1)?.data).toEqual({ type: "video-studio-pause" });
  sendFrameMessage(iframe, { type: "video-studio-paused" });
  expect(
    target.querySelector<HTMLButtonElement>(".preview-controls button")?.getAttribute("aria-label"),
  ).toBe("再生");

  sendFrameMessage(iframe, { type: "video-studio-time", frame: 999 });
  await settle();
  expect(target.querySelector(".playhead-time")?.textContent).toBe("00:00:04:00");

  unmount(app);
  expect(messages.at(-1)?.data).toEqual({ type: "video-studio-pause" });
  target.remove();
});

it("applies current solo tracks on iframe load and updates them without requesting a new preview", async () => {
  const { api, aspects } = createApi();
  const postMessageSpy = installPostMessageSpy();
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(PreviewTestHarness, {
    target,
    props: { api, plan, sendPreviewMessage: postMessageSpy.sendPreviewMessage },
  });
  await settle();

  const soloMessages = () =>
    postMessageSpy.messages
      .map((message) => message.data as { type?: string; trackIds?: string[] })
      .filter((message) => message.type === "video-studio-solo");
  const iframe = target.querySelector("iframe");
  if (!iframe) throw new Error("プレビューiframeが見つかりません");
  iframe.dispatchEvent(new Event("load"));
  flushSync();
  expect(soloMessages().at(-1)?.trackIds).toEqual(["music"]);

  target.querySelector<HTMLButtonElement>("[data-testid='set-multiple-solo']")?.click();
  flushSync();
  expect(soloMessages().at(-1)?.trackIds).toEqual(["music", "voice"]);
  expect(aspects).toEqual(["landscape"]);

  target.querySelector<HTMLButtonElement>("[data-testid='clear-solo']")?.click();
  flushSync();
  expect(soloMessages().at(-1)?.trackIds).toEqual([]);

  const aspectControl = target.querySelector<HTMLSelectElement>(
    "select[aria-label='プレビュー画角']",
  );
  if (!aspectControl) throw new Error("画角選択が見つかりません");
  aspectControl.value = "portrait";
  aspectControl.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  expect(aspects).toEqual(["landscape", "portrait"]);
  const replacementFrame = target.querySelector("iframe");
  if (!replacementFrame) throw new Error("再生成されたプレビューiframeが見つかりません");
  replacementFrame.dispatchEvent(new Event("load"));
  flushSync();
  expect(soloMessages().at(-1)?.trackIds).toEqual([]);

  unmount(app);
  target.remove();
});

it("keeps a failed proxy actionable when another asset becomes ready", async () => {
  const { api } = createApi();
  const postMessageSpy = installPostMessageSpy();
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(PreviewTestHarness, {
    target,
    props: { api, plan, sendPreviewMessage: postMessageSpy.sendPreviewMessage },
  });
  await settle();
  const iframe = target.querySelector<HTMLIFrameElement>("iframe");
  if (!iframe) throw new Error("プレビューiframeが見つかりません");
  iframe.dispatchEvent(new Event("load"));
  flushSync();

  sendFrameMessage(iframe, {
    type: "video-studio-proxy-state",
    asset: "assets/failed-video.mp4",
    state: "failed",
    message: "unsupported source",
  });
  sendFrameMessage(iframe, {
    type: "video-studio-proxy-state",
    asset: "assets/ready-video.mp4",
    state: "ready",
  });

  expect(target.querySelector(".preview-proxy-status[role='alert']")?.textContent).toContain(
    "unsupported source",
  );
  target.querySelector<HTMLButtonElement>(".preview-proxy-status button")!.click();
  flushSync();
  expect(postMessageSpy.messages.at(-1)?.data).toEqual({
    type: "video-studio-proxy-retry",
    asset: "assets/failed-video.mp4",
  });

  unmount(app);
  target.remove();
});
