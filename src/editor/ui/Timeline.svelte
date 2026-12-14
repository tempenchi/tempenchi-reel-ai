<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import type { EditPlanV2, Item, Track } from "../shared/edit-plan-v2";
  import {
    getAdjacentVisualPairs,
    getLinkedSourceAudioPair,
    legacyWrappersByTimelinePosition,
    nativeTransitionDiagnosticMessage,
  } from "../shared/edit-plan-v2";
  import { EditorTimelineThumbnailApiError } from "./editor-timeline-thumbnail-api";
  import {
    legacyDefaultEntranceFadeInProgress,
    legacyLayerSplitPreservesEffectScope,
    legacyLayerSplitPreservesVisibility,
    resolveTimelineMoveItems,
    timelineGapAt,
  } from "../shared/timeline-edit-operations";

  interface Props {
    plan: EditPlanV2;
    getTimelineThumbnail?: (asset: string, frame: number, fps: number) => Promise<Blob>;
    durationFrames: number;
    selectedItemId?: string;
    selectedItemIds?: string[];
    soloTrackIds?: readonly string[];
    editingDisabled?: boolean;
    playheadFrame: number;
    onSelect?: (item: Item, additive?: boolean) => void;
    onLinkItems?: (itemIds: string[]) => void;
    onUnlinkItem?: (itemId: string) => void;
    onSeek?: (frame: number, mode?: "clip") => void;
    onMoveItem?: (
      itemId: string,
      startFrame: number,
      trackId: string,
      snapToleranceFrames: number,
    ) => number | undefined;
    onResizeItem?: (itemId: string, durationFrames: number, snapToleranceFrames: number) => void;
    onSetSourceStartFrame?: (itemId: string, frame: number, snapToleranceFrames: number) => void;
    onToggleSolo?: (trackId: string) => void;
    onSetAudioTrackGain?: (trackId: string, gain: number) => boolean;
    onAddCaption?: () => void;
    onAddEffect?: (itemId: string) => void;
    onAddTransition?: (outgoingItemId: string) => void;
    onSplitItem?: (itemId: string, frame: number) => void;
    onTrimGap?: (frame: number) => void;
    onToggleAudioTrackMute?: (trackId: string) => void;
    audioGainResetVersion?: number;
    onToggleLock?: (trackId: string) => void;
    onToggleVisibility?: (trackId: string) => void;
  }

  const pixelsPerSecond = 4;
  const minimumTrackWidth = 960;
  const minimumZoomFactor = 0.5;
  const maximumZoomFactor = 4;
  const zoomStep = 0.5;
  const rowHeight = 44;
  const minimumLaneHeight = 57;
  const minimumTimelineHeight = 120;
  const defaultTimelineHeight = 320;
  const maximumTimelineHeight = 720;
  const reservedViewportSpace = 250; // Timeline heading, seek controls, hint, and panel padding.
  const trackLabels: Record<Track["type"], string> = {
    video: "映像",
    audio: "音声",
    caption: "字幕",
    transition: "トランジション",
    effect: "エフェクト",
  };
  const transitionLabels: Record<string, string> = {
    crossfade: "クロスフェード",
    dip: "ディップ",
    "slide-left": "左へスライド",
    "slide-right": "右へスライド",
    "slide-up": "上へスライド",
    "slide-down": "下へスライド",
  };

  let {
    plan,
    getTimelineThumbnail,
    durationFrames,
    selectedItemId,
    selectedItemIds = [],
    soloTrackIds = [],
    editingDisabled = false,
    playheadFrame,
    onSelect,
    onLinkItems,
    onUnlinkItem,
    onSeek,
    onMoveItem,
    onResizeItem,
    onSetSourceStartFrame,
    onToggleSolo,
    onSetAudioTrackGain,
    onAddCaption,
    onAddEffect,
    onAddTransition,
    onSplitItem,
    onTrimGap,
    onToggleAudioTrackMute,
    audioGainResetVersion = 0,
    onToggleLock,
    onToggleVisibility,
  }: Props = $props();
  let timelineHeight = $state(defaultTimelineHeight);
  let zoomFactor = $state(1);
  let viewportHeight = $state(720);
  let scrollElement: HTMLDivElement;
  let viewportStartPx = $state(0);
  let viewportEndPx = $state(800);
  let focusedItemId = $state("");
  let thumbnails = $state<Record<string, string | false>>({});
  const thumbnailRequests = new Set<string>();
  const thumbnailUrls = new Map<string, string>();
  const thumbnailQueue: { item: Extract<Item, { type: "video" | "image" }>; key: string; retries: number }[] = [];
  let activeThumbnailRequests = 0;
  let disposed = false;
  let resizePointerId: number | undefined;
  let resizeStartY = 0;
  let resizeStartHeight = defaultTimelineHeight;
  let collapsedTrackIds = $state<string[]>([]);
  type ClipGesture = {
    pointerId: number;
    itemId: string;
    mode: "move" | "trim-start" | "trim-end";
    originalStartFrame: number;
    originalDurationFrames: number;
    originalSourceStartFrame: number;
    speed: number;
    pointerStartX: number;
    trackId: string;
    targetTrackId: string;
    previewStartFrame: number;
    previewDurationFrames: number;
    previewSourceStartFrame: number;
    previewItemIds: string[];
    scale: number;
    moved: boolean;
    additive: boolean;
  };
  let clipGesture = $state<ClipGesture | undefined>();
  const viewportConstrainedMaxHeight = $derived(
    Math.max(
      minimumTimelineHeight,
      Math.min(maximumTimelineHeight, viewportHeight - reservedViewportSpace),
    ),
  );
  // Keep the preferred height while a smaller viewport only constrains the visible height.
  const visibleTimelineHeight = $derived(
    Math.min(timelineHeight, viewportConstrainedMaxHeight),
  );

  $effect(() => {
    if (!clipGesture) return;
    const item = plan.items.find((candidate) => candidate.id === clipGesture?.itemId);
    const sourceTrack = plan.tracks.find((track) => track.id === item?.trackId);
    if (
      editingDisabled ||
      !item ||
      sourceTrack?.locked
    ) {
      clipGesture = undefined;
    }
  });

  onMount(() => {
    const updateViewportHeight = () => (viewportHeight = window.innerHeight);
    const requestFocus = (event: Event) => {
      const itemId = (event as CustomEvent<string>).detail;
      if (itemId) void focusItem(itemId);
    };
    updateViewportHeight();
    updateTimelineViewport();
    window.addEventListener("resize", updateViewportHeight);
    window.addEventListener("resize", updateTimelineViewport);
    scrollElement?.addEventListener("timeline-focus-item", requestFocus);
    return () => {
      window.removeEventListener("resize", updateViewportHeight);
      window.removeEventListener("resize", updateTimelineViewport);
      scrollElement?.removeEventListener("timeline-focus-item", requestFocus);
    };
  });
  onDestroy(() => {
    disposed = true;
    thumbnailUrls.forEach((url) => URL.revokeObjectURL(url));
  });

  function clampTimelineHeight(height: number): number {
    return Math.max(
      minimumTimelineHeight,
      Math.min(viewportConstrainedMaxHeight, Math.round(height)),
    );
  }

  function startTimelineResize(event: PointerEvent): void {
    if (event.button !== 0 || !(event.currentTarget instanceof HTMLElement)) return;
    event.preventDefault();
    resizePointerId = event.pointerId;
    resizeStartY = event.clientY;
    resizeStartHeight = visibleTimelineHeight;
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function updateTimelineResize(event: PointerEvent): void {
    if (event.pointerId !== resizePointerId) return;
    timelineHeight = clampTimelineHeight(resizeStartHeight + event.clientY - resizeStartY);
  }

  function finishTimelineResize(event: PointerEvent): void {
    if (event.pointerId === resizePointerId) resizePointerId = undefined;
  }

  function resizeTimelineFromKeyboard(event: KeyboardEvent): void {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    timelineHeight = clampTimelineHeight(visibleTimelineHeight + (event.key === "ArrowDown" ? 24 : -24));
  }

  function toggleTrackCollapse(trackId: string): void {
    collapsedTrackIds = collapsedTrackIds.includes(trackId)
      ? collapsedTrackIds.filter((id) => id !== trackId)
      : [...collapsedTrackIds, trackId];
  }

  const orderedTracks = $derived(
    [...plan.tracks].sort((left, right) => left.order - right.order || left.id.localeCompare(right.id)),
  );
  const adjacentVisualPairs = $derived(getAdjacentVisualPairs(plan));
  const selectedSplitItem = $derived(plan.items.find((item) => item.id === selectedItemId));
  const selectedEffectTrack = $derived(
    selectedSplitItem && (selectedSplitItem.type === "video" || selectedSplitItem.type === "image")
      ? plan.tracks.find((track) => track.id === selectedSplitItem.trackId)
      : undefined,
  );
  const canAddEffect = $derived(
    !editingDisabled &&
      Boolean(onAddEffect) &&
      (selectedSplitItem?.type === "video" || selectedSplitItem?.type === "image") &&
      Boolean(selectedEffectTrack && !selectedEffectTrack.locked),
  );
  const selectedSplitItems = $derived.by(() => {
    const selected = selectedSplitItem;
    if (!selected || (selected.type !== "video" && selected.type !== "audio")) return [];
    return getLinkedSourceAudioPair(plan, selected.id) ?? [selected];
  });
  const canSplitSelectedItem = $derived.by(() => {
    const selected = selectedSplitItem;
    if (!selected || (selected.type !== "video" && selected.type !== "audio")) return false;
    const selectedVideo = selectedSplitItems.find((item) => item.type === "video");
    if (selectedVideo?.type === "video") {
      const legacyOwner = plan.legacyV1?.sceneWrappers.find(
        (wrapper) => wrapper.baseItemId === selectedVideo.id,
      );
      if (
        legacyOwner &&
        (legacyDefaultEntranceFadeInProgress(plan, legacyOwner, playheadFrame) ||
          !legacyLayerSplitPreservesVisibility(plan, legacyOwner, playheadFrame) ||
          !legacyLayerSplitPreservesEffectScope(plan, legacyOwner, playheadFrame))
      ) return false;
      if (legacyOwner?.sourceAudioItemId && !getLinkedSourceAudioPair(plan, selectedVideo.id)) {
        return false;
      }
      if (
        plan.items.some(
          (item) =>
            item.type === "transition" &&
            !plan.legacyV1?.sceneWrappers.some((wrapper) => wrapper.transitionOutItemId === item.id) &&
            item.settings.targetTrackId === selectedVideo.trackId &&
            playheadFrame >= item.startFrame &&
            playheadFrame < item.startFrame + item.durationFrames,
        )
      ) return false;
      const wrappers = legacyWrappersByTimelinePosition(plan);
      const wrapperIndex = wrappers.findIndex((wrapper) => wrapper.baseItemId === selectedVideo.id);
      const previous = wrapperIndex > 0 ? wrappers[wrapperIndex - 1] : undefined;
      const incoming = previous?.transitionOutItemId
        ? plan.items.find((item) => item.id === previous.transitionOutItemId)
        : undefined;
      if (
        incoming?.type === "transition" &&
        (incoming.settings.type === "crossfade" || incoming.settings.type.startsWith("slide-")) &&
        playheadFrame - selectedVideo.startFrame < incoming.durationFrames
      ) return false;
    }
    if (
      selected.type === "video" &&
      plan.legacyV1?.sceneWrappers.some((wrapper) => wrapper.layerItemIds.includes(selected.id))
    ) return false;
    return (
      playheadFrame > selected.startFrame &&
      playheadFrame < selected.startFrame + selected.durationFrames &&
      selectedSplitItems.every((item) => {
        if (plan.tracks.find((track) => track.id === item.trackId)?.locked) return false;
        if (
          item.type === "video" &&
          item.settings.zoom &&
          playheadFrame - item.startFrame < item.settings.zoom.durationFrames
        ) return false;
        if (item.type !== "audio") return true;
        const splitOffset = playheadFrame - item.startFrame;
        return (
          (item.settings.fadeInFrames === undefined || splitOffset >= item.settings.fadeInFrames) &&
          (item.settings.fadeOutFrames === undefined ||
            splitOffset <= item.durationFrames - item.settings.fadeOutFrames)
        );
      })
    );
  });
  const canTrimGap = $derived(!editingDisabled && Boolean(onTrimGap) && Boolean(timelineGapAt(plan, playheadFrame)));
  const durationSeconds = $derived(durationFrames / plan.fps);
  const baseScale = $derived(
    durationSeconds > 0 && durationSeconds < minimumTrackWidth / pixelsPerSecond
      ? minimumTrackWidth / durationSeconds
      : pixelsPerSecond,
  );
  const scale = $derived(baseScale * zoomFactor);
  const contentWidth = $derived(
    Math.max(minimumTrackWidth * zoomFactor, durationSeconds * scale),
  );
  const tickIntervalSeconds = $derived(durationSeconds <= 60 ? 10 : durationSeconds <= 180 ? 30 : 60);
  const rulerTicks = $derived.by(() => {
    const ticks: number[] = [];
    for (let seconds = 0; seconds <= durationSeconds; seconds += tickIntervalSeconds) ticks.push(seconds);
    if (ticks.length === 0) ticks.push(0);
    return ticks;
  });
  const visibleRulerTicks = $derived(rulerTicks.filter((seconds) => seconds * scale >= viewportStartPx - 300 && seconds * scale <= viewportEndPx + 300));

  interface TrackPlacement {
    item: Item;
    row: number;
  }

  function placementsForTrack(trackId: string): TrackPlacement[] {
    const items = plan.items
      .filter((item) => item.id === clipGesture?.itemId
        ? clipGesture.targetTrackId === trackId
        : item.trackId === trackId)
      .map((item) => clipGesture?.previewItemIds.includes(item.id)
        ? {
            ...item,
            startFrame: item.startFrame + clipGesture.previewStartFrame - clipGesture.originalStartFrame,
            ...(item.id === clipGesture.itemId ? { durationFrames: clipGesture.previewDurationFrames } : {}),
            ...(item.id === clipGesture.itemId && (item.type === "video" || item.type === "audio")
              ? { sourceStartFrame: clipGesture.previewSourceStartFrame }
              : {}),
          }
        : item)
      .sort((left, right) => left.startFrame - right.startFrame || left.id.localeCompare(right.id));
    const rowEndFrames: number[] = [];
    return items.map((item) => {
      let row = rowEndFrames.findIndex((endFrame) => item.startFrame >= endFrame);
      if (row === -1) {
        row = rowEndFrames.length;
        rowEndFrames.push(item.startFrame + item.durationFrames);
      } else {
        rowEndFrames[row] = item.startFrame + item.durationFrames;
      }
      return { item, row };
    });
  }

  function rowCount(placements: TrackPlacement[]): number {
    return placements.reduce((maximum, placement) => Math.max(maximum, placement.row + 1), 0);
  }

  function visiblePlacements(placements: TrackPlacement[]): TrackPlacement[] {
    return placements.filter(({ item }) => {
      const left = (item.startFrame / plan.fps) * scale;
      const right = left + (item.durationFrames / plan.fps) * scale;
      return (right >= viewportStartPx - 300 && left <= viewportEndPx + 300) ||
        item.id === selectedItemId || item.id === clipGesture?.itemId || item.id === focusedItemId;
    });
  }

  const mountedThumbnailKeys = $derived.by(() => {
    const keys = new Set<string>();
    for (const track of orderedTracks) {
      for (const { item } of visiblePlacements(placementsForTrack(track.id))) {
        if (item.type === "video" || item.type === "image") keys.add(thumbnailKey(item));
      }
    }
    return keys;
  });

  function thumbnailKey(item: Extract<Item, { type: "video" | "image" }>): string {
    return `${item.asset}\0${item.type === "video" ? item.sourceStartFrame : 0}\0${plan.fps}`;
  }

  function thumbnailUrl(item: Item): string | undefined {
    if ((item.type !== "video" && item.type !== "image") || !getTimelineThumbnail) return;
    const key = thumbnailKey(item);
    const cached = thumbnails[key];
    if (cached !== undefined || thumbnailRequests.has(key)) return cached || undefined;
    thumbnailRequests.add(key);
    thumbnailQueue.push({ item, key, retries: 0 });
    pumpThumbnailQueue();
    return;
  }

  function pumpThumbnailQueue(): void {
    while (!disposed && activeThumbnailRequests < 2 && thumbnailQueue.length > 0) {
      const { item, key, retries } = thumbnailQueue.shift()!;
      if (!mountedThumbnailKeys.has(key)) {
        thumbnailRequests.delete(key);
        continue;
      }
      activeThumbnailRequests++;
      void getTimelineThumbnail!(item.asset, item.type === "video" ? item.sourceStartFrame : 0, plan.fps)
        .then((blob) => {
          if (disposed) return;
          const url = URL.createObjectURL(blob);
          thumbnailUrls.set(key, url);
          thumbnails[key] = url;
          if (thumbnailUrls.size > 96) {
            const oldest = [...thumbnailUrls.keys()].find((candidate) => !mountedThumbnailKeys.has(candidate));
            if (oldest) {
              URL.revokeObjectURL(thumbnailUrls.get(oldest)!);
              thumbnailUrls.delete(oldest);
              delete thumbnails[oldest];
            }
          }
        })
        .catch((error) => {
          if (error instanceof EditorTimelineThumbnailApiError && error.status === 429 && retries < 2) {
            setTimeout(() => {
              if (!disposed && mountedThumbnailKeys.has(key) && !thumbnailRequests.has(key)) {
                thumbnailRequests.add(key);
                thumbnailQueue.push({ item, key, retries: retries + 1 });
                pumpThumbnailQueue();
              }
            }, 250);
          } else {
            thumbnails[key] = false;
          }
        })
        .finally(() => {
          activeThumbnailRequests--;
          thumbnailRequests.delete(key);
          pumpThumbnailQueue();
        });
    }
  }

  function updateTimelineViewport(): void {
    if (!scrollElement) return;
    viewportStartPx = Math.max(0, scrollElement.scrollLeft - 152);
    viewportEndPx = Math.max(0, scrollElement.scrollLeft + (scrollElement.clientWidth || 800) - 152);
  }

  async function focusAdjacentItem(currentId: string, direction: number): Promise<void> {
    const ordered = [...plan.items].sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
    const index = ordered.findIndex((item) => item.id === currentId);
    const target = ordered[index + direction];
    if (!target || !scrollElement) return;
    await focusItem(target.id);
  }

  async function focusItem(itemId: string): Promise<void> {
    const target = plan.items.find((item) => item.id === itemId);
    if (!target || !scrollElement) return;
    const left = (target.startFrame / plan.fps) * scale;
    const right = left + (target.durationFrames / plan.fps) * scale;
    const trackIndex = orderedTracks.findIndex((track) => track.id === target.trackId);
    if (collapsedTrackIds.includes(target.trackId)) collapsedTrackIds = collapsedTrackIds.filter((id) => id !== target.trackId);
    if (left < viewportStartPx || right > viewportEndPx) scrollElement.scrollLeft = Math.max(0, left + 152 - (scrollElement.clientWidth || 800) / 2);
    scrollElement.scrollTop = 34 + orderedTracks.slice(0, trackIndex).reduce((sum, track) => {
      if (collapsedTrackIds.includes(track.id)) return sum + 38;
      return sum + Math.max(minimumLaneHeight, rowCount(placementsForTrack(track.id)) * rowHeight + 16);
    }, 0);
    updateTimelineViewport();
    await tick();
    scrollElement.querySelector<HTMLButtonElement>(`[data-item-id="${CSS.escape(target.id)}"]`)?.focus();
  }

  function itemKeydown(event: KeyboardEvent, item: Item): void {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    void focusAdjacentItem(item.id, event.key === "ArrowRight" ? 1 : -1);
  }

  function itemLabel(item: Item): string {
    if (item.type === "video" || item.type === "image" || item.type === "audio") {
      return item.asset.split(/[\\/]/).at(-1) || item.asset;
    }
    if (item.type === "caption") {
      const text = item.settings.text.replace(/\s+/g, " ").trim();
      return text.length > 24 ? `${text.slice(0, 24)}…` : text || "字幕";
    }
    if (item.type === "transition") return transitionLabels[item.settings.type] ?? item.settings.type;
    if (item.type === "effect") return item.settings.effectType || "エフェクト";
    return "アイテム";
  }

  function transitionDiagnostic(item: Item): string | undefined {
    if (
      item.type !== "transition" ||
      plan.legacyV1?.sceneWrappers.some((wrapper) => wrapper.transitionOutItemId === item.id)
    ) {
      return undefined;
    }
    return nativeTransitionDiagnosticMessage(plan, item);
  }

  function itemTimeLabel(item: Item): string {
    const startSeconds = item.startFrame / plan.fps;
    const endSeconds = (item.startFrame + item.durationFrames) / plan.fps;
    return `${startSeconds.toFixed(2)}秒から${endSeconds.toFixed(2)}秒、${(item.durationFrames / plan.fps).toFixed(2)}秒`;
  }

  function itemStyle(item: Item, row: number): string {
    const left = (item.startFrame / plan.fps) * scale;
    const width = (item.durationFrames / plan.fps) * scale;
    return `left: ${left}px; width: ${width}px; top: ${9 + row * rowHeight}px`;
  }

  function clipEdgeStyle(item: Item, row: number, edge: "start" | "end"): string {
    const left = ((item.startFrame + (edge === "end" ? item.durationFrames : 0)) / plan.fps) * scale;
    const width = (item.durationFrames / plan.fps) * scale;
    const edgeLeft = edge === "end" ? left - 8 : left;
    return `left: ${edgeLeft}px; top: ${9 + row * rowHeight}px;${width <= 16 ? " display: none;" : ""}`;
  }

  function hasAdjacentVisualAfter(item: Item): boolean {
    return (
      (item.type === "video" || item.type === "image") &&
      adjacentVisualPairs.some(
        ([from, to]) =>
          from.id === item.id && to.startFrame === item.startFrame + item.durationFrames,
      )
    );
  }

  function startClipGesture(event: PointerEvent, item: Item, track: Track, mode: ClipGesture["mode"]): void {
    event.stopPropagation();
    if (event.button !== 0 || !(event.currentTarget instanceof HTMLElement)) return;
    const captureTarget = event.currentTarget.closest<HTMLElement>(".timeline-panel");
    if (!captureTarget) return;
    if (mode !== "move") onSelect?.(item);
    if (editingDisabled || track.locked) return;
    event.preventDefault();
    const previewItemIds =
      mode === "move" ? resolveTimelineMoveItems(plan, item.id).map((candidate) => candidate.id) : [item.id];
    const sourceStartFrame = item.type === "video" || item.type === "audio" ? item.sourceStartFrame : 0;
    const speed = item.type === "video" || item.type === "audio" ? item.settings.speed ?? 1 : 1;
    clipGesture = {
      pointerId: event.pointerId,
      itemId: item.id,
      mode,
      originalStartFrame: item.startFrame,
      originalDurationFrames: item.durationFrames,
      originalSourceStartFrame: sourceStartFrame,
      speed,
      pointerStartX: event.clientX,
      trackId: track.id,
      targetTrackId: track.id,
      previewStartFrame: item.startFrame,
      previewDurationFrames: item.durationFrames,
      previewSourceStartFrame: sourceStartFrame,
      previewItemIds,
      scale,
      moved: false,
      additive: event.metaKey || event.ctrlKey,
    };
    captureTarget.setPointerCapture?.(event.pointerId);
  }

  function updateClipGesture(event: PointerEvent): void {
    const current = clipGesture;
    if (!current || current.pointerId !== event.pointerId) return;
    const deltaFrames = Math.round(((event.clientX - current.pointerStartX) / current.scale) * plan.fps);
    let targetTrackId = current.targetTrackId;
    if (current.mode === "move") {
      const element = document.elementFromPoint?.(event.clientX, event.clientY);
      const lane = element?.closest<HTMLElement>("[data-testid='track-lane']");
      const candidateTrackId = lane?.dataset.trackId;
      const movingItem = plan.items.find((item) => item.id === current.itemId);
      const linkedGroup = movingItem?.groupId !== undefined &&
        plan.items.some((item) => item.id !== movingItem.id && item.groupId === movingItem.groupId);
      const candidateTrack = plan.tracks.find((track) => track.id === candidateTrackId);
      if (!linkedGroup && movingItem && candidateTrack && candidateTrack.type === expectedTrackType(movingItem)) {
        targetTrackId = candidateTrack.id;
      }
    }
    const next = {
      ...current,
      targetTrackId,
      moved: current.moved || Math.abs(deltaFrames) > 0 || targetTrackId !== current.trackId,
    };
    if (current.mode === "move") {
      next.previewStartFrame = Math.max(0, current.originalStartFrame + deltaFrames);
    } else if (current.mode === "trim-start") {
      const sourceEndFrame = Math.round(
        current.originalSourceStartFrame + current.originalDurationFrames * current.speed,
      );
      next.previewSourceStartFrame = Math.min(
        sourceEndFrame - 1,
        Math.max(
          0,
          current.originalSourceStartFrame + Math.round(deltaFrames * current.speed),
        ),
      );
      next.previewDurationFrames =
        deltaFrames === 0
          ? current.originalDurationFrames
          : Math.max(
              1,
              Math.floor((sourceEndFrame - next.previewSourceStartFrame) / current.speed),
            );
    } else {
      next.previewDurationFrames = Math.max(1, current.originalDurationFrames + deltaFrames);
    }
    clipGesture = next;
  }

  function finishClipGesture(event: PointerEvent, cancelled = false): void {
    const current = clipGesture;
    if (!current || current.pointerId !== event.pointerId) return;
    clipGesture = undefined;
    if (cancelled || editingDisabled) return;
    const item = plan.items.find((candidate) => candidate.id === current.itemId);
    if (!current.moved) {
      // Pointer capture routes pointerup (and the resulting click) to the panel, so
      // an ordinary clip click must select and seek here instead of relying on clipClick.
      if (current.mode === "move" && item) {
        onSelect?.(item, current.additive);
        onSeek?.(clampFrame(item.startFrame), "clip");
      }
      return;
    }
    if (item && current.mode === "move") {
        onSelect?.(item, current.additive);
    }
    if (current.mode === "move") {
      let committedStartFrame: number | undefined;
      if (current.previewStartFrame !== current.originalStartFrame || current.targetTrackId !== current.trackId) {
        committedStartFrame = onMoveItem?.(
          current.itemId,
          current.previewStartFrame,
          current.targetTrackId,
          Math.ceil((8 / current.scale) * plan.fps),
        );
      }
      // Commit the move while the parent's playhead still points to its pre-drag frame so
      // the edit core can choose between playhead and clip-edge snap candidates correctly.
      // The parent may have extended the project duration during onMoveItem, while
      // this component still receives the previous durationFrames prop. Let the
      // parent's seek handler clamp against its updated plan instead.
      if (item) onSeek?.(committedStartFrame ?? current.previewStartFrame, "clip");
    } else if (current.mode === "trim-start") {
      if (current.previewSourceStartFrame !== current.originalSourceStartFrame) {
        onSetSourceStartFrame?.(
          current.itemId,
          current.previewSourceStartFrame,
          Math.ceil((8 / current.scale) * plan.fps),
        );
      }
    } else if (current.previewDurationFrames !== current.originalDurationFrames) {
      onResizeItem?.(
        current.itemId,
        current.previewDurationFrames,
        Math.ceil((8 / current.scale) * plan.fps),
      );
    }
  }

  function expectedTrackType(item: Item): Track["type"] {
    return item.type === "video" || item.type === "image" ? "video" : item.type;
  }

  function clipClick(event: MouseEvent, item: Item, track: Track): void {
    event.stopPropagation();
    if (event.detail === 0 || editingDisabled || track.locked)
      onSelect?.(item, event.metaKey || event.ctrlKey);
    onSeek?.(clampFrame(item.startFrame), "clip");
  }

  function clampFrame(frame: number): number {
    if (!Number.isFinite(frame)) return 0;
    return Math.min(durationFrames, Math.max(0, Math.round(frame)));
  }

  function seekFromPosition(event: PointerEvent): void {
    const target = event.currentTarget;
    if (!(target instanceof HTMLElement)) return;
    const bounds = target.getBoundingClientRect();
    const seconds = (event.clientX - bounds.left) / scale;
    onSeek?.(clampFrame(seconds * plan.fps));
  }

  function seekFromControl(event: Event): void {
    const input = event.currentTarget;
    if (!(input instanceof HTMLInputElement)) return;
    onSeek?.(clampFrame(Number(input.value)));
  }

  function formatTimecode(frame: number): string {
    const safeFrame = clampFrame(frame);
    const totalSeconds = Math.floor(safeFrame / plan.fps);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const frames = safeFrame % plan.fps;
    return [hours, minutes, seconds, frames].map((value) => String(value).padStart(2, "0")).join(":");
  }

  function formatTime(seconds: number): string {
    const totalHundredths = Math.round(seconds * 100);
    const minutes = Math.floor(totalHundredths / 6000);
    const remainingHundredths = totalHundredths % 6000;
    const wholeSeconds = Math.floor(remainingHundredths / 100);
    const hundredths = remainingHundredths % 100;
    const secondsLabel = String(wholeSeconds).padStart(2, "0");
    if (hundredths === 0) {
      return `${String(minutes).padStart(2, "0")}:${secondsLabel}`;
    }
    return `${String(minutes).padStart(2, "0")}:${secondsLabel}.${String(hundredths).padStart(2, "0")}`;
  }
</script>

<section
  class="timeline-panel"
  aria-labelledby="timeline-title"
  onpointermove={updateClipGesture}
  onpointerup={(event) => finishClipGesture(event)}
  onpointercancel={(event) => finishClipGesture(event, true)}
  onlostpointercapture={(event) => finishClipGesture(event, true)}
>
  <div class="timeline-heading">
    <div>
      <p class="eyebrow">TIMELINE</p>
      <h2 id="timeline-title">タイムライン</h2>
    </div>
    <div class="caption-controls">
      <button type="button" data-testid="add-caption" disabled={editingDisabled} onclick={onAddCaption}>字幕・ナレーションを追加</button>
      <button
        type="button"
        data-testid="add-effect"
        aria-label="選択中の映像・画像クリップにエフェクトを追加"
        disabled={!canAddEffect}
        onclick={() => selectedSplitItem && canAddEffect && onAddEffect?.(selectedSplitItem.id)}
      >エフェクトを追加</button>
      <button type="button" data-testid="split-clip" disabled={editingDisabled || !canSplitSelectedItem} onclick={() => selectedItemId && onSplitItem?.(selectedItemId, playheadFrame)}>選択を分割</button>
      <button type="button" data-testid="trim-gap" disabled={!canTrimGap} onclick={() => onTrimGap?.(playheadFrame)}>空白区間を切り詰め</button>
    </div>
    <div class="link-controls" aria-label="アイテムリンク操作">
      <button type="button" disabled={editingDisabled || selectedItemIds.length < 2} onclick={() => onLinkItems?.(selectedItemIds)}>リンク</button>
      <button
        type="button"
        disabled={editingDisabled || !selectedItemId || !plan.items.find((item) => item.id === selectedItemId)?.groupId}
        onclick={() => selectedItemId && onUnlinkItem?.(selectedItemId)}
      >選択をリンク解除</button>
      <span>{selectedItemIds.length}件選択</span>
    </div>
    <div class="time-controls">
      <output class="playhead-time" data-testid="playhead-time">{formatTimecode(playheadFrame)}</output>
      <span class="duration">{formatTime(durationSeconds)}</span>
      <div class="zoom-control">
        <label for="timeline-zoom">倍率</label>
        <input
          id="timeline-zoom"
          data-testid="timeline-zoom-slider"
          type="range"
          min={minimumZoomFactor}
          max={maximumZoomFactor}
          step={zoomStep}
          aria-label="タイムラインの表示倍率"
          bind:value={zoomFactor}
        />
        <output data-testid="timeline-zoom-value" for="timeline-zoom">
          {Math.round(zoomFactor * 100)}%
        </output>
      </div>
    </div>
  </div>

  <div
    id="timeline-scroll"
    class="timeline-scroll"
    bind:this={scrollElement}
    onscroll={updateTimelineViewport}
    aria-label="編集計画のタイムライン"
    style={`--timeline-height: ${visibleTimelineHeight}px`}
  >
    {#if orderedTracks.length === 0}
      <p class="empty-state">トラックはありません。</p>
    {:else}
      <div class="timeline-grid" style={`--timeline-width: ${contentWidth}px`}>
        <div class="ruler-row">
          <span class="track-heading">トラック</span>
          <div class="ruler" role="group" aria-label="時間目盛り" onpointerdown={seekFromPosition}>
            <span class="playhead" data-testid="ruler-playhead" aria-hidden="true" style={`left: ${(playheadFrame / plan.fps) * scale}px`}></span>
            {#each visibleRulerTicks as seconds (seconds)}
              <span class="ruler-tick" style={`left: ${seconds * scale}px`}>
                {formatTime(seconds)}
              </span>
            {/each}
          </div>
        </div>

        {#each orderedTracks as track (track.id)}
          {@const placements = placementsForTrack(track.id)}
          {@const visibleRowCount = rowCount(placements)}
          {@const visibleItems = visiblePlacements(placements)}
          {@const laneHeight = Math.max(minimumLaneHeight, visibleRowCount ? visibleRowCount * rowHeight + 16 : minimumLaneHeight)}
          {@const collapsed = collapsedTrackIds.includes(track.id)}
          <div class="track-lane" class:collapsed class:hidden-track={!track.visible} data-testid="track-lane" data-track-id={track.id} data-row-count={visibleRowCount}>
            <div class={`track-heading track-heading-${track.type}`}>
              <div class="track-heading-info">
                <span class="track-type">{trackLabels[track.type]}</span>
                <span class="track-id">{track.id}</span>
              </div>
              <div class="track-heading-actions">
                <button
                  type="button"
                  class="collapse-toggle"
                  aria-label={collapsed ? `トラックを展開: ${track.id}` : `トラックを折りたたむ: ${track.id}`}
                  aria-expanded={!collapsed}
                  aria-controls={`track-content-${track.id}`}
                  title={collapsed ? "トラックを展開" : "トラックを折りたたむ"}
                  onclick={() => toggleTrackCollapse(track.id)}
                ><span aria-hidden="true">{collapsed ? "▸" : "▾"}</span></button>
                <button
                  type="button"
                  class="visibility-toggle"
                  class:hidden={!track.visible}
                  aria-label={`トラック表示: ${track.id}`}
                  aria-pressed={track.visible}
                  title={track.visible ? "トラックを非表示" : "トラックを表示"}
                  disabled={editingDisabled}
                  onclick={() => onToggleVisibility?.(track.id)}
                ><span aria-hidden="true">{track.visible ? "◉" : "○"}</span></button>
                {#if track.type === "audio"}
                  <label class="track-gain-control" title="音声トラック全体の線形ゲイン">
                    <span>ゲイン</span>
                    {#key `${track.gain}:${audioGainResetVersion}`}
                    <input
                      type="number"
                      min="0"
                      step="0.1"
                      aria-label={`音声トラックゲイン: ${track.id}`}
                      data-testid={`audio-track-gain-${track.id}`}
                      value={track.gain}
                      disabled={editingDisabled || track.locked}
                      onchange={(event) => {
                        const input = event.currentTarget as HTMLInputElement;
                        const rawGain = input.value;
                        const gain = Number(rawGain);
                        if (
                          rawGain.trim() === "" ||
                          !Number.isFinite(gain) ||
                          gain < 0
                        ) {
                          input.value = String(track.gain);
                          return;
                        }
                        if (onSetAudioTrackGain?.(track.id, gain) !== true)
                          input.value = String(track.gain);
                      }}
                    />
                    {/key}
                  </label>
                  <button
                    type="button"
                    class="mute-toggle"
                    class:active={track.muted}
                    aria-label={track.muted ? `ミュート解除: ${track.id}` : `ミュート: ${track.id}`}
                    aria-pressed={track.muted}
                    title={track.muted ? "ミュートを解除" : "音声トラックをミュート"}
                    disabled={editingDisabled || track.locked}
                    onclick={() => onToggleAudioTrackMute?.(track.id)}
                  >{track.muted ? "消音中" : "ミュート"}</button>
                  <button
                    type="button"
                    class="solo-toggle"
                    class:active={soloTrackIds.includes(track.id)}
                    aria-label={`ソロ: ${track.id}`}
                    aria-pressed={soloTrackIds.includes(track.id)}
                    title="この音声トラックだけをプレビュー再生"
                    onclick={() => onToggleSolo?.(track.id)}
                  >ソロ</button>
                {/if}
                <button
                  type="button"
                  class="lock-toggle"
                  class:active={track.locked}
                  aria-label={track.locked ? `トラックをロック解除: ${track.id}` : `トラックをロック: ${track.id}`}
                  aria-pressed={track.locked}
                  title={track.locked ? "トラックのロックを解除" : "トラックをロック"}
                  disabled={editingDisabled}
                  onclick={() => onToggleLock?.(track.id)}
                >{track.locked ? "解除" : "ロック"}</button>
              </div>
            </div>
            <div id={`track-content-${track.id}`} class="track-content" hidden={collapsed} role="group" aria-label={`${trackLabels[track.type]}トラック`} style={`--lane-height: ${laneHeight}px`} onpointerdown={seekFromPosition}>
              <span class="playhead" data-testid="track-playhead" aria-hidden="true" style={`left: ${(playheadFrame / plan.fps) * scale}px`}></span>
              {#each visibleRulerTicks as seconds (seconds)}
                <span class="tick-line" aria-hidden="true" style={`left: ${seconds * scale}px`}></span>
              {/each}
              {#if placements.length === 0}
                <span class="track-empty">アイテムなし</span>
              {:else}
                {#each visibleItems as placement (placement.item.id)}
                  {@const item = placement.item}
                  {@const transitionIssue = transitionDiagnostic(item)}
                  <button
                    type="button"
                    class={`timeline-item timeline-item-${item.type}`}
                    class:timeline-item-invalid={transitionIssue !== undefined}
                    class:hidden={!track.visible}
                    class:selected={selectedItemIds.includes(item.id) || item.id === selectedItemId}
                    style={itemStyle(item, placement.row)}
                    data-item-id={item.id}
                    data-start-frame={item.startFrame}
                    data-duration-frames={item.durationFrames}
                    data-row={placement.row}
                    aria-label={`${itemLabel(item)}、${itemTimeLabel(item)}${transitionIssue ? `、無効: ${transitionIssue}` : ""}`}
                    aria-pressed={selectedItemIds.includes(item.id) || item.id === selectedItemId}
                    title={`${itemLabel(item)} — ${itemTimeLabel(item)}${transitionIssue ? ` — 無効: ${transitionIssue}` : ""}`}
                    aria-disabled={editingDisabled || track.locked}
                    onfocus={() => (focusedItemId = item.id)}
                    onblur={() => { if (focusedItemId === item.id) focusedItemId = ""; }}
                    onkeydown={(event) => itemKeydown(event, item)}
                    onpointerdown={(event) => startClipGesture(event, item, track, "move")}
                    onclick={(event) => clipClick(event, item, track)}
                  >
                    {#if item.type === "video" || item.type === "image"}{#if thumbnailUrl(item)}<img class="timeline-thumbnail" src={thumbnailUrl(item)} alt="" aria-hidden="true" />{/if}{/if}<span class="item-label">{itemLabel(item)}</span>
                  </button>
                  {#if item.type === "video" || item.type === "audio"}
                    <button
                      type="button"
                      class="clip-edge clip-edge-start"
                      style={clipEdgeStyle(item, placement.row, "start")}
                      data-testid={`trim-start-${item.id}`}
                      aria-label={`${itemLabel(item)}の素材開始を調整`}
                      title="ドラッグして素材開始位置を調整"
                      disabled={editingDisabled || track.locked}
                      onpointerdown={(event) => startClipGesture(event, item, track, "trim-start")}
                    ></button>
                  {/if}
                  <button
                    type="button"
                    class="clip-edge clip-edge-end"
                    style={clipEdgeStyle(item, placement.row, "end")}
                    data-testid={`trim-end-${item.id}`}
                    aria-label={`${itemLabel(item)}の尺を調整`}
                    title="ドラッグしてクリップの尺を調整"
                    disabled={editingDisabled || track.locked}
                    onpointerdown={(event) => startClipGesture(event, item, track, "trim-end")}
                  ></button>
                  {#if hasAdjacentVisualAfter(item)}
                    <button
                      type="button"
                      class="add-transition"
                      data-testid={`add-transition-${item.id}`}
                      aria-label="このカットにトランジションを追加"
                      title="このカットにトランジションを追加"
                      disabled={editingDisabled || track.locked}
                      style={`left: ${(item.startFrame + item.durationFrames) / plan.fps * scale - 9}px; top: ${9 + placement.row * rowHeight + 38}px`}
                      onpointerdown={(event) => event.stopPropagation()}
                      onclick={(event) => { event.stopPropagation(); onAddTransition?.(item.id); }}
                    >+</button>
                  {/if}
                {/each}
              {/if}
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </div>
  <!-- A focusable separator is the ARIA pattern for this resizable boundary. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
  <div
    class="timeline-resize-handle"
    data-testid="timeline-resize-handle"
    role="separator"
    aria-orientation="horizontal"
    aria-label="タイムラインの高さ"
    aria-controls="timeline-scroll"
    aria-valuemin={minimumTimelineHeight}
    aria-valuemax={viewportConstrainedMaxHeight}
    aria-valuenow={visibleTimelineHeight}
    tabindex="0"
    onkeydown={resizeTimelineFromKeyboard}
    onpointerdown={startTimelineResize}
    onpointermove={updateTimelineResize}
    onpointerup={finishTimelineResize}
    onpointercancel={finishTimelineResize}
    onlostpointercapture={finishTimelineResize}
  ><span aria-hidden="true"></span></div>
  <div class="seek-control">
    <label for="playhead-frame">再生ヘッド</label>
    <input
      id="playhead-frame"
      data-testid="playhead-slider"
      type="range"
      min="0"
      max={durationFrames}
      step="1"
      value={clampFrame(playheadFrame)}
      disabled={durationFrames === 0}
      oninput={seekFromControl}
      aria-valuetext={formatTimecode(playheadFrame)}
    />
    <span class="frame-readout">{formatTimecode(playheadFrame)}</span>
  </div>
  <p class="timeline-hint">クリップをドラッグして移動し、左右の端をドラッグして素材開始位置や尺を調整できます。ロック中のトラックは編集できません。</p>
</section>

<style>
  .timeline-panel { width: calc(100% - 48px); margin: 24px auto 32px; border: 1px solid #2d352c; border-radius: 7px; background: #171b17; }
  .timeline-heading { display: flex; align-items: center; justify-content: space-between; padding: 14px 16px; }
  .time-controls { display: flex; align-items: center; gap: 12px; }
  .link-controls { display: flex; align-items: center; gap: 6px; }
  .caption-controls button { border: 1px solid #62754d; border-radius: 4px; padding: 6px 8px; background: #273221; color: #edf0e9; font: inherit; font-size: 11px; }
  .caption-controls button:disabled { opacity: .45; }
  .link-controls button { border: 1px solid #475143; border-radius: 4px; padding: 6px 8px; background: #202720; color: #edf0e9; font: inherit; font-size: 11px; }
  .link-controls button:disabled { opacity: .45; }
  .link-controls span { color: #a9b2a5; font-size: 11px; }
  .zoom-control { display: flex; align-items: center; gap: 6px; color: #a9b2a5; font-size: 10px; white-space: nowrap; }
  .zoom-control input { width: 90px; accent-color: #b8eb70; }
  .zoom-control output { min-width: 34px; color: #c4cbbf; text-align: right; font-variant-numeric: tabular-nums; }
  .playhead-time, .frame-readout { color: #c4cbbf; font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .eyebrow { margin: 0 0 5px; color: #9ca69a; font-size: 10px; font-weight: 700; letter-spacing: 0.13em; }
  h2 { margin: 0; font-size: 16px; font-weight: 650; }
  .duration { color: #c4cbbf; font-size: 12px; font-variant-numeric: tabular-nums; }
  .timeline-scroll { height: var(--timeline-height); overflow: auto; border-top: 1px solid #2a3029; border-bottom: 1px solid #2a3029; }
  .timeline-resize-handle { display: grid; width: 100%; height: 12px; place-items: center; cursor: row-resize; touch-action: none; user-select: none; }
  .timeline-resize-handle span { width: 42px; height: 3px; border-radius: 2px; background: #596352; }
  .timeline-resize-handle:hover span, .timeline-resize-handle:focus-visible span { background: #b8eb70; }
  .timeline-resize-handle:focus-visible { outline: 2px solid #b8eb70; outline-offset: -2px; }
  .timeline-grid { min-width: calc(152px + var(--timeline-width)); }
  .ruler-row, .track-lane { display: grid; grid-template-columns: 152px var(--timeline-width); }
  .ruler-row { height: 34px; background: #141814; }
  .track-heading { position: sticky; left: 0; z-index: 3; display: flex; min-width: 0; flex-direction: column; justify-content: center; border-right: 1px solid #343c32; padding: 0 10px; background: #191e19; }
  .ruler-row .track-heading { color: #899386; font-size: 10px; }
  .ruler { position: relative; height: 34px; cursor: crosshair; }
  .ruler-tick { position: absolute; top: 0; height: 34px; border-left: 1px solid #394137; padding: 8px 0 0 4px; color: #a9b2a5; font-size: 10px; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .track-lane { min-height: 58px; border-top: 1px solid #262d25; }
  .track-lane.collapsed { min-height: 38px; }
  .track-heading { gap: 4px; }
  .track-heading-audio { align-items: stretch; gap: 4px; }
  .track-heading-info { display: flex; min-width: 0; flex-direction: column; gap: 4px; }
  .track-heading-actions { display: flex; flex: 0 0 auto; flex-wrap: wrap; align-items: center; gap: 2px; margin-left: 0; }
  .collapse-toggle { display: grid; width: 22px; height: 22px; flex: 0 0 auto; place-items: center; border: 1px solid #394237; border-radius: 4px; padding: 0; background: #1b211a; color: #a9b2a5; font: inherit; font-size: 12px; cursor: pointer; }
  .collapse-toggle:hover { border-color: #b8eb70; color: #b8eb70; }
  .visibility-toggle { display: grid; width: 22px; height: 22px; flex: 0 0 auto; place-items: center; border: 1px solid #394237; border-radius: 4px; padding: 0; background: #1b211a; color: #b8eb70; font: inherit; font-size: 12px; cursor: pointer; }
  .visibility-toggle:hover:not(:disabled) { border-color: #b8eb70; }
  .visibility-toggle.hidden { color: #899386; }
  .visibility-toggle:disabled { opacity: .5; cursor: default; }
  .track-lane.collapsed .track-heading { min-height: 36px; flex-direction: row; align-items: center; }
  .track-lane.collapsed .track-heading-info { flex-direction: row; align-items: center; gap: 8px; }
  .track-lane.collapsed .track-heading-info > * { min-width: 0; }
  .track-content[hidden] { display: none; }
  .track-type { overflow: hidden; color: #d5ddce; font-size: 11px; font-weight: 700; text-overflow: ellipsis; white-space: nowrap; }
  .track-id { overflow: hidden; color: #899386; font-size: 9px; text-overflow: ellipsis; white-space: nowrap; }
  .track-heading-video .track-type { color: #b8eb70; }
  .track-heading-audio .track-type { color: #8fd1d8; }
  .solo-toggle { flex: 0 0 auto; border: 1px solid #3b514d; border-radius: 4px; padding: 4px 6px; background: #15201f; color: #a9c8c5; font: inherit; font-size: 9px; cursor: pointer; }
  .solo-toggle:hover { border-color: #83c7c3; }
  .solo-toggle.active { border-color: #90d7d2; background: #24403d; color: #d8fffb; }
  .track-gain-control { display: flex; flex: 0 0 auto; align-items: center; gap: 3px; color: #a9b2a5; font-size: 9px; }
  .track-gain-control input { width: 52px; border: 1px solid #394237; border-radius: 4px; padding: 4px; background: #111510; color: #edf0e9; font: inherit; font-size: 10px; }
  .track-gain-control input:disabled { opacity: .5; }
  .mute-toggle { flex: 0 0 auto; border: 1px solid #534846; border-radius: 4px; padding: 4px 6px; background: #211b1a; color: #d5b7ac; font: inherit; font-size: 9px; cursor: pointer; }
  .mute-toggle:hover:not(:disabled), .mute-toggle.active { border-color: #e5a78b; background: #402b23; color: #ffe0d1; }
  .mute-toggle:disabled { opacity: .5; cursor: default; }
  .lock-toggle { flex: 0 0 auto; border: 1px solid #534846; border-radius: 4px; padding: 4px 6px; background: #211b1a; color: #d5b7ac; font: inherit; font-size: 9px; cursor: pointer; }
  .lock-toggle:hover:not(:disabled) { border-color: #e5a78b; }
  .lock-toggle.active { border-color: #e5a78b; background: #402b23; color: #ffe0d1; }
  .lock-toggle:disabled { opacity: .5; cursor: default; }
  .track-heading-caption .track-type { color: #f3ce79; }
  .track-heading-transition .track-type { color: #d7a8ef; }
  .track-heading-effect .track-type { color: #efa58b; }
  .track-content { position: relative; z-index: 0; min-height: var(--lane-height, 57px); overflow: hidden; background: #121612; cursor: crosshair; }
  .tick-line { position: absolute; z-index: 0; top: 0; bottom: 0; border-left: 1px solid rgb(93 104 89 / 20%); pointer-events: none; }
  .playhead { position: absolute; z-index: 2; top: 0; bottom: 0; border-left: 2px solid #ff766d; pointer-events: none; }
  .timeline-item { position: absolute; z-index: 1; top: 9px; height: 38px; overflow: hidden; border: 1px solid #67804c; border-radius: 4px; padding: 0; color: #ecf2e6; text-align: left; white-space: nowrap; cursor: grab; touch-action: none; }
  .timeline-item:active { cursor: grabbing; }
  .timeline-thumbnail { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; opacity: .7; pointer-events: none; }
  .item-label { position: relative; z-index: 1; display: block; overflow: hidden; padding: 0 8px; text-overflow: ellipsis; text-shadow: 0 1px 3px #000; }
  .timeline-item:hover { border-color: #b8eb70; filter: brightness(1.12); }
  .timeline-item.hidden { opacity: .38; }
  .timeline-item.hidden:hover { opacity: .85; }
  .timeline-item.selected { outline: 2px solid #d3f5a4; outline-offset: 1px; }
  .clip-edge { position: absolute; z-index: 4; width: 8px; height: 38px; border: 0; border-radius: 2px; padding: 0; background: #d3f5a4; cursor: ew-resize; opacity: .65; touch-action: none; }
  .clip-edge:hover:not(:disabled), .clip-edge:focus-visible { opacity: 1; }
  .clip-edge:disabled { display: none; }
  .clip-edge-start { border-radius: 4px 0 0 4px; }
  .clip-edge-end { border-radius: 0 4px 4px 0; }
  .add-transition { position: absolute; z-index: 5; width: 18px; height: 18px; border: 1px solid #725283; border-radius: 50%; padding: 0; background: #34293d; color: #ead7ff; font: inherit; font-size: 13px; line-height: 15px; cursor: pointer; }
  .add-transition:focus-visible { outline: 2px solid #d3f5a4; outline-offset: 2px; }
  .add-transition:disabled { display: none; }
  .timeline-item-video, .timeline-item-image { background: #34442a; }
  .timeline-item-audio { border-color: #43747a; background: #243c40; }
  .timeline-item-caption { border-color: #83703d; background: #3c3524; }
  .timeline-item-transition { border-color: #725283; background: #34293d; }
  .timeline-item-transition.timeline-item-invalid { border-color: #b9654d; background: #462b2b; }
  .timeline-item-effect { border-color: #875743; background: #3f2d25; }
  .item-label { display: block; overflow: hidden; font-size: 10px; line-height: 35px; text-overflow: ellipsis; padding: 0 7px; }
  .track-empty { position: absolute; top: 20px; left: 10px; color: #70796d; font-size: 10px; }
  .seek-control { display: grid; grid-template-columns: auto minmax(120px, 1fr) auto; align-items: center; gap: 12px; border-bottom: 1px solid #2a3029; padding: 10px 16px; color: #a9b2a5; font-size: 11px; }
  .seek-control input { width: 100%; accent-color: #b8eb70; }
  .seek-control input:disabled { opacity: 0.5; }
  .empty-state { margin: 0; border-top: 1px solid #2a3029; padding: 20px 16px; color: #a9b2a5; font-size: 12px; }
  .timeline-hint { margin: 0; padding: 9px 16px 11px; color: #899386; font-size: 10px; }
  @media (max-width: 620px) { .timeline-panel { width: calc(100% - 24px); } }
</style>
