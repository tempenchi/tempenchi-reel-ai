<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import type {
    AudioGainPointV2,
    AudioItemV2,
    Aspect,
    CaptionPlacementV2,
    EditPlanV2,
    Item,
    JsonValue,
    TransitionSelectionV2,
    VoiceGenerationMetadataV2,
    VisualItemV2,
    ZoomAnimationV2,
  } from "../shared/edit-plan-v2";
  import presetStyles from "../../styles/presets.json";
  import { parseV2 } from "../shared/edit-plan-v2";
  import { secondsToFrames } from "../shared/asset-types";
  import { clampCaptionPlacement } from "../shared/caption-layout";
  import {
    addNativeTransitionAtCut,
    addTimelineItem,
    deleteTimelineItem,
    linkTimelineItems,
    moveTimelineItem,
    resizeTimelineItem,
    snapTimelineFrame,
    splitTimelineItem,
    setEffectSettings,
    setLegacySceneTransition,
    setTransitionDuration,
    setTransitionAudioCrossfade,
    setTransitionTargetTrack,
    setTransitionType,
    timelineGapAt,
    trimTimelineGap,
    unlinkTimelineItem,
    type EditIdKind,
  } from "../shared/timeline-edit-operations";
  import { audioAutomationGain } from "../shared/audio-automation";
  import { hasPotentialAudioClipping } from "../shared/audio-clipping";
  import type { AssetCatalogEntry, AssetMetadata } from "../shared/asset-types";
  import AssetBrowser from "./AssetBrowser.svelte";
  import AssetPreview from "./AssetPreview.svelte";
  import { createEditorAssetApi, type EditorAssetApi } from "./editor-asset-api";
  import { createEditorTimelineThumbnailApi } from "./editor-timeline-thumbnail-api";
  import {
    createEditorPlanApi,
    EditorPlanApiError,
    type EditorPlanApi,
    type EditorSession,
  } from "./editor-plan-api";
  import Timeline from "./Timeline.svelte";
  import Preview from "./Preview.svelte";
  import Inspector from "./Inspector.svelte";
  import SpeakerPresets from "./SpeakerPresets.svelte";
  import { createEditorVoiceApi, EditorVoiceApiError, type EditorVoiceApi, type VoiceEngineAvailability } from "./editor-voice-api";
  import {
    applyPlanEdit,
    canRedo,
    canUndo,
    clonePlanSnapshot,
    createPlanHistory,
    isPlanDirty,
    redoPlanEdit,
    replacePlanAfterSave,
    undoPlanEdit,
    type PlanHistory,
  } from "./editor-history";
  import {
    removeAudioGainPoint as removeAudioGainPointEdit,
    setAudioFadeFrames,
    setMediaSourceEndFrame,
    setMediaPlaybackSpeed,
    setMediaSourceStartFrame,
    type AudioFadeField,
    updateAudioGainPoint as updateAudioGainPointEdit,
    upsertAudioGainPoint,
  } from "./edit-plan-operations";

  type Status = "loading" | "saved" | "dirty" | "saving" | "error" | "conflict";

  interface Props {
    session: EditorSession;
    api?: EditorPlanApi;
    assetApi?: EditorAssetApi;
    voiceApi?: EditorVoiceApi;
    notice?: string;
    sendPreviewMessage?: (
      target: Window,
      message: { type: string; frame?: number; trackIds?: string[] },
      targetOrigin: string,
    ) => void;
  }

  interface RenderJobView {
    id: string;
    status: string;
    phase: string;
    source?: string;
    error?: string;
    recoveryRequired?: boolean;
    recoveryProtected?: boolean;
    cleanup?: { status: string };
    aspects: Partial<Record<Aspect, { status: string; phase?: string; output?: string; error?: string }>>;
  }

  let { session, api: suppliedApi, assetApi: suppliedAssetApi, voiceApi: suppliedVoiceApi, notice, sendPreviewMessage }: Props = $props();
  const api = $derived.by(() => suppliedApi ?? createEditorPlanApi(session));
  const assetApi = $derived.by(() => suppliedAssetApi ?? createEditorAssetApi(session));
  const getTimelineThumbnail = $derived.by(() =>
    !suppliedAssetApi && session.origin === window.location.origin
      ? createEditorTimelineThumbnailApi(session)
      : undefined,
  );
  const voiceApi = $derived.by(() => suppliedVoiceApi ?? createEditorVoiceApi(session));

  let history = $state.raw<PlanHistory | null>(null);
  let savedPlan = $state.raw<EditPlanV2 | null>(null);
  const plan = $derived(history?.present ?? null);
  const audioClippingWarning = $derived(
    plan !== null && hasPotentialAudioClipping(plan),
  );
  let revision = $state("");
  let title = $state("");
  let exportStartSeconds = $state(0);
  let exportEndSeconds = $state(0);
  const durationFrames = $derived.by(() =>
    plan?.items.reduce((maxEnd, item) => Math.max(maxEnd, item.startFrame + item.durationFrames), 0) ?? 0,
  );
  const exportDurationSeconds = $derived(durationFrames / (plan?.fps ?? 30));
  const exportRangeValid = $derived(
    Number.isFinite(exportStartSeconds) &&
      Number.isFinite(exportEndSeconds) &&
      exportStartSeconds >= 0 &&
      exportEndSeconds > exportStartSeconds &&
      exportEndSeconds <= exportDurationSeconds,
  );
  let soloTrackIds = $state<string[]>([]);
  const activeSoloTrackIds = $derived.by(() => {
    const audioTrackIds = new Set(
      plan?.tracks.filter((track) => track.type === "audio").map((track) => track.id) ?? [],
    );
    return soloTrackIds.filter((trackId) => audioTrackIds.has(trackId));
  });
  let selectedItemId = $state<string | undefined>(undefined);
  let selectedItemIds = $state<string[]>([]);
  let inspectorOpen = $state(false);
  let assetPanelExpanded = $state(true);
  let inspectorPanelExpanded = $state(true);
  const previewMinWidth = 320;
  const sideColumnMaxWidth = 480;
  let assetColumnWidth = $state(
    Math.min(sideColumnMaxWidth, Math.max(220, window.innerWidth * 0.185)),
  );
  let inspectorColumnWidth = $state(
    Math.min(sideColumnMaxWidth, Math.max(240, window.innerWidth * 0.2)),
  );
  let columnResize: { pointerId: number; column: "asset" | "inspector"; startX: number; startWidth: number } | undefined;
  let captionAspect = $state<Aspect>("landscape");
  let planGeneration = $state(0);
  let previewRestoreVersion = $state(0);
  let captionMeasurements = $state<Record<string, { placement: Extract<CaptionPlacementV2, { mode: "center" }>; boxHeight: number; generation: number }>>({});
  let captionPlacementRequest = $state<{
    requestId: number;
    itemId: string;
    aspect: Aspect;
    placement: Extract<CaptionPlacementV2, { mode: "center" }>;
    text: string;
    planSnapshot: string;
    generation: number;
  }>();
  let captionPlacementRequestId = 0;
  const captionPlacementMeasurementWaiters = new Map<number, (succeeded: boolean) => void>();
  const settledCaptionPlacementMeasurements = new Map<number, boolean>();
  let captionPlanMeasurementRequest = $state.raw<{ requestId: number; plan: EditPlanV2; candidatePlan: EditPlanV2; itemIds: string[]; baseSnapshot: string; generation: number; speakerPresetCaptionId?: string }>();
  let speakerPresetNotice = $state<{ itemId: string; message: string }>();
  let captionPlanMeasurementRequestId = 0;
  const captionMeasurementWaitTimeoutMs = 15_000;
  const captionPlanMeasurementWaiters = new Map<number, (succeeded: boolean) => void>();
  const settledCaptionPlanMeasurements = new Map<number, boolean>();
  let pendingCaptionEdits: Array<() => void> = [];
  const pendingInspectorEdits = new Set<Promise<void>>();
  let applyingPendingCaptionEdits = false;
  let saveAfterCaptionMeasurement = false;
  let selectedAsset = $state<AssetCatalogEntry | undefined>(undefined);
  let selectedAssetMetadata = $state<AssetMetadata | undefined>(undefined);
  let selectedItemSourceDurationFrames = $state<number | undefined>(undefined);
  let sourceDurationFramesByAsset = $state<Record<string, number>>({});
  let itemMetadataRequestVersion = 0;
  let assetMetadataLoading = $state(false);
  let assetMetadataError = $state("");
  let assetMetadataRequestVersion = 0;
  let previewMode = $state<"composition" | "clip" | "asset">("composition");
  let playheadFrame = $state(0);
  let status = $state<Status>("loading");
  let errorMessage = $state("");
  let editError = $state("");
  let voiceEngines = $state<VoiceEngineAvailability[]>([]);
  let voiceGenerationBusy = $state(false);
  let voiceGenerationWaitingForMeasurement = $state(false);
  let voiceGenerationMessage = $state("");
  let pendingVoiceAdoption = $state<{
    sourceCaptionId: string;
    asset: string;
    metadata: VoiceGenerationMetadataV2;
  }>();
  let captionRollbackVersion = $state(0);
  let audioGainResetVersion = $state(0);
  let exportOpen = $state(false);
  let exportAspects = $state<Aspect[]>(["landscape", "portrait"]);
  let exportJob = $state<RenderJobView | null>(null);
  let exportBusy = $state(false);
  let exportMessage = $state("");
  let exportTimer: ReturnType<typeof setTimeout> | undefined;
  let exportPollAttempts = 0;
  let layoutMode = $state<"wide" | "compact">(
    typeof window !== "undefined" && window.innerWidth < 1280 ? "compact" : "wide",
  );
  const maxExportPollAttempts = 20;
  const isDirty = $derived(
    history !== null &&
      (isPlanDirty(history, savedPlan) || title !== (history.present.title ?? "")),
  );
  const busyHistory = $derived(
    status === "loading" || status === "saving" || status === "conflict" || voiceGenerationBusy,
  );
  const hasTitleDraft = $derived(plan !== null && title !== (plan.title ?? ""));
  const undoDisabled = $derived(busyHistory || (!canUndo(history) && !hasTitleDraft));
  const redoDisabled = $derived(busyHistory || hasTitleDraft || !canRedo(history));

  const statusLabels: Record<Status, string> = {
    loading: "読み込み中",
    saved: "保存済み",
    dirty: "未保存の変更",
    saving: "保存中",
    error: "エラー",
    conflict: "競合しています",
  };

  function updateLayoutMode(): void {
    layoutMode = window.innerWidth < 1280 ? "compact" : "wide";
    clampExpandedColumnWidths();
  }

  function clampExpandedColumnWidths(): void {
    if (layoutMode !== "wide") return;
    const availableWidth = window.innerWidth - 48 - 24 - previewMinWidth;
    const otherAssetWidth = inspectorPanelExpanded ? inspectorColumnWidth : 48;
    const otherInspectorWidth = assetPanelExpanded ? assetColumnWidth : 48;
    if (assetPanelExpanded) {
      assetColumnWidth = Math.max(220, Math.min(sideColumnMaxWidth, availableWidth - otherAssetWidth, assetColumnWidth));
    }
    if (inspectorPanelExpanded) {
      inspectorColumnWidth = Math.max(240, Math.min(sideColumnMaxWidth, availableWidth - otherInspectorWidth, inspectorColumnWidth));
    }
  }

  function startColumnResize(column: "asset" | "inspector", event: PointerEvent): void {
    if (
      layoutMode !== "wide" ||
      (column === "asset" ? !assetPanelExpanded : !inspectorPanelExpanded) ||
      event.button !== 0 ||
      !(event.currentTarget instanceof HTMLElement)
    ) return;
    event.preventDefault();
    columnResize = {
      pointerId: event.pointerId,
      column,
      startX: event.clientX,
      startWidth: column === "asset" ? assetColumnWidth : inspectorColumnWidth,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function updateColumnResize(event: PointerEvent): void {
    if (event.pointerId !== columnResize?.pointerId) return;
    const { column, startX, startWidth } = columnResize;
    const row = event.currentTarget instanceof HTMLElement
      ? event.currentTarget.closest<HTMLElement>(".editor-upper-row")
      : undefined;
    const availableWidth = (row?.clientWidth || window.innerWidth - 48) - 24 - previewMinWidth;
    const otherColumnWidth = column === "asset"
      ? (inspectorPanelExpanded ? inspectorColumnWidth : 48)
      : (assetPanelExpanded ? assetColumnWidth : 48);
    const minWidth = column === "asset" ? (assetPanelExpanded ? 220 : 48) : (inspectorPanelExpanded ? 240 : 48);
    const nextWidth = Math.round(startWidth + (column === "asset" ? event.clientX - startX : startX - event.clientX));
    const width = Math.max(minWidth, Math.min(sideColumnMaxWidth, availableWidth - otherColumnWidth, nextWidth));
    if (column === "asset") assetColumnWidth = width;
    else inspectorColumnWidth = width;
  }

  function finishColumnResize(event: PointerEvent): void {
    if (event.pointerId === columnResize?.pointerId) columnResize = undefined;
  }

  function resizeColumnFromKeyboard(column: "asset" | "inspector", event: KeyboardEvent): void {
    if (
      layoutMode !== "wide" ||
      (column === "asset" ? !assetPanelExpanded : !inspectorPanelExpanded) ||
      (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
    ) return;
    event.preventDefault();
    const delta = (event.key === "ArrowRight" ? 24 : -24) * (column === "asset" ? 1 : -1);
    const currentWidth = column === "asset" ? assetColumnWidth : inspectorColumnWidth;
    const minWidth = column === "asset" ? (assetPanelExpanded ? 220 : 48) : (inspectorPanelExpanded ? 240 : 48);
    const row = event.currentTarget instanceof HTMLElement
      ? event.currentTarget.closest<HTMLElement>(".editor-upper-row")
      : undefined;
    const otherColumnWidth = column === "asset"
      ? (inspectorPanelExpanded ? inspectorColumnWidth : 48)
      : (assetPanelExpanded ? assetColumnWidth : 48);
    const maxWidth = Math.min(
      sideColumnMaxWidth,
      (row?.clientWidth || window.innerWidth - 48) - 24 - previewMinWidth - otherColumnWidth,
    );
    const nextWidth = Math.max(minWidth, Math.min(maxWidth, currentWidth + delta));
    if (column === "asset") assetColumnWidth = nextWidth;
    else inspectorColumnWidth = nextWidth;
  }

  function handleEditorKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.repeat || event.isComposing) return;
    if (
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "s"
    ) {
      event.preventDefault();
      void savePlan();
      return;
    }

    const target = event.target as HTMLElement | null;
    if (
      target?.nodeType === 1 &&
      (target.isContentEditable || target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox']"))
    ) return;

    if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      if (event.key === "Backspace" || event.key === "Delete") {
        if (!selectedItemId) return;
        event.preventDefault();
        deleteSelectedTimelineItem();
        return;
      }
      if (event.key.toLowerCase() === "s") {
        const selected = plan?.items.find((item) => item.id === selectedItemId);
        if (!selectedItemId || (selected?.type !== "video" && selected?.type !== "audio")) return;
        event.preventDefault();
        splitTimelineItemFromUi(selectedItemId, playheadFrame);
        return;
      }
      if (event.key.toLowerCase() === "t") {
        if (!plan || busyHistory || !timelineGapAt(plan, playheadFrame)) return;
        event.preventDefault();
        trimGapFromUi(playheadFrame);
        return;
      }
    }

    if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "w") {
      event.preventDefault();
      seekToFrame(0);
      return;
    }

    if (!event.metaKey || event.ctrlKey || event.altKey || event.key.toLowerCase() !== "z") return;
    if (event.shiftKey ? !canRedo(history) || busyHistory || hasTitleDraft : !history || busyHistory || (!canUndo(history) && !hasTitleDraft)) return;
    event.preventDefault();
    if (event.shiftKey) redoEdit();
    else undoEdit();
  }

  onMount(() => {
    updateLayoutMode();
    window.addEventListener("resize", updateLayoutMode);
    window.addEventListener("keydown", handleEditorKeydown);
    void loadPlan();
    void voiceApi.availability().then((engines) => (voiceEngines = engines)).catch((error) => {
      voiceGenerationMessage = error instanceof Error ? error.message : "音声エンジンの利用状況を取得できませんでした";
    });
  });

  onDestroy(() => {
    window.removeEventListener("resize", updateLayoutMode);
    window.removeEventListener("keydown", handleEditorKeydown);
    assetMetadataRequestVersion += 1;
    invalidateCaptionMeasurements();
    clearExportTimer();
  });

  $effect(() => {
    if (playheadFrame > durationFrames) playheadFrame = durationFrames;
  });

  $effect(() => {
    const validTrackIds = activeSoloTrackIds;
    if (validTrackIds.length !== soloTrackIds.length) soloTrackIds = validTrackIds;
  });

  $effect(() => {
    const currentIds = new Set(plan?.items.map((item) => item.id) ?? []);
    const validSelection = selectedItemIds.filter((id) => currentIds.has(id));
    const selectionChanged = validSelection.length !== selectedItemIds.length;
    if (!selectionChanged && (!selectedItemId || currentIds.has(selectedItemId))) return;
    selectedItemIds = validSelection;
    if (selectedItemId && !currentIds.has(selectedItemId)) {
      selectedItemId = validSelection.at(-1);
      selectedItemSourceDurationFrames = undefined;
      itemMetadataRequestVersion += 1;
    }
  });

  async function loadPlan(): Promise<void> {
    status = "loading";
    errorMessage = "";
    try {
      const snapshot = await api.load();
      history = createPlanHistory(snapshot.plan);
      planGeneration += 1;
      savedPlan = clonePlanSnapshot(snapshot.plan);
      revision = snapshot.revision;
      playheadFrame = 0;
      title = snapshot.plan.title ?? "";
      status = "saved";
    } catch (error) {
      status = "error";
      errorMessage = error instanceof Error ? error.message : "編集計画を読み込めませんでした";
    }
  }

  function updateTitle(event: Event): void {
    if (voiceGenerationBusy || voiceGenerationWaitingForMeasurement) return;
    title = (event.currentTarget as HTMLInputElement).value;
    if (status !== "saving" && status !== "conflict") {
      status = hasUnsavedChanges() ? "dirty" : "saved";
    }
  }

  function hasUnsavedChanges(): boolean {
    if (!history || !savedPlan) return false;
    return isPlanDirty(history, savedPlan) || title !== (history.present.title ?? "");
  }

  function commitTitleDraft(): void {
    if (voiceGenerationBusy) return;
    if (captionPlanMeasurementRequest) {
      pendingCaptionEdits.push(() => commitTitleDraft());
      return;
    }
    if (!history || title === (history.present.title ?? "")) return;
    history = applyPlanEdit(history, {
      ...clonePlanSnapshot(history.present),
      title,
    });
    invalidateCaptionMeasurements(applyingPendingCaptionEdits);
    planGeneration += 1;
    status = hasUnsavedChanges() ? "dirty" : "saved";
  }

  function undoEdit(): void {
    if (!history || busyHistory) return;
    if (captionPlanMeasurementRequest && hasTitleDraft) {
      title = history.present.title ?? "";
      status = hasUnsavedChanges() ? "dirty" : "saved";
      return;
    }
    commitTitleDraft();
    if (!history || !canUndo(history)) return;
    invalidateCaptionMeasurements();
    captionRollbackVersion += 1;
    speakerPresetNotice = undefined;
    voiceGenerationMessage = "";
    history = undoPlanEdit(history);
    planGeneration += 1;
    title = history.present.title ?? "";
    status = hasUnsavedChanges() ? "dirty" : "saved";
  }

  function redoEdit(): void {
    if (!history || busyHistory || hasTitleDraft || !canRedo(history)) return;
    invalidateCaptionMeasurements();
    captionRollbackVersion += 1;
    speakerPresetNotice = undefined;
    voiceGenerationMessage = "";
    history = redoPlanEdit(history);
    planGeneration += 1;
    title = history.present.title ?? "";
    status = hasUnsavedChanges() ? "dirty" : "saved";
  }

  function seekToFrame(frame: number, mode: "composition" | "clip" = "composition"): void {
    previewMode = mode;
    playheadFrame = Math.min(durationFrames, Math.max(0, Math.trunc(frame)));
  }

  function toggleSoloTrack(trackId: string): void {
    if (!plan?.tracks.some((track) => track.type === "audio" && track.id === trackId)) return;
    const selectedTrackIds = new Set(soloTrackIds);
    if (selectedTrackIds.has(trackId)) selectedTrackIds.delete(trackId);
    else selectedTrackIds.add(trackId);
    soloTrackIds = [...selectedTrackIds];
  }

  function toggleTrackLock(trackId: string): void {
    if (!history || busyHistory) return;
    const nextPlan = clonePlanSnapshot(history.present);
    const track = nextPlan.tracks.find((candidate) => candidate.id === trackId);
    if (!track) return;
    track.locked = !track.locked;
    reportInvalidatedCaptionMeasurement("字幕トラックのロック状態が変わったため、保留中の字幕計測・配置を破棄しました。");
    invalidateCaptionMeasurements();
    planGeneration += 1;
    history = applyPlanEdit(history, nextPlan);
    status = hasUnsavedChanges() ? "dirty" : "saved";
  }

  function toggleTrackVisibility(trackId: string): void {
    if (!history || busyHistory) return;
    const nextPlan = clonePlanSnapshot(history.present);
    const track = nextPlan.tracks.find((candidate) => candidate.id === trackId);
    if (!track) return;
    track.visible = !track.visible;
    reportInvalidatedCaptionMeasurement("字幕トラックの表示状態が変わったため、保留中の字幕計測・配置を破棄しました。");
    invalidateCaptionMeasurements();
    planGeneration += 1;
    history = applyPlanEdit(history, nextPlan);
    status = hasUnsavedChanges() ? "dirty" : "saved";
  }

  function setAudioTrackGain(trackId: string, gain: number): boolean {
    if (!history || busyHistory || !Number.isFinite(gain) || gain < 0) return false;
    const currentTrack = history.present.tracks.find((candidate) => candidate.id === trackId);
    if (!currentTrack || currentTrack.type !== "audio" || currentTrack.locked) return false;
    const edit = () => {
      const nextPlan = clonePlanSnapshot(history!.present);
      const track = nextPlan.tracks.find((candidate) => candidate.id === trackId);
      if (!track || track.type !== "audio" || track.locked || track.gain === gain) {
        return history!.present;
      }
      track.gain = gain;
      return nextPlan;
    };
    if (captionPlanMeasurementRequest) {
      pendingCaptionEdits.push(() => {
        const previousPlan = history?.present;
        const result = applyTimelineEdit(edit);
        if (result === undefined || result === previousPlan) audioGainResetVersion += 1;
      });
      return true;
    }
    if (currentTrack.gain === gain) return false;
    return applyTimelineEdit(edit) !== undefined;
  }

  function toggleAudioTrackMute(trackId: string): void {
    applyTimelineEdit(() => {
      const nextPlan = clonePlanSnapshot(history!.present);
      const track = nextPlan.tracks.find((candidate) => candidate.id === trackId);
      if (!track || track.type !== "audio" || track.locked) return history!.present;
      track.muted = !track.muted;
      return nextPlan;
    });
  }

  async function updateMediaSourceStart(
    itemId: string,
    frame: number,
    snapToleranceFrames?: number,
  ): Promise<void> {
    const original = plan?.items.find((candidate) => candidate.id === itemId);
    if (!original || (original.type !== "video" && original.type !== "audio")) return;
    try {
      const sourceDurationFrames = await resolveSourceDurationFrames(original.asset);
      const current = plan?.items.find((candidate) => candidate.id === itemId);
      if (!current || (current.type !== "video" && current.type !== "audio")) return;
      const sourceEndFrame = Math.round(
        current.sourceStartFrame +
          (current.settings.sourceSpanFrames ??
            current.durationFrames * (current.settings.speed ?? 1)),
      );
      if (sourceEndFrame > sourceDurationFrames) {
        editError = "素材範囲が素材の長さを超えています。";
        return;
      }
      let sourceStartFrame = frame;
      if (snapToleranceFrames !== undefined) {
        // Source-out stays fixed, so the changed timeline edge is the clip's end.
        const speed = current.settings.speed ?? 1;
        const targetEndFrame =
          current.startFrame + Math.round((sourceEndFrame - frame) / speed);
        if (targetEndFrame >= 0) {
          const excludedItemIds = new Set(
            current.groupId
              ? plan!.items.filter((item) => item.groupId === current.groupId).map((item) => item.id)
              : [current.id],
          );
          const snapped = snapTimelineFrame(plan!, targetEndFrame, {
            playheadFrame,
            toleranceFrames: snapToleranceFrames,
            excludeItemIds: excludedItemIds,
          });
          sourceStartFrame =
            sourceEndFrame - Math.round((snapped.frame - current.startFrame) * speed);
        }
      }
      if (sourceStartFrame >= sourceEndFrame) {
        editError = "素材開始位置は素材終端より前に指定してください。";
        return;
      }
      applyTimelineEdit(() => setMediaSourceStartFrame(plan!, itemId, sourceStartFrame));
    } catch (error) {
      editError = error instanceof Error ? error.message : "素材範囲を検証できませんでした";
    }
  }

  async function updateMediaSourceEnd(itemId: string, frame: number): Promise<void> {
    const original = plan?.items.find((candidate) => candidate.id === itemId);
    if (!original || (original.type !== "video" && original.type !== "audio")) return;
    try {
      const sourceDurationFrames = await resolveSourceDurationFrames(original.asset);
      if (frame > sourceDurationFrames) {
        editError = "素材終端が素材の長さを超えています。";
        return;
      }
      applyTimelineEdit(() => setMediaSourceEndFrame(plan!, itemId, frame));
    } catch (error) {
      editError = error instanceof Error ? error.message : "素材範囲を検証できませんでした";
    }
  }

  function updateAudioFade(itemId: string, field: AudioFadeField, frame: number): void {
    updateMediaTrim(() => setAudioFadeFrames(plan!, itemId, field, frame));
  }

  function updateTransitionType(itemId: string, type: TransitionSelectionV2): void {
    updateMediaTrim(() => setTransitionType(plan!, itemId, type));
  }

  function updateTransitionTargetTrack(itemId: string, trackId: string): void {
    updateMediaTrim(() => setTransitionTargetTrack(plan!, itemId, trackId));
  }

  function updateTransitionDuration(itemId: string, frame: number): void {
    updateMediaTrim(() => setTransitionDuration(plan!, itemId, frame));
  }

  function updateTransitionAudioCrossfade(itemId: string, enabled: boolean): void {
    updateMediaTrim(() => setTransitionAudioCrossfade(plan!, itemId, enabled));
  }

  function updateSceneTransition(baseItemId: string, type: TransitionSelectionV2, frame: number): void {
    updateMediaTrim(() => setLegacySceneTransition(plan!, baseItemId, type, frame, createEditId));
  }

  function setEffectSettingsError(message: string): void {
    editError = message;
  }

  function updateEffectSettings(itemId: string, effectType: string, parameters: Record<string, JsonValue>): void {
    updateMediaTrim(() => setEffectSettings(plan!, itemId, effectType, parameters));
  }

  function addEffect(itemId: string): void {
    if (captionPlanMeasurementRequest) {
      pendingCaptionEdits.push(() => addEffect(itemId));
      return;
    }
    const clip = plan?.items.find((item) => item.id === itemId);
    if (!plan || (clip?.type !== "video" && clip?.type !== "image")) return;
    const videoTrack = plan.tracks.find((candidate) => candidate.id === clip.trackId);
    if (!videoTrack) {
      editError = "選択クリップの映像トラックが見つかりません。";
      return;
    }
    const videoTrackOrder = videoTrack.order;
    const track = plan.tracks.find(
      (candidate) => candidate.type === "effect" && candidate.visible && !candidate.locked && candidate.order > videoTrackOrder,
    );
    const next = clonePlanSnapshot(plan);
    const effectTrack = track ?? {
      id: createEditId("track"),
      type: "effect" as const,
      order: Math.max(-1, ...next.tracks.map((candidate) => candidate.order)) + 1,
      visible: true,
      locked: false,
    };
    if (!track) next.tracks.push(effectTrack);
    const item: Item = {
      id: createEditId("item"),
      trackId: effectTrack.id,
      type: "effect",
      startFrame: clip.startFrame,
      durationFrames: clip.durationFrames,
      settings: { effectType: "blur", parameters: {} },
    };
    next.items.push(item);
    const added = applyTimelineEdit(() => parseV2(next));
    const addedItem = added?.items.find((candidate) => candidate.id === item.id);
    if (addedItem) selectTimelineItem(addedItem);
  }

  function addTransition(outgoingId: string): void {
    if (captionPlanMeasurementRequest) {
      pendingCaptionEdits.push(() => addTransition(outgoingId));
      return;
    }
    if (!plan) return;
    let itemId = "";
    const added = applyTimelineEdit(() => {
      const result = addNativeTransitionAtCut(plan!, outgoingId, createEditId);
      itemId = result.itemId;
      return result.plan;
    });
    const addedItem = added?.items.find((candidate) => candidate.id === itemId);
    if (addedItem) selectTimelineItem(addedItem);
  }

  function createEditId(kind: EditIdKind): string {
    return `${kind}-${globalThis.crypto.randomUUID()}`;
  }

  function applyTimelineEdit(edit: () => EditPlanV2): EditPlanV2 | undefined {
    if (!history || busyHistory) return undefined;
    if (captionPlanMeasurementRequest) {
      pendingCaptionEdits.push(() => applyTimelineEdit(edit));
      return undefined;
    }
    editError = "";
    errorMessage = "";
    try {
      const nextPlan = edit();
      if (nextPlan === history.present) return history.present;
      reportInvalidatedCaptionMeasurement("編集計画が変わったため、保留中の字幕計測・配置を破棄しました。配置をもう一度調整してください。");
      invalidateCaptionMeasurements(applyingPendingCaptionEdits);
      history = applyPlanEdit(history, nextPlan);
      planGeneration += 1;
      status = hasUnsavedChanges() ? "dirty" : "saved";
      return nextPlan;
    } catch (error) {
      editError = error instanceof Error ? error.message : "タイムラインを変更できませんでした";
      return undefined;
    }
  }

  function updateMediaPlaybackSpeed(itemId: string, speed: number): void {
    applyTimelineEdit(() => setMediaPlaybackSpeed(plan!, itemId, speed));
  }

  function updateMediaPitchPreservation(itemId: string, preservePitch: boolean): void {
    applyTimelineEdit(() => {
      const next = structuredClone(plan!);
      const item = next.items.find((candidate) => candidate.id === itemId);
      if (!item || item.type !== "audio") return plan!;
      item.settings.preservePitch = preservePitch;
      return parseV2(next);
    });
  }

  function invalidateCaptionMeasurements(preservePendingEdits = false): void {
    if (captionPlacementRequest) settleCaptionPlacementMeasurement(captionPlacementRequest.requestId, false);
    captionPlacementRequest = undefined;
    if (captionPlanMeasurementRequest)
      settleCaptionPlanMeasurement(captionPlanMeasurementRequest.requestId, false);
    captionPlanMeasurementRequest = undefined;
    captionMeasurements = {};
    if (!preservePendingEdits) {
      discardPendingCaptionEdits();
      saveAfterCaptionMeasurement = false;
    }
  }

  function discardPendingCaptionEdits(): void {
    if (pendingCaptionEdits.length === 0) return;
    pendingCaptionEdits = [];
    audioGainResetVersion += 1;
  }

  function reportInvalidatedCaptionMeasurement(message: string): void {
    if (captionPlanMeasurementRequest || captionPlacementRequest) {
      editError = message;
      captionRollbackVersion += 1;
    }
  }

  function applyPendingCaptionEdits(): void {
    if (applyingPendingCaptionEdits) return;
    applyingPendingCaptionEdits = true;
    try {
      while (pendingCaptionEdits.length && !captionPlanMeasurementRequest) {
        pendingCaptionEdits.shift()!();
      }
    } finally {
      applyingPendingCaptionEdits = false;
    }
  }

  function updateCaptionPlacement(
    itemId: string,
    aspect: Aspect,
    placement: Extract<CaptionPlacementV2, { mode: "center" }>,
    boxHeight: number,
    sourcePlanSnapshot?: string,
    sourceGeneration?: number,
  ): boolean {
    if (captionPlanMeasurementRequest) {
      pendingCaptionEdits.push(() => updateCaptionPlacement(
        itemId,
        aspect,
        placement,
        boxHeight,
        sourcePlanSnapshot,
        sourceGeneration,
      ));
      return false;
    }
    if ((sourcePlanSnapshot !== undefined && sourcePlanSnapshot !== JSON.stringify(plan)) || (sourceGeneration !== undefined && sourceGeneration !== planGeneration)) {
      editError = "編集計画が更新されたため、配置変更を適用できませんでした。もう一度調整してください。";
      captionRollbackVersion += 1;
      previewRestoreVersion += 1;
      return false;
    }
    const currentCaption = plan?.items.find((item) => item.id === itemId);
    const currentTrack = currentCaption?.type === "caption" ? plan?.tracks.find((track) => track.id === currentCaption.trackId) : undefined;
    if (currentCaption?.type !== "caption" || !currentTrack || currentTrack.type !== "caption") {
      editError = "字幕が編集計画にないため、配置変更を適用できませんでした。";
      captionRollbackVersion += 1;
      previewRestoreVersion += 1;
      return false;
    }
    if (currentTrack.locked || !currentTrack.visible) {
      editError = "字幕トラックがロックまたは非表示になったため、配置変更を適用できませんでした。";
      captionRollbackVersion += 1;
      previewRestoreVersion += 1;
      return false;
    }
    const previousPlan = plan;
    const updated = applyTimelineEdit(() => {
      const currentCaption = plan?.items.find((item) => item.id === itemId);
      const currentTrack = currentCaption && plan?.tracks.find((track) => track.id === currentCaption.trackId);
      if (!currentCaption || currentCaption.type !== "caption" || currentTrack?.locked || !currentTrack?.visible) return plan!;
      const next = clonePlanSnapshot(plan!);
      const caption = next.items.find((item) => item.id === itemId);
      if (!caption || caption.type !== "caption") return plan!;
      const current = caption.settings.placement[aspect];
      const lineBreaks = current.mode === "center" ? current.lineBreaks : [];
      const textLength = [...caption.settings.text].length;
      if (placement.lineBreaks.some((lineBreak, index) =>
        !Number.isSafeInteger(lineBreak) || lineBreak < 1 || lineBreak >= textLength ||
        (index > 0 && lineBreak <= placement.lineBreaks[index - 1]!))) {
        throw new RangeError("改行位置は本文の文字間に昇順で入力してください");
      }
      caption.settings.placement[aspect] = clampCaptionPlacement(
        { ...placement, lineBreaks: placement.lineBreaks ?? lineBreaks },
        { width: Math.min(1, placement.width), height: boxHeight },
      );
      return next;
    });
    if (updated && updated !== previousPlan) {
      updateCaptionMeasurement(itemId, aspect, boxHeight, placement);
      return true;
    } else if (!updated && editError) {
      captionRollbackVersion += 1;
    }
    return false;
  }

  function updateCaptionMeasurement(
    itemId: string,
    aspect: Aspect,
    boxHeight: number,
    placement: Extract<CaptionPlacementV2, { mode: "center" }>,
    sourcePlanSnapshot?: string,
    sourceGeneration?: number,
  ): void {
    const caption = plan?.items.find((item) => item.id === itemId);
    const track = caption?.type === "caption" ? plan?.tracks.find((item) => item.id === caption.trackId) : undefined;
    if (
      !plan ||
      (sourcePlanSnapshot !== undefined && sourcePlanSnapshot !== JSON.stringify(plan)) ||
      (sourceGeneration !== undefined && sourceGeneration !== planGeneration) ||
      caption?.type !== "caption" ||
      !track ||
      track.type !== "caption" ||
      track.locked ||
      !track.visible
    ) return;
    if (!Number.isFinite(boxHeight) || boxHeight <= 0 || boxHeight > 1) return;
    captionMeasurements[`${aspect}:${itemId}`] = { placement, boxHeight, generation: planGeneration };
  }

  function updateCaptionText(itemId: string, text: string): void {
    if (captionPlanMeasurementRequest) {
      pendingCaptionEdits.push(() => updateCaptionText(itemId, text));
      return;
    }
    if (!plan) return;
    const current = plan.items.find((item) => item.id === itemId);
    const track = current?.type === "caption" ? plan.tracks.find((candidate) => candidate.id === current.trackId) : undefined;
    if (current?.type !== "caption" || track?.locked || !track?.visible) return;
    const next = clonePlanSnapshot(plan);
    const caption = next.items.find((item) => item.id === itemId);
    if (!caption || caption.type !== "caption") return;
    caption.settings.text = text;
    const textLength = [...text].length;
    for (const aspect of ["landscape", "portrait"] as const) {
      const placement = caption.settings.placement[aspect];
      if (placement.mode === "center") placement.lineBreaks = placement.lineBreaks.filter((lineBreak) => lineBreak < textLength);
    }
    requestCaptionPlanMeasurement(next, [itemId]);
  }

  function updateCaptionNarrationText(itemId: string, narrationText: string): void {
    applyTimelineEdit(() => {
      const current = plan?.items.find((item) => item.id === itemId);
      if (
        current?.type !== "caption" ||
        plan?.tracks.find((track) => track.id === current.trackId)?.locked ||
        !plan?.tracks.find((track) => track.id === current.trackId)?.visible
      ) return plan!;
      if ((current.settings.narrationText ?? current.settings.text) === narrationText) return plan!;
      const next = clonePlanSnapshot(plan!);
      const caption = next.items.find((item) => item.id === itemId);
      if (!caption || caption.type !== "caption") return plan!;
      caption.settings.narrationText = narrationText;
      if (caption.settings.voiceGeneration) caption.settings.voiceGeneration.text = narrationText;
      return next;
    });
  }

  async function addCaption(): Promise<void> {
    if (!plan || !history || busyHistory) return;
    if (captionPlanMeasurementRequest) {
      pendingCaptionEdits.push(() => addCaption());
      return;
    }
    const next = clonePlanSnapshot(plan);
    let track = next.tracks.find((candidate) => candidate.type === "caption" && candidate.visible && !candidate.locked);
    if (!track) {
      track = {
        id: createEditId("track"),
        type: "caption",
        order: Math.max(-1, ...next.tracks.map((candidate) => candidate.order)) + 1,
        visible: true,
        locked: false,
      };
      next.tracks.push(track);
    }
    const item: Item = {
      id: createEditId("item"),
      trackId: track.id,
      type: "caption",
      startFrame: playheadFrame,
      durationFrames: plan.fps * 5,
      settings: {
        text: "字幕を入力",
        placement: {
          landscape: { mode: "center", x: 0.5, y: 0.86, width: 0.8, lineBreaks: [] },
          portrait: { mode: "center", x: 0.5, y: 0.86, width: 0.8, lineBreaks: [] },
        },
      },
    };
    next.items.push(item);
    const added = applyTimelineEdit(() => parseV2(next));
    const addedItem = added?.items.find((candidate) => candidate.id === item.id);
    if (addedItem) {
      await tick();
      selectTimelineItem(addedItem);
    }
  }

  function updateCaptionVoiceGeneration(itemId: string, metadata: VoiceGenerationMetadataV2): void {
    applyTimelineEdit(() => {
      const next = clonePlanSnapshot(plan!);
      const caption = next.items.find((item) => item.id === itemId);
      if (caption?.type !== "caption") return plan!;
      if (next.tracks.find((track) => track.id === caption.trackId)?.locked) return plan!;
      caption.settings.voiceGeneration = {
        ...metadata,
        text: caption.settings.narrationText ?? caption.settings.text,
      };
      return parseV2(next);
    });
  }

  function applySpeakerPresetToCaption(itemId: string, presetId: string): void {
    if (!plan || captionPlanMeasurementRequest) return;
    speakerPresetNotice = undefined;
    const current = plan.items.find((candidate) => candidate.id === itemId);
    const preset = plan.speakerPresets?.find((candidate) => candidate.id === presetId);
    if (
      current?.type !== "caption" ||
      !preset ||
      plan.tracks.find((track) => track.id === current.trackId)?.locked ||
      plan.tracks.find((track) => track.id === current.trackId)?.visible === false
    ) return;
    const next = clonePlanSnapshot(plan);
    const caption = next.items.find((candidate) => candidate.id === itemId);
    if (caption?.type !== "caption") return;
    const voice = structuredClone(preset.voice);
    const text = caption.settings.narrationText ?? caption.settings.text;
    caption.settings.voiceGeneration = voice.engine === "elevenlabs"
      ? { engine: "elevenlabs", speaker: voice.speaker, model: voice.model, voiceId: voice.voiceId, text, voiceSettings: voice.voiceSettings }
      : voice.engine === "aivis"
        ? { engine: "aivis", speaker: voice.speaker, model: voice.model, voiceId: voice.voiceId, text }
        : { engine: "voicevox", speaker: voice.speaker, model: voice.model, voiceId: voice.voiceId, text };
    caption.settings.style = structuredClone(preset.captionStyle);
    requestCaptionPlanMeasurement(next, [itemId], itemId);
  }

  function rejectSharedCaptionStyleForLockedCaptions(): boolean {
    if (!plan?.items.some((item) => item.type === "caption" && plan!.tracks.find((track) => track.id === item.trackId)?.locked)) return false;
    editError = "共通字幕スタイルは全字幕に適用されるため、ロック中の字幕がある間は変更できません。";
    return true;
  }

  function updateCommonCaptionStyle(style: string): void {
    if (captionPlanMeasurementRequest) {
      pendingCaptionEdits.push(() => updateCommonCaptionStyle(style));
      return;
    }
    if (!plan || rejectSharedCaptionStyleForLockedCaptions()) return;
    const preset = (presetStyles as Record<string, { captionFont: string; captionColor: string; captionPlate: string }>)[style];
    if (!preset) return;
    const next = clonePlanSnapshot(plan);
    next.captionStyle = { font: preset.captionFont, textColor: preset.captionColor, backgroundColor: preset.captionPlate };
    requestCaptionPlanMeasurement(next, captionItemsForMeasurement(next));
  }

  function captionItemsForMeasurement(candidate: EditPlanV2): string[] {
    return candidate.items.filter((item) => item.type === "caption").map((item) => item.id);
  }

  function settleCaptionPlanMeasurement(requestId: number, succeeded: boolean): void {
    const settle = captionPlanMeasurementWaiters.get(requestId);
    if (settle) {
      captionPlanMeasurementWaiters.delete(requestId);
      settle(succeeded);
    } else if (voiceGenerationWaitingForMeasurement) {
      settledCaptionPlanMeasurements.set(requestId, succeeded);
    }
  }

  function settleCaptionPlacementMeasurement(requestId: number, succeeded: boolean): void {
    const settle = captionPlacementMeasurementWaiters.get(requestId);
    if (settle) {
      captionPlacementMeasurementWaiters.delete(requestId);
      settle(succeeded);
    } else if (voiceGenerationWaitingForMeasurement) {
      settledCaptionPlacementMeasurements.set(requestId, succeeded);
    }
  }

  async function waitForCaptionPlanMeasurements(): Promise<boolean> {
    while (captionPlanMeasurementRequest) {
      const requestId = captionPlanMeasurementRequest.requestId;
      const settled = settledCaptionPlanMeasurements.get(requestId);
      settledCaptionPlanMeasurements.delete(requestId);
      const succeeded =
        settled ??
        (await new Promise<boolean>((resolve) => {
          const timeout = setTimeout(() => {
            captionPlanMeasurementWaiters.delete(requestId);
            resolve(false);
          }, captionMeasurementWaitTimeoutMs);
          captionPlanMeasurementWaiters.set(requestId, (value) => {
            clearTimeout(timeout);
            resolve(value);
          });
        }));
      if (!succeeded) return false;
    }
    return true;
  }

  async function waitForCaptionPlacementMeasurements(): Promise<boolean> {
    while (captionPlacementRequest) {
      const requestId = captionPlacementRequest.requestId;
      const settled = settledCaptionPlacementMeasurements.get(requestId);
      settledCaptionPlacementMeasurements.delete(requestId);
      const succeeded =
        settled ??
        (await new Promise<boolean>((resolve) => {
          const timeout = setTimeout(() => {
            captionPlacementMeasurementWaiters.delete(requestId);
            resolve(false);
          }, captionMeasurementWaitTimeoutMs);
          captionPlacementMeasurementWaiters.set(requestId, (value) => {
            clearTimeout(timeout);
            resolve(value);
          });
        }));
      if (!succeeded) return false;
    }
    return true;
  }

  async function waitForCaptionMeasurements(): Promise<boolean> {
    while (captionPlanMeasurementRequest || captionPlacementRequest) {
      if (captionPlacementRequest) {
        if (!(await waitForCaptionPlacementMeasurements())) return false;
      } else if (!(await waitForCaptionPlanMeasurements())) {
        return false;
      }
    }
    return true;
  }

  function requestCaptionPlanMeasurement(candidate: EditPlanV2, itemIds: string[], speakerPresetCaptionId?: string): void {
    if (!plan || busyHistory || itemIds.length === 0) return;
    try {
      const validated = parseV2(candidate);
      const measurePlan = clonePlanSnapshot(validated);
      for (const track of measurePlan.tracks) if (track.type === "caption") track.visible = true;
      editError = "";
      if (captionPlacementRequest) {
        editError = "字幕設定が変更されたため、保留中の配置変更を破棄しました。配置をもう一度調整してください。";
        captionRollbackVersion += 1;
        settleCaptionPlacementMeasurement(captionPlacementRequest.requestId, false);
      }
      captionPlacementRequest = undefined;
      if (captionPlanMeasurementRequest)
        settleCaptionPlanMeasurement(captionPlanMeasurementRequest.requestId, true);
      captionPlanMeasurementRequest = undefined;
      if (!applyingPendingCaptionEdits) discardPendingCaptionEdits();
      captionPlanMeasurementRequest = {
        requestId: ++captionPlanMeasurementRequestId,
        plan: measurePlan,
        candidatePlan: validated,
        itemIds,
        baseSnapshot: JSON.stringify(plan),
        generation: planGeneration,
        ...(speakerPresetCaptionId === undefined ? {} : { speakerPresetCaptionId }),
      };
    } catch (error) {
      editError = error instanceof Error ? error.message : "字幕スタイルを検証できませんでした";
      captionRollbackVersion += 1;
    }
  }

  function commitCaptionPlanMeasurement(
    requestId: number,
    measurements: Record<Aspect, Record<string, { placement: Extract<CaptionPlacementV2, { mode: "center" }>; boxHeight: number }>>,
  ): void {
    const request = captionPlanMeasurementRequest;
    if (!request || request.requestId !== requestId) return;
    captionPlanMeasurementRequest = undefined;
    if (!plan || planGeneration !== request.generation || JSON.stringify(plan) !== request.baseSnapshot) {
      editError = "編集計画が変更されたため、字幕計測結果を適用できませんでした。";
      captionRollbackVersion += 1;
      discardPendingCaptionEdits();
      saveAfterCaptionMeasurement = false;
      previewRestoreVersion += 1;
      settleCaptionPlanMeasurement(request.requestId, false);
      return;
    }
    const next = clonePlanSnapshot(request.candidatePlan);
    for (const itemId of request.itemIds) {
      const currentCaption = plan.items.find((item) => item.id === itemId);
      const currentTrack = currentCaption?.type === "caption" ? plan.tracks.find((candidate) => candidate.id === currentCaption.trackId) : undefined;
      const caption = next.items.find((item) => item.id === itemId);
      if (currentCaption?.type !== "caption" || !caption || caption.type !== "caption") {
        editError = "測定対象の字幕が編集計画にありません。";
        captionRollbackVersion += 1;
        discardPendingCaptionEdits();
        saveAfterCaptionMeasurement = false;
        previewRestoreVersion += 1;
        settleCaptionPlanMeasurement(request.requestId, false);
        return;
      }
      if (!currentTrack || currentTrack.type !== "caption" || currentTrack.locked) {
        editError = "ロック中の字幕トラックには測定結果を適用できません。";
        captionRollbackVersion += 1;
        discardPendingCaptionEdits();
        saveAfterCaptionMeasurement = false;
        previewRestoreVersion += 1;
        settleCaptionPlanMeasurement(request.requestId, false);
        return;
      }
      for (const aspect of ["landscape", "portrait"] as const) {
        const measurement = measurements[aspect]?.[itemId];
        if (!measurement) {
          editError = `字幕の${aspect === "landscape" ? "横" : "縦"}画角を測定できませんでした。`;
          captionRollbackVersion += 1;
          discardPendingCaptionEdits();
          saveAfterCaptionMeasurement = false;
          previewRestoreVersion += 1;
          settleCaptionPlanMeasurement(request.requestId, false);
          return;
        }
        try {
          const placement = caption.settings.placement[aspect];
          const measuredPlacement = placement.mode === "center" ? placement : measurement.placement;
          caption.settings.placement[aspect] = clampCaptionPlacement(measuredPlacement, {
            width: measuredPlacement.width,
            height: measurement.boxHeight,
          });
        } catch (error) {
          editError = error instanceof Error ? error.message : "字幕が画面内に収まりません";
          captionRollbackVersion += 1;
          discardPendingCaptionEdits();
          saveAfterCaptionMeasurement = false;
          previewRestoreVersion += 1;
          settleCaptionPlanMeasurement(request.requestId, false);
          return;
        }
      }
    }
    let cancelledPlacement = false;
    try {
      const validated = parseV2(next);
      cancelledPlacement = captionPlacementRequest !== undefined;
      invalidateCaptionMeasurements(true);
      history = applyPlanEdit(history!, validated);
      planGeneration += 1;
      status = hasUnsavedChanges() ? "dirty" : "saved";
      for (const aspect of ["landscape", "portrait"] as const) {
        for (const itemId of request.itemIds) {
          const measurement = measurements[aspect]?.[itemId];
          if (measurement) updateCaptionMeasurement(itemId, aspect, measurement.boxHeight, measurement.placement);
        }
      }
    } catch (error) {
      editError = error instanceof Error ? error.message : "字幕スタイルを適用できませんでした";
      captionRollbackVersion += 1;
      discardPendingCaptionEdits();
      saveAfterCaptionMeasurement = false;
      previewRestoreVersion += 1;
      settleCaptionPlanMeasurement(request.requestId, false);
      return;
    }
    applyPendingCaptionEdits();
    if (cancelledPlacement) {
      editError = "字幕設定の計測が完了したため、保留中の配置変更を破棄しました。配置をもう一度調整してください。";
      captionRollbackVersion += 1;
    }
    settleCaptionPlanMeasurement(request.requestId, true);
    if (request.speakerPresetCaptionId) {
      const linkedNarration = history?.present.items.some(
        (item) => item.type === "audio" && item.sourceCaptionId === request.speakerPresetCaptionId,
      );
      speakerPresetNotice = {
        itemId: request.speakerPresetCaptionId,
        message: linkedNarration
          ? "音声設定を更新しました。既存の音声は再生成されていません。「音声を再生成」で更新してください。"
          : "音声設定を更新しました。音声はまだ生成されていません。必要な場合は「音声を生成」から作成してください。",
      };
    }
    if (
      saveAfterCaptionMeasurement &&
      !captionPlanMeasurementRequest &&
      !voiceGenerationWaitingForMeasurement
    ) {
      saveAfterCaptionMeasurement = false;
      void savePlan();
    }
  }

  function updateCaptionPlacementFromInspector(
    itemId: string,
    aspect: Aspect,
    field: "x" | "y" | "width" | "lineBreaks",
    value: number | number[],
  ): void {
    const current = plan?.items.find((item) => item.id === itemId);
    const track = current && plan?.tracks.find((item) => item.id === current.trackId);
    const measured = captionMeasurements[`${aspect}:${itemId}`];
    const currentPlacement = current?.type === "caption" ? current.settings.placement[aspect] : undefined;
    const pendingRequest = captionPlacementRequest;
    const requestContextMatches = pendingRequest &&
      pendingRequest.itemId === itemId &&
      pendingRequest.aspect === aspect &&
      current?.type === "caption" &&
      pendingRequest.text === current.settings.text &&
      pendingRequest.planSnapshot === JSON.stringify(plan) &&
      pendingRequest.generation === planGeneration;
    if (pendingRequest && !requestContextMatches) {
      settleCaptionPlacementMeasurement(pendingRequest.requestId, false);
      captionPlacementRequest = undefined;
      editError = "字幕配置の計測中に対象または編集計画が変わったため、配置変更を中止しました。もう一度調整してください。";
      captionRollbackVersion += 1;
      previewRestoreVersion += 1;
      return;
    }
    if (current?.type !== "caption" || (!measured && currentPlacement?.mode !== "center") || (measured && measured.generation !== planGeneration) || track?.locked || !track?.visible) {
      editError = "字幕の表示枠を測定してから編集してください。";
      captionRollbackVersion += 1;
      return;
    }
    const placement = {
      ...(requestContextMatches
        ? pendingRequest.placement
        : currentPlacement?.mode === "center"
          ? currentPlacement
          : measured!.placement),
      [field]: value,
    } as Extract<CaptionPlacementV2, { mode: "center" }>;
    if (pendingRequest) settleCaptionPlacementMeasurement(pendingRequest.requestId, false);
    captionPlacementRequest = {
      requestId: ++captionPlacementRequestId,
      itemId,
      aspect,
      placement,
      text: current.settings.text,
      planSnapshot: JSON.stringify(plan),
      generation: planGeneration,
    };
  }

  function commitMeasuredCaptionPlacement(
    requestId: number,
    itemId: string,
    aspect: Aspect,
    placement: Extract<CaptionPlacementV2, { mode: "center" }>,
    boxHeight: number,
  ): void {
    const request = captionPlacementRequest;
    const current = plan?.items.find((item) => item.id === itemId);
    if (!request || request.requestId !== requestId || request.itemId !== itemId || request.aspect !== aspect) return;
    captionPlacementRequest = undefined;
    if (current?.type !== "caption" || current.settings.text !== request.text || planGeneration !== request.generation || JSON.stringify(plan) !== request.planSnapshot) {
      editError = "字幕または編集計画が更新されたため、配置変更を適用できませんでした。もう一度調整してください。";
      captionRollbackVersion += 1;
      previewRestoreVersion += 1;
      settleCaptionPlacementMeasurement(requestId, false);
      return;
    }
    settleCaptionPlacementMeasurement(
      requestId,
      updateCaptionPlacement(itemId, aspect, placement, boxHeight, request.planSnapshot, request.generation),
    );
  }

  function rejectCaptionPlacement(requestId: number | undefined, itemId: string, message: string): void {
    if (requestId !== undefined && captionPlacementRequest?.requestId !== requestId) return;
    if (captionPlacementRequest?.itemId === itemId) {
      settleCaptionPlacementMeasurement(captionPlacementRequest.requestId, false);
      captionPlacementRequest = undefined;
    }
    editError = message;
    captionRollbackVersion += 1;
    previewRestoreVersion += 1;
  }

  function updateCommonCaptionStyleValue(field: "fontSize" | "font" | "textColor" | "backgroundColor", value: number | string): void {
    if (captionPlanMeasurementRequest) {
      pendingCaptionEdits.push(() => updateCommonCaptionStyleValue(field, value));
      return;
    }
    if (!plan || rejectSharedCaptionStyleForLockedCaptions()) return;
    const next = clonePlanSnapshot(plan);
    next.captionStyle ??= {};
    if (field === "fontSize") next.captionStyle.fontSize = Number(value);
    else if (field === "font") next.captionStyle.font = String(value);
    else if (field === "textColor") next.captionStyle.textColor = String(value);
    else next.captionStyle.backgroundColor = String(value);
    requestCaptionPlanMeasurement(next, captionItemsForMeasurement(next));
  }

  function updateCaptionStyleValue(itemId: string, field: "fontSize" | "font" | "textColor" | "backgroundColor", value: number | string): void {
    if (captionPlanMeasurementRequest) {
      pendingCaptionEdits.push(() => updateCaptionStyleValue(itemId, field, value));
      return;
    }
    if (!plan) return;
    const current = plan.items.find((item) => item.id === itemId);
    const track = current?.type === "caption" ? plan.tracks.find((candidate) => candidate.id === current.trackId) : undefined;
    if (current?.type !== "caption" || track?.locked || !track?.visible) return;
    const next = clonePlanSnapshot(plan);
    const caption = next.items.find((item) => item.id === itemId);
    if (caption?.type !== "caption") return;
    const style = caption.settings.style ?? {};
    if (value === "" || (field === "fontSize" && !Number.isFinite(Number(value)))) {
      delete style[field];
    } else if (field === "fontSize") style.fontSize = Number(value);
    else if (field === "font") style.font = String(value);
    else if (field === "textColor") style.textColor = String(value);
    else style.backgroundColor = String(value);
    if (Object.keys(style).length) caption.settings.style = style;
    else delete caption.settings.style;
    requestCaptionPlanMeasurement(next, [itemId]);
  }

  function updateSpeakerPresets(speakerPresets: EditPlanV2["speakerPresets"]): string | undefined {
    if (!plan) return "編集計画を読み込めませんでした。";
    if (captionPlanMeasurementRequest) return "字幕の計測が終わるまで設定を変更できません。";
    const updated = applyTimelineEdit(() => {
      const next = clonePlanSnapshot(plan!);
      next.speakerPresets = structuredClone(speakerPresets ?? []);
      return parseV2(next);
    });
    return updated ? undefined : editError || errorMessage || "設定を変更できませんでした。入力値を確認してください。";
  }

  function moveTimelineItemFromUi(
    itemId: string,
    startFrame: number,
    trackId: string,
    snapToleranceFrames: number,
  ): number | undefined {
    const committedPlan = applyTimelineEdit(() => moveTimelineItem(plan!, itemId, {
      startFrame,
      trackId,
      playheadFrame,
      snapToleranceFrames,
      idFactory: createEditId,
    }));
    return (
      committedPlan?.items.find((item) => item.id === itemId)?.startFrame ??
      plan?.items.find((item) => item.id === itemId)?.startFrame
    );
  }

  function linkTimelineItemsFromUi(itemIds: string[]): void {
    applyTimelineEdit(() => linkTimelineItems(plan!, itemIds, createEditId));
  }

  function unlinkTimelineItemFromUi(itemId: string): void {
    applyTimelineEdit(() => unlinkTimelineItem(plan!, itemId));
  }

  function splitTimelineItemFromUi(itemId: string, frame: number): void {
    applyTimelineEdit(() => splitTimelineItem(plan!, itemId, frame, createEditId));
  }

  function trimGapFromUi(frame: number): void {
    applyTimelineEdit(() => trimTimelineGap(plan!, frame));
  }

  async function resizeTimelineItemFromUi(
    itemId: string,
    durationFrames: number,
    snapToleranceFrames?: number,
  ): Promise<void> {
    const initialPlan = plan;
    const original = initialPlan?.items.find((candidate) => candidate.id === itemId);
    if (!initialPlan || !original) return;
    if (original.type === "video" || original.type === "audio") {
      try {
        const sourceDurationFrames = await resolveSourceDurationFrames(original.asset);
        const current = plan?.items.find((candidate) => candidate.id === itemId);
        if (!current || (current.type !== "video" && current.type !== "audio")) return;
        if (current.sourceStartFrame + durationFrames * (current.settings.speed ?? 1) > sourceDurationFrames) {
          editError = "変更後の尺が素材の終端を超えています。";
          return;
        }
      } catch (error) {
        editError = error instanceof Error ? error.message : "素材尺を検証できませんでした";
        return;
      }
    }
    const workingPlan = plan;
    if (!workingPlan) return;
    let nextPlan: EditPlanV2;
    try {
      nextPlan = resizeTimelineItem(workingPlan, itemId, durationFrames, {
        playheadFrame,
        ...(snapToleranceFrames === undefined ? {} : { snapToleranceFrames }),
      });
      const previousItems = new Map(workingPlan.items.map((item) => [item.id, item]));
      for (const resized of nextPlan.items) {
        const previous = previousItems.get(resized.id);
        if (
          !previous ||
          (resized.type !== "video" && resized.type !== "audio") ||
          resized.durationFrames === previous.durationFrames
        ) {
          continue;
        }
        const sourceDurationFrames = await resolveSourceDurationFrames(resized.asset);
        if (resized.sourceStartFrame + resized.durationFrames * (resized.settings.speed ?? 1) > sourceDurationFrames) {
          editError = "変更後の尺が素材の終端を超えています。";
          return;
        }
      }
    } catch (error) {
      editError = error instanceof Error ? error.message : "タイムラインの尺を変更できませんでした";
      return;
    }
    if (plan !== workingPlan) {
      editError = "編集計画が更新されたため、尺の変更を適用できませんでした。もう一度お試しください。";
      return;
    }
    applyTimelineEdit(() => {
      const currentPlan = plan!;
      const resizedPlan = resizeTimelineItem(currentPlan, itemId, durationFrames, {
        playheadFrame,
        ...(snapToleranceFrames === undefined ? {} : { snapToleranceFrames }),
      });
      const previousItems = new Map(currentPlan.items.map((item) => [item.id, item]));
      for (const resized of resizedPlan.items) {
        const previous = previousItems.get(resized.id);
        if (
          !previous ||
          (resized.type !== "video" && resized.type !== "audio") ||
          resized.durationFrames === previous.durationFrames
        ) {
          continue;
        }
        const sourceDurationFrames = sourceDurationFramesByAsset[resized.asset];
        if (sourceDurationFrames === undefined) {
          throw new Error("素材尺を検証できませんでした");
        }
        if (resized.sourceStartFrame + resized.durationFrames * (resized.settings.speed ?? 1) > sourceDurationFrames) {
          throw new Error("変更後の尺が素材の終端を超えています。");
        }
      }
      return resizedPlan;
    });
  }

  function trackInspectorEdit(edit: Promise<void>): void {
    pendingInspectorEdits.add(edit);
    void edit.finally(() => pendingInspectorEdits.delete(edit));
  }

  function addSelectedAsset(assetPath: string, trackId?: string): void {
    if (!plan || !history || busyHistory || !selectedAssetMetadata || selectedAssetMetadata.asset !== assetPath) return;
    if (captionPlanMeasurementRequest) {
      pendingCaptionEdits.push(() => addSelectedAsset(assetPath, trackId));
      return;
    }
    try {
      const metadata = selectedAssetMetadata;
      const type = metadata.kind;
      const sourceDurationFrames = metadata.kind === "image"
        ? undefined
        : secondsToFrames(metadata.durationSeconds, plan.fps);
      const nextPlan = addTimelineItem(plan, {
        asset: assetPath,
        type,
        startFrame: playheadFrame,
        ...(sourceDurationFrames === undefined ? {} : { sourceDurationFrames }),
        ...(trackId === undefined ? {} : { trackId }),
        ...(type === "video" ? { hasAudio: metadata.hasAudio } : {}),
        idFactory: createEditId,
      });
      const addedItems = nextPlan.items.filter((item) => !plan.items.some((oldItem) => oldItem.id === item.id));
      const addedItem = addedItems.find((item) => item.type !== "audio") ?? addedItems[0];
      invalidateCaptionMeasurements(applyingPendingCaptionEdits);
      history = applyPlanEdit(history, nextPlan);
      planGeneration += 1;
      if (addedItem) selectTimelineItem(addedItem);
      status = hasUnsavedChanges() ? "dirty" : "saved";
      editError = "";
    } catch (error) {
      editError = error instanceof Error ? error.message : "素材をタイムラインへ追加できませんでした";
    }
  }

  function addAudioGainPoint(itemId: string, frame: number): void {
    const item = plan?.items.find((candidate) => candidate.id === itemId);
    if (!item || item.type !== "audio" || frame < 0 || frame > item.durationFrames) return;
    const value = audioAutomationGain(item.settings.gainPoints ?? [], frame);
    updateMediaTrim(() => upsertAudioGainPoint(plan!, itemId, {
      frame,
      value,
      interpolation: "linear",
    }));
  }

  function updateAudioGainPoint(itemId: string, index: number, point: AudioGainPointV2): void {
    updateMediaTrim(() => updateAudioGainPointEdit(plan!, itemId, index, point));
  }

  function removeAudioGainPoint(itemId: string, index: number): void {
    updateMediaTrim(() => removeAudioGainPointEdit(plan!, itemId, index));
  }

  function setZoomAnimation(itemId: string, animation?: ZoomAnimationV2): void {
    updateMediaTrim(() => {
      const next = structuredClone(plan!);
      const item = next.items.find((candidate) => candidate.id === itemId);
      if (!item || (item.type !== "video" && item.type !== "image")) return next;
      if (animation) {
        delete item.settings.zoom;
        item.settings.zoomAnimation = animation;
      }
      else delete item.settings.zoomAnimation;
      return parseV2(next);
    });
  }

  function updateMediaTrim(edit: () => EditPlanV2): void {
    if (!history || busyHistory) return;
    if (captionPlanMeasurementRequest) {
      pendingCaptionEdits.push(() => updateMediaTrim(edit));
      return;
    }
    editError = "";
    errorMessage = "";
    try {
      invalidateCaptionMeasurements(applyingPendingCaptionEdits);
      history = applyPlanEdit(history, edit());
      planGeneration += 1;
      status = hasUnsavedChanges() ? "dirty" : "saved";
    } catch (error) {
      editError = error instanceof Error ? error.message : "素材範囲を変更できませんでした";
    }
  }

  function selectTimelineItem(item: Item, additive = false): void {
    editError = "";
    const wasSelected = additive && selectedItemIds.includes(item.id);
    selectedItemIds = additive
      ? wasSelected
        ? selectedItemIds.filter((id) => id !== item.id)
        : [...selectedItemIds, item.id]
      : [item.id];
    const activeItemId = wasSelected
      ? selectedItemId === item.id
        ? selectedItemIds.at(-1)
        : selectedItemId
      : item.id;
    selectedItemId = activeItemId;
    speakerPresetNotice = undefined;
    voiceGenerationMessage = "";
    const activeItem = plan?.items.find((candidate) => candidate.id === activeItemId);
    if (!activeItem) {
      selectedItemSourceDurationFrames = undefined;
      itemMetadataRequestVersion += 1;
      return;
    }
    inspectorOpen = true;
    inspectorPanelExpanded = true;
    clampExpandedColumnWidths();
    previewMode = "clip";
    const requestVersion = ++itemMetadataRequestVersion;
    selectedItemSourceDurationFrames = undefined;
    if (activeItem.type === "video" || activeItem.type === "audio") {
      void loadTimelineItemMetadata(activeItem, requestVersion);
    }
  }

  async function closeInspector(): Promise<void> {
    inspectorOpen = false;
    if (selectedItemId) {
      document.querySelector<HTMLElement>("#timeline-scroll")?.dispatchEvent(
        new CustomEvent("timeline-focus-item", { detail: selectedItemId }),
      );
    }
    await tick();
    await tick();
    if (document.activeElement?.getAttribute("data-item-id") !== selectedItemId)
      document.querySelector<HTMLInputElement>("#playhead-frame")?.focus();
  }

  async function toggleAssetPanel(): Promise<void> {
    assetPanelExpanded = !assetPanelExpanded;
    clampExpandedColumnWidths();
    await tick();
    document.querySelector<HTMLButtonElement>("[data-testid='asset-browser-toggle']")?.focus();
  }

  async function toggleWideInspectorPanel(): Promise<void> {
    inspectorPanelExpanded = !inspectorPanelExpanded;
    clampExpandedColumnWidths();
    await tick();
    document.querySelector<HTMLButtonElement>("[data-testid='inspector-panel-toggle']")?.focus();
  }

  async function loadTimelineItemMetadata(
    item: VisualItemV2 | AudioItemV2,
    requestVersion: number,
  ): Promise<void> {
    try {
      const durationFrames = await resolveSourceDurationFrames(item.asset);
      if (requestVersion !== itemMetadataRequestVersion || selectedItemId !== item.id) return;
      selectedItemSourceDurationFrames = durationFrames;
    } catch {
      if (requestVersion === itemMetadataRequestVersion) selectedItemSourceDurationFrames = undefined;
    }
  }

  async function resolveSourceDurationFrames(assetPath: string): Promise<number> {
    const cached = sourceDurationFramesByAsset[assetPath];
    if (cached !== undefined) return cached;
    const metadata = await assetApi.metadata(assetPath);
    if (metadata.kind !== "video" && metadata.kind !== "audio") {
      throw new Error("動画・音声素材の尺を取得できませんでした。");
    }
    const durationFrames = secondsToFrames(metadata.durationSeconds, plan?.fps ?? 30);
    sourceDurationFramesByAsset = { ...sourceDurationFramesByAsset, [assetPath]: durationFrames };
    return durationFrames;
  }

  function deleteSelectedTimelineItem(): void {
    if (!plan || !selectedItemId) return;
    const selected = plan.items.find((item) => item.id === selectedItemId);
    if (!selected) return;
    const isLegacySceneBase = plan.legacyV1?.sceneWrappers.some((wrapper) => wrapper.baseItemId === selected.id) ?? false;
    applyTimelineEdit(() => deleteTimelineItem(plan!, selected.id, { cascadeLegacyWrapper: isLegacySceneBase }));
  }

  function selectAsset(entry?: AssetCatalogEntry): void {
    const requestVersion = ++assetMetadataRequestVersion;
    selectedAsset = entry;
    previewMode = entry ? "asset" : "composition";
    selectedAssetMetadata = undefined;
    assetMetadataError = "";
    assetMetadataLoading = Boolean(entry);
    if (entry) void loadSelectedAssetMetadata(entry, requestVersion);
  }

  async function loadSelectedAssetMetadata(
    entry: AssetCatalogEntry,
    requestVersion: number,
  ): Promise<void> {
    try {
      const metadata = await assetApi.metadata(entry.asset);
      if (requestVersion !== assetMetadataRequestVersion) return;
      selectedAssetMetadata = metadata;
      if (metadata.kind === "video" || metadata.kind === "audio") {
        sourceDurationFramesByAsset = {
          ...sourceDurationFramesByAsset,
          [metadata.asset]: secondsToFrames(metadata.durationSeconds, plan?.fps ?? 30),
        };
      }
    } catch (error) {
      if (requestVersion !== assetMetadataRequestVersion) return;
      assetMetadataError = error instanceof Error ? error.message : "素材情報を取得できませんでした";
    } finally {
      if (requestVersion === assetMetadataRequestVersion) assetMetadataLoading = false;
    }
  }

  function retryAssetMetadata(): void {
    if (!selectedAsset) return;
    const requestVersion = ++assetMetadataRequestVersion;
    selectedAssetMetadata = undefined;
    assetMetadataError = "";
    assetMetadataLoading = true;
    void loadSelectedAssetMetadata(selectedAsset, requestVersion);
  }

  function voiceAssetsInUndoHistory(): string[] {
    const snapshots = history ? [...history.past, history.present] : [];
    return [
      ...new Set(
        snapshots.flatMap((snapshot) =>
          snapshot.items.flatMap((item) =>
            item.type === "audio" && /^assets\/audio\/voice-[0-9a-f-]+\.wav$/.test(item.asset)
              ? [item.asset]
              : [],
          ),
        ),
      ),
    ];
  }

  async function savePlan(): Promise<void> {
    if (busyHistory) return;
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement && activeElement.closest(".inspector-dock")) {
      activeElement.blur();
    }
    while (pendingInspectorEdits.size > 0) {
      await Promise.all(pendingInspectorEdits);
    }
    if (busyHistory) return;
    if (captionPlacementRequest) {
      settleCaptionPlacementMeasurement(captionPlacementRequest.requestId, false);
      captionPlacementRequest = undefined;
      editError = "字幕配置の計測中だったため保存を中止しました。配置を確認してから、もう一度保存してください。";
      captionRollbackVersion += 1;
      previewRestoreVersion += 1;
      return;
    }
    if (captionPlanMeasurementRequest) {
      saveAfterCaptionMeasurement = true;
      return;
    }
    commitTitleDraft();
    invalidateCaptionMeasurements();
    if (!history || !hasUnsavedChanges()) return;
    const submittedPlan = clonePlanSnapshot(history.present);
    status = "saving";
    errorMessage = "";
    try {
      const snapshot = await api.save(submittedPlan, revision);
      history = replacePlanAfterSave(history, snapshot.plan);
      planGeneration += 1;
      savedPlan = clonePlanSnapshot(snapshot.plan);
      revision = snapshot.revision;
      title = snapshot.plan.title ?? "";
      status = "saved";
    } catch (error) {
      if (error instanceof EditorPlanApiError && error.conflict) {
        status = "conflict";
        errorMessage = error.message || "編集計画が更新されました。";
        return;
      }
      status = "error";
      errorMessage = error instanceof Error ? error.message : "編集計画を保存できませんでした";
    }
  }

  async function editorJobRequest(path: string, method = "GET", body?: unknown): Promise<Record<string, unknown>> {
    const response = await fetch(new URL(path, session.origin), {
      method,
      mode: "same-origin",
      credentials: "same-origin",
      headers: { "X-Editor-Token": session.token, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload: unknown = await response.json();
    if (!isRecord(payload)) throw new Error("書き出しAPIの応答形式が不正です");
    const result = payload;
    if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : `書き出しAPIエラー（HTTP ${response.status}）`);
    return result;
  }

  function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function parseRenderJob(value: unknown): RenderJobView {
    if (!isRecord(value) || typeof value.id !== "string" || typeof value.status !== "string" || typeof value.phase !== "string")
      throw new Error("書き出しjobの応答形式が不正です");
    const aspects: RenderJobView["aspects"] = {};
    if (value.aspects !== undefined) {
      if (!isRecord(value.aspects)) throw new Error("書き出しaspect状態の応答形式が不正です");
      for (const [aspect, rawState] of Object.entries(value.aspects)) {
        if ((aspect !== "landscape" && aspect !== "portrait") || !isRecord(rawState) || typeof rawState.status !== "string")
          throw new Error("書き出しaspect状態の応答形式が不正です");
        if (["phase", "output", "error"].some((key) => rawState[key] !== undefined && typeof rawState[key] !== "string"))
          throw new Error("書き出しaspect状態の応答形式が不正です");
        aspects[aspect] = {
          status: rawState.status,
          ...(typeof rawState.phase === "string" ? { phase: rawState.phase } : {}),
          ...(typeof rawState.output === "string" ? { output: rawState.output } : {}),
          ...(typeof rawState.error === "string" ? { error: rawState.error } : {}),
        };
      }
    }
    let cleanup: RenderJobView["cleanup"];
    if (value.cleanup !== undefined) {
      if (!isRecord(value.cleanup) || typeof value.cleanup.status !== "string")
        throw new Error("書き出しcleanup状態の応答形式が不正です");
      cleanup = { status: value.cleanup.status };
    }
    if (value.source !== undefined && typeof value.source !== "string") throw new Error("書き出しjobの応答形式が不正です");
    if (["error", "recoveryRequired", "recoveryProtected"].some((key) => value[key] !== undefined && typeof value[key] !== (key === "error" ? "string" : "boolean")))
      throw new Error("書き出しjobの応答形式が不正です");
    return {
      id: value.id,
      status: value.status,
      phase: value.phase,
      aspects,
      ...(typeof value.source === "string" ? { source: value.source } : {}),
      ...(typeof value.error === "string" ? { error: value.error } : {}),
      ...(typeof value.recoveryRequired === "boolean" ? { recoveryRequired: value.recoveryRequired } : {}),
      ...(typeof value.recoveryProtected === "boolean" ? { recoveryProtected: value.recoveryProtected } : {}),
      ...(cleanup ? { cleanup } : {}),
    };
  }

  function clearExportTimer(): void {
    if (exportTimer) clearTimeout(exportTimer);
    exportTimer = undefined;
  }

  function closeExport(): void {
    clearExportTimer();
    exportOpen = false;
  }

  async function pollExportJob(): Promise<void> {
    // A dead owner may be recovered by GET; an unknown owner is protected from that side effect.
    if (!exportOpen || !exportJob?.id || exportJob.recoveryProtected) return;
    clearExportTimer();
    if (exportPollAttempts >= maxExportPollAttempts) {
      exportMessage = "書き出し状態の更新が一定時間確認できません。ダイアログを閉じて再度開くと状態確認を再開します。";
      return;
    }
    exportPollAttempts += 1;
    try {
      const result = await editorJobRequest(`/api/render-jobs/${exportJob.id}`);
      if (!exportOpen) return;
      exportJob = parseRenderJob(result.job);
      // Stop after the recovery attempt if the GET still cannot verify the owner state.
      if (exportJob.recoveryRequired || exportJob.recoveryProtected) return;
      if (!exportJob.cleanup || !["complete", "failed"].includes(exportJob.cleanup.status)) {
        if (exportPollAttempts >= maxExportPollAttempts) {
          exportMessage = "書き出し状態の更新が一定時間確認できません。ダイアログを閉じて再度開くと状態確認を再開します。";
          return;
        }
        const delay = Math.min(5000, 700 * 2 ** Math.min(exportPollAttempts - 1, 3));
        exportTimer = setTimeout(() => void pollExportJob(), delay);
      }
    } catch (error) {
      if (!exportOpen) return;
      exportMessage = error instanceof Error ? error.message : "書き出し状態を取得できませんでした";
    }
  }

  async function openExport(): Promise<void> {
    clearExportTimer();
    exportOpen = true;
    exportStartSeconds = 0;
    exportEndSeconds = durationFrames / (plan?.fps ?? 30);
    exportMessage = "";
    exportPollAttempts = 0;
    try {
      const active = await editorJobRequest("/api/render-jobs/active");
      if (!exportOpen) return;
      if (!Object.hasOwn(active, "job")) throw new Error("書き出しactive応答にjobがありません");
      if (active.job !== undefined && active.job !== null) {
        exportJob = parseRenderJob(active.job);
        if (!exportJob.recoveryProtected) void pollExportJob();
      } else {
        exportJob = null;
      }
    } catch (error) {
      if (!exportOpen) return;
      exportMessage = error instanceof Error ? error.message : "書き出し状態を復元できませんでした";
    }
  }

  function toggleExportAspect(aspect: Aspect, checked: boolean): void {
    exportAspects = checked ? [...new Set([...exportAspects, aspect])] : exportAspects.filter((item) => item !== aspect);
  }

  async function startExport(): Promise<void> {
    if (!exportAspects.length || exportBusy || !history) return;
    if (!exportRangeValid) {
      exportMessage = "書き出し範囲は動画尺内で、開始秒より後の終了秒を指定してください";
      return;
    }
    exportBusy = true;
    exportMessage = "";
    try {
      if (captionPlanMeasurementRequest || captionPlacementRequest) {
        const measured = await waitForCaptionMeasurements();
        if (!measured) throw new Error("字幕の計測が完了しなかったため、書き出しを中止しました。編集内容を確認してから再試行してください。");
      }
      if (hasUnsavedChanges()) {
        await savePlan();
        if (status !== "saved") throw new Error(errorMessage || "保存できなかったため、書き出しを開始しませんでした");
      }
      const preflight = await editorJobRequest("/api/render-jobs/preflight", "POST", { revision, aspects: exportAspects });
      if (!preflight.revisionMatches) throw new Error("編集計画のrevisionが変わりました。再読み込みしてから書き出してください");
      if (preflight.activeJob) {
        exportJob = parseRenderJob(preflight.activeJob);
        if (!exportJob.recoveryProtected) void pollExportJob();
        throw new Error("この作品の書き出しjobはすでに実行中です");
      }
      const outputs = preflight.outputs as Record<Aspect, { exists: boolean; path: string }>;
      const policies: Partial<Record<Aspect, "overwrite" | "skip">> = {};
      for (const aspect of exportAspects) {
        const output = outputs[aspect];
        policies[aspect] = output.exists && !window.confirm(`${output.path} はすでにあります。上書きしますか？`) ? "skip" : "overwrite";
      }
      if (Object.values(policies).every((policy) => policy === "skip")) throw new Error("すべての画角が拒否されたため、jobを作成しませんでした");
      const started = await editorJobRequest("/api/render-jobs", "POST", {
        revision,
        aspects: policies,
        observedOutputs: Object.fromEntries(exportAspects.map((aspect) => [aspect, outputs[aspect].exists])),
        range: { startSeconds: exportStartSeconds, endSeconds: exportEndSeconds },
      });
      exportJob = parseRenderJob(started.job);
      exportPollAttempts = 0;
      void pollExportJob();
    } catch (error) {
      exportMessage = error instanceof Error ? error.message : "書き出しを開始できませんでした";
    } finally {
      exportBusy = false;
    }
  }

  async function cancelExport(): Promise<void> {
    if (!exportJob?.id) return;
    try {
      clearExportTimer();
      const result = await editorJobRequest(`/api/render-jobs/${exportJob.id}/cancel`, "POST", {});
      exportJob = parseRenderJob(result.job);
      exportPollAttempts = 0;
      void pollExportJob();
    } catch (error) {
      exportMessage = error instanceof Error ? error.message : "キャンセルできませんでした";
    }
  }

  function exportJobLabel(job: RenderJobView): string {
    const states = Object.values(job.aspects).map((aspect) => aspect?.status);
    if (job.cleanup?.status === "failed") return "後片付け失敗";
    if (job.cleanup?.status === "complete" && states.some((value) => value === "succeeded") && states.some((value) => value === "failed" || value === "cancelled")) return "一部成功";
    if (job.status === "succeeded" && job.cleanup?.status === "complete") return "完了";
    if (job.cleanup?.status === "complete" && job.status === "failed") return "失敗";
    if (job.cleanup?.status === "complete" && job.status === "cancelled") return "キャンセル済み";
    if (["succeeded", "failed", "cancelled"].includes(job.status)) return "後片付け中";
    return job.phase;
  }

  async function refreshPlanSnapshot(): Promise<void> {
    const snapshot = await api.load();
    if (!history) return;
    history = replacePlanAfterSave(history, snapshot.plan);
    savedPlan = clonePlanSnapshot(snapshot.plan);
    revision = snapshot.revision;
    title = snapshot.plan.title ?? "";
    planGeneration += 1;
    status = "saved";
    speakerPresetNotice = undefined;
    voiceGenerationMessage = "";
  }

  async function generateCaptionVoice(sourceCaptionId: string, metadata: VoiceGenerationMetadataV2): Promise<void> {
    if (!history || busyHistory || voiceGenerationBusy || voiceGenerationWaitingForMeasurement) return;
    const caption = history.present.items.find((item) => item.id === sourceCaptionId && item.type === "caption");
    if (!caption) return;
    voiceGenerationMessage = "";
    speakerPresetNotice = undefined;
    let submittedMetadata = metadata;
    try {
      if (captionPlanMeasurementRequest || captionPlacementRequest) {
        voiceGenerationWaitingForMeasurement = true;
        const measured = await waitForCaptionMeasurements();
        voiceGenerationWaitingForMeasurement = false;
        if (!measured) {
          voiceGenerationMessage = "字幕の計測が完了しなかったため、音声生成を中止しました。編集内容を確認してから再試行してください。";
          return;
        }
      }
      if (hasUnsavedChanges()) {
        await savePlan();
        if (status !== "saved") return;
      }
      voiceGenerationBusy = true;
      const current = history!.present;
      const currentCaption = current.items.find(
        (item) => item.id === sourceCaptionId && item.type === "caption",
      );
      if (currentCaption?.type !== "caption") return;
      submittedMetadata = {
        ...(currentCaption.settings.voiceGeneration ?? metadata),
        text: currentCaption.settings.narrationText ?? currentCaption.settings.text,
      };
      const linkedAudio = current.items.find((item) => item.type === "audio" && item.sourceCaptionId === sourceCaptionId);
      const trackId = current.tracks.find((candidate) => candidate.id === linkedAudio?.trackId && candidate.type === "audio")?.id
        ?? current.tracks.find((candidate) => candidate.id === "audio-voice" && candidate.type === "audio")?.id
        ?? "audio-voice";
      const snapshot = await voiceApi.generate({
        revision,
        sourceCaptionId,
        trackId,
        metadata: submittedMetadata,
        preserveAssets: voiceAssetsInUndoHistory(),
      });
      history = applyPlanEdit(history!, snapshot.plan);
      savedPlan = clonePlanSnapshot(snapshot.plan);
      revision = snapshot.revision;
      planGeneration += 1;
      pendingVoiceAdoption = undefined;
      voiceGenerationMessage = "音声を生成し、ナレーショントラックへ配置しました。";
      status = "saved";
    } catch (error) {
      if (error instanceof EditorVoiceApiError && error.conflict && error.asset) {
        pendingVoiceAdoption = { sourceCaptionId, asset: error.asset, metadata: submittedMetadata };
        await refreshPlanSnapshot().catch(() => undefined);
        voiceGenerationMessage = "生成後に編集計画が更新されました。WAVは保持されています。最新計画へ読み込んだ後、WAVを採用してください。";
      } else if (error instanceof EditorVoiceApiError && error.conflict) {
        await refreshPlanSnapshot().catch(() => undefined);
        voiceGenerationMessage = "生成前に編集計画が更新されました。変更を読み込み、もう一度生成してください。";
      } else {
        voiceGenerationMessage = error instanceof Error ? error.message : "音声生成に失敗しました。";
      }
    } finally {
      voiceGenerationWaitingForMeasurement = false;
      settledCaptionPlanMeasurements.clear();
      settledCaptionPlacementMeasurements.clear();
      voiceGenerationBusy = false;
    }
  }

  async function adoptPendingVoice(): Promise<void> {
    if (!pendingVoiceAdoption || voiceGenerationBusy || voiceGenerationWaitingForMeasurement) return;
    speakerPresetNotice = undefined;
    if (captionPlanMeasurementRequest || captionPlacementRequest) {
      voiceGenerationWaitingForMeasurement = true;
      const measured = await waitForCaptionMeasurements();
      voiceGenerationWaitingForMeasurement = false;
      if (!measured) {
        settledCaptionPlanMeasurements.clear();
        settledCaptionPlacementMeasurements.clear();
        voiceGenerationMessage = "字幕の計測が完了しなかったため、WAVの採用を中止しました。編集内容を確認してから再試行してください。";
        return;
      }
      settledCaptionPlanMeasurements.clear();
      settledCaptionPlacementMeasurements.clear();
    }
    if (hasUnsavedChanges()) {
      await savePlan();
      if (status !== "saved") {
        voiceGenerationMessage = "未保存の編集を採用前に保存できませんでした。編集とWAVは保持されています。保存競合を解決してから再採用してください。";
        return;
      }
    }
    voiceGenerationBusy = true;
    voiceGenerationMessage = "";
    try {
      const snapshot = await voiceApi.adopt({
        revision,
        sourceCaptionId: pendingVoiceAdoption.sourceCaptionId,
        asset: pendingVoiceAdoption.asset,
        metadata: pendingVoiceAdoption.metadata,
        preserveAssets: voiceAssetsInUndoHistory(),
      });
      if (!history) return;
      history = applyPlanEdit(history, snapshot.plan);
      savedPlan = clonePlanSnapshot(snapshot.plan);
      revision = snapshot.revision;
      pendingVoiceAdoption = undefined;
      planGeneration += 1;
      status = "saved";
      voiceGenerationMessage = "保持されていたWAVをナレーショントラックへ採用しました。";
    } catch (error) {
      if (error instanceof EditorVoiceApiError && error.conflict) {
        await refreshPlanSnapshot().catch(() => undefined);
        voiceGenerationMessage = "採用中に編集計画が更新されました。WAVは保持されています。再度採用してください。";
      } else {
        voiceGenerationMessage = error instanceof Error ? error.message : "生成済みWAVを採用できませんでした。";
      }
    } finally {
      voiceGenerationBusy = false;
      settledCaptionPlacementMeasurements.clear();
    }
  }
</script>

<svelte:head>
  <title>{plan?.title ? `${plan.title} — Video Studio` : "Video Studio — 編集画面"}</title>
</svelte:head>

  <main class:compact={layoutMode === "compact"}>
  <header class="topbar">
    <a class="brand" href="/" aria-label="Video Studio 旧編集画面へ">
      <span class="mark">V</span>
      <span>VIDEO <strong>STUDIO</strong></span>
    </a>
    <div class="project-heading">
      <label class="eyebrow" for="project-title">作品名</label>
      <input id="project-title" value={title} oninput={updateTitle} onblur={commitTitleDraft} disabled={!plan || status === "saving" || status === "conflict" || voiceGenerationBusy || voiceGenerationWaitingForMeasurement} />
      <span class="project-id">{session.projectId}</span>
    </div>
    <div class="actions">
      <span class="status" role="status" aria-live="polite" class:warning={status === "dirty" || status === "error" || status === "conflict"}>
        <span class="status-dot" aria-hidden="true"></span>{statusLabels[status]}
      </span>
      <button
        class="history-button"
        type="button"
        aria-label="元に戻す"
        title="Undo"
        disabled={undoDisabled}
        onclick={undoEdit}
      >Undo</button>
      <button
        class="history-button"
        type="button"
        aria-label="やり直す"
        title="Redo"
        disabled={redoDisabled}
        onclick={redoEdit}
      >Redo</button>
      <details class="shortcut-help">
        <summary aria-label="キーボードショートカット" title="キーボードショートカット">⌨</summary>
        <div class="shortcut-list">
          <h2>キーボードショートカット</h2>
          <dl>
            <dt><kbd>Space</kbd></dt><dd>プレビュー再生 / 停止</dd>
            <dt><kbd>W</kbd></dt><dd>タイムラインの先頭へ移動</dd>
            <dt><kbd>Backspace</kbd> / <kbd>Delete</kbd></dt><dd>選択クリップを削除</dd>
            <dt><kbd>S</kbd></dt><dd>選択クリップを再生ヘッド位置で分割</dd>
            <dt><kbd>⌘ S</kbd></dt><dd>保存</dd>
            <dt><kbd>⌘ Z</kbd></dt><dd>元に戻す</dd>
            <dt><kbd>⌘ ⇧ Z</kbd></dt><dd>やり直す</dd>
          </dl>
        </div>
      </details>
      <button class="save-button" type="button" disabled={!isDirty || status === "loading" || status === "saving" || status === "conflict"} onclick={savePlan}>
        {status === "saving" ? "保存中…" : "保存"}
      </button>
      <button class="export-button" type="button" disabled={status === "loading" || status === "saving" || status === "conflict"} onclick={openExport}>書き出し</button>
      {#if plan}<SpeakerPresets {plan} {voiceApi} disabled={status === "loading" || status === "saving" || status === "conflict" || voiceGenerationBusy || captionPlanMeasurementRequest !== undefined} onChange={updateSpeakerPresets} />{/if}
    </div>
  </header>

  {#if exportOpen}
    <div class="export-backdrop" role="presentation" onclick={(event) => { if (event.target === event.currentTarget) closeExport(); }}>
      <dialog open class="export-dialog" aria-labelledby="export-title">
        <header><div><p class="eyebrow">EXPORT</p><h2 id="export-title">動画を書き出す</h2></div><button type="button" aria-label="閉じる" onclick={closeExport}>閉じる</button></header>
        {#if !exportJob || ["succeeded", "failed", "cancelled"].includes(exportJob.status) && exportJob.cleanup?.status === "complete"}
          <fieldset class="export-aspects" disabled={exportBusy}>
            <legend>出力する画角</legend>
            {#each ["landscape", "portrait"] as aspect}
              <label><input type="checkbox" checked={exportAspects.includes(aspect as Aspect)} onchange={(event) => toggleExportAspect(aspect as Aspect, event.currentTarget.checked)} />{aspect === "landscape" ? "横 16:9" : "縦 9:16"}</label>
            {/each}
          </fieldset>
          <fieldset class="export-range" disabled={exportBusy}>
            <legend>書き出す範囲（秒）</legend>
            <label>開始 <input aria-label="書き出し開始秒" type="number" min="0" max={exportEndSeconds} step={1 / (plan?.fps ?? 30)} bind:value={exportStartSeconds} /> 秒</label>
            <label>終了 <input aria-label="書き出し終了秒" type="number" min={exportStartSeconds + 1 / (plan?.fps ?? 30)} max={exportDurationSeconds} step={1 / (plan?.fps ?? 30)} bind:value={exportEndSeconds} /> 秒</label>
            <span>全尺: {exportDurationSeconds.toFixed(2)} 秒</span>
          </fieldset>
          <p class="export-hint">未保存の編集は開始前に保存します。既存ファイルがある場合は画角ごとに上書きを確認します。</p>
          <button class="export-button" type="button" disabled={!exportAspects.length || !exportRangeValid || exportBusy} onclick={startExport}>{exportBusy ? "準備中…" : "書き出し開始"}</button>
        {/if}
        {#if exportMessage}<p class="error" role="alert">{exportMessage}</p>{/if}
        {#if exportJob}
          <div class="export-progress" aria-live="polite">
            <div class="export-job-heading"><strong>{exportJobLabel(exportJob)}</strong><span>{exportJob.source === "cli" ? "CLI" : exportJob.source === "editor" ? "エディター" : "書き出し"} · {exportJob.id}</span></div>
            {#if exportJob.recoveryRequired || exportJob.recoveryProtected}<p role="status">異常終了したjobの回復確認が必要です。安全のため状態を保護しています。</p>{/if}
            {#each ["landscape", "portrait"] as aspect}
              {@const item = exportJob.aspects[aspect as Aspect]}
              {#if item}
                <div class="export-aspect-state"><strong>{aspect === "landscape" ? "横 16:9" : "縦 9:16"}</strong><span>{item.status}{item.phase && item.phase !== item.status ? ` · ${item.phase}` : ""}</span>{#if item.output}<code>{item.output}</code>{/if}{#if item.error}<p>{item.error}</p>{/if}</div>
              {/if}
            {/each}
            {#if exportJob.error}<p class="error" role="alert">{exportJob.error}</p>{/if}
            <p class="cleanup-state">一時ファイルの後片付け: {exportJob.cleanup?.status ?? "未開始"}</p>
            {#if !["succeeded", "failed", "cancelled"].includes(exportJob.status) && !exportJob.recoveryRequired && !exportJob.recoveryProtected}<button type="button" class="cancel-export" onclick={cancelExport}>キャンセル</button>{/if}
          </div>
        {/if}
      </dialog>
    </div>
  {/if}

  {#if notice}
    <aside class="development-notice" role="note">{notice}</aside>
  {/if}

  {#if status === "loading" || errorMessage}
  <section class="workspace" aria-label="編集状態">
    {#if status === "loading"}<p class="message" role="status">編集計画を読み込んでいます…</p>{/if}
    {#if errorMessage}
      <div class="error" role="alert">
        <p>{errorMessage}</p>
        {#if status === "conflict"}
          <p class="conflict-guidance">ページを再読み込みして最新の編集計画を取得してください。</p>
          <button type="button" class="reload-button" onclick={() => window.location.reload()}>再読み込み</button>
        {/if}
      </div>
    {/if}
  </section>
  {/if}

  {#if plan}
    <div
      class="editor-upper-row"
      data-testid="editor-upper-row"
      style={`--asset-column: ${assetPanelExpanded ? `${assetColumnWidth}px` : "48px"}; --inspector-column: ${inspectorPanelExpanded ? `${inspectorColumnWidth}px` : "48px"}; --preview-min-width: ${previewMinWidth}px`}
    >
      <AssetBrowser
        api={assetApi}
        {layoutMode}
        wideExpanded={assetPanelExpanded}
        onToggleWide={toggleAssetPanel}
        selectedAssetPath={selectedAsset?.asset}
        tracks={plan.tracks}
        canAddSelectedAsset={Boolean(
          selectedAsset && selectedAssetMetadata?.asset === selectedAsset.asset && !assetMetadataLoading,
        )}
        onSelect={selectAsset}
        onAddToTimeline={addSelectedAsset}
      />
      <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
      <div class="column-resize-handle" data-testid="asset-column-resize" role="separator" aria-orientation="vertical" aria-label="素材パネルの幅" aria-controls="asset-browser-content" aria-valuemin={assetPanelExpanded ? 220 : 48} aria-valuemax="480" aria-valuenow={assetPanelExpanded ? assetColumnWidth : 48} tabindex="0" onkeydown={(event) => resizeColumnFromKeyboard("asset", event)} onpointerdown={(event) => startColumnResize("asset", event)} onpointermove={updateColumnResize} onpointerup={finishColumnResize} onpointercancel={finishColumnResize} onlostpointercapture={finishColumnResize}><span aria-hidden="true"></span></div>
      <div class="preview-column" data-testid="preview-column">
        {#if previewMode === "clip"}
          <div class="preview-layer clip-preview-layer" data-testid="clip-preview-layer">
            <Preview
              {api}
              {plan}
              {durationFrames}
              {playheadFrame}
              mode="clip"
              active={true}
              onEditorKeydown={handleEditorKeydown}
              sharedAspect={captionAspect}
              selectedItemId={selectedItemId}
              soloTrackIds={activeSoloTrackIds}
              {sendPreviewMessage}
              onCaptionPlacement={updateCaptionPlacement}
              onCaptionMetrics={(itemId, aspect, boxHeight, placement, planSnapshot, generation) => updateCaptionMeasurement(itemId, aspect, boxHeight, placement, planSnapshot, generation)}
              onCaptionPlacementMeasured={commitMeasuredCaptionPlacement}
              onCaptionPlacementRejected={rejectCaptionPlacement}
              {previewRestoreVersion}
              onAspectChange={(aspect) => (captionAspect = aspect)}
              {captionPlacementRequest}
              {planGeneration}
              onSeek={(frame) => seekToFrame(frame, "clip")}
            />
          </div>
        {/if}
        {#if previewMode === "asset" && selectedAsset}
          <div class="preview-layer asset-preview-layer" data-testid="asset-preview-layer">
            {#key selectedAsset.asset}
              <AssetPreview
                token={session.token}
                entry={selectedAsset}
                metadata={selectedAssetMetadata}
                metadataLoading={assetMetadataLoading}
                metadataError={assetMetadataError}
                onRetryMetadata={retryAssetMetadata}
                onReturnToTimeline={() => (previewMode = "composition")}
              />
            {/key}
          </div>
        {/if}
        <div
          class="preview-layer composition-preview-layer"
          class:inactive={previewMode !== "composition"}
          data-testid="composition-preview-layer"
          aria-hidden={previewMode !== "composition" ? "true" : undefined}
          inert={previewMode !== "composition"}
        >
          <Preview
            {api}
            {plan}
            {durationFrames}
            {playheadFrame}
            mode="composition"
            active={previewMode === "composition"}
            onEditorKeydown={handleEditorKeydown}
            sharedAspect={captionAspect}
            selectedItemId={selectedItemId}
            soloTrackIds={activeSoloTrackIds}
            {sendPreviewMessage}
            onCaptionPlacement={updateCaptionPlacement}
            onCaptionMetrics={(itemId, aspect, boxHeight, placement, planSnapshot, generation) => updateCaptionMeasurement(itemId, aspect, boxHeight, placement, planSnapshot, generation)}
            onCaptionPlacementMeasured={commitMeasuredCaptionPlacement}
            onCaptionPlacementRejected={rejectCaptionPlacement}
            {previewRestoreVersion}
            {captionPlanMeasurementRequest}
            onCaptionPlanMeasured={commitCaptionPlanMeasurement}
            onCaptionPlanMeasurementRejected={(requestId, message) => {
              if (captionPlanMeasurementRequest?.requestId !== requestId) return;
              settleCaptionPlanMeasurement(requestId, false);
              captionPlanMeasurementRequest = undefined;
              if (captionPlacementRequest)
                settleCaptionPlacementMeasurement(captionPlacementRequest.requestId, false);
              captionPlacementRequest = undefined;
              discardPendingCaptionEdits();
              saveAfterCaptionMeasurement = false;
              editError = message;
              captionRollbackVersion += 1;
            }}
            onAspectChange={(aspect) => (captionAspect = aspect)}
            captionPlacementRequest={previewMode === "clip" ? undefined : captionPlacementRequest}
            {planGeneration}
            onSeek={(frame) => seekToFrame(frame, "composition")}
          />
        </div>
      </div>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
      <div class="column-resize-handle" data-testid="inspector-column-resize" role="separator" aria-orientation="vertical" aria-label="クリップ設定パネルの幅" aria-controls="inspector-dock" aria-valuemin={inspectorPanelExpanded ? 240 : 48} aria-valuemax="480" aria-valuenow={inspectorPanelExpanded ? inspectorColumnWidth : 48} tabindex="0" onkeydown={(event) => resizeColumnFromKeyboard("inspector", event)} onpointerdown={(event) => startColumnResize("inspector", event)} onpointermove={updateColumnResize} onpointerup={finishColumnResize} onpointercancel={finishColumnResize} onlostpointercapture={finishColumnResize}><span aria-hidden="true"></span></div>
      <aside
        id="inspector-dock"
        class="inspector-dock"
        data-testid="inspector-dock"
        aria-label="選択アイテムの設定"
        style={layoutMode === "compact" ? "position: absolute" : undefined}
        hidden={layoutMode === "compact" && !inspectorOpen}
      >
        <Inspector
          {plan}
          {layoutMode}
          wideExpanded={inspectorPanelExpanded}
          onToggleWide={toggleWideInspectorPanel}
          {selectedItemId}
          dockOpen={inspectorOpen}
          onClose={closeInspector}
          captionMeasurement={captionMeasurements[`${captionAspect}:${selectedItemId ?? ""}`]}
          {playheadFrame}
          {editError}
          {captionRollbackVersion}
          editingDisabled={busyHistory}
          assetPreviewActive={previewMode === "asset"}
          sourceDurationFrames={selectedItemSourceDurationFrames}
          onSetDurationFrames={(itemId, frames) => trackInspectorEdit(resizeTimelineItemFromUi(itemId, frames))}
          onSetPlaybackSpeed={updateMediaPlaybackSpeed}
          onSetPitchPreservation={updateMediaPitchPreservation}
          onSetTransitionType={updateTransitionType}
          onSetTransitionTargetTrack={updateTransitionTargetTrack}
          onSetTransitionDurationFrames={updateTransitionDuration}
          onSetTransitionAudioCrossfade={updateTransitionAudioCrossfade}
          onSetSceneTransition={updateSceneTransition}
          onSetEffectSettings={updateEffectSettings}
          onEffectSettingsError={setEffectSettingsError}
          onDeleteItem={deleteSelectedTimelineItem}
          onSetSourceStartFrame={(itemId, frame) => trackInspectorEdit(updateMediaSourceStart(itemId, frame))}
          onSetSourceEndFrame={(itemId, frame) => trackInspectorEdit(updateMediaSourceEnd(itemId, frame))}
          onSetAudioFadeFrames={updateAudioFade}
          onAddAudioGainPoint={addAudioGainPoint}
          onUpdateAudioGainPoint={updateAudioGainPoint}
          onRemoveAudioGainPoint={removeAudioGainPoint}
          onSetZoomAnimation={setZoomAnimation}
          {captionAspect}
          onSetCaptionText={updateCaptionText}
          onSetCaptionNarrationText={updateCaptionNarrationText}
          onSetCaptionVoiceGeneration={updateCaptionVoiceGeneration}
          onApplySpeakerPreset={applySpeakerPresetToCaption}
          captionPlanMeasurementBusy={captionPlanMeasurementRequest !== undefined}
          {speakerPresetNotice}
          {voiceEngines}
          {voiceGenerationBusy}
          {voiceGenerationMessage}
          pendingVoiceAdoption={pendingVoiceAdoption?.sourceCaptionId === selectedItemId}
          onGenerateVoice={generateCaptionVoice}
          onAdoptVoice={adoptPendingVoice}
          onSetCaptionPlacement={updateCaptionPlacementFromInspector}
          onSetCommonStyle={updateCommonCaptionStyle}
          onSetCommonCaptionStyleValue={updateCommonCaptionStyleValue}
          onSetCaptionStyleValue={updateCaptionStyleValue}
        />
      </aside>
    </div>
    {#if audioClippingWarning}
      <aside
        class="audio-clipping-warning"
        data-testid="audio-clipping-warning"
        role="status"
        aria-live="polite"
        aria-label="音声クリッピングの注意"
      >
        一部の区間で設定音量の合計が基準値を超えており、音割れが起きる可能性があります。トラックとクリップの音量を確認してください。
      </aside>
    {/if}
    <Timeline
      {plan}
      {getTimelineThumbnail}
      {durationFrames}
      {selectedItemId}
      {selectedItemIds}
      {playheadFrame}
      editingDisabled={busyHistory}
      onSelect={selectTimelineItem}
      onAddCaption={addCaption}
      onAddEffect={addEffect}
      onAddTransition={addTransition}
      onSplitItem={splitTimelineItemFromUi}
      onTrimGap={trimGapFromUi}
      onLinkItems={linkTimelineItemsFromUi}
      onUnlinkItem={unlinkTimelineItemFromUi}
      onSeek={(frame, mode) => seekToFrame(frame, mode)}
      onMoveItem={moveTimelineItemFromUi}
      onResizeItem={resizeTimelineItemFromUi}
      onSetSourceStartFrame={updateMediaSourceStart}
      soloTrackIds={activeSoloTrackIds}
      onToggleSolo={toggleSoloTrack}
      onSetAudioTrackGain={setAudioTrackGain}
      {audioGainResetVersion}
      onToggleAudioTrackMute={toggleAudioTrackMute}
      onToggleLock={toggleTrackLock}
      onToggleVisibility={toggleTrackVisibility}
    />
  {/if}
</main>

<style>
  :global(*) { box-sizing: border-box; }
  :global(body) { margin: 0; background: #10130f; color: #edf0e9; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }

  main { min-height: 100vh; background: radial-gradient(ellipse at 72% 68%, rgb(133 191 81 / 9%), transparent 46%), #10130f; }
  .topbar { display: flex; min-height: 64px; align-items: center; gap: 28px; border-bottom: 1px solid #2a3029; padding: 0 24px; }
  .development-notice { border-bottom: 1px solid #655337; padding: 10px 24px; background: #30291e; color: #f2d9a7; font-size: 12px; text-align: center; }
  .audio-clipping-warning { margin: 12px 18px 0; border: 1px solid #775c36; border-radius: 6px; padding: 10px 14px; background: #30271a; color: #f2d9a7; font-size: 12px; }
  .brand { display: inline-flex; align-items: center; gap: 10px; color: inherit; font-size: 12px; font-weight: 800; letter-spacing: 0.09em; text-decoration: none; white-space: nowrap; }
  .brand strong { color: #b8eb70; }
  .mark { display: grid; width: 28px; height: 28px; place-items: center; background: #b8eb70; color: #10130f; font-size: 17px; letter-spacing: 0; }
  .project-heading { display: grid; gap: 3px; min-width: 0; }
  .project-heading input { width: clamp(180px, 22vw, 320px); border: 1px solid transparent; padding: 2px 0; background: transparent; color: #edf0e9; font-size: 14px; font-weight: 650; }
  .project-heading input:focus { border-color: #b8eb70; }
  .project-id { color: #899386; font-size: 10px; }
  .eyebrow { margin: 0; color: #9ca69a; font-size: 10px; font-weight: 700; letter-spacing: 0.13em; }
  .actions { display: flex; align-items: center; gap: 8px; margin-left: auto; }
  .status { display: inline-flex; align-items: center; gap: 7px; color: #c3c9bf; font-size: 12px; white-space: nowrap; }
  .status-dot { width: 7px; height: 7px; border-radius: 50%; background: #b8eb70; }
  .status.warning .status-dot { background: #f1a889; }
  .history-button { border: 1px solid #394237; border-radius: 5px; padding: 8px 10px; background: #1b211a; color: #d6decf; font: inherit; font-size: 11px; font-weight: 650; cursor: pointer; }
  .history-button:hover:not(:disabled) { border-color: #809768; }
  .history-button:disabled { color: #747d70; cursor: default; opacity: .6; }
  .shortcut-help { position: relative; }
  .shortcut-help summary { display: grid; width: 34px; height: 34px; place-items: center; border: 1px solid #394237; border-radius: 5px; color: #d6decf; cursor: pointer; list-style: none; }
  .shortcut-help summary::-webkit-details-marker { display: none; }
  .shortcut-help summary:hover, .shortcut-help[open] summary { border-color: #809768; }
  .shortcut-list { position: absolute; z-index: 5; top: calc(100% + 8px); right: 0; width: 260px; padding: 14px; border: 1px solid #394237; border-radius: 7px; background: #1b211a; box-shadow: 0 12px 28px #0008; }
  .shortcut-list h2 { margin: 0 0 12px; color: #e9f0e3; font-size: 13px; }
  .shortcut-list dl { display: grid; grid-template-columns: 92px 1fr; gap: 10px 12px; margin: 0; color: #b9c2b2; font-size: 11px; }
  .shortcut-list dt, .shortcut-list dd { margin: 0; }
  .shortcut-list kbd { color: #e9f0e3; font: inherit; font-weight: 700; }
  .save-button, .reload-button { border: 1px solid #a8d861; border-radius: 5px; padding: 9px 15px; background: #b8eb70; color: #17200f; font: inherit; font-size: 12px; font-weight: 700; cursor: pointer; }
  .export-button { border: 1px solid #a8d861; border-radius: 5px; padding: 9px 15px; background: transparent; color: #d9f3b3; font: inherit; font-size: 12px; font-weight: 700; cursor: pointer; }
  .export-button:disabled { border-color: #30382c; color: #777f73; cursor: default; }
  .save-button:disabled { border-color: #30382c; background: #252c22; color: #777f73; cursor: default; }
  .workspace { width: min(980px, calc(100% - 48px)); margin: 16px auto 0; border: 1px solid #2d352c; border-radius: 8px; padding: 14px 20px; background: #171b17; box-shadow: 0 22px 70px rgb(0 0 0 / 22%); }
  .editor-upper-row { position: relative; display: grid; width: calc(100% - 48px); min-height: clamp(500px, calc(62vh + 140px), 850px); grid-template-columns: var(--asset-column) 12px minmax(var(--preview-min-width), 1fr) 12px var(--inspector-column); align-items: stretch; margin: 12px auto 0; }
  .column-resize-handle { display: grid; min-width: 0; place-items: center; cursor: col-resize; touch-action: none; user-select: none; }
  .column-resize-handle span { width: 3px; height: 42px; border-radius: 2px; background: #596352; }
  .column-resize-handle:hover span, .column-resize-handle:focus-visible span { background: #b8eb70; }
  .column-resize-handle:focus-visible { outline: 2px solid #b8eb70; outline-offset: -2px; }
  .preview-column { display: grid; min-width: 0; }
  .preview-layer { grid-area: 1 / 1; min-width: 0; }
  .preview-layer.inactive { visibility: hidden; pointer-events: none; }
  .inspector-dock { min-width: 0; width: 100%; }
  .inspector-dock[hidden] { display: none; }
  input { width: 100%; border: 1px solid #394237; border-radius: 5px; padding: 12px; background: #111510; color: #edf0e9; font: inherit; font-size: 14px; outline: none; }
  input:focus { border-color: #b8eb70; box-shadow: 0 0 0 2px rgb(184 235 112 / 15%); }
  input:disabled { color: #9da49a; }
  .message { margin: 6px 0 0; color: #9da69a; font-size: 12px; line-height: 1.6; }
  .error { margin-top: 20px; border-left: 3px solid #ef987f; padding: 10px 12px; background: #281d19; color: #ffd5c8; font-size: 12px; line-height: 1.6; }
  .error p { margin: 0; }
  .error .conflict-guidance { margin-top: 8px; }
  .reload-button { margin-top: 10px; border-color: #805342; padding: 6px 10px; background: #4a3026; color: #ffe1d6; }
  .export-backdrop { position: fixed; z-index: 20; inset: 0; display: grid; place-items: center; padding: 20px; background: rgb(0 0 0 / 68%); }
  .export-dialog { width: min(560px, 100%); max-height: min(80vh, 760px); overflow: auto; border: 1px solid #47513f; border-radius: 10px; padding: 20px; background: #171b17; color: inherit; box-shadow: 0 24px 90px rgb(0 0 0 / 55%); }
  .export-dialog > header { display: flex; align-items: start; justify-content: space-between; gap: 16px; border-bottom: 1px solid #2a3029; padding-bottom: 14px; }
  .export-dialog h2 { margin: 6px 0 0; font-size: 20px; }
  .export-dialog > header button, .cancel-export { border: 1px solid #394237; border-radius: 5px; padding: 8px 10px; background: #1b211a; color: #d6decf; font: inherit; cursor: pointer; }
  .export-aspects { display: flex; flex-wrap: wrap; gap: 14px; margin: 18px 0 10px; border: 1px solid #30382c; border-radius: 6px; padding: 12px; }
  .export-aspects legend { padding: 0 5px; color: #c5ccc1; font-size: 12px; }
  .export-aspects label { display: inline-flex; align-items: center; gap: 8px; color: #e2e8dc; font-size: 13px; }
  .export-aspects input { width: auto; accent-color: #b8eb70; }
  .export-range { display: flex; flex-wrap: wrap; align-items: end; gap: 12px; margin: 12px 0; border: 1px solid #30382c; border-radius: 6px; padding: 12px; }
  .export-range legend { padding: 0 5px; color: #c5ccc1; font-size: 12px; }
  .export-range label { display: grid; gap: 4px; color: #e2e8dc; font-size: 12px; }
  .export-range input { width: 100px; border: 1px solid #394237; border-radius: 4px; padding: 6px; background: #111510; color: inherit; font: inherit; }
  .export-range span { color: #9da69a; font-size: 11px; }
  .export-hint, .cleanup-state { color: #9da69a; font-size: 12px; line-height: 1.6; }
  .export-job-heading { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-top: 18px; }
  .export-job-heading span { overflow-wrap: anywhere; color: #9da69a; font-size: 10px; }
  .export-aspect-state { display: grid; grid-template-columns: 1fr 1fr; gap: 4px 10px; margin-top: 10px; border: 1px solid #30382c; border-radius: 5px; padding: 10px; font-size: 12px; }
  .export-aspect-state span { color: #c5ccc1; text-align: right; }
  .export-aspect-state code { grid-column: 1 / -1; color: #9da69a; font-size: 11px; overflow-wrap: anywhere; }
  .export-aspect-state p { grid-column: 1 / -1; margin: 0; color: #ffd5c8; }
  .cancel-export { border-color: #805342; color: #ffe1d6; }

  main.compact .topbar { flex-wrap: wrap; gap: 12px; padding: 12px 16px; }
  main.compact .project-heading { flex: 1; }
  main.compact .actions { width: 100%; justify-content: flex-end; }
  main.compact .editor-upper-row { width: calc(100% - 24px); height: auto; grid-template-columns: minmax(0, 1fr); gap: 8px; margin-top: 8px; }
  main.compact .column-resize-handle { display: none; }
  main.compact .preview-column { order: 1; }
  main.compact .inspector-dock { z-index: 10; top: 0; right: 0; width: min(420px, 100%); max-height: min(55vh, 420px); overflow: auto; border: 1px solid #47513f; border-radius: 8px; background: #171b17; box-shadow: 0 18px 48px rgb(0 0 0 / 48%); }
  main:not(.compact) .inspector-dock { align-self: stretch; contain: size; }
  :global(main.compact .asset-browser) { order: 2; }
  :global(main.compact .asset-preview) { order: 1; }
</style>
