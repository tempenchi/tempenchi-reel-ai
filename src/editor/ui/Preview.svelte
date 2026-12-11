<script lang="ts">
  import { onMount, untrack } from "svelte";
  import type { CaptionPlacementV2, EditPlanV2 } from "../shared/edit-plan-v2";
  import { createClipPreviewPlan } from "../shared/render-plan";
  import type { Aspect, EditorPlanApi } from "./editor-plan-api";

  interface PreviewMessage {
    type: string;
    frame?: number;
    trackIds?: string[];
    itemId?: string;
    requestId?: number;
    aspect?: Aspect;
    itemIds?: string[];
    placement?: Extract<CaptionPlacementV2, { mode: "center" }>;
    text?: string;
    boxHeight?: number;
    asset?: string;
    state?: "pending" | "processing" | "ready" | "failed" | "cancelled";
    message?: string;
  }

  export interface CaptionPlacementRequest {
    requestId: number;
    itemId: string;
    aspect: Aspect;
    placement: Extract<CaptionPlacementV2, { mode: "center" }>;
    text: string;
    planSnapshot: string;
    generation: number;
  }

  export interface CaptionPlanMeasurementRequest {
    requestId: number;
    plan: EditPlanV2;
    itemIds: string[];
    generation: number;
  }

  interface Props {
    api: EditorPlanApi;
    plan: EditPlanV2;
    planGeneration?: number;
    previewRestoreVersion?: number;
    durationFrames: number;
    playheadFrame: number;
    active?: boolean;
    mode?: "composition" | "clip";
    onEditorKeydown?: (event: KeyboardEvent) => void;
    sharedAspect?: Aspect;
    selectedItemId?: string;
    soloTrackIds?: readonly string[];
    onSeek: (frame: number) => void;
    onCaptionPlacement?: (itemId: string, aspect: Aspect, placement: Extract<CaptionPlacementV2, { mode: "center" }>, boxHeight: number, planSnapshot: string, generation: number) => void;
    onCaptionMetrics?: (itemId: string, aspect: Aspect, boxHeight: number, placement: Extract<CaptionPlacementV2, { mode: "center" }>, planSnapshot: string, generation: number) => void;
    onCaptionPlacementMeasured?: (requestId: number, itemId: string, aspect: Aspect, placement: Extract<CaptionPlacementV2, { mode: "center" }>, boxHeight: number) => void;
    onCaptionPlacementRejected?: (requestId: number | undefined, itemId: string, message: string) => void;
    onAspectChange?: (aspect: Aspect) => void;
    captionPlacementRequest?: CaptionPlacementRequest;
    captionPlanMeasurementRequest?: CaptionPlanMeasurementRequest;
    onCaptionPlanMeasured?: (requestId: number, measurements: Record<Aspect, Record<string, { placement: Extract<CaptionPlacementV2, { mode: "center" }>; boxHeight: number }>>) => void;
    onCaptionPlanMeasurementRejected?: (requestId: number, message: string) => void;
    sendPreviewMessage?: (
      target: Window,
      message: PreviewMessage,
      targetOrigin: string,
    ) => void;
  }

  type PreviewStatus = "loading" | "ready" | "error";

  let {
    api,
    plan,
    planGeneration = 0,
    previewRestoreVersion = 0,
    durationFrames,
    playheadFrame,
    active = true,
    mode = "composition",
    onEditorKeydown,
    sharedAspect,
    selectedItemId,
    soloTrackIds = [],
    onSeek,
    onCaptionPlacement,
    onCaptionMetrics,
    onCaptionPlacementMeasured,
    onCaptionPlacementRejected,
    onAspectChange,
    captionPlacementRequest,
    captionPlanMeasurementRequest,
    onCaptionPlanMeasured,
    onCaptionPlanMeasurementRejected,
    sendPreviewMessage,
  }: Props = $props();
  let localAspect = $state<Aspect>("landscape");
  const aspect = $derived(sharedAspect ?? localAspect);
  let status = $state<PreviewStatus>("loading");
  let errorMessage = $state("");
  let audioError = $state("");
  let captionError = $state("");
  let previewHtml = $state("");
  let frameLoaded = $state(false);
  let isPlaying = $state(false);
  let imageError = $state("");
  let cachedFrameUrl = $state("");
  let cachedFrameGeneration = 0;
  let proxyStatuses = $state<Record<string, { state: NonNullable<PreviewMessage["state"]>; message: string }>>({});
  const visibleProxyStatus = $derived.by(() => {
    const statuses = Object.entries(proxyStatuses);
    return statuses.find(([, value]) => value.state === "failed" || value.state === "cancelled") ??
      statuses.find(([, value]) => value.state === "pending" || value.state === "processing");
  });
  const proxyAsset = $derived(visibleProxyStatus?.[0] ?? "");
  const proxyState = $derived(visibleProxyStatus?.[1].state);
  const proxyError = $derived(visibleProxyStatus?.[1].message ?? "");
  let iframe = $state<HTMLIFrameElement | undefined>(undefined);
  let previewKeyboardWindow: Window | undefined;
  let previewVersion = 0;
  let captionMeasurementCancels = new Set<() => void>();
  let destroyed = false;
  let lastPlanMeasurementRequestId = 0;
  let loadedPlanSnapshot = "";
  let loadedPlanGeneration = 0;
  let lastPreviewApi: EditorPlanApi | undefined;
  let lastPreviewSignature: string | undefined;
  let hiddenPreviewVersion: number | undefined;
  let lastSyncedFrame: number | null = null;
  let lastSyncedSoloTracks: string | null = null;
  let sentCaptionPlacementRequest: CaptionPlacementRequest | undefined;
  const previewTitleId = $derived(mode === "clip" ? "clip-preview-title" : "composition-preview-title");
  const selectedItem = $derived(plan.items.find((item) => item.id === selectedItemId));
  const selectedCaptionEditable = $derived(
    selectedItem?.type === "caption" &&
      !plan.tracks.find((track) => track.id === selectedItem.trackId)?.locked,
  );
  $effect(() => {
    if (!active) {
      postToPreview({ type: "video-studio-proxy-suspend" });
      return;
    }
    postToPreview({ type: "video-studio-editor-activity" });
    const notifyActivity = () => postToPreview({ type: "video-studio-editor-activity" });
    const events = ["pointerdown", "pointermove", "keydown", "input", "change", "wheel", "touchstart"] as const;
    for (const event of events) document.addEventListener(event, notifyActivity, true);
    return () => {
      for (const event of events) document.removeEventListener(event, notifyActivity, true);
    };
  });
  const hasExpensiveEffects = $derived(
    plan.items.some((item) => item.type === "effect" || item.type === "transition") ||
      plan.items.filter((item) => item.type === "video" || item.type === "image").length > 1,
  );
  const clipMode = $derived(mode === "clip" && selectedItem !== undefined);
  const clipPreview = $derived(
    clipMode && selectedItemId ? createClipPreviewPlan(plan, selectedItemId) : undefined,
  );
  const previewPlan = $derived.by(() => {
    return clipPreview?.plan ?? plan;
  });
  const previewDurationFrames = $derived(
    clipPreview?.durationFrames ?? durationFrames,
  );
  const playheadOffset = $derived(
    clipPreview?.offset ?? 0,
  );
  const previewPlayheadFrame = $derived(clampPreviewFrame(playheadFrame - playheadOffset));

  $effect(() => {
    const isActive = active;
    const currentPlan = previewPlan;
    const currentAspect = aspect;
    const currentApi = api;
    const currentPlanSnapshot = JSON.stringify(plan);
    const currentPlanGeneration = planGeneration;
    const currentRestoreVersion = previewRestoreVersion;
    const { tracks, ...planWithoutTracks } = currentPlan;
    // Lock metadata controls editor interactions only; it cannot change rendered media.
    const signature = JSON.stringify({
      ...planWithoutTracks,
      tracks: tracks.map((track) => ({ ...track, locked: false })),
      aspect: currentAspect,
      previewRestoreVersion: currentRestoreVersion,
    });
    const signatureMatches = currentApi === lastPreviewApi && signature === lastPreviewSignature;
    if (!isActive) {
      if (status === "loading") hiddenPreviewVersion = previewVersion;
      if (status === "error") {
        lastPreviewApi = undefined;
        lastPreviewSignature = undefined;
      } else if (signatureMatches) {
        loadedPlanSnapshot = currentPlanSnapshot;
        loadedPlanGeneration = currentPlanGeneration;
      }
      return;
    }
    if (signatureMatches) {
      loadedPlanSnapshot = currentPlanSnapshot;
      loadedPlanGeneration = currentPlanGeneration;
      return;
    }
    lastPreviewApi = currentApi;
    lastPreviewSignature = signature;
    void requestPreview(currentPlan, currentAspect, currentApi, currentPlanSnapshot, currentPlanGeneration);
  });

  $effect(() => {
    const isActive = active;
    const isPreviewPlaying = isPlaying;
    const targetFrame = previewPlayheadFrame;
    const currentPlan = previewPlan;
    const currentAspect = aspect;
    const currentApi = api;
    const generation = ++cachedFrameGeneration;
    const previousUrl = untrack(() => cachedFrameUrl);
    if (!isActive || isPreviewPlaying || !previewHtml || !frameLoaded || !hasExpensiveEffects || selectedCaptionEditable || !currentApi.previewFrame) {
      if (previousUrl) URL.revokeObjectURL(previousUrl);
      cachedFrameUrl = "";
      return;
    }
    if (previousUrl) URL.revokeObjectURL(previousUrl);
    cachedFrameUrl = "";
    void currentApi.previewFrame(currentPlan, currentAspect, targetFrame).then((result) => {
      if (generation !== cachedFrameGeneration || !result) return;
      cachedFrameUrl = URL.createObjectURL(result.image);
    }).catch(() => {
      // The live preview remains visible when frame caching is unavailable.
    });
  });

  $effect(() => {
    const request = captionPlanMeasurementRequest;
    const currentApi = api;
    if (!request || request.requestId === lastPlanMeasurementRequestId) return;
    lastPlanMeasurementRequestId = request.requestId;
    void measureCaptionPlan(request, currentApi);
  });

  $effect(() => {
    const request = captionPlacementRequest;
    const isActive = active;
    let rejectedRequestId: number | undefined;
    if (
      sentCaptionPlacementRequest &&
      (!isActive || !request || request.requestId !== sentCaptionPlacementRequest.requestId)
    ) {
      const previous = sentCaptionPlacementRequest;
      sentCaptionPlacementRequest = undefined;
      rejectedRequestId = previous.requestId;
      onCaptionPlacementRejected?.(previous.requestId, previous.itemId, "字幕配置の計測がキャンセルされました");
    }
    if (!request) return;
    if (!isActive) {
      if (request.requestId !== rejectedRequestId)
        onCaptionPlacementRejected?.(request.requestId, request.itemId, "字幕配置の計測はプレビュー切り替えによりキャンセルされました");
      return;
    }
    if (!previewHtml || !frameLoaded || !iframe?.contentWindow) return;
    if (sentCaptionPlacementRequest?.requestId === request.requestId) return;
    sentCaptionPlacementRequest = request;
    postToPreview({
      type: "video-studio-measure-caption-placement",
      requestId: request.requestId,
      itemId: request.itemId,
      aspect: request.aspect,
      placement: request.placement,
      text: request.text,
    });
  });

  $effect(() => {
    const isActive = active;
    const trackIds = [...soloTrackIds];
    const signature = JSON.stringify(trackIds);
    if (!isActive || !previewHtml || !frameLoaded || !iframe?.contentWindow) return;
    if (lastSyncedSoloTracks === signature) return;
    postToPreview({ type: "video-studio-solo", trackIds });
    lastSyncedSoloTracks = signature;
  });

  $effect(() => {
    const isActive = active;
    if (!isActive) return;
    captionError = "";
    if (!previewHtml || !frameLoaded || !iframe?.contentWindow) return;
    if (!selectedCaptionEditable || selectedItem?.type !== "caption") {
      postToPreview({ type: "video-studio-clear-caption-edit" });
      return;
    }
    postToPreview({ type: "video-studio-edit-caption", itemId: selectedItem.id });
  });

  $effect(() => {
    const isActive = active;
    const targetFrame = previewPlayheadFrame;
    if (!isActive || !previewHtml || !frameLoaded || !iframe?.contentWindow) return;
    if (lastSyncedFrame === targetFrame) return;
    postToPreview({ type: "video-studio-seek", frame: targetFrame });
    lastSyncedFrame = targetFrame;
  });

  $effect(() => {
    if (active) return;
    postToPreview({ type: "video-studio-pause" });
    isPlaying = false;
    lastSyncedFrame = null;
    lastSyncedSoloTracks = null;
  });

  onMount(() => {
    if (active && sharedAspect === undefined) onAspectChange?.(aspect);
    window.addEventListener("message", handleMessage);
    window.addEventListener("keydown", handleEditorKeydown);
    return () => {
      destroyed = true;
      if (captionPlanMeasurementRequest) {
        onCaptionPlanMeasurementRejected?.(captionPlanMeasurementRequest.requestId, "字幕計測がキャンセルされました");
      }
      postToPreview({ type: "video-studio-pause" });
      if (sentCaptionPlacementRequest) {
        onCaptionPlacementRejected?.(
          sentCaptionPlacementRequest.requestId,
          sentCaptionPlacementRequest.itemId,
          "字幕配置の計測がキャンセルされました",
        );
        sentCaptionPlacementRequest = undefined;
      }
      window.removeEventListener("message", handleMessage);
      window.removeEventListener("keydown", handleEditorKeydown);
      previewKeyboardWindow?.removeEventListener("keydown", handleFrameKeydown);
      previewKeyboardWindow = undefined;
      previewVersion += 1;
      for (const cancel of captionMeasurementCancels) cancel();
    };
  });

  async function measureCaptionPlan(request: CaptionPlanMeasurementRequest, currentApi: EditorPlanApi): Promise<void> {
    const frames: HTMLIFrameElement[] = [];
    let cancelled = false;
    const measurements: Record<Aspect, Record<string, { placement: Extract<CaptionPlacementV2, { mode: "center" }>; boxHeight: number }>> = {
      landscape: {},
      portrait: {},
    };
    try {
      await Promise.all(((["landscape", "portrait"] as const)).map(async (currentAspect) => {
        const html = await currentApi.preview(request.plan, currentAspect);
        if (destroyed || cancelled) return;
        const frame = document.createElement("iframe");
        frames.push(frame);
        frame.title = `字幕計測 ${currentAspect}`;
        frame.setAttribute("aria-hidden", "true");
        frame.tabIndex = -1;
        frame.style.cssText = `position:fixed;left:-10000px;top:0;width:${currentAspect === "landscape" ? 1920 : 1080}px;height:${currentAspect === "landscape" ? 1080 : 1920}px;visibility:hidden;pointer-events:none;border:0`;
        const result = await new Promise<Record<string, { placement: Extract<CaptionPlacementV2, { mode: "center" }>; boxHeight: number }>>((resolve, reject) => {
          let finished = false;
          const timeout = window.setTimeout(() => finish(new Error("字幕計測がタイムアウトしました")), 15000);
          const finish = (error?: Error, value?: Record<string, { placement: Extract<CaptionPlacementV2, { mode: "center" }>; boxHeight: number }>) => {
            if (finished) return;
            finished = true;
            clearTimeout(timeout);
            window.removeEventListener("message", listener);
            captionMeasurementCancels.delete(cancel);
            if (error) reject(error);
            else resolve(value ?? {});
          };
          const listener = (event: MessageEvent) => {
            // srcdoc replies have an opaque origin; this WindowProxy is the exact frame created for this request.
            if (event.source !== frame.contentWindow || (event.origin !== window.location.origin && event.origin !== "null") || event.data?.type !== "video-studio-caption-plan-measured" || event.data.requestId !== request.requestId || event.data.aspect !== currentAspect) return;
            finish(undefined, event.data.measurements);
          };
          const cancel = () => finish(new Error("字幕計測がキャンセルされました"));
          captionMeasurementCancels.add(cancel);
          window.addEventListener("message", listener);
          frame.onload = () => {
            const target = frame.contentWindow;
            if (!target) return;
            const message = { type: "video-studio-measure-caption-plan", requestId: request.requestId, aspect: currentAspect, itemIds: request.itemIds };
            if (sendPreviewMessage) sendPreviewMessage(target, message, window.location.origin);
            else target.postMessage(message, window.location.origin);
          };
          frame.srcdoc = html;
          document.body.append(frame);
        });
        measurements[currentAspect] = result;
      }));
      if (!destroyed) onCaptionPlanMeasured?.(request.requestId, measurements);
    } catch (error) {
      cancelled = true;
      if (!destroyed) onCaptionPlanMeasurementRejected?.(request.requestId, error instanceof Error ? error.message : "字幕を測定できませんでした");
    } finally {
      frames.forEach((frame) => frame.remove());
    }
  }

  async function requestPreview(
    currentPlan: EditPlanV2,
    currentAspect: Aspect,
    currentApi: EditorPlanApi,
    currentPlanSnapshot: string,
    currentPlanGeneration: number,
  ): Promise<void> {
    const version = ++previewVersion;
    hiddenPreviewVersion = undefined;
    status = "loading";
    errorMessage = "";
    audioError = "";
    imageError = "";
    proxyStatuses = {};
    captionError = "";
    previewHtml = "";
    frameLoaded = false;
    isPlaying = false;
    lastSyncedFrame = null;
    lastSyncedSoloTracks = null;
    try {
      const html = await currentApi.preview(currentPlan, currentAspect);
      if (version !== previewVersion) return;
      previewHtml = html;
      if (hiddenPreviewVersion === version) hiddenPreviewVersion = undefined;
      loadedPlanSnapshot = currentPlanSnapshot;
      loadedPlanGeneration = currentPlanGeneration;
      status = "ready";
    } catch (error) {
      if (version !== previewVersion) return;
      const wasHidden = hiddenPreviewVersion === version;
      if (wasHidden) hiddenPreviewVersion = undefined;
      status = "error";
      errorMessage = error instanceof Error ? error.message : "プレビューを生成できませんでした";
      if (!active) {
        lastPreviewApi = undefined;
        lastPreviewSignature = undefined;
      }
      if (active && wasHidden) {
        void requestPreview(currentPlan, currentAspect, currentApi, currentPlanSnapshot, currentPlanGeneration);
      }
    }
  }

  function postToPreview(message: PreviewMessage): void {
    const target = iframe?.contentWindow;
    if (!target) return;
    if (sendPreviewMessage) {
      sendPreviewMessage(target, message, window.location.origin);
      return;
    }
    target.postMessage(message, window.location.origin);
  }

  function updateAspect(event: Event): void {
    const value = (event.currentTarget as HTMLSelectElement).value;
    if (value === "landscape" || value === "portrait") {
      localAspect = value;
      onAspectChange?.(value);
    }
  }

  function onPreviewLoad(): void {
    frameLoaded = true;
    isPlaying = false;
    lastSyncedFrame = null;
    lastSyncedSoloTracks = null;
    previewKeyboardWindow?.removeEventListener("keydown", handleFrameKeydown);
    previewKeyboardWindow = iframe?.contentWindow ?? undefined;
    previewKeyboardWindow?.addEventListener("keydown", handleFrameKeydown);
    if (!active) {
      postToPreview({ type: "video-studio-proxy-suspend" });
      return;
    }
    postToPreview({ type: "video-studio-seek", frame: previewPlayheadFrame });
    lastSyncedFrame = previewPlayheadFrame;
    const trackIds = [...soloTrackIds];
    postToPreview({ type: "video-studio-solo", trackIds });
    lastSyncedSoloTracks = JSON.stringify(trackIds);
    if (selectedCaptionEditable && selectedItem?.type === "caption") {
      postToPreview({ type: "video-studio-edit-caption", itemId: selectedItem.id });
    } else {
      postToPreview({ type: "video-studio-clear-caption-edit" });
    }
  }

  function clampPreviewFrame(frame: number): number {
    if (!Number.isFinite(frame)) return 0;
    return Math.min(previewDurationFrames, Math.max(0, Math.trunc(frame)));
  }

  function clampTimelineFrame(frame: number): number {
    if (!Number.isFinite(frame)) return 0;
    return Math.min(durationFrames, Math.max(0, Math.trunc(frame)));
  }

  function formatTimecode(frame: number): string {
    const safeFrame = clampTimelineFrame(frame);
    const totalSeconds = Math.floor(safeFrame / plan.fps);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return [hours, minutes, seconds, safeFrame % plan.fps]
      .map((value) => String(value).padStart(2, "0"))
      .join(":");
  }

  function handleMessage(event: MessageEvent): void {
    if (event.source !== iframe?.contentWindow || event.origin !== window.location.origin) return;
    if (!event.data || typeof event.data !== "object") return;

    if (event.data.type === "video-studio-time") {
      if (!active) return;
      const reportedFrame = event.data.frame;
      if (!Number.isFinite(reportedFrame)) return;
      const frame = clampPreviewFrame(reportedFrame);
      // The preview drives playback. Record its frame before notifying the parent so the
      // reflected playhead prop does not send a redundant seek back into the iframe.
      lastSyncedFrame = frame;
      const timelineFrame = Math.min(durationFrames, frame + playheadOffset);
      if (timelineFrame !== playheadFrame) onSeek(timelineFrame);
      if (frame >= previewDurationFrames) isPlaying = false;
      return;
    }

    if (event.data.type === "video-studio-paused") isPlaying = false;
    if (
      event.data.type === "video-studio-caption-placement-error" &&
      typeof event.data.message === "string"
    ) {
      if (!active) return;
      if (
        sentCaptionPlacementRequest &&
        (!Number.isSafeInteger(event.data.requestId) || event.data.requestId === sentCaptionPlacementRequest.requestId)
      ) sentCaptionPlacementRequest = undefined;
      captionError = event.data.message;
      if (typeof event.data.itemId === "string") {
        onCaptionPlacementRejected?.(
          Number.isSafeInteger(event.data.requestId) ? event.data.requestId : undefined,
          event.data.itemId,
          event.data.message,
        );
      }
    }
    if (
      event.data.type === "video-studio-caption-placement" &&
      typeof event.data.itemId === "string" &&
      event.data.placement?.mode === "center" &&
      Number.isFinite(event.data.placement.x) && Number.isFinite(event.data.placement.y) &&
      Number.isFinite(event.data.placement.width) && Number.isFinite(event.data.placement.boxHeight) && Array.isArray(event.data.placement.lineBreaks)
    ) {
      if (!active) return;
      const { boxHeight, ...placement } = event.data.placement;
      onCaptionPlacement?.(event.data.itemId, aspect, placement, boxHeight, loadedPlanSnapshot, loadedPlanGeneration);
    }
    if (
      event.data.type === "video-studio-caption-metrics" &&
      typeof event.data.itemId === "string" &&
      Number.isFinite(event.data.boxHeight) && Number.isFinite(event.data.x) &&
      Number.isFinite(event.data.y) && Number.isFinite(event.data.width)
    ) {
      if (!active) return;
      onCaptionMetrics?.(event.data.itemId, aspect, event.data.boxHeight, {
      mode: "center",
      x: event.data.x,
      y: event.data.y,
      width: event.data.width,
      lineBreaks: Array.isArray(event.data.lineBreaks) ? event.data.lineBreaks : [],
      }, loadedPlanSnapshot, loadedPlanGeneration);
    }
    if (
      event.data.type === "video-studio-caption-placement-measured" &&
      Number.isSafeInteger(event.data.requestId) && typeof event.data.itemId === "string" &&
      (event.data.aspect === "landscape" || event.data.aspect === "portrait") &&
      event.data.placement?.mode === "center" && Number.isFinite(event.data.boxHeight)
    ) {
      if (!active || sentCaptionPlacementRequest?.requestId !== event.data.requestId) return;
      sentCaptionPlacementRequest = undefined;
      onCaptionPlacementMeasured?.(
        event.data.requestId,
        event.data.itemId,
        event.data.aspect,
        event.data.placement,
        event.data.boxHeight,
      );
    }
    if (event.data.type === "video-studio-audio-error" && typeof event.data.message === "string") {
      if (!active) return;
      audioError = event.data.message;
      isPlaying = false;
    }
    if (event.data.type === "video-studio-image-error" && typeof event.data.message === "string") {
      if (!active) return;
      imageError = event.data.message;
    }
    if (
      event.data.type === "video-studio-proxy-state" &&
      typeof event.data.asset === "string" &&
      ["pending", "processing", "ready", "failed", "cancelled"].includes(event.data.state)
    ) {
      proxyStatuses = {
        ...proxyStatuses,
        [event.data.asset]: {
          state: event.data.state,
          message: typeof event.data.message === "string" ? event.data.message : "",
        },
      };
    }
  }

  function togglePlayback(): void {
    if (!active || status !== "ready" || !frameLoaded) return;
    audioError = "";
    isPlaying = !isPlaying;
    postToPreview({ type: isPlaying ? "video-studio-play" : "video-studio-pause" });
  }

  function handleEditorKeydown(event: KeyboardEvent): void {
    if (
      !active || event.defaultPrevented || event.repeat || event.isComposing ||
      (event.key !== " " && event.key !== "Spacebar") ||
      event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || status !== "ready" || !frameLoaded
    ) return;
    const target = event.target as HTMLElement | null;
    if (
      target?.nodeType === 1 &&
      (target.isContentEditable || target.closest("input, textarea, select, button, a[href], [contenteditable]:not([contenteditable='false']), [role='button'], [role='textbox']"))
    ) return;
    event.preventDefault();
    togglePlayback();
  }

  function handleFrameKeydown(event: KeyboardEvent): void {
    if (!active) return;
    onEditorKeydown?.(event);
    handleEditorKeydown(event);
  }

  function seekPreview(event: Event): void {
    if (!active) return;
    const frame = clampPreviewFrame(Number((event.currentTarget as HTMLInputElement).value));
    onSeek(frame + playheadOffset);
  }

  function retryProxy(): void {
    if (!proxyAsset) return;
    proxyStatuses = { ...proxyStatuses, [proxyAsset]: { state: "pending", message: "" } };
    postToPreview({ type: "video-studio-proxy-retry", asset: proxyAsset });
  }

  function cancelProxy(): void {
    if (!proxyAsset) return;
    postToPreview({ type: "video-studio-proxy-cancel", asset: proxyAsset });
  }
</script>

<section class="preview-panel" aria-labelledby={previewTitleId}>
  <div class="preview-heading">
    <div>
      <p class="eyebrow">LIVE PREVIEW</p>
      <h2 id={previewTitleId}>プレビュー</h2>
      <p class="preview-mode" data-testid="preview-mode">{clipMode ? "選択クリップ単体プレビュー" : "タイムライン合成プレビュー"}</p>
    </div>
    <label class="aspect-control">
      <span>画角</span>
      <select value={aspect} onchange={updateAspect} aria-label="プレビュー画角">
        <option value="landscape">横 16:9</option>
        <option value="portrait">縦 9:16</option>
      </select>
    </label>
  </div>

  <div class={`preview-stage ${aspect}`} aria-busy={status === "loading"}>
    {#if status === "loading"}
      <p class="preview-message" role="status">プレビューを生成しています…</p>
    {:else if status === "error"}
      <p class="preview-error" role="alert">{errorMessage}</p>
    {:else if previewHtml}
      <iframe
        bind:this={iframe}
        title={`${aspect === "landscape" ? "横 16:9" : "縦 9:16"}の${clipMode ? "選択クリップ単体" : "タイムライン合成"}プレビュー`}
        srcdoc={previewHtml}
        onload={onPreviewLoad}
      ></iframe>
      {#if cachedFrameUrl}<img class="preview-cached-frame" src={cachedFrameUrl} alt="" aria-hidden="true" />{/if}
      {#if audioError}<p class="preview-audio-error" role="alert">{audioError}</p>{/if}
      {#if imageError}<p class="preview-media-error" role="alert">{imageError}</p>{/if}
      {#if captionError}<p class="preview-audio-error" role="alert">{captionError}</p>{/if}
      {#if proxyState === "pending" || proxyState === "processing"}
        <div class="preview-proxy-status" role="status">
          <span>{proxyState === "processing" ? "動画proxyを生成しています…" : "動画proxyを待っています…"}</span>
          <button type="button" onclick={cancelProxy}>キャンセル</button>
        </div>
      {:else if proxyState === "failed" || proxyState === "cancelled"}
        <div class="preview-proxy-status" role="alert">
          <span>{proxyError || (proxyState === "cancelled" ? "動画proxy生成をキャンセルしました。元素材でプレビューしています。" : "動画proxyに失敗しました。元素材でプレビューしています。")}</span>
          <button type="button" onclick={retryProxy}>再試行</button>
        </div>
      {/if}
    {/if}
  </div>

  <div class="preview-controls">
    <button type="button" onclick={togglePlayback} disabled={status !== "ready" || !frameLoaded} aria-label={isPlaying ? "一時停止" : "再生"}>
      {isPlaying ? "Ⅱ" : "▶"}
    </button>
    <span class="playhead-time">{formatTimecode(clipMode ? previewPlayheadFrame : playheadFrame)}</span>
    <p>{clipMode ? "選択したクリップだけを表示します。" : "タイムラインの再生ヘッドと同期します。"}</p>
  </div>
  {#if clipMode}
    <div class="clip-seek-control">
      <span>{formatTimecode(previewPlayheadFrame)}</span>
      <input
        type="range"
        min="0"
        max={previewDurationFrames}
        step="1"
        value={previewPlayheadFrame}
        aria-label="クリッププレビュー位置"
        data-testid="clip-preview-seek"
        disabled={status !== "ready" || !frameLoaded || previewDurationFrames <= 0}
        oninput={seekPreview}
      />
      <span>{formatTimecode(previewDurationFrames)}</span>
    </div>
  {/if}
</section>

<style>
  .preview-panel { width: 100%; min-width: 0; margin: 0; border: 1px solid #2d352c; border-radius: 7px; background: #171b17; }
  .preview-heading { display: flex; align-items: center; justify-content: space-between; padding: 14px 16px; }
  .eyebrow { margin: 0 0 5px; color: #9ca69a; font-size: 10px; font-weight: 700; letter-spacing: 0.13em; }
  .preview-mode { margin: 5px 0 0; color: #b8eb70; font-size: 11px; }
  h2 { margin: 0; font-size: 16px; font-weight: 650; }
  .aspect-control { display: flex; align-items: center; gap: 8px; color: #a9b2a5; font-size: 11px; }
  select { border: 1px solid #3b4438; border-radius: 4px; padding: 6px 8px; background: #111510; color: #e7ece3; font: inherit; }
  .preview-stage { position: relative; display: grid; width: 100%; min-height: 180px; place-items: center; overflow: hidden; border-block: 1px solid #2a3029; background: #0f141b; }
  .preview-stage.landscape { aspect-ratio: 16 / 9; max-height: min(62vh, calc(100vh - 330px)); }
  .preview-stage.portrait { width: min(100%, 42vh); aspect-ratio: 9 / 16; margin: 0 auto; max-height: 62vh; }
  iframe { width: 100%; height: 100%; border: 0; }
  .preview-cached-frame { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; pointer-events: none; }
  .preview-message, .preview-error { margin: 0; padding: 24px; color: #a9b2a5; font-size: 12px; text-align: center; }
  .preview-error { color: #ffd5c8; }
  .preview-audio-error, .preview-media-error { position: absolute; z-index: 1; right: 12px; bottom: 12px; left: 12px; margin: 0; padding: 9px 12px; border: 1px solid #6d4338; border-radius: 4px; background: rgba(28, 17, 15, .94); color: #ffd5c8; font-size: 11px; }
  .preview-proxy-status { position: absolute; z-index: 2; right: 12px; bottom: 12px; left: 12px; display: flex; align-items: center; justify-content: space-between; gap: 12px; margin: 0; padding: 9px 12px; border: 1px solid #735d36; border-radius: 4px; background: rgba(28, 24, 15, .96); color: #ffe5a8; font-size: 11px; }
  .preview-proxy-status button { flex: none; }
  .preview-controls { display: flex; min-height: 48px; align-items: center; gap: 12px; padding: 8px 16px; }
  .preview-controls button { width: 30px; height: 30px; border: 0; border-radius: 4px; background: #b8eb70; color: #10130f; font-size: 13px; cursor: pointer; }
  .preview-controls button:disabled { opacity: .45; cursor: default; }
  .preview-controls span { color: #e0e6dc; font-size: 11px; font-variant-numeric: tabular-nums; }
  .preview-controls p { margin: 0; color: #899386; font-size: 10px; }
  .clip-seek-control { display: grid; grid-template-columns: 76px minmax(0, 1fr) 76px; align-items: center; gap: 10px; padding: 0 16px 10px; color: #e0e6dc; font-size: 10px; font-variant-numeric: tabular-nums; }
  .clip-seek-control input { width: 100%; accent-color: #b8eb70; }
  .clip-seek-control input:disabled { opacity: .5; }
  @media (max-width: 960px) { .preview-stage.landscape { max-height: 62vh; } }
  @media (max-width: 620px) { .preview-stage.portrait { width: min(100%, 38vh); } }
</style>
