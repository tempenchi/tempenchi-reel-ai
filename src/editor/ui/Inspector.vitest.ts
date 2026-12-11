import { flushSync, mount, unmount } from "svelte";
import { expect, it } from "vite-plus/test";
import { migrateV1, parseV2, type AudioGainPointV2, type EditPlanV2 } from "../shared/edit-plan-v2";
import InspectorSelectionHarness from "./InspectorSelectionHarness.svelte";
import Inspector from "./Inspector.svelte";

function createPlan(): EditPlanV2 {
  return parseV2({
    schemaVersion: 2,
    id: "fixture-travel",
    title: "旅行動画",
    fps: 30,
    style: "default",
    tracks: [
      { id: "video-main", type: "video", order: 0, visible: true, locked: false },
      { id: "music", type: "audio", order: 1, visible: true, locked: false, gain: 1, muted: false },
      { id: "captions", type: "caption", order: 2, visible: true, locked: false },
      { id: "transitions", type: "transition", order: 3, visible: true, locked: false },
      { id: "effects", type: "effect", order: 4, visible: true, locked: false },
    ],
    items: [
      {
        id: "video-one",
        trackId: "video-main",
        type: "video",
        asset: "assets/station.mp4",
        sourceStartFrame: 30,
        startFrame: 60,
        durationFrames: 90,
        settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
      },
      {
        id: "image-one",
        trackId: "video-main",
        type: "image",
        asset: "assets/map.png",
        sourceStartFrame: 0,
        startFrame: 150,
        durationFrames: 30,
        settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
      },
      {
        id: "audio-one",
        trackId: "music",
        type: "audio",
        asset: "assets/music.wav",
        sourceStartFrame: 45,
        startFrame: 0,
        durationFrames: 120,
        settings: { gain: 1 },
      },
      {
        id: "caption-one",
        trackId: "captions",
        type: "caption",
        startFrame: 120,
        durationFrames: 60,
        settings: {
          text: "駅に到着しました。\nここから旅が始まります。",
          placement: {
            landscape: { mode: "legacy-v1" },
            portrait: { mode: "legacy-v1" },
          },
        },
      },
      {
        id: "transition-one",
        trackId: "transitions",
        type: "transition",
        startFrame: 210,
        durationFrames: 15,
        settings: { type: "crossfade", targetTrackId: "video-main" },
      },
      {
        id: "effect-one",
        trackId: "effects",
        type: "effect",
        startFrame: 240,
        durationFrames: 30,
        settings: { effectType: "brightness", parameters: {} },
      },
    ],
  });
}

function createLegacyTransitionPlan(
  durationFrames: number,
  transition: "cut" | "crossfade" = "crossfade",
  incomingDurationFrames = 5,
): EditPlanV2 {
  const framing = { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } };
  return migrateV1({
    schemaVersion: 1,
    id: "legacy-inspector",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "first",
        type: "image",
        asset: "assets/first.png",
        durationFrames,
        transitionOut:
          transition === "cut"
            ? { type: "cut", durationFrames: 0 }
            : { type: "crossfade", durationFrames: 2 },
        framing,
      },
      {
        id: "second",
        type: "image",
        asset: "assets/second.png",
        durationFrames: incomingDurationFrames,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing,
      },
    ],
  });
}

function render(
  plan: EditPlanV2,
  selectedItemId?: string,
  viewportWidth = 1280,
  extraProps: Record<string, unknown> = {},
) {
  const previousWidth = window.innerWidth;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: viewportWidth });
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(Inspector, {
    target,
    props: {
      plan,
      selectedItemId,
      layoutMode: viewportWidth < 1280 ? "compact" : "wide",
      ...extraProps,
    },
  });
  flushSync();
  return {
    target,
    dispose() {
      unmount(app);
      target.remove();
      Object.defineProperty(window, "innerWidth", { configurable: true, value: previousWidth });
      window.dispatchEvent(new Event("resize"));
    },
  };
}

it("keeps the delete action outside the scrollable settings for every item type", () => {
  const plan = createPlan();

  for (const itemId of [
    "video-one",
    "image-one",
    "audio-one",
    "caption-one",
    "transition-one",
    "effect-one",
  ]) {
    const view = render(plan, itemId);
    const button = view.target.querySelector<HTMLButtonElement>(
      "[data-testid='delete-selected-item']",
    );
    const settings = view.target.querySelector<HTMLElement>("#inspector-details");

    expect(button).not.toBeNull();
    expect(settings?.contains(button)).toBe(false);
    expect(button?.disabled).toBe(false);
    view.dispose();
  }
});

it("keeps effect editing in Inspector without an effect creation entry point", () => {
  const plan = createPlan();
  const visual = render(plan, "video-one");
  expect(visual.target.querySelector("[data-testid='add-effect']")).toBeNull();
  visual.dispose();

  const effect = render(plan, "effect-one");
  expect(effect.target.querySelector("[data-testid='effect-type']")).not.toBeNull();
  expect(effect.target.querySelector("[data-testid='effect-parameters']")).not.toBeNull();
  expect(effect.target.querySelector("[data-testid='effect-duration']")).not.toBeNull();
  effect.dispose();
});

it("uses one default caption font size for both aspects", () => {
  const plan = createPlan();
  const landscape = render(plan, "caption-one", 1280, { captionAspect: "landscape" });
  expect(
    landscape.target.querySelector<HTMLInputElement>("[data-testid='caption-font-size']")?.value,
  ).toBe("72");
  landscape.dispose();

  const portrait = render(plan, "caption-one", 1280, { captionAspect: "portrait" });
  expect(
    portrait.target.querySelector<HTMLInputElement>("[data-testid='caption-font-size']")?.value,
  ).toBe("72");
  portrait.dispose();
});

it("collapses inspector details at 1279px and lets the user expand them", () => {
  const view = render(createPlan(), "caption-one", 1279);
  const toggle = view.target.querySelector<HTMLButtonElement>("[data-testid='inspector-toggle']");
  const details = view.target.querySelector<HTMLElement>("#inspector-details");

  expect(toggle?.textContent).toContain("詳細を表示");
  expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  expect(toggle?.getAttribute("aria-controls")).toBe("inspector-details");
  expect(details?.hidden).toBe(true);
  expect(view.target.querySelector(".inspector")?.classList.contains("compact")).toBe(true);
  expect(view.target.querySelector(".inspector")?.classList.contains("compact-expanded")).toBe(
    false,
  );

  toggle?.click();
  flushSync();
  expect(toggle?.textContent).toContain("詳細を隠す");
  expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  expect(details?.hidden).toBe(false);
  expect(view.target.querySelector(".inspector")?.classList.contains("compact-expanded")).toBe(
    true,
  );
  expect(
    details?.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")?.value,
  ).toContain("駅に到着しました。");

  toggle?.click();
  flushSync();
  expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  expect(details?.hidden).toBe(true);
  view.dispose();
});

it("keeps inspector details open at the 1280px desktop width", () => {
  const view = render(createPlan(), "video-one", 1280);
  const details = view.target.querySelector<HTMLElement>("#inspector-details");
  expect(view.target.querySelector("[data-testid='inspector-toggle']")).toBeNull();
  expect(details?.hidden).toBe(false);
  expect(view.target.querySelector(".inspector")?.classList.contains("compact")).toBe(false);
  expect(view.target.textContent).toContain("assets/station.mp4");
  view.dispose();
});

it("asks the user to select an item when none is selected", () => {
  const view = render(createPlan());
  expect(view.target.querySelector("[data-testid='inspector-empty']")?.textContent).toContain(
    "クリップを選択",
  );
  expect(view.target.querySelector(".details")).toBeNull();
  view.dispose();
});

it("bounds transition choices by the incoming scene length", () => {
  const plan = createLegacyTransitionPlan(20, "cut", 1);
  const first = plan.legacyV1!.sceneWrappers.find((wrapper) => wrapper.sourceSceneId === "first")!;
  const view = render(plan, first.baseItemId);
  const type = view.target.querySelector<HTMLSelectElement>(
    "[data-testid='scene-transition-type']",
  )!;
  expect(type.disabled).toBe(false);
  expect(type.querySelector<HTMLOptionElement>("option[value='crossfade']")?.disabled).toBe(true);
  expect(type.querySelector<HTMLOptionElement>("option[value='slide-left']")?.disabled).toBe(true);
  expect(type.querySelector<HTMLOptionElement>("option[value='dip']")?.disabled).toBe(false);
  view.dispose();
});

it("keeps the semantic final scene transition selector disabled when wrapper storage is reversed", () => {
  const plan = createLegacyTransitionPlan(20, "cut", 10);
  plan.legacyV1!.sceneWrappers.reverse();
  const final = [...plan.legacyV1!.sceneWrappers]
    .sort((left, right) => {
      const leftBase = plan.items.find((item) => item.id === left.baseItemId)!;
      const rightBase = plan.items.find((item) => item.id === right.baseItemId)!;
      return (
        leftBase.startFrame - rightBase.startFrame ||
        left.baseItemId.localeCompare(right.baseItemId)
      );
    })
    .at(-1)!;
  const view = render(plan, final.baseItemId);
  expect(
    view.target.querySelector<HTMLSelectElement>("[data-testid='scene-transition-type']")?.disabled,
  ).toBe(true);
  view.dispose();
});

it("allows only cut for a transition attached to the chronological final scene", () => {
  const plan = createLegacyTransitionPlan(20, "crossfade", 10);
  const [first, final] = plan.legacyV1!.sceneWrappers;
  if (!first || !final || !first.transitionOutItemId)
    throw new Error("legacy transition is missing");
  final.transitionOutItemId = first.transitionOutItemId;
  delete first.transitionOutItemId;
  const view = render(plan, final.transitionOutItemId);
  const type = view.target.querySelector<HTMLSelectElement>("[data-testid='transition-type']")!;
  expect(type.querySelector<HTMLOptionElement>("option[value='crossfade']")?.disabled).toBe(true);
  expect(type.querySelector<HTMLOptionElement>("option[value='dip']")?.disabled).toBe(true);
  expect(type.querySelector<HTMLOptionElement>("option[value='cut']")?.disabled).toBe(false);
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='transition-duration']")?.disabled,
  ).toBe(true);
  view.dispose();
});

it("keeps slide transition choices available and disables one-frame incoming overlap choices", () => {
  const plan = createLegacyTransitionPlan(20, "crossfade", 10);
  const outgoing = plan.legacyV1!.sceneWrappers.find(
    (wrapper) => wrapper.sourceSceneId === "first",
  )!;
  const transition = plan.items.find((item) => item.id === outgoing.transitionOutItemId)!;
  if (transition.type !== "transition") throw new Error("transition is missing");
  transition.settings = { type: "slide-left" };
  const view = render(plan, transition.id);
  expect(view.target.querySelector("[data-testid='slide-render-boundary']")).toBeNull();
  const type = view.target.querySelector<HTMLSelectElement>("[data-testid='transition-type']")!;
  expect(type.querySelector<HTMLOptionElement>("option[value='slide-right']")?.disabled).toBe(
    false,
  );
  expect(type.querySelector<HTMLOptionElement>("option[value='crossfade']")?.disabled).toBe(false);
  view.dispose();
});

it("lets a standalone transition select its target video track", () => {
  const plan = createPlan();
  plan.tracks.push({ id: "video-alt", type: "video", order: 5, visible: true, locked: false });
  const updates: unknown[] = [];
  const view = render(plan, "transition-one", 1280, {
    onSetTransitionTargetTrack: (...args: unknown[]) => updates.push(args),
  });
  const target = view.target.querySelector<HTMLSelectElement>(
    "[data-testid='transition-target-track']",
  )!;
  expect(target.value).toBe("video-main");
  expect(target.querySelector("option[value='video-alt']")).not.toBeNull();
  target.value = "video-alt";
  target.dispatchEvent(new Event("change", { bubbles: true }));
  expect(updates).toEqual([["transition-one", "video-alt"]]);
  view.dispose();
});

it("creates viewport-pivot zoom keyframes for the selected clip", () => {
  const updates: unknown[] = [];
  const plan = createPlan();
  const view = render(plan, "video-one", 1280, {
    playheadFrame: 65,
    onSetZoomAnimation: (...args: unknown[]) => updates.push(args),
  });
  const enabled = view.target.querySelector<HTMLInputElement>(
    "[aria-label='キーフレームズームを有効にする']",
  )!;
  enabled.checked = true;
  enabled.dispatchEvent(new Event("change", { bubbles: true }));
  expect(updates[0]).toEqual([
    "video-one",
    {
      keyframes: [
        { frame: 0, magnification: 1, pivot: { x: 0.5, y: 0.5 }, interpolation: "linear" },
        { frame: 30, magnification: 1.06, pivot: { x: 0.5, y: 0.5 }, interpolation: "hold" },
      ],
    },
  ]);
  view.dispose();
});

it("disables keyframe zoom on legacy scene media", () => {
  const plan = createPlan();
  plan.legacyV1 = {
    sceneWrappers: [
      {
        sourceSceneId: "legacy",
        baseItemId: "video-one",
        layerItemIds: ["image-one"],
        sourceLayerIds: ["layer"],
        captionItemIds: [],
      },
    ],
    trackOrderIds: [],
    audioItems: { sfxItemIds: [] },
  };
  const view = render(plan, "video-one");
  expect(
    view.target.querySelector<HTMLInputElement>("[aria-label='キーフレームズームを有効にする']")
      ?.disabled,
  ).toBe(true);
  view.dispose();
  const layerView = render(plan, "image-one");
  expect(
    layerView.target.querySelector<HTMLInputElement>(
      "[aria-label='キーフレームズームを有効にする']",
    )?.disabled,
  ).toBe(true);
  layerView.dispose();
});

it("removes stale curve values when zoom interpolation changes", () => {
  const updates: unknown[] = [];
  const plan = createPlan();
  const video = plan.items.find((item) => item.id === "video-one");
  if (!video || video.type !== "video") throw new Error("video item is missing");
  video.settings.zoomAnimation = {
    keyframes: [
      { frame: 0, magnification: 1, pivot: { x: 0.5, y: 0.5 }, interpolation: "curve", curve: 0.6 },
    ],
  };
  const view = render(plan, "video-one", 1280, {
    onSetZoomAnimation: (...args: unknown[]) => updates.push(args),
  });
  const select = view.target.querySelector<HTMLSelectElement>(
    "[aria-label='ズームポイント1の補間']",
  )!;
  select.value = "linear";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  expect(updates).toEqual([
    [
      "video-one",
      {
        keyframes: [
          { frame: 0, magnification: 1, pivot: { x: 0.5, y: 0.5 }, interpolation: "linear" },
        ],
      },
    ],
  ]);
  view.dispose();
});

it("rejects duplicate zoom keyframe frames and restores the last valid position", () => {
  const updates: unknown[] = [];
  const plan = createPlan();
  const video = plan.items.find((item) => item.id === "video-one");
  if (!video || video.type !== "video") throw new Error("video item is missing");
  video.settings.zoomAnimation = {
    keyframes: [
      { frame: 0, magnification: 1, pivot: { x: 0.5, y: 0.5 }, interpolation: "linear" },
      { frame: 30, magnification: 1.2, pivot: { x: 0.5, y: 0.5 }, interpolation: "hold" },
    ],
  };
  const view = render(plan, "video-one", 1280, {
    onSetZoomAnimation: (...args: unknown[]) => updates.push(args),
  });
  const input = view.target.querySelector<HTMLInputElement>(
    "[aria-label='ズームポイント2のフレーム']",
  )!;
  input.value = "0";
  input.dispatchEvent(new Event("change", { bubbles: true }));
  expect(updates).toEqual([]);
  expect(input.value).toBe("30");
  view.dispose();
});

it("edits caption text, the common style, and aspect placement controls", () => {
  const updates: unknown[] = [];
  const view = render(createPlan(), "caption-one", 1280, {
    captionMeasurement: {
      placement: { mode: "center", x: 0.42, y: 0.76, width: 0.62, lineBreaks: [] },
      boxHeight: 0.12,
    },
    onSetCaptionText: (...args: unknown[]) => updates.push(["text", ...args]),
    onSetCaptionNarrationText: (...args: unknown[]) => updates.push(["narration", ...args]),
    onSetCaptionPlacement: (...args: unknown[]) => updates.push(["placement", ...args]),
    onSetCommonStyle: (...args: unknown[]) => updates.push(["style", ...args]),
    onSetCommonCaptionStyleValue: (...args: unknown[]) => updates.push(["style-value", ...args]),
  });
  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "本文だけを編集";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  const narration = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  narration.value = "読み上げだけを編集";
  narration.dispatchEvent(new Event("change", { bubbles: true }));
  const x = view.target.querySelector<HTMLInputElement>("[data-testid='caption-position-x']")!;
  x.value = "0.35";
  x.dispatchEvent(new Event("change", { bubbles: true }));
  const width = view.target.querySelector<HTMLInputElement>("[data-testid='caption-width']")!;
  width.value = "0.6";
  width.dispatchEvent(new Event("change", { bubbles: true }));
  const lineBreaks = view.target.querySelector<HTMLInputElement>(
    "[data-testid='caption-line-breaks']",
  )!;
  lineBreaks.value = "2, 5";
  lineBreaks.dispatchEvent(new Event("change", { bubbles: true }));
  const fontSize = view.target.querySelector<HTMLInputElement>(
    "[data-testid='caption-font-size']",
  )!;
  fontSize.value = "84";
  fontSize.dispatchEvent(new Event("change", { bubbles: true }));
  const font = view.target.querySelector<HTMLInputElement>("[data-testid='caption-font']")!;
  font.value = "serif";
  font.dispatchEvent(new Event("change", { bubbles: true }));
  const textColor = view.target.querySelector<HTMLInputElement>(
    "[data-testid='caption-text-color']",
  )!;
  textColor.value = "#123456";
  textColor.dispatchEvent(new Event("change", { bubbles: true }));
  const backgroundColor = view.target.querySelector<HTMLInputElement>(
    "[data-testid='caption-background-color']",
  )!;
  backgroundColor.value = "#abcdef";
  backgroundColor.dispatchEvent(new Event("change", { bubbles: true }));
  const style = view.target.querySelector<HTMLSelectElement>(
    "[data-testid='caption-common-style']",
  )!;
  style.value = "cinematic";
  style.dispatchEvent(new Event("change", { bubbles: true }));

  expect(updates).toEqual([
    ["text", "caption-one", "本文だけを編集"],
    ["narration", "caption-one", "読み上げだけを編集"],
    ["placement", "caption-one", "landscape", "x", 0.35],
    ["placement", "caption-one", "landscape", "width", 0.6],
    ["placement", "caption-one", "landscape", "lineBreaks", [2, 5]],
    ["style-value", "fontSize", 84],
    ["style-value", "font", "serif"],
    ["style-value", "textColor", "#123456"],
    ["style-value", "backgroundColor", "#abcdef"],
    ["style", "cinematic"],
  ]);
  view.dispose();
});

it("applies the selected speaker preset to the current caption", () => {
  const plan = createPlan();
  plan.speakerPresets = [
    {
      id: "speaker-one",
      displayName: "話者一",
      voice: { engine: "voicevox", speaker: "3", model: "voicevox", voiceId: "3" },
      captionStyle: { font: "Noto Sans JP", textColor: "#00ff00", backgroundColor: "#101820" },
    },
  ];
  const applied: unknown[] = [];
  const view = render(plan, "caption-one", 1280, {
    onApplySpeakerPreset: (...args: unknown[]) => applied.push(args),
  });
  const preset = view.target.querySelector<HTMLSelectElement>(
    "[data-testid='caption-speaker-preset']",
  )!;
  preset.value = "speaker-one";
  preset.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  view.target
    .querySelector<HTMLButtonElement>("[data-testid='apply-caption-speaker-preset']")!
    .click();
  expect(applied).toEqual([["caption-one", "speaker-one"]]);
  view.dispose();
});

it("disables caption style and preset edits when the caption track is hidden or measuring", () => {
  const plan = createPlan();
  plan.tracks.find((track) => track.id === "captions")!.visible = false;
  plan.speakerPresets = [
    {
      id: "speaker-one",
      displayName: "話者一",
      voice: { engine: "voicevox", speaker: "3", model: "voicevox", voiceId: "3" },
      captionStyle: { font: "Noto Sans JP", textColor: "#00ff00", backgroundColor: "#101820" },
    },
  ];
  const hidden = render(plan, "caption-one");
  expect(
    hidden.target.querySelector<HTMLInputElement>("[data-testid='caption-item-font']")?.disabled,
  ).toBe(true);
  expect(
    hidden.target.querySelector<HTMLButtonElement>("[data-testid='apply-caption-speaker-preset']")
      ?.disabled,
  ).toBe(true);
  hidden.dispose();

  plan.tracks.find((track) => track.id === "captions")!.visible = true;
  const measuring = render(plan, "caption-one", 1280, { captionPlanMeasurementBusy: true });
  expect(
    measuring.target.querySelector<HTMLButtonElement>(
      "[data-testid='apply-caption-speaker-preset']",
    )?.disabled,
  ).toBe(true);
  measuring.dispose();
});

it("regenerates narration once on blur only after the read text changes", () => {
  const updates: unknown[] = [];
  const view = render(createPlan(), "caption-one", 1280, {
    onSetCaptionNarrationText: (...args: unknown[]) => updates.push(["text", ...args]),
    onGenerateVoice: (...args: unknown[]) => updates.push(["voice", ...args]),
  });
  const narration = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  narration.focus();
  narration.value = "読み上げを変更";
  narration.dispatchEvent(new FocusEvent("blur", { bubbles: false }));
  expect(updates).toHaveLength(2);
  expect(updates[0]).toEqual(["text", "caption-one", "読み上げを変更"]);
  expect(updates[1]).toMatchObject(["voice", "caption-one", { text: "読み上げを変更" }]);

  view.dispose();

  const unchangedUpdates: unknown[] = [];
  const unchanged = render(createPlan(), "caption-one", 1280, {
    onGenerateVoice: (...args: unknown[]) => unchangedUpdates.push(args),
  });
  const unchangedNarration = unchanged.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  unchangedNarration.focus();
  unchangedNarration.dispatchEvent(new FocusEvent("blur", { bubbles: false }));
  expect(unchangedUpdates).toEqual([]);
  unchanged.dispose();
});

it("does not regenerate narration when only the displayed caption changes", () => {
  const generated: unknown[] = [];
  const view = render(createPlan(), "caption-one", 1280, {
    onGenerateVoice: (...args: unknown[]) => generated.push(args),
  });
  const caption = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  caption.focus();
  caption.value = "画面に表示する変更";
  caption.dispatchEvent(new Event("change", { bubbles: true }));
  caption.blur();
  expect(generated).toEqual([]);
  view.dispose();
});

it("shows custom when caption overrides do not match a preset", () => {
  const plan = createPlan();
  plan.style = "clean";
  plan.captionStyle = { font: "serif" };
  const updates: unknown[] = [];
  const view = render(plan, "caption-one", 1280, {
    onSetCommonStyle: (...args: unknown[]) => updates.push(args),
  });
  const style = view.target.querySelector<HTMLSelectElement>(
    "[data-testid='caption-common-style']",
  )!;

  expect(style.value).toBe("custom");
  style.value = "clean";
  style.dispatchEvent(new Event("change", { bubbles: true }));
  expect(updates).toEqual([["clean"]]);
  view.dispose();
});

it("shows frame-accurate timeline and source values for visual media", () => {
  const view = render(createPlan(), "video-one");
  const text = view.target.textContent ?? "";
  expect(text).toContain("assets/station.mp4");
  expect(text).toContain("00:00:02:00");
  expect(text).toContain("(60f · 2.00秒)");
  expect(text).toContain("00:00:05:00");
  expect(text).toContain("(150f)");
  expect(text).toContain("00:00:03:00");
  expect(text).toContain("assets/station.mp4");
  expect(text).toContain("素材開始");
  expect(text).toContain("00:00:01:00");
  expect(text).toContain("素材終端（排他）");
  expect(text).toContain("00:00:04:00");
  view.dispose();
});

it("shows audio asset path and source offsets", () => {
  const view = render(createPlan(), "audio-one");
  const text = view.target.textContent ?? "";
  expect(text).toContain("音声 · music");
  expect(text).toContain("assets/music.wav");
  expect(text).toContain("00:00:01:15");
  expect(text).toContain("00:00:05:15");
  view.dispose();
});

it("edits audio fades with integer frames and displays their duration in seconds", () => {
  const changes: Array<[string, string, number]> = [];
  const view = render(createPlan(), "audio-one", 1280, {
    onSetAudioFadeFrames: (itemId: string, field: string, frame: number) => {
      changes.push([itemId, field, frame]);
    },
  });
  const fadeIn = view.target.querySelector<HTMLInputElement>("[data-testid='audio-fade-in']");
  const fadeOut = view.target.querySelector<HTMLInputElement>("[data-testid='audio-fade-out']");
  expect(fadeIn?.value).toBe("0");
  expect(fadeOut?.value).toBe("0");
  expect(fadeIn?.max).toBe("120");
  expect(fadeOut?.max).toBe("120");
  expect(view.target.textContent).toContain("フェードイン（フレーム）");
  expect(view.target.textContent).toContain("フェードアウト（フレーム）");
  expect(view.target.textContent).toContain("フェードイン＋フェードアウトの合計がクリップ尺以内");

  fadeIn!.value = "12";
  fadeIn!.dispatchEvent(new Event("change", { bubbles: true }));
  expect(changes).toEqual([["audio-one", "fadeInFrames", 12]]);
  view.dispose();

  const withFadeOut = render(
    {
      ...createPlan(),
      items: createPlan().items.map((item) =>
        item.id === "audio-one" && item.type === "audio"
          ? { ...item, settings: { ...item.settings, fadeOutFrames: 30 } }
          : item,
      ),
    },
    "audio-one",
  );
  expect(
    withFadeOut.target.querySelector<HTMLInputElement>("[data-testid='audio-fade-in']")?.max,
  ).toBe("90");
  expect(
    withFadeOut.target.querySelector<HTMLInputElement>("[data-testid='audio-fade-out']")?.max,
  ).toBe("120");
  withFadeOut.dispose();
});

it("exposes media playback speed and audio pitch preservation controls", () => {
  const changes: Array<[string, number]> = [];
  const pitches: Array<[string, boolean]> = [];
  const view = render(createPlan(), "audio-one", 1280, {
    onSetPlaybackSpeed: (itemId: string, speed: number) => changes.push([itemId, speed]),
    onSetPitchPreservation: (itemId: string, value: boolean) => pitches.push([itemId, value]),
  });
  const speed = view.target.querySelector<HTMLInputElement>("[data-testid='media-playback-speed']");
  const pitch = view.target.querySelector<HTMLInputElement>("[data-testid='media-preserve-pitch']");
  expect(speed?.min).toBe("0.25");
  expect(speed?.max).toBe("10");
  expect(speed?.value).toBe("1");
  expect(pitch?.checked).toBe(true);
  speed!.value = "2.5";
  speed!.dispatchEvent(new Event("change", { bubbles: true }));
  pitch!.checked = false;
  pitch!.dispatchEvent(new Event("change", { bubbles: true }));
  expect(changes).toEqual([["audio-one", 2.5]]);
  expect(pitches).toEqual([["audio-one", false]]);
  view.dispose();
});

it("adds a clip-local gain point at the playhead or clip end and disables adding outside the clip or at an existing point", () => {
  const changes: Array<[string, number]> = [];
  const plan = createPlan();
  const audio = plan.items.find((item) => item.id === "audio-one");
  if (!audio || audio.type !== "audio") throw new Error("音声アイテムがありません");
  audio.startFrame = 30;

  const inside = render(plan, "audio-one", 1280, {
    playheadFrame: 75,
    onAddAudioGainPoint: (id: string, frame: number) => changes.push([id, frame]),
  });
  const add = inside.target.querySelector<HTMLButtonElement>(
    "[data-testid='add-audio-gain-point']",
  )!;
  expect(add.disabled).toBe(false);
  add.click();
  expect(changes).toEqual([["audio-one", 45]]);
  inside.dispose();

  audio.settings.gainPoints = [{ frame: 45, value: 0.7, interpolation: "linear" }];
  const existing = render(plan, "audio-one", 1280, { playheadFrame: 75 });
  expect(
    existing.target.querySelector<HTMLButtonElement>("[data-testid='add-audio-gain-point']")
      ?.disabled,
  ).toBe(true);
  expect(existing.target.textContent).toContain("この位置にはポイントがあります");
  expect(existing.target.querySelector("[data-testid='audio-gain-point-value-0']")).not.toBeNull();
  existing.dispose();

  const terminalChanges: Array<[string, number]> = [];
  const terminal = render(plan, "audio-one", 1280, {
    playheadFrame: 150,
    onAddAudioGainPoint: (id: string, frame: number) => terminalChanges.push([id, frame]),
  });
  const terminalAdd = terminal.target.querySelector<HTMLButtonElement>(
    "[data-testid='add-audio-gain-point']",
  )!;
  expect(terminalAdd.disabled).toBe(false);
  terminalAdd.click();
  expect(terminalChanges).toEqual([["audio-one", 120]]);
  terminal.dispose();

  const outside = render(plan, "audio-one", 1280, { playheadFrame: 151 });
  expect(
    outside.target.querySelector<HTMLButtonElement>("[data-testid='add-audio-gain-point']")
      ?.disabled,
  ).toBe(true);
  outside.dispose();
});

it("edits gain point frame, value, interpolation, curve, and removal through inspector callbacks", () => {
  function planWithPoints(points: AudioGainPointV2[]): EditPlanV2 {
    const plan = createPlan();
    const audio = plan.items.find((item) => item.id === "audio-one");
    if (!audio || audio.type !== "audio") throw new Error("音声アイテムがありません");
    audio.settings.gainPoints = points;
    return plan;
  }

  const updates: Array<[string, number, AudioGainPointV2]> = [];
  const frameView = render(
    planWithPoints([
      { frame: 20, value: 1, interpolation: "linear" },
      { frame: 80, value: 0.5, interpolation: "hold" },
    ]),
    "audio-one",
    1280,
    {
      onUpdateAudioGainPoint: (id: string, index: number, point: AudioGainPointV2) =>
        updates.push([id, index, point]),
    },
  );
  const frame = frameView.target.querySelector<HTMLInputElement>(
    "[data-testid='audio-gain-point-frame-0']",
  )!;
  frame.value = "25";
  frame.dispatchEvent(new Event("change", { bubbles: true }));
  expect(updates.at(-1)).toEqual([
    "audio-one",
    0,
    { frame: 25, value: 1, interpolation: "linear" },
  ]);
  frameView.dispose();

  const valueView = render(
    planWithPoints([{ frame: 20, value: 1, interpolation: "linear" }]),
    "audio-one",
    1280,
    {
      onUpdateAudioGainPoint: (id: string, index: number, point: AudioGainPointV2) =>
        updates.push([id, index, point]),
    },
  );
  const value = valueView.target.querySelector<HTMLInputElement>(
    "[data-testid='audio-gain-point-value-0']",
  )!;
  value.value = "0.8";
  value.dispatchEvent(new Event("change", { bubbles: true }));
  expect(updates.at(-1)).toEqual([
    "audio-one",
    0,
    { frame: 20, value: 0.8, interpolation: "linear" },
  ]);
  valueView.dispose();

  const interpolationView = render(
    planWithPoints([{ frame: 20, value: 1, interpolation: "linear" }]),
    "audio-one",
    1280,
    {
      onUpdateAudioGainPoint: (id: string, index: number, point: AudioGainPointV2) =>
        updates.push([id, index, point]),
    },
  );
  const interpolation = interpolationView.target.querySelector<HTMLSelectElement>(
    "[data-testid='audio-gain-point-interpolation-0']",
  )!;
  interpolation.value = "curve";
  interpolation.dispatchEvent(new Event("change", { bubbles: true }));
  expect(updates.at(-1)).toEqual([
    "audio-one",
    0,
    { frame: 20, value: 1, interpolation: "curve", curve: 0 },
  ]);
  interpolationView.dispose();

  const curveView = render(
    planWithPoints([{ frame: 20, value: 1, interpolation: "curve", curve: 0 }]),
    "audio-one",
    1280,
    {
      onUpdateAudioGainPoint: (id: string, index: number, point: AudioGainPointV2) =>
        updates.push([id, index, point]),
    },
  );
  const curve = curveView.target.querySelector<HTMLInputElement>(
    "[data-testid='audio-gain-point-curve-0']",
  )!;
  curve.value = "0.5";
  curve.dispatchEvent(new Event("change", { bubbles: true }));
  expect(updates.at(-1)).toEqual([
    "audio-one",
    0,
    { frame: 20, value: 1, interpolation: "curve", curve: 0.5 },
  ]);
  curveView.dispose();

  const removals: Array<[string, number]> = [];
  const removeView = render(
    planWithPoints([
      { frame: 20, value: 1, interpolation: "linear" },
      { frame: 80, value: 0.5, interpolation: "hold" },
    ]),
    "audio-one",
    1280,
    {
      onRemoveAudioGainPoint: (id: string, index: number) => removals.push([id, index]),
    },
  );
  removeView.target
    .querySelector<HTMLButtonElement>("[data-testid='remove-audio-gain-point-1']")!
    .click();
  expect(removals).toEqual([["audio-one", 1]]);
  removeView.dispose();
});

it("edits source-in and exclusive source-out with integer frame inputs", () => {
  const changes: Array<[string, number]> = [];
  const view = render(createPlan(), "video-one", 1280, {
    onSetSourceStartFrame: (id: string, frame: number) => changes.push([id, frame]),
    onSetSourceEndFrame: (id: string, frame: number) => changes.push([id, frame]),
  });
  const sourceStart = view.target.querySelector<HTMLInputElement>(
    "[data-testid='source-start-frame']",
  )!;
  const sourceEnd = view.target.querySelector<HTMLInputElement>(
    "[data-testid='source-end-frame']",
  )!;

  expect(sourceStart.type).toBe("number");
  expect(sourceStart.step).toBe("1");
  expect(sourceStart.value).toBe("30");
  expect(sourceEnd.value).toBe("120");

  sourceStart.value = "45";
  sourceStart.dispatchEvent(new Event("change", { bubbles: true }));
  sourceEnd.value = "100";
  sourceEnd.dispatchEvent(new Event("change", { bubbles: true }));
  expect(changes).toEqual([
    ["video-one", 45],
    ["video-one", 100],
  ]);
  view.dispose();
});

it("marks the preview frame as source-in and inclusive source-out only inside the selected item", () => {
  const changes: Array<[string, number]> = [];
  const plan = createPlan();
  const video = plan.items.find((item) => item.id === "video-one");
  if (video?.type !== "video") throw new Error("video fixture is missing");
  video.settings.speed = 1.5;
  const view = render(plan, "video-one", 1280, {
    playheadFrame: 91,
    onSetSourceStartFrame: (id: string, frame: number) => changes.push([id, frame]),
    onSetSourceEndFrame: (id: string, frame: number) => changes.push([id, frame]),
  });
  const markIn = view.target.querySelector<HTMLButtonElement>("[data-testid='mark-source-in']")!;
  const markOut = view.target.querySelector<HTMLButtonElement>("[data-testid='mark-source-out']")!;

  expect(markIn.disabled).toBe(false);
  expect(markOut.disabled).toBe(false);
  markIn.click();
  markOut.click();
  expect(changes).toEqual([
    ["video-one", 77],
    ["video-one", 78],
  ]);
  view.dispose();

  const outside = render(createPlan(), "video-one", 1280, { playheadFrame: 150 });
  expect(
    outside.target.querySelector<HTMLButtonElement>("[data-testid='mark-source-in']")?.disabled,
  ).toBe(true);
  expect(
    outside.target.querySelector<HTMLButtonElement>("[data-testid='mark-source-out']")?.disabled,
  ).toBe(true);
  outside.dispose();
});

it("disables timeline mark-in/out controls while previewing a source asset", () => {
  const view = render(createPlan(), "video-one", 1280, {
    playheadFrame: 90,
    assetPreviewActive: true,
  });

  for (const selector of [
    "[data-testid='item-duration-frames']",
    "[data-testid='source-start-frame']",
    "[data-testid='source-end-frame']",
    "[data-testid='mark-source-in']",
    "[data-testid='mark-source-out']",
    "[aria-label='キーフレームズームを有効にする']",
    "[data-testid='delete-selected-item']",
  ]) {
    expect(
      view.target.querySelector<HTMLInputElement | HTMLButtonElement>(selector)?.disabled,
    ).toBe(true);
  }
  view.dispose();
});

it("disables caption edits that require the hidden preview during asset preview", () => {
  const view = render(createPlan(), "caption-one", 1280, {
    assetPreviewActive: true,
    pendingVoiceAdoption: true,
  });

  for (const selector of [
    "[data-testid='caption-text']",
    "[data-testid='caption-common-style']",
    "[data-testid='caption-position-x']",
    "[data-testid='caption-position-y']",
    "[data-testid='caption-width']",
    "[data-testid='caption-line-breaks']",
    "[data-testid='caption-font-size']",
    "[data-testid='caption-font']",
    "[data-testid='caption-text-color']",
    "[data-testid='caption-background-color']",
    "[data-testid='delete-selected-item']",
  ]) {
    expect(
      view.target.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
        selector,
      )?.disabled,
    ).toBe(true);
  }
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-narration-text']")
      ?.disabled,
  ).toBe(true);
  expect(
    view.target.querySelector<HTMLSelectElement>("[data-testid='voice-engine']")?.disabled,
  ).toBe(true);
  expect(
    view.target.querySelector<HTMLButtonElement>("[data-testid='generate-voice']")?.disabled,
  ).toBe(true);
  expect(
    view.target.querySelector<HTMLButtonElement>("[data-testid='adopt-generated-voice']")?.disabled,
  ).toBe(true);
  view.dispose();
});

it("disables audio, transition, and effect edits while previewing a source asset", () => {
  for (const [itemId, selectors] of [
    [
      "audio-one",
      [
        "[data-testid='audio-fade-in']",
        "[data-testid='audio-fade-out']",
        "[data-testid='add-audio-gain-point']",
        "[data-testid='delete-selected-item']",
      ],
    ],
    [
      "transition-one",
      [
        "[data-testid='transition-type']",
        "[data-testid='transition-duration']",
        "[data-testid='delete-selected-item']",
      ],
    ],
    [
      "effect-one",
      [
        "[data-testid='effect-type']",
        "[data-testid='effect-parameters']",
        "[data-testid='effect-duration']",
        "[data-testid='delete-selected-item']",
      ],
    ],
  ] as const) {
    const view = render(createPlan(), itemId, 1280, { assetPreviewActive: true });
    for (const selector of selectors) {
      expect(
        view.target.querySelector<
          HTMLInputElement | HTMLButtonElement | HTMLSelectElement | HTMLTextAreaElement
        >(selector)?.disabled,
      ).toBe(true);
    }
    expect(view.target.querySelector(".item-heading")?.textContent).toContain(itemId);
    view.dispose();
  }
});

it("shows source range validation errors from the editor operations", () => {
  const view = render(createPlan(), "video-one", 1280, {
    editError: "素材終端は素材開始より後に指定してください。",
  });
  expect(view.target.querySelector("[data-testid='edit-error']")?.textContent).toContain(
    "素材終端",
  );
  view.dispose();
});

it("shows caption content as escaped text", () => {
  const view = render(createPlan(), "caption-one");
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")?.value,
  ).toBe("駅に到着しました。\nここから旅が始まります。");
  expect(view.target.querySelector("script")).toBeNull();
  view.dispose();
});

it("shows transition and effect names", () => {
  const plan = createPlan();
  const transition = render(plan, "transition-one");
  expect(transition.target.textContent).toContain("クロスフェード");
  transition.dispose();

  const effect = render(plan, "effect-one");
  expect(effect.target.textContent).toContain("brightness");
  expect(effect.target.textContent).toContain("エフェクト");
  effect.dispose();
});

it("exposes transition kind and frame controls and lets effect settings be edited", () => {
  const plan = createPlan();
  const transitionTypes: string[] = [];
  let transitionFrames = 0;
  const transition = render(plan, "transition-one", 1280, {
    onSetTransitionType: (_id: string, type: string) => transitionTypes.push(type),
    onSetTransitionDurationFrames: (_id: string, frames: number) => (transitionFrames = frames),
  });
  const type = transition.target.querySelector<HTMLSelectElement>(
    "[data-testid='transition-type']",
  )!;
  type.value = "slide-left";
  type.dispatchEvent(new Event("change", { bubbles: true }));
  const duration = transition.target.querySelector<HTMLInputElement>(
    "[data-testid='transition-duration']",
  )!;
  duration.value = "24";
  duration.dispatchEvent(new Event("change", { bubbles: true }));
  expect(transitionTypes).toEqual(["slide-left"]);
  expect(transitionFrames).toBe(24);
  transition.dispose();

  const effectSettings: unknown[] = [];
  const effect = render(plan, "effect-one", 1280, {
    onSetEffectSettings: (_id: string, name: string, parameters: unknown) =>
      effectSettings.push([name, parameters]),
  });
  expect(
    effect.target.querySelector("[data-testid='effect-render-boundary']")?.textContent,
  ).toContain("対応効果");
  const effectType = effect.target.querySelector<HTMLInputElement>("[data-testid='effect-type']")!;
  effectType.value = "blur";
  effectType.dispatchEvent(new Event("change", { bubbles: true }));
  const parameters = effect.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='effect-parameters']",
  )!;
  parameters.value = '{"radius":5}';
  parameters.dispatchEvent(new Event("change", { bubbles: true }));
  expect(effectSettings).toEqual([
    ["blur", {}],
    ["brightness", { radius: 5 }],
  ]);
  effect.dispose();
});

it("bounds transition duration below its scene, respects the transition-track lock, and clamps a new short-scene duration", () => {
  const plan = createLegacyTransitionPlan(10);
  const transitionId = plan.legacyV1!.sceneWrappers[0]!.transitionOutItemId!;
  const transition = render(plan, transitionId);
  expect(
    transition.target.querySelector<HTMLInputElement>("[data-testid='transition-duration']")?.max,
  ).toBe("4");
  transition.dispose();

  const lockedPlan = createLegacyTransitionPlan(10);
  const firstBaseId = lockedPlan.legacyV1!.sceneWrappers[0]!.baseItemId;
  const selectedTransitionTrack = lockedPlan.tracks.find((track) => track.id === "transitions");
  if (!selectedTransitionTrack) throw new Error("transition track is missing");
  selectedTransitionTrack.locked = true;
  const locked = render(lockedPlan, firstBaseId);
  expect(
    locked.target.querySelector<HTMLSelectElement>("[data-testid='scene-transition-type']")
      ?.disabled,
  ).toBe(true);
  expect(
    locked.target.querySelector<HTMLInputElement>("[data-testid='scene-transition-duration']")
      ?.disabled,
  ).toBe(true);
  locked.dispose();

  const short = createLegacyTransitionPlan(3, "cut", 2);
  const shortBaseId = short.legacyV1!.sceneWrappers[0]!.baseItemId;
  let requestedDuration = 0;
  const shortView = render(short, shortBaseId, 1280, {
    onSetSceneTransition: (_id: string, _type: string, duration: number) =>
      (requestedDuration = duration),
  });
  const type = shortView.target.querySelector<HTMLSelectElement>(
    "[data-testid='scene-transition-type']",
  )!;
  type.value = "crossfade";
  type.dispatchEvent(new Event("change", { bubbles: true }));
  expect(requestedDuration).toBe(1);
  shortView.dispose();
});

it("bounds a dip edge by the outgoing scene in both Inspector selections", () => {
  const plan = createLegacyTransitionPlan(100, "crossfade", 10);
  const wrapper = plan.legacyV1!.sceneWrappers[0]!;
  const transition = plan.items.find((item) => item.id === wrapper.transitionOutItemId)!;
  if (transition.type !== "transition") throw new Error("transition is missing");
  transition.startFrame = 80;
  transition.durationFrames = 40;
  transition.settings = { type: "dip", edgeDurationFrames: 20 };

  const sceneView = render(plan, wrapper.baseItemId);
  expect(
    sceneView.target.querySelector<HTMLInputElement>("[data-testid='scene-transition-duration']")
      ?.max,
  ).toBe("99");
  sceneView.dispose();

  const transitionView = render(plan, transition.id);
  expect(
    transitionView.target.querySelector<HTMLInputElement>("[data-testid='transition-duration']")
      ?.max,
  ).toBe("99");
  transitionView.dispose();
});

it("shows invalid effect JSON through the shared edit error channel", () => {
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(InspectorSelectionHarness, { target, props: { plan: createPlan() } });
  flushSync();

  const parameters = target.querySelector<HTMLTextAreaElement>(
    "[data-testid='effect-parameters']",
  )!;
  parameters.value = "{";
  parameters.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  expect(target.querySelector("[data-testid='edit-error']")).not.toBeNull();

  target.querySelector<HTMLButtonElement>("[data-testid='select-transition']")!.click();
  flushSync();
  target.querySelector<HTMLButtonElement>("[data-testid='select-effect']")!.click();
  flushSync();
  expect(target.querySelector("[data-testid='edit-error']")).toBeNull();
  unmount(app);
  target.remove();
});

it("treats a stale selected item id as no selection", () => {
  const plan = createPlan();
  plan.items = plan.items.filter((item) => item.id !== "video-one");
  const view = render(plan, "video-one");
  expect(view.target.querySelector("[data-testid='inspector-empty']")?.textContent).toContain(
    "クリップを選択",
  );
  expect(view.target.querySelector(".details")).toBeNull();
  view.dispose();
});
