import { flushSync, mount, unmount } from "svelte";
import { expect, it } from "vite-plus/test";
import { migrateV1, parseV2, type EditPlanV2, type Item } from "../shared/edit-plan-v2";
import { linkTimelineItems, moveTimelineItem } from "../shared/timeline-edit-operations";
import Timeline from "./Timeline.svelte";

function createPlan(): EditPlanV2 {
  return parseV2({
    schemaVersion: 2,
    id: "fixture-travel",
    title: "旅行動画",
    fps: 30,
    style: "default",
    tracks: [
      { id: "effects", type: "effect", order: 4, visible: true, locked: false },
      { id: "captions", type: "caption", order: 3, visible: true, locked: false },
      { id: "video-main", type: "video", order: 0, visible: true, locked: false },
      { id: "music", type: "audio", order: 2, visible: true, locked: false, gain: 1, muted: false },
      { id: "transitions", type: "transition", order: 1, visible: true, locked: false },
    ],
    items: [
      {
        id: "video-first",
        trackId: "video-main",
        type: "video",
        asset: "assets/station.mp4",
        sourceStartFrame: 0,
        startFrame: 60,
        durationFrames: 90,
        settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
      },
      {
        id: "video-reuse",
        trackId: "video-main",
        type: "video",
        asset: "assets/station.mp4",
        sourceStartFrame: 0,
        startFrame: 300,
        durationFrames: 30,
        settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
      },
      {
        id: "transition-crossfade",
        trackId: "transitions",
        type: "transition",
        startFrame: 150,
        durationFrames: 30,
        settings: { type: "crossfade", targetTrackId: "video-main" },
      },
      {
        id: "music-bed",
        trackId: "music",
        type: "audio",
        asset: "assets/music.wav",
        sourceStartFrame: 0,
        startFrame: 0,
        durationFrames: 600,
        settings: { gain: 1 },
      },
      {
        id: "caption-line",
        trackId: "captions",
        type: "caption",
        startFrame: 120,
        durationFrames: 60,
        settings: {
          text: "駅に到着しました。ここから旅が始まります。たくさん歩きます。",
          placement: {
            landscape: { mode: "legacy-v1" },
            portrait: { mode: "legacy-v1" },
          },
        },
      },
      {
        id: "effect-glow",
        trackId: "effects",
        type: "effect",
        startFrame: 120,
        durationFrames: 60,
        settings: { effectType: "blur", parameters: {} },
      },
    ],
  });
}

function renderTimeline(
  plan: EditPlanV2,
  durationFrames = 600,
  onSelect?: (item: Item, additive?: boolean) => void,
  playheadFrame = 0,
  onSeek?: (frame: number) => void,
  soloTrackIds: readonly string[] = [],
  onToggleSolo?: (trackId: string) => void,
  selectedItemId?: string,
  onToggleLock?: (trackId: string) => void,
  editingDisabled = false,
  onToggleVisibility?: (trackId: string) => void,
  onMoveItem?: (
    itemId: string,
    startFrame: number,
    trackId: string,
    snapToleranceFrames: number,
  ) => number | undefined,
  onResizeItem?: (itemId: string, durationFrames: number) => void,
  onSetSourceStartFrame?: (itemId: string, frame: number) => void,
  selectedItemIds: string[] = selectedItemId ? [selectedItemId] : [],
  onLinkItems?: (itemIds: string[]) => void,
  onUnlinkItem?: (itemId: string) => void,
  onSetAudioTrackGain?: (trackId: string, gain: number) => boolean,
  onAddTransition?: (outgoingItemId: string) => void,
) {
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(Timeline, {
    target,
    props: {
      plan,
      durationFrames,
      selectedItemId,
      selectedItemIds,
      onSelect,
      onLinkItems,
      onUnlinkItem,
      playheadFrame,
      onSeek,
      soloTrackIds,
      onToggleSolo,
      onToggleLock,
      editingDisabled,
      onToggleVisibility,
      onMoveItem,
      onResizeItem,
      onSetSourceStartFrame,
      onSetAudioTrackGain,
      onAddTransition,
    },
  });
  flushSync();
  return {
    target,
    dispose() {
      unmount(app);
      target.remove();
    },
  };
}

function renderEffectHeader(
  plan: EditPlanV2,
  selectedItemId: string | undefined,
  onAddEffect: (itemId: string) => void,
  editingDisabled = false,
) {
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(Timeline, {
    target,
    props: {
      plan,
      durationFrames: 600,
      selectedItemId,
      onAddEffect,
      editingDisabled,
      playheadFrame: 0,
    },
  });
  flushSync();
  return {
    target,
    dispose() {
      unmount(app);
      target.remove();
    },
  };
}

it("keeps effect creation in the Timeline header and enables it only for editable visual clips", () => {
  const plan = createPlan();
  const calls: string[] = [];
  const buttonFor = (selectedItemId: string | undefined, editingDisabled = false) => {
    const view = renderEffectHeader(
      plan,
      selectedItemId,
      (itemId) => calls.push(itemId),
      editingDisabled,
    );
    const button = view.target.querySelector<HTMLButtonElement>("[data-testid='add-effect']")!;
    expect(button.getAttribute("aria-label")).toBe("選択中の映像・画像クリップにエフェクトを追加");
    return { view, button };
  };

  for (const selectedItemId of [undefined, "audio-one"]) {
    const { view, button } = buttonFor(selectedItemId);
    expect(button.disabled).toBe(true);
    view.dispose();
  }

  const disabled = buttonFor("video-first", true);
  expect(disabled.button.disabled).toBe(true);
  disabled.view.dispose();

  const lockedPlan = createPlan();
  lockedPlan.tracks.find((track) => track.id === "video-main")!.locked = true;
  const locked = renderEffectHeader(lockedPlan, "video-first", () => {});
  const lockedButton = locked.target.querySelector<HTMLButtonElement>(
    "[data-testid='add-effect']",
  )!;
  expect(lockedButton.disabled).toBe(true);
  locked.dispose();

  const video = buttonFor("video-first");
  expect(video.button.disabled).toBe(false);
  video.button.click();
  expect(calls).toEqual(["video-first"]);
  video.view.dispose();

  const imagePlan = createPlan();
  imagePlan.items.push({
    id: "image-one",
    trackId: "video-main",
    type: "image",
    asset: "assets/image.png",
    sourceStartFrame: 0,
    startFrame: 0,
    durationFrames: 30,
    settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
  });
  const image = renderEffectHeader(imagePlan, "image-one", (itemId) => calls.push(itemId));
  expect(
    image.target.querySelector<HTMLButtonElement>("[data-testid='add-effect']")?.disabled,
  ).toBe(false);
  image.dispose();
});

it("offers transition creation at an exact adjacent visual cut", () => {
  const plan = createPlan();
  plan.items.push({
    id: "video-second",
    trackId: "video-main",
    type: "image",
    asset: "assets/second.png",
    sourceStartFrame: 0,
    startFrame: 150,
    durationFrames: 90,
    settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
  });
  const calls: string[] = [];
  const view = renderTimeline(
    plan,
    600,
    undefined,
    0,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (id) => calls.push(id),
  );
  const button = view.target.querySelector<HTMLButtonElement>(
    "[data-testid='add-transition-video-first']",
  );
  expect(button).not.toBeNull();
  button?.click();
  expect(calls).toEqual(["video-first"]);
  view.dispose();

  plan.items = plan.items.filter((item) => item.id !== "video-second");
  const noBoundary = renderTimeline(plan);
  expect(noBoundary.target.querySelector("[data-testid='add-transition-video-first']")).toBeNull();
  noBoundary.dispose();
});

it("marks a mismatched native transition at its timeline position", () => {
  const view = renderTimeline(createPlan());
  const transition = view.target.querySelector<HTMLElement>(
    "[data-item-id='transition-crossfade']",
  );
  expect(transition?.classList.contains("timeline-item-invalid")).toBe(true);
  expect(transition?.getAttribute("aria-label")).toContain(
    "無効: 対象映像トラック上の隣接クリップとトランジション区間が一致しません",
  );
  expect(transition?.getAttribute("title")).toContain("無効");
  view.dispose();
});

it("hides transition creation when another visual sorts between the cut clips", () => {
  const plan = createPlan();
  plan.items.push(
    {
      id: "video-intervening",
      trackId: "video-main",
      type: "image",
      asset: "assets/intervening.png",
      sourceStartFrame: 0,
      startFrame: 90,
      durationFrames: 30,
      settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
    },
    {
      id: "video-next-cut",
      trackId: "video-main",
      type: "image",
      asset: "assets/next.png",
      sourceStartFrame: 0,
      startFrame: 150,
      durationFrames: 60,
      settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
    },
  );

  const view = renderTimeline(plan);
  expect(view.target.querySelector("[data-testid='add-transition-video-first']")).toBeNull();
  view.dispose();
});

it("resets rejected audio track gain entries to the plan value", () => {
  const changes: Array<[string, number]> = [];
  const view = renderTimeline(
    createPlan(),
    600,
    undefined,
    0,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (trackId, gain) => {
      if (gain === 1) return false;
      changes.push([trackId, gain]);
      return true;
    },
  );
  const input = view.target.querySelector<HTMLInputElement>(
    "[data-testid='audio-track-gain-music']",
  );
  if (!input) throw new Error("audio track gain control is missing");

  for (const entry of ["", "not-a-number", "-5", "1.0"]) {
    input.value = entry;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    flushSync();
    expect(input.value).toBe("1");
  }
  expect(changes).toEqual([]);
  view.dispose();
});

function dispatchPointer(
  target: HTMLElement,
  type: string,
  pointerId: number,
  clientY: number,
  button = 0,
): Event {
  const event = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId,
    clientY,
    button,
  });
  target.dispatchEvent(event);
  return event;
}

it("supports additive clip selection and invokes explicit link and unlink actions", () => {
  const selected: Array<[string, boolean | undefined]> = [];
  const linked: string[][] = [];
  const unlinked: string[] = [];
  const groupedPlan = createPlan();
  groupedPlan.items.find((item) => item.id === "video-first")!.groupId = "test-group";
  groupedPlan.items.find((item) => item.id === "effect-glow")!.groupId = "test-group";
  const view = renderTimeline(
    groupedPlan,
    600,
    (item, additive) => selected.push([item.id, additive]),
    0,
    undefined,
    [],
    undefined,
    "video-first",
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    ["video-first", "effect-glow"],
    (ids) => linked.push(ids),
    (id) => unlinked.push(id),
  );
  const clip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-reuse']");
  if (!clip) throw new Error("video clip is missing");
  clip.dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true }));
  view.target.querySelector<HTMLButtonElement>(".link-controls button")?.click();
  view.target.querySelectorAll<HTMLButtonElement>(".link-controls button")[1]?.click();
  expect(selected).toEqual([["video-reuse", true]]);
  expect(linked).toEqual([["video-first", "effect-glow"]]);
  expect(unlinked).toEqual(["video-first"]);
  view.dispose();
});

function setTimelineZoom(target: HTMLElement, factor: number): void {
  const slider = target.querySelector<HTMLInputElement>("[data-testid='timeline-zoom-slider']");
  if (!slider) throw new Error("timeline zoom control is missing");
  slider.value = String(factor);
  slider.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
}

it("renders tracks in order and positions items from integer frames", () => {
  const plan = createPlan();
  const view = renderTimeline(plan);

  const lanes = [...view.target.querySelectorAll<HTMLElement>("[data-testid='track-lane']")];
  expect(lanes.map((lane) => lane.dataset.trackId)).toEqual([
    "video-main",
    "transitions",
    "music",
    "captions",
    "effects",
  ]);

  const clip = view.target.querySelector<HTMLButtonElement>('[data-item-id="video-first"]');
  expect(clip?.style.left).toBe("96px");
  expect(clip?.style.width).toBe("144px");
  expect(clip?.dataset.startFrame).toBe("60");
  expect(view.target.querySelector(".timeline-grid")?.getAttribute("style")).toContain("960px");
  expect(view.target.querySelectorAll<HTMLElement>(".ruler-tick")[1].style.left).toBe("480px");
  expect(view.target.querySelector(".duration")?.textContent).toContain("00:20");
  expect(view.target.textContent).toContain("00:00");
  expect(view.target.textContent).toContain("00:10");

  view.dispose();
});

it("moves clips and trims duration or source-in from pointer handles", () => {
  const plan = createPlan();
  const video = plan.items.find((item) => item.id === "video-first");
  if (video?.type !== "video") throw new Error("video fixture is missing");
  video.settings.speed = 1.5;
  const moved: Array<[string, number, string]> = [];
  const resized: Array<[string, number]> = [];
  const sourceStarts: Array<[string, number]> = [];
  const view = renderTimeline(
    plan,
    600,
    undefined,
    0,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    (itemId, startFrame, trackId) => moved.push([itemId, startFrame, trackId]),
    (itemId, durationFrames) => resized.push([itemId, durationFrames]),
    (itemId, frame) => sourceStarts.push([itemId, frame]),
  );
  const lane = view.target.querySelector<HTMLElement>("[data-track-id='video-main']");
  const clip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-first']");
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel");
  if (!lane || !clip || !panel) throw new Error("timeline clip controls are missing");
  const originalElementFromPoint = document.elementFromPoint;
  document.elementFromPoint = () => lane;
  panel.setPointerCapture = () => {};
  const pointer = (type: string, pointerId: number, clientX: number, target: HTMLElement) => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId,
        clientX,
        clientY: 120,
        button: 0,
      }),
    );
    flushSync();
  };

  pointer("pointerdown", 11, 0, clip);
  pointer("pointermove", 11, 32, panel);
  pointer("pointerup", 11, 32, panel);
  expect(moved).toEqual([["video-first", 80, "video-main"]]);

  const endHandle = view.target.querySelector<HTMLButtonElement>(
    "[data-testid='trim-end-video-first']",
  );
  if (!endHandle) throw new Error("clip duration handle is missing");
  pointer("pointerdown", 12, 0, endHandle);
  pointer("pointermove", 12, 16, panel);
  pointer("pointerup", 12, 16, panel);
  expect(resized).toEqual([["video-first", 100]]);

  const startHandle = view.target.querySelector<HTMLButtonElement>(
    "[data-testid='trim-start-video-first']",
  );
  if (!startHandle) throw new Error("clip source-in handle is missing");
  pointer("pointerdown", 13, 0, startHandle);
  pointer("pointermove", 13, 16, panel);
  pointer("pointerup", 13, 16, panel);
  expect(sourceStarts).toEqual([["video-first", 15]]);

  document.elementFromPoint = originalElementFromPoint;
  view.dispose();
});

it("keeps the next clip click active after a trim handle drag", () => {
  const plan = createPlan();
  const selected: string[] = [];
  const sought: number[] = [];
  const view = renderTimeline(
    plan,
    600,
    (item) => selected.push(item.id),
    0,
    (frame) => sought.push(frame),
    [],
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    () => {},
  );
  const endHandle = view.target.querySelector<HTMLButtonElement>(
    "[data-testid='trim-end-video-first']",
  );
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel");
  const nextClip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-reuse']");
  if (!endHandle || !panel || !nextClip) throw new Error("clip controls are missing");
  panel.setPointerCapture = () => {};
  const pointer = (type: string, clientX: number, target: HTMLElement) => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 51,
        clientX,
        clientY: 120,
        button: 0,
      }),
    );
    flushSync();
  };

  pointer("pointerdown", 0, endHandle);
  pointer("pointermove", 16, panel);
  pointer("pointerup", 16, panel);
  endHandle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  nextClip.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  flushSync();

  expect(selected).toEqual(["video-first", "video-reuse"]);
  expect(sought).toEqual([300]);
  view.dispose();
});

it("keeps keyboard clip activation active after a captured move click", () => {
  const selected: string[] = [];
  const sought: number[] = [];
  const view = renderTimeline(
    createPlan(),
    600,
    (item) => selected.push(item.id),
    0,
    (frame) => sought.push(frame),
    [],
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    () => {},
  );
  const clip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-first']");
  const nextClip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-reuse']");
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel");
  if (!clip || !nextClip || !panel) throw new Error("timeline clip controls are missing");
  panel.setPointerCapture = () => {};
  const pointer = (type: string, clientX: number, target: HTMLElement) => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 52,
        clientX,
        clientY: 120,
        button: 0,
      }),
    );
    flushSync();
  };

  pointer("pointerdown", 0, clip);
  pointer("pointermove", 16, panel);
  pointer("pointerup", 16, panel);
  // The browser routes a captured drag's click to the panel. A later keyboard
  // activation targets the clip button directly and must not be suppressed.
  panel.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  nextClip.click();
  flushSync();

  expect(selected).toEqual(["video-first", "video-reuse"]);
  expect(sought).toEqual([70, 300]);
  view.dispose();
});

it("uses the pre-drag playhead for snapping and seeks to the committed moved clip position", () => {
  const plan = createPlan();
  let currentPlayheadFrame = 0;
  let movedPlan = plan;
  const callbacks: string[] = [];
  const view = renderTimeline(
    plan,
    600,
    undefined,
    currentPlayheadFrame,
    (frame) => {
      callbacks.push("seek");
      currentPlayheadFrame = frame;
    },
    [],
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    (itemId, startFrame, trackId, snapToleranceFrames) => {
      callbacks.push("move");
      movedPlan = moveTimelineItem(movedPlan, itemId, {
        startFrame,
        trackId,
        playheadFrame: currentPlayheadFrame,
        snapToleranceFrames,
        idFactory: (kind) => `test-${kind}-generated`,
      });
      return movedPlan.items.find((item) => item.id === itemId)?.startFrame;
    },
  );
  const lane = view.target.querySelector<HTMLElement>("[data-track-id='video-main']");
  const clip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-first']");
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel");
  if (!lane || !clip || !panel) throw new Error("timeline clip controls are missing");
  const originalElementFromPoint = document.elementFromPoint;
  document.elementFromPoint = () => lane;
  panel.setPointerCapture = () => {};
  const pointer = (type: string, clientX: number, target: HTMLElement) => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 41,
        clientX,
        clientY: 120,
        button: 0,
      }),
    );
    flushSync();
  };

  // At this scale 382.4px moves the clip from frame 60 to frame 299, one frame
  // short of the existing clip's start at frame 300.
  pointer("pointerdown", 0, clip);
  pointer("pointermove", 382.4, panel);
  pointer("pointerup", 382.4, panel);

  expect(callbacks).toEqual(["move", "seek"]);
  expect(movedPlan.items.find((item) => item.id === "video-first")?.startFrame).toBe(300);
  expect(currentPlayheadFrame).toBe(300);
  document.elementFromPoint = originalElementFromPoint;
  view.dispose();
});

it("seeks to a moved clip beyond the previous project duration", () => {
  const plan = createPlan();
  let movedPlan = plan;
  let currentPlayheadFrame = 0;
  const callbackOrder: string[] = [];
  const sought: number[] = [];
  const view = renderTimeline(
    plan,
    600,
    undefined,
    currentPlayheadFrame,
    (frame) => {
      callbackOrder.push("seek");
      sought.push(frame);
      currentPlayheadFrame = frame;
    },
    [],
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    (itemId, startFrame, trackId, snapToleranceFrames) => {
      callbackOrder.push("move");
      movedPlan = moveTimelineItem(movedPlan, itemId, {
        startFrame,
        trackId,
        playheadFrame: currentPlayheadFrame,
        snapToleranceFrames,
        idFactory: (kind) => `test-${kind}-generated`,
      });
    },
  );
  const lane = view.target.querySelector<HTMLElement>("[data-track-id='video-main']");
  const clip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-first']");
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel");
  if (!lane || !clip || !panel) throw new Error("timeline clip controls are missing");
  const originalElementFromPoint = document.elementFromPoint;
  document.elementFromPoint = () => lane;
  panel.setPointerCapture = () => {};
  const pointer = (type: string, clientX: number, target: HTMLElement) => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 71,
        clientX,
        clientY: 120,
        button: 0,
      }),
    );
    flushSync();
  };

  // With the old 600-frame duration, seeking to frame 900 would be clamped to 600.
  pointer("pointerdown", 0, clip);
  pointer("pointermove", 1344, panel);
  pointer("pointerup", 1344, panel);

  expect(callbackOrder).toEqual(["move", "seek"]);
  expect(movedPlan.items.find((item) => item.id === "video-first")?.startFrame).toBe(900);
  expect(Math.max(...movedPlan.items.map((item) => item.startFrame + item.durationFrames))).toBe(
    990,
  );
  expect(sought).toEqual([900]);
  document.elementFromPoint = originalElementFromPoint;
  view.dispose();
});

it("keeps pointer capture on the timeline when a clip moves between track blocks", () => {
  const plan = createPlan();
  plan.tracks.push({ id: "video-upper", type: "video", order: 5, visible: true, locked: false });
  const moved: Array<[string, number, string, number]> = [];
  const view = renderTimeline(
    plan,
    600,
    undefined,
    0,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    (itemId, startFrame, trackId, snapToleranceFrames) => {
      moved.push([itemId, startFrame, trackId, snapToleranceFrames]);
    },
  );
  const sourceLane = view.target.querySelector<HTMLElement>("[data-track-id='video-main']");
  const targetLane = view.target.querySelector<HTMLElement>("[data-track-id='video-upper']");
  const clip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-first']");
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel");
  if (!sourceLane || !targetLane || !clip || !panel)
    throw new Error("cross-track drag controls are missing");

  const captures: number[] = [];
  panel.setPointerCapture = (pointerId) => captures.push(pointerId);
  clip.setPointerCapture = () => {
    throw new Error("capture must not be owned by a clip that can unmount");
  };
  const originalElementFromPoint = document.elementFromPoint;
  document.elementFromPoint = () => targetLane;
  const pointer = (type: string, clientX: number, target: HTMLElement) => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 61,
        clientX,
        clientY: 120,
        button: 0,
      }),
    );
    flushSync();
  };

  pointer("pointerdown", 0, clip);
  pointer("pointermove", 32, panel);
  expect(captures).toEqual([61]);
  expect(clip.isConnected).toBe(false);
  expect(targetLane.querySelector("[data-item-id='video-first']")).not.toBeNull();

  // The keyed source-track item has unmounted; capture on the stable panel still delivers pointerup.
  pointer("pointerup", 32, panel);

  expect(moved).toHaveLength(1);
  expect(moved[0]?.[0]).toBe("video-first");
  expect(moved[0]?.[2]).toBe("video-upper");
  document.elementFromPoint = originalElementFromPoint;
  view.dispose();
});

it("keeps linked-group drag previews on the original track", () => {
  const plan = createPlan();
  plan.tracks.push({ id: "video-upper", type: "video", order: 5, visible: true, locked: false });
  plan.items.find((item) => item.id === "video-first")!.groupId = "linked-videos";
  plan.items.find((item) => item.id === "video-reuse")!.groupId = "linked-videos";
  plan.items.find((item) => item.id === "effect-glow")!.groupId = "linked-videos";
  const moved: Array<[string, number, string, number]> = [];
  const view = renderTimeline(
    plan,
    600,
    undefined,
    0,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    (itemId, startFrame, trackId, snapToleranceFrames) => {
      moved.push([itemId, startFrame, trackId, snapToleranceFrames]);
    },
  );
  const sourceLane = view.target.querySelector<HTMLElement>("[data-track-id='video-main']");
  const targetLane = view.target.querySelector<HTMLElement>("[data-track-id='video-upper']");
  const clip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-first']");
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel");
  if (!sourceLane || !targetLane || !clip || !panel)
    throw new Error("linked-group drag controls are missing");

  const originalElementFromPoint = document.elementFromPoint;
  document.elementFromPoint = () => targetLane;
  panel.setPointerCapture = () => {};
  const pointer = (type: string, clientX: number, target: HTMLElement) => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 62,
        clientX,
        clientY: 120,
        button: 0,
      }),
    );
    flushSync();
  };

  pointer("pointerdown", 0, clip);
  pointer("pointermove", 32, panel);
  expect(sourceLane.querySelector("[data-item-id='video-first']")).not.toBeNull();
  expect(targetLane.querySelector("[data-item-id='video-first']")).toBeNull();
  expect(
    view.target.querySelector<HTMLElement>("[data-item-id='effect-glow']")?.dataset.startFrame,
  ).toBe("140");
  pointer("pointerup", 32, panel);

  expect(moved).toHaveLength(1);
  expect(moved[0]?.[2]).toBe("video-main");
  document.elementFromPoint = originalElementFromPoint;
  view.dispose();
});

it("previews and commits every transitive member of a linked legacy wrapper", () => {
  const plan = migrateV1({
    schemaVersion: 1,
    id: "timeline-transitive-wrapper-preview",
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/scene.mp4",
        durationFrames: 90,
        transitionOut: { type: "cut", durationFrames: 0 },
        framing: {
          landscape: { x: 0.5, y: 0.5 },
          portrait: { x: 0.5, y: 0.5 },
        },
        hasAudio: true,
        captions: [{ text: "linked caption", startFrame: 10, durationFrames: 30 }],
      },
    ],
  });
  const wrapper = plan.legacyV1!.sceneWrappers[0]!;
  if (!wrapper.sourceAudioItemId) throw new Error("legacy source audio is missing");
  const captionId = wrapper.captionItemIds[0];
  if (!captionId) throw new Error("legacy caption is missing");
  const withExternalAudio = structuredClone(plan);
  withExternalAudio.items.push({
    id: "standalone-audio",
    type: "audio",
    trackId: "audio-video",
    asset: "assets/standalone.wav",
    sourceStartFrame: 0,
    startFrame: 10,
    durationFrames: 30,
    settings: { gain: 1 },
  });
  const linked = linkTimelineItems(
    parseV2(withExternalAudio),
    [captionId, "standalone-audio"],
    (kind) => `test-${kind}`,
  );
  let committed = linked;
  const view = renderTimeline(
    linked,
    600,
    undefined,
    0,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    (itemId, startFrame, trackId, snapToleranceFrames) => {
      committed = moveTimelineItem(committed, itemId, {
        startFrame,
        trackId,
        snapToleranceFrames,
        idFactory: (kind) => `move-${kind}`,
      });
      return committed.items.find((item) => item.id === itemId)?.startFrame;
    },
  );
  const lane = view.target.querySelector<HTMLElement>("[data-track-id='video-main']");
  const clip = view.target.querySelector<HTMLButtonElement>(
    `[data-item-id='${wrapper.baseItemId}']`,
  );
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel");
  if (!lane || !clip || !panel) throw new Error("legacy linked drag controls are missing");
  const originalElementFromPoint = document.elementFromPoint;
  document.elementFromPoint = () => lane;
  panel.setPointerCapture = () => {};
  const pointer = (type: string, clientX: number, target: HTMLElement) => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 83,
        clientX,
        clientY: 120,
        button: 0,
      }),
    );
    flushSync();
  };

  pointer("pointerdown", 0, clip);
  pointer("pointermove", 24, panel);
  const movingIds = [wrapper.baseItemId, wrapper.sourceAudioItemId, captionId, "standalone-audio"];
  const preview = new Map(
    movingIds.map((id) => {
      const item = view.target.querySelector<HTMLElement>(`[data-item-id='${id}']`);
      const itemTrack = item?.closest<HTMLElement>("[data-testid='track-lane']")?.dataset.trackId;
      if (!item || !itemTrack) throw new Error(`preview item is missing: ${id}`);
      return [id, { startFrame: Number(item.dataset.startFrame), trackId: itemTrack }] as const;
    }),
  );
  const originalStart = (id: string) => linked.items.find((item) => item.id === id)!.startFrame;
  const previewDelta =
    preview.get(wrapper.baseItemId)!.startFrame - originalStart(wrapper.baseItemId);
  expect(previewDelta).toBeGreaterThan(0);
  expect(preview.get(captionId)?.startFrame).toBe(originalStart(captionId) + previewDelta);
  expect(preview.get("standalone-audio")?.startFrame).toBe(
    originalStart("standalone-audio") + previewDelta,
  );
  pointer("pointerup", 24, panel);

  for (const id of movingIds) {
    const previewed = preview.get(id);
    const committedItem = committed.items.find((item) => item.id === id);
    expect(previewed).toBeDefined();
    expect(committedItem).toBeDefined();
    expect({ startFrame: committedItem!.startFrame, trackId: committedItem!.trackId }).toEqual(
      previewed,
    );
  }
  expect(committed.items.find((item) => item.id === wrapper.baseItemId)?.startFrame).toBe(
    preview.get(wrapper.baseItemId)?.startFrame,
  );
  document.elementFromPoint = originalElementFromPoint;
  view.dispose();
});

it("keeps the committed item position when a linked-group move conflicts", () => {
  const plan = createPlan();
  plan.items.find((item) => item.id === "video-first")!.groupId = "linked-video-effect";
  plan.items.find((item) => item.id === "effect-glow")!.groupId = "linked-video-effect";
  let movedPlan = plan;
  const moved: string[] = [];
  const sought: number[] = [];
  const view = renderTimeline(
    plan,
    600,
    undefined,
    0,
    (frame) => sought.push(frame),
    [],
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    (itemId, startFrame, trackId, snapToleranceFrames) => {
      moved.push(itemId);
      try {
        movedPlan = moveTimelineItem(movedPlan, itemId, {
          startFrame,
          trackId,
          snapToleranceFrames,
          idFactory: (kind) => `test-${kind}-conflict`,
        });
        return movedPlan.items.find((item) => item.id === itemId)?.startFrame;
      } catch {
        return plan.items.find((item) => item.id === itemId)?.startFrame;
      }
    },
  );
  const lane = view.target.querySelector<HTMLElement>("[data-track-id='video-main']");
  const clip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-first']");
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel");
  if (!lane || !clip || !panel) throw new Error("linked-group collision controls are missing");

  const originalElementFromPoint = document.elementFromPoint;
  document.elementFromPoint = () => lane;
  panel.setPointerCapture = () => {};
  const pointer = (type: string, clientX: number, target: HTMLElement) => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 63,
        clientX,
        clientY: 120,
        button: 0,
      }),
    );
    flushSync();
  };

  pointer("pointerdown", 0, clip);
  pointer("pointermove", 384, panel);
  pointer("pointerup", 384, panel);

  expect(moved).toEqual(["video-first"]);
  expect(movedPlan.items.find((item) => item.id === "video-first")?.startFrame).toBe(60);
  expect(sought).toEqual([60]);
  document.elementFromPoint = originalElementFromPoint;
  view.dispose();
});

it("keeps short audio clips draggable when trim handles would cover the clip body", () => {
  const plan = createPlan();
  plan.items.push({
    id: "short-sfx",
    trackId: "music",
    type: "audio",
    asset: "assets/short-sfx.wav",
    sourceStartFrame: 0,
    startFrame: 900,
    durationFrames: 15,
    settings: { gain: 1 },
  });
  const moves: Array<[string, number, string]> = [];
  const view = renderTimeline(
    plan,
    7500,
    undefined,
    0,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    (itemId, startFrame, trackId) => moves.push([itemId, startFrame, trackId]),
  );
  setTimelineZoom(view.target, 4);

  const clip = view.target.querySelector<HTMLButtonElement>("[data-item-id='short-sfx']");
  const startHandle = view.target.querySelector<HTMLButtonElement>(
    "[data-testid='trim-start-short-sfx']",
  );
  const endHandle = view.target.querySelector<HTMLButtonElement>(
    "[data-testid='trim-end-short-sfx']",
  );
  const lane = view.target.querySelector<HTMLElement>("[data-track-id='music']");
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel");
  if (!clip || !startHandle || !endHandle || !lane || !panel)
    throw new Error("short clip drag controls are missing");

  expect(clip.style.width).toBe("8px");
  expect(startHandle.style.display).toBe("none");
  expect(endHandle.style.display).toBe("none");

  const captures: number[] = [];
  panel.setPointerCapture = (pointerId) => captures.push(pointerId);
  const originalElementFromPoint = document.elementFromPoint;
  document.elementFromPoint = () => lane;
  const pointer = (type: string, clientX: number, target: HTMLElement) => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 81,
        clientX,
        clientY: 120,
        button: 0,
      }),
    );
    flushSync();
  };

  pointer("pointerdown", 0, clip);
  pointer("pointermove", 16, panel);
  pointer("pointerup", 16, panel);

  expect(captures).toEqual([81]);
  expect(moves).toEqual([["short-sfx", 930, "music"]]);
  document.elementFromPoint = originalElementFromPoint;
  view.dispose();
});

it("blocks move and trim gestures on locked tracks", () => {
  const plan = createPlan();
  plan.tracks.find((track) => track.id === "video-main")!.locked = true;
  const moved: unknown[] = [];
  const resized: unknown[] = [];
  const sourceStarts: unknown[] = [];
  const view = renderTimeline(
    plan,
    600,
    undefined,
    0,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    (...args) => moved.push(args),
    (...args) => resized.push(args),
    (...args) => sourceStarts.push(args),
  );
  const clip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-first']");
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel");
  if (!clip || !panel) throw new Error("locked clip controls are missing");
  const startHandle = view.target.querySelector<HTMLButtonElement>(
    "[data-testid='trim-start-video-first']",
  );
  const endHandle = view.target.querySelector<HTMLButtonElement>(
    "[data-testid='trim-end-video-first']",
  );
  expect(clip.getAttribute("aria-disabled")).toBe("true");
  expect(startHandle?.disabled).toBe(true);
  expect(endHandle?.disabled).toBe(true);
  clip.dispatchEvent(
    new PointerEvent("pointerdown", { bubbles: true, pointerId: 14, clientX: 0, button: 0 }),
  );
  panel.dispatchEvent(
    new PointerEvent("pointermove", { bubbles: true, pointerId: 14, clientX: 32 }),
  );
  panel.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 14, clientX: 32 }));
  flushSync();
  expect(moved).toHaveLength(0);
  expect(resized).toHaveLength(0);
  expect(sourceStarts).toHaveLength(0);
  view.dispose();
});

it("selects and seeks a clip when pointer capture routes a click to the timeline panel", () => {
  const selected: Item[] = [];
  const sought: number[] = [];
  const view = renderTimeline(
    createPlan(),
    600,
    (item) => selected.push(item),
    0,
    (frame) => sought.push(frame),
  );
  const clip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-first']");
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel");
  if (!clip || !panel) throw new Error("timeline clip controls are missing");

  const captures: number[] = [];
  panel.setPointerCapture = (pointerId) => captures.push(pointerId);
  clip.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      pointerId: 21,
      clientX: 0,
      button: 0,
    }),
  );
  flushSync();
  // Pointer capture makes pointerup and its native click target the panel, not the clip button.
  panel.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      cancelable: true,
      pointerId: 21,
      clientX: 0,
      button: 0,
    }),
  );
  panel.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  flushSync();

  expect(captures).toEqual([21]);
  expect(selected.map((item) => item.id)).toEqual(["video-first"]);
  expect(sought).toEqual([60]);
  view.dispose();
});

it("adds a clip to selection through a captured Cmd/Ctrl pointer sequence", () => {
  const selected: Array<[string, boolean | undefined]> = [];
  const view = renderTimeline(createPlan(), 600, (item, additive) =>
    selected.push([item.id, additive]),
  );
  const clip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-first']");
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel");
  if (!clip || !panel) throw new Error("timeline clip controls are missing");
  panel.setPointerCapture = () => {};
  clip.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      pointerId: 22,
      clientX: 0,
      button: 0,
      metaKey: true,
    }),
  );
  flushSync();
  panel.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      cancelable: true,
      pointerId: 22,
      clientX: 0,
      button: 0,
      metaKey: true,
    }),
  );
  panel.dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true }));
  flushSync();
  expect(selected).toEqual([["video-first", true]]);
  view.dispose();
});

it("selects a locked clip after its normal mouse click", () => {
  const plan = createPlan();
  plan.tracks.find((track) => track.id === "video-main")!.locked = true;
  const selected: string[] = [];
  const view = renderTimeline(plan, 600, (item) => selected.push(item.id));
  const clip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-first']");
  if (!clip) throw new Error("locked clip is missing");
  clip.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
  flushSync();
  expect(selected).toEqual(["video-first"]);
  view.dispose();
});

it("resizes the timeline with pointer and keyboard without changing the edit plan", () => {
  const plan = createPlan();
  const original = structuredClone(plan);
  const view = renderTimeline(plan, 600, undefined, 47);
  const handle = view.target.querySelector<HTMLElement>("[data-testid='timeline-resize-handle']");
  const timelineScroll = view.target.querySelector<HTMLElement>("#timeline-scroll");
  if (!handle || !timelineScroll) throw new Error("timeline resize controls are missing");
  const capturedPointers: number[] = [];
  handle.setPointerCapture = (pointerId) => capturedPointers.push(pointerId);

  expect(handle.getAttribute("role")).toBe("separator");
  expect(handle.getAttribute("aria-orientation")).toBe("horizontal");
  expect(handle.getAttribute("aria-valuenow")).toBe("320");
  expect(timelineScroll.getAttribute("style")).toContain("320px");

  dispatchPointer(handle, "pointerdown", 3, 100);
  dispatchPointer(handle, "pointermove", 3, 160);
  flushSync();
  expect(capturedPointers).toEqual([3]);
  expect(handle.getAttribute("aria-valuenow")).toBe("380");
  expect(timelineScroll.getAttribute("style")).toContain("380px");

  dispatchPointer(handle, "pointerup", 3, 160);
  dispatchPointer(handle, "pointermove", 3, 260);
  flushSync();
  expect(handle.getAttribute("aria-valuenow")).toBe("380");

  dispatchPointer(handle, "pointerdown", 4, 100);
  dispatchPointer(handle, "pointermove", 4, -1000);
  dispatchPointer(handle, "pointercancel", 4, -1000);
  dispatchPointer(handle, "pointermove", 4, 200);
  flushSync();
  expect(handle.getAttribute("aria-valuenow")).toBe("120");

  const keyEvent = new KeyboardEvent("keydown", {
    key: "ArrowDown",
    bubbles: true,
    cancelable: true,
  });
  handle.dispatchEvent(keyEvent);
  flushSync();
  expect(keyEvent.defaultPrevented).toBe(true);
  expect(handle.getAttribute("aria-valuenow")).toBe("144");

  dispatchPointer(handle, "pointerdown", 6, 100);
  dispatchPointer(handle, "pointermove", 6, 105);
  dispatchPointer(handle, "lostpointercapture", 6, 105);
  dispatchPointer(handle, "pointermove", 6, 160);
  flushSync();
  expect(handle.getAttribute("aria-valuenow")).toBe("149");
  expect(plan).toEqual(original);
  expect(view.target.querySelector("[data-testid='playhead-time']")?.textContent).toBe(
    "00:00:01:17",
  );

  view.dispose();
});

it("collapses individual tracks without changing plan, selection, playhead, or editor callbacks", () => {
  const plan = createPlan();
  const original = structuredClone(plan);
  let selectCalls = 0;
  let seekCalls = 0;
  let soloCalls = 0;
  const view = renderTimeline(
    plan,
    600,
    () => selectCalls++,
    47,
    () => seekCalls++,
    ["music"],
    () => soloCalls++,
    "video-first",
  );
  const videoLane = view.target.querySelector<HTMLElement>("[data-track-id='video-main']");
  const otherLane = view.target.querySelector<HTMLElement>("[data-track-id='music']");
  const toggle = videoLane?.querySelector<HTMLButtonElement>(".collapse-toggle");
  const videoContent = videoLane?.querySelector<HTMLElement>(".track-content");
  const selectedItem = videoContent?.querySelector<HTMLButtonElement>(
    "[data-item-id='video-first']",
  );
  if (!videoLane || !otherLane || !toggle || !videoContent || !selectedItem) {
    throw new Error("track collapse controls or content are missing");
  }

  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(toggle.getAttribute("aria-controls")).toBe(videoContent.id);
  expect(selectedItem.getAttribute("aria-pressed")).toBe("true");
  toggle.click();
  flushSync();

  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.getAttribute("aria-label")).toBe("トラックを展開: video-main");
  expect(videoLane.classList.contains("collapsed")).toBe(true);
  expect(videoContent.hidden).toBe(true);
  expect(selectedItem.getAttribute("aria-pressed")).toBe("true");
  expect(otherLane.classList.contains("collapsed")).toBe(false);
  expect(otherLane.querySelector<HTMLElement>(".track-content")?.hidden).toBe(false);
  expect(view.target.querySelector("[data-testid='playhead-time']")?.textContent).toBe(
    "00:00:01:17",
  );
  expect(plan).toEqual(original);
  expect(selectCalls).toBe(0);
  expect(seekCalls).toBe(0);
  expect(soloCalls).toBe(0);

  toggle.click();
  flushSync();
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(videoContent.hidden).toBe(false);
  expect(videoLane.classList.contains("collapsed")).toBe(false);
  expect(plan).toEqual(original);
  view.dispose();
});

it("keeps hidden track items selectable and delegates visibility changes", () => {
  const plan = createPlan();
  const videoTrack = plan.tracks.find((track) => track.id === "video-main");
  if (!videoTrack) throw new Error("video track is missing");
  videoTrack.visible = false;
  const selected: Item[] = [];
  const toggled: string[] = [];
  const view = renderTimeline(
    plan,
    600,
    (item) => selected.push(item),
    0,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    false,
    (trackId) => toggled.push(trackId),
  );
  const lane = view.target.querySelector<HTMLElement>("[data-track-id='video-main']");
  const toggle = lane?.querySelector<HTMLButtonElement>(".visibility-toggle");
  const item = lane?.querySelector<HTMLButtonElement>("[data-item-id='video-first']");
  if (!lane || !toggle || !item) throw new Error("hidden track controls or item are missing");

  expect(lane.classList.contains("hidden-track")).toBe(true);
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  expect(toggle.title).toBe("トラックを表示");
  expect(item.classList.contains("hidden")).toBe(true);
  item.click();
  expect(selected.map((selectedItem) => selectedItem.id)).toEqual(["video-first"]);
  toggle.click();
  expect(toggled).toEqual(["video-main"]);

  view.dispose();
});

it("keeps solo usable on a collapsed audio track", () => {
  let toggledTrackId = "";
  const view = renderTimeline(createPlan(), 600, undefined, 0, undefined, ["music"], (trackId) => {
    toggledTrackId = trackId;
  });
  const lane = view.target.querySelector<HTMLElement>("[data-track-id='music']");
  const collapse = lane?.querySelector<HTMLButtonElement>(".collapse-toggle");
  const solo = lane?.querySelector<HTMLButtonElement>(".solo-toggle");
  if (!lane || !collapse || !solo) throw new Error("audio track controls are missing");

  collapse.click();
  flushSync();
  expect(lane.querySelector<HTMLElement>(".track-content")?.hidden).toBe(true);
  expect(solo.getAttribute("aria-pressed")).toBe("true");
  solo.click();
  expect(toggledTrackId).toBe("music");
  expect(solo.getAttribute("aria-pressed")).toBe("true");

  view.dispose();
});

it("exposes track lock state and disables lock changes while history is busy", () => {
  let toggledTrackId = "";
  const view = renderTimeline(
    createPlan(),
    600,
    undefined,
    0,
    undefined,
    [],
    undefined,
    undefined,
    (trackId) => (toggledTrackId = trackId),
  );
  const button = view.target.querySelector<HTMLButtonElement>(
    "[data-track-id='video-main'] .lock-toggle",
  );
  if (!button) throw new Error("track lock control is missing");
  expect(button.getAttribute("aria-pressed")).toBe("false");
  button.click();
  expect(toggledTrackId).toBe("video-main");
  view.dispose();

  const busyView = renderTimeline(
    createPlan(),
    600,
    undefined,
    0,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    true,
  );
  expect(
    busyView.target.querySelector<HTMLButtonElement>("[data-track-id='video-main'] .lock-toggle")
      ?.disabled,
  ).toBe(true);
  busyView.dispose();
});

it("keeps the resized timeline inside its viewport-aware minimum and maximum", () => {
  const originalInnerHeight = window.innerHeight;
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 500 });
  try {
    const view = renderTimeline(createPlan());
    const handle = view.target.querySelector<HTMLElement>("[data-testid='timeline-resize-handle']");
    if (!handle) throw new Error("timeline resize handle is missing");

    expect(handle.getAttribute("aria-valuemax")).toBe("250");
    expect(handle.getAttribute("aria-valuenow")).toBe("250");
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 300 });
    window.dispatchEvent(new Event("resize"));
    flushSync();
    expect(handle.getAttribute("aria-valuemax")).toBe("120");
    expect(handle.getAttribute("aria-valuenow")).toBe("120");
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 500 });
    window.dispatchEvent(new Event("resize"));
    flushSync();
    expect(handle.getAttribute("aria-valuemax")).toBe("250");
    expect(handle.getAttribute("aria-valuenow")).toBe("250");

    dispatchPointer(handle, "pointerdown", 5, 0);
    dispatchPointer(handle, "pointermove", 5, 1000);
    flushSync();
    expect(handle.getAttribute("aria-valuenow")).toBe("250");
    dispatchPointer(handle, "pointerup", 5, 1000);

    for (let index = 0; index < 10; index += 1) {
      handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    }
    flushSync();
    expect(handle.getAttribute("aria-valuenow")).toBe("120");
    view.dispose();
  } finally {
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: originalInnerHeight,
    });
  }
});

it("fits a short project to the minimum width with a shared ruler and clip scale", () => {
  const view = renderTimeline(createPlan(), 3600);
  const clip = view.target.querySelector<HTMLButtonElement>('[data-item-id="video-first"]');
  const rulerTick = view.target.querySelectorAll<HTMLElement>(".ruler-tick")[1];

  expect(view.target.querySelector(".timeline-grid")?.getAttribute("style")).toContain("960px");
  expect(clip?.style.left).toBe("16px");
  expect(clip?.style.width).toBe("24px");
  expect(rulerTick.style.left).toBe("240px");

  view.dispose();
});

it("zooms clip geometry and seek coordinates together without changing editor state", () => {
  const plan = createPlan();
  const original = structuredClone(plan);
  const sought: number[] = [];
  const view = renderTimeline(
    plan,
    600,
    undefined,
    47,
    (frame) => sought.push(frame),
    [],
    undefined,
    "video-first",
  );
  const slider = view.target.querySelector<HTMLInputElement>(
    "[data-testid='timeline-zoom-slider']",
  );
  const clip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-first']");
  const tick = view.target.querySelectorAll<HTMLElement>(".ruler-tick")[1];
  const playhead = view.target.querySelector<HTMLElement>("[data-testid='ruler-playhead']");
  const ruler = view.target.querySelector<HTMLElement>(".ruler");
  if (!slider || !clip || !tick || !playhead || !ruler)
    throw new Error("timeline zoom elements are missing");

  expect(slider.min).toBe("0.5");
  expect(slider.max).toBe("4");
  expect(slider.step).toBe("0.5");
  expect(
    view.target.querySelector("[data-testid='timeline-zoom-value']")?.textContent?.trim(),
  ).toBe("100%");
  expect(view.target.querySelector(".timeline-grid")?.getAttribute("style")).toContain("960px");

  setTimelineZoom(view.target, 0.5);
  expect(
    view.target.querySelector("[data-testid='timeline-zoom-value']")?.textContent?.trim(),
  ).toBe("50%");
  expect(view.target.querySelector(".timeline-grid")?.getAttribute("style")).toContain("480px");
  expect(clip.style.left).toBe("48px");
  expect(clip.style.width).toBe("72px");
  expect(tick.style.left).toBe("240px");
  expect(playhead.style.left).toBe("37.6px");

  setTimelineZoom(view.target, 4);
  expect(
    view.target.querySelector("[data-testid='timeline-zoom-value']")?.textContent?.trim(),
  ).toBe("400%");
  expect(view.target.querySelector(".timeline-grid")?.getAttribute("style")).toContain("3840px");
  expect(clip.style.left).toBe("384px");
  expect(clip.style.width).toBe("576px");
  expect(view.target.querySelectorAll(".ruler-tick")).toHaveLength(1);
  const scroll = view.target.querySelector<HTMLElement>("#timeline-scroll");
  if (!scroll) throw new Error("timeline scroll container is missing");
  scroll.scrollLeft = 1_920;
  scroll.dispatchEvent(new Event("scroll"));
  flushSync();
  const visibleTick = view.target.querySelector<HTMLElement>(".ruler-tick");
  if (!visibleTick) throw new Error("scrolled ruler tick is missing");
  expect(visibleTick.style.left).toBe("1920px");
  expect(playhead.style.left).toBe("300.8px");
  expect(clip.getAttribute("aria-pressed")).toBe("true");
  expect(view.target.querySelector("[data-testid='playhead-time']")?.textContent).toBe(
    "00:00:01:17",
  );
  expect(sought).toEqual([]);
  expect(plan).toEqual(original);

  scroll.scrollLeft = 0;
  scroll.dispatchEvent(new Event("scroll"));
  flushSync();
  Object.defineProperty(ruler, "getBoundingClientRect", {
    value: () => ({ left: 0, right: 3840, top: 0, bottom: 34, width: 3840, height: 34 }),
  });
  ruler.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 1536 }));
  expect(sought).toEqual([240]);
  expect(plan).toEqual(original);
  view.dispose();
});

it("seeks from the ruler rectangle when the timeline is horizontally scrolled", () => {
  const sought: number[] = [];
  const view = renderTimeline(createPlan(), 60_000, undefined, 0, (frame) => sought.push(frame));
  const scroll = view.target.querySelector<HTMLElement>("#timeline-scroll");
  const ruler = view.target.querySelector<HTMLElement>(".ruler");
  if (!scroll || !ruler) throw new Error("timeline ruler elements are missing");

  scroll.scrollLeft = 1_920;
  scroll.dispatchEvent(new Event("scroll"));
  flushSync();
  Object.defineProperty(ruler, "getBoundingClientRect", {
    value: () => ({ left: -1_768, right: 6_232, top: 0, bottom: 34, width: 8_000, height: 34 }),
  });
  ruler.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 200 }));

  expect(sought).toEqual([14_760]);
  view.dispose();
});

it("zooms short and zero-duration timelines while retaining a finite ruler width", () => {
  const shortView = renderTimeline(createPlan(), 3600);
  const shortClip = shortView.target.querySelector<HTMLButtonElement>(
    "[data-item-id='video-first']",
  );
  const shortTick = shortView.target.querySelectorAll<HTMLElement>(".ruler-tick")[1];
  if (!shortClip || !shortTick) throw new Error("short timeline elements are missing");

  expect(shortView.target.querySelector(".timeline-grid")?.getAttribute("style")).toContain(
    "960px",
  );
  setTimelineZoom(shortView.target, 0.5);
  expect(shortView.target.querySelector(".timeline-grid")?.getAttribute("style")).toContain(
    "480px",
  );
  expect(shortClip.style.left).toBe("8px");
  expect(shortClip.style.width).toBe("12px");
  expect(shortTick.style.left).toBe("120px");
  shortView.dispose();

  const zeroDurationPlan = createPlan();
  zeroDurationPlan.items = [];
  const zeroView = renderTimeline(zeroDurationPlan, 0);
  expect(zeroView.target.querySelector(".timeline-grid")?.getAttribute("style")).toContain("960px");
  setTimelineZoom(zeroView.target, 0.5);
  expect(zeroView.target.querySelector(".timeline-grid")?.getAttribute("style")).toContain("480px");
  expect(zeroView.target.querySelector(".ruler-tick")?.getAttribute("style")).toContain("0px");
  zeroView.dispose();
});

it("keeps lane placement from all clips while rendering only a viewport range", () => {
  const base = createPlan();
  const source = base.items.find((item) => item.id === "video-first");
  if (!source || source.type !== "video") throw new Error("video fixture is missing");
  const plan = parseV2({
    ...base,
    items: Array.from({ length: 240 }, (_, index) => ({
      ...source,
      id: `many-${index}`,
      startFrame: index * 600,
      durationFrames: index === 0 ? 240 * 600 : 90,
    })),
  });
  const view = renderTimeline(plan, 240 * 600);
  expect(view.target.querySelectorAll("[data-item-id]").length).toBeLessThan(40);
  expect(view.target.querySelectorAll(".timeline-item").length).toBeLessThan(40);
  const lane = view.target.querySelector<HTMLElement>("[data-track-id='video-main']");
  expect(lane?.dataset.rowCount).toBe("2");
  const scroll = view.target.querySelector<HTMLElement>("#timeline-scroll");
  if (!scroll) throw new Error("timeline scroll container is missing");
  Object.defineProperty(scroll, "clientWidth", { configurable: true, value: 700 });
  scroll.scrollLeft = 10_000;
  scroll.dispatchEvent(new Event("scroll"));
  flushSync();
  expect(view.target.querySelectorAll(".timeline-item").length).toBeLessThan(40);
  expect(view.target.querySelector("[data-item-id='many-0']")).not.toBeNull();
  expect(view.target.querySelector("[data-item-id='many-125']")?.getAttribute("data-row")).toBe(
    "1",
  );
  view.dispose();
});

it("moves keyboard focus to an offscreen clip after scrolling it into range", async () => {
  const base = createPlan();
  const source = base.items.find((item) => item.id === "video-first");
  if (!source || source.type !== "video") throw new Error("video fixture is missing");
  const plan = parseV2({
    ...base,
    items: Array.from({ length: 40 }, (_, index) => ({
      ...source,
      id: `keyboard-${index}`,
      startFrame: index * 600,
    })),
  });
  const view = renderTimeline(plan, 40 * 600);
  const first = view.target.querySelector<HTMLButtonElement>("[data-item-id='keyboard-0']");
  if (!first) throw new Error("first clip is missing");
  first.focus();
  first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(document.activeElement?.getAttribute("data-item-id")).toBe("keyboard-1");
  view.dispose();
});

it("requests thumbnails only for visible clips and their overscan range", () => {
  const base = createPlan();
  const source = base.items.find((item) => item.id === "video-first");
  if (!source || source.type !== "video") throw new Error("video fixture is missing");
  const plan = parseV2({
    ...base,
    items: Array.from({ length: 240 }, (_, index) => ({
      ...source,
      id: `thumbnail-${index}`,
      startFrame: index * 600,
      sourceStartFrame: index * 30,
      durationFrames: index === 0 ? 240 * 600 : 90,
    })),
  });
  const requested: string[] = [];
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(Timeline, {
    target,
    props: {
      plan,
      durationFrames: 240 * 600,
      playheadFrame: 0,
      getTimelineThumbnail: async (_asset, frame) => {
        requested.push(String(frame));
        return new Blob(["thumbnail"]);
      },
    },
  });
  flushSync();
  expect(requested.length).toBeLessThan(20);
  const scroll = target.querySelector<HTMLElement>("#timeline-scroll");
  if (!scroll) throw new Error("timeline scroll container is missing");
  Object.defineProperty(scroll, "clientWidth", { configurable: true, value: 700 });
  scroll.scrollLeft = 10_000;
  scroll.dispatchEvent(new Event("scroll"));
  flushSync();
  expect(requested.length).toBeLessThan(40);
  unmount(app);
  target.remove();
});

it("queues visible thumbnail requests and retains URLs for mounted clips", async () => {
  const base = createPlan();
  const source = base.items.find((item) => item.id === "video-first");
  if (!source || source.type !== "video") throw new Error("video fixture is missing");
  const plan = parseV2({
    ...base,
    items: Array.from({ length: 100 }, (_, index) => ({
      ...source,
      id: `queued-thumbnail-${index}`,
      startFrame: 0,
      sourceStartFrame: index * 30,
      durationFrames: 90,
    })),
  });
  let active = 0;
  let maximumActive = 0;
  const requested: number[] = [];
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(Timeline, {
    target,
    props: {
      plan,
      durationFrames: 600,
      playheadFrame: 0,
      getTimelineThumbnail: async (_asset, frame) => {
        active++;
        maximumActive = Math.max(maximumActive, active);
        await new Promise((resolve) => setTimeout(resolve, 0));
        requested.push(frame);
        active--;
        return new Blob([String(frame)]);
      },
    },
  });
  for (let attempt = 0; attempt < 500 && requested.length < 100; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync();

  expect(requested).toHaveLength(100);
  expect(maximumActive).toBeLessThanOrEqual(2);
  expect(target.querySelectorAll(".timeline-thumbnail")).toHaveLength(100);
  await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync();
  expect(requested).toHaveLength(100);
  expect(target.querySelectorAll(".timeline-thumbnail")).toHaveLength(100);

  unmount(app);
  target.remove();
});

it("keeps the auto-fit scale continuous at the 240-second boundary", () => {
  const before = renderTimeline(createPlan(), 7197);
  const at = renderTimeline(createPlan(), 7200);
  const after = renderTimeline(createPlan(), 7203);
  const beforeTick = before.target.querySelectorAll<HTMLElement>(".ruler-tick")[1];
  const atTick = at.target.querySelectorAll<HTMLElement>(".ruler-tick")[1];
  const afterTick = after.target.querySelectorAll<HTMLElement>(".ruler-tick")[1];
  if (!beforeTick || !atTick || !afterTick) throw new Error("boundary ruler ticks are missing");

  expect(Number.parseFloat(beforeTick.style.left)).toBeCloseTo((60 * 960) / (7197 / 30));
  expect(atTick.style.left).toBe("240px");
  expect(afterTick.style.left).toBe("240px");
  before.dispose();
  at.dispose();
  after.dispose();
});

it("keeps repeated references to the same asset as separate timeline items", () => {
  const view = renderTimeline(createPlan());
  const reused = [...view.target.querySelectorAll<HTMLButtonElement>("[data-item-id^='video-']")];

  expect(reused).toHaveLength(2);
  expect(reused[0].dataset.itemId).not.toBe(reused[1].dataset.itemId);
  expect(reused[0].textContent).toBe("station.mp4");
  expect(reused[1].textContent).toBe("station.mp4");
  expect(reused[0].style.left).not.toBe(reused[1].style.left);

  view.dispose();
});

it("labels caption, transition, and effect items without asset paths", () => {
  const view = renderTimeline(createPlan());

  expect(view.target.querySelector('[data-item-id="caption-line"]')?.textContent).toBe(
    "駅に到着しました。ここから旅が始まります。たくさ…",
  );
  expect(view.target.querySelector('[data-item-id="transition-crossfade"]')?.textContent).toBe(
    "クロスフェード",
  );
  expect(view.target.querySelector('[data-item-id="effect-glow"]')?.textContent).toBe("blur");
  expect(view.target.querySelector('[data-track-id="captions"]')?.textContent).toContain("字幕");
  expect(view.target.querySelector('[data-track-id="effects"]')?.textContent).toContain(
    "エフェクト",
  );

  view.dispose();
});

it("renders empty tracks and plans without changing the plan on selection", () => {
  const selectionPlan = createPlan();
  const original = structuredClone(selectionPlan);
  const selected: Item[] = [];
  const view = renderTimeline(selectionPlan, 600, (item) => selected.push(item));

  const clip = view.target.querySelector<HTMLButtonElement>('[data-item-id="video-first"]');
  clip?.click();
  flushSync();

  expect(selected[0]?.id).toBe("video-first");
  expect(selectionPlan).toEqual(original);

  view.dispose();

  const planWithEmptyTrack = createPlan();
  planWithEmptyTrack.items = planWithEmptyTrack.items.filter((item) => item.trackId !== "effects");
  const emptyView = renderTimeline(planWithEmptyTrack, 0);
  expect(emptyView.target.querySelector("[data-track-id='effects']")?.textContent).toContain(
    "アイテムなし",
  );
  expect(emptyView.target.querySelector(".ruler-tick")?.textContent).toContain("00:00");
  emptyView.dispose();

  const noTrackPlan = { ...planWithEmptyTrack, tracks: [], items: [] } as EditPlanV2;
  const noTrackView = renderTimeline(noTrackPlan, 0);
  expect(noTrackView.target.textContent).toContain("トラックはありません");
  noTrackView.dispose();
});

it("shows preview-only solo controls for audio tracks and supports multiple selections", () => {
  const plan = createPlan();
  const musicTrack = plan.tracks.find((track) => track.id === "music");
  if (!musicTrack) throw new Error("music track fixture is missing");
  plan.tracks.push({ ...musicTrack, id: "voice", order: 5 });
  const original = structuredClone(plan);
  const toggled: string[] = [];
  const view = renderTimeline(plan, 600, undefined, 0, undefined, ["music"], (trackId) => {
    toggled.push(trackId);
  });

  const buttons = [...view.target.querySelectorAll<HTMLButtonElement>(".solo-toggle")];
  expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
    "ソロ: music",
    "ソロ: voice",
  ]);
  expect(buttons[0]?.getAttribute("aria-pressed")).toBe("true");
  expect(buttons[1]?.getAttribute("aria-pressed")).toBe("false");
  buttons[1]?.click();
  expect(toggled).toEqual(["voice"]);
  expect(plan).toEqual(original);
  expect(view.target.querySelector(".track-heading-video .solo-toggle")).toBeNull();
  expect(view.target.querySelector(".track-heading-caption .solo-toggle")).toBeNull();

  view.dispose();
});

it("places fully overlapping items on separate subrows so both remain selectable", () => {
  const plan = createPlan();
  const caption = plan.items.find((item) => item.id === "caption-line");
  if (!caption || caption.type !== "caption") throw new Error("caption fixture is missing");
  plan.items.push({ ...caption, id: "caption-overlap" });
  const original = structuredClone(plan);
  const selected: Item[] = [];
  const view = renderTimeline(plan, 600, (item) => selected.push(item));
  const first = view.target.querySelector<HTMLButtonElement>('[data-item-id="caption-line"]');
  const second = view.target.querySelector<HTMLButtonElement>('[data-item-id="caption-overlap"]');
  const lane = view.target.querySelector<HTMLElement>("[data-track-id='captions']");

  expect(first).not.toBeNull();
  expect(second).not.toBeNull();
  expect(first?.dataset.row).toBe("0");
  expect(second?.dataset.row).toBe("1");
  expect(first?.style.top).toBe("9px");
  expect(second?.style.top).toBe("53px");
  expect(lane?.dataset.rowCount).toBe("2");

  first?.click();
  second?.click();
  flushSync();
  expect(selected.map((item) => item.id)).toEqual(["caption-line", "caption-overlap"]);
  expect(plan).toEqual(original);

  view.dispose();
});

it("seeks by clicking the time ruler and empty lane", () => {
  const sought: number[] = [];
  const view = renderTimeline(createPlan(), 600, undefined, 0, (frame) => sought.push(frame));
  const ruler = view.target.querySelector<HTMLElement>(".ruler");
  const emptyLane = view.target.querySelector<HTMLElement>(
    "[data-track-id='video-main'] .track-content",
  );
  if (!ruler || !emptyLane) throw new Error("timeline hit areas are missing");
  Object.defineProperty(ruler, "getBoundingClientRect", {
    value: () => ({ left: 0, right: 960, top: 0, bottom: 34, width: 960, height: 34 }),
  });
  Object.defineProperty(emptyLane, "getBoundingClientRect", {
    value: () => ({ left: 0, right: 960, top: 0, bottom: 57, width: 960, height: 57 }),
  });

  ruler.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 240 }));
  emptyLane.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 384 }));

  expect(sought).toEqual([150, 240]);
  view.dispose();
});

it("selects a clip and seeks to its start frame without changing the plan", () => {
  const plan = createPlan();
  const original = structuredClone(plan);
  const selected: Item[] = [];
  const sought: number[] = [];
  const view = renderTimeline(
    plan,
    600,
    (item) => selected.push(item),
    0,
    (frame) => sought.push(frame),
  );

  const clip = view.target.querySelector<HTMLButtonElement>('[data-item-id="video-first"]');
  const lane = view.target.querySelector<HTMLElement>(
    "[data-track-id='video-main'] .track-content",
  );
  if (!clip || !lane) throw new Error("timeline clip or lane is missing");
  Object.defineProperty(lane, "getBoundingClientRect", {
    value: () => ({ left: 0, right: 960, top: 0, bottom: 57, width: 960, height: 57 }),
  });
  clip.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 144 }));
  clip.click();
  flushSync();

  expect(selected.map((item) => item.id)).toEqual(["video-first"]);
  expect(sought).toEqual([60]);
  expect(plan).toEqual(original);
  view.dispose();
});

it("updates the playhead by one-frame range input and renders a frame-accurate indicator", () => {
  const sought: number[] = [];
  const view = renderTimeline(createPlan(), 600, undefined, 47, (frame) => sought.push(frame));
  const slider = view.target.querySelector<HTMLInputElement>("[data-testid='playhead-slider']");
  if (!slider) throw new Error("playhead slider is missing");

  expect(slider.step).toBe("1");
  expect(slider.min).toBe("0");
  expect(slider.max).toBe("600");
  expect(view.target.querySelector("[data-testid='playhead-time']")?.textContent).toBe(
    "00:00:01:17",
  );
  expect(view.target.querySelector<HTMLElement>("[data-testid='ruler-playhead']")?.style.left).toBe(
    "75.2px",
  );

  slider.value = "123";
  slider.dispatchEvent(new Event("input", { bubbles: true }));

  expect(sought).toEqual([123]);
  view.dispose();
});

it("clamps seeks to the beginning and end of the project", () => {
  const sought: number[] = [];
  const view = renderTimeline(createPlan(), 600, undefined, 0, (frame) => sought.push(frame));
  const ruler = view.target.querySelector<HTMLElement>(".ruler");
  if (!ruler) throw new Error("timeline ruler is missing");
  Object.defineProperty(ruler, "getBoundingClientRect", {
    value: () => ({ left: 100, right: 1060, top: 0, bottom: 34, width: 960, height: 34 }),
  });

  ruler.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 0 }));
  ruler.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 1300 }));

  expect(sought).toEqual([0, 600]);
  view.dispose();
});
