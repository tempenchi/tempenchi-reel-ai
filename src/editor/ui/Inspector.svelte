<script lang="ts">
  import { untrack } from "svelte";
  import presetStyles from "../../styles/presets.json";
  import type { AudioFadeField } from "./edit-plan-operations";
  import {
    DEFAULT_CAPTION_FONT_SIZE,
    legacyWrappersByTimelinePosition as orderLegacyWrappers,
  } from "../shared/edit-plan-v2";
  import type {
    AudioGainInterpolationV2,
    AudioGainPointV2,
    AudioItemV2,
    Aspect,
    CaptionItemV2,
    CaptionPlacementV2,
    EditPlanV2,
    Item,
    JsonValue,
    Track,
    TransitionSelectionV2,
    ZoomAnimationV2,
    ZoomKeyframeV2,
    VisualItemV2,
    VoiceGenerationMetadataV2,
  } from "../shared/edit-plan-v2";
  import type { VoiceEngineAvailability } from "./editor-voice-api";
  import { evaluateZoomAnimation } from "../shared/zoom-animation";
  import { supportedEffectTypes } from "../shared/render-effects";

  type TrimmableItem = (VisualItemV2 & { type: "video" }) | AudioItemV2;

  interface Props {
    plan: EditPlanV2;
    layoutMode?: "wide" | "compact";
    wideExpanded?: boolean;
    onToggleWide?: () => void;
    dockOpen?: boolean;
    onClose?: () => void;
    selectedItemId?: string;
    playheadFrame?: number;
    editError?: string;
    captionRollbackVersion?: number;
    editingDisabled?: boolean;
    assetPreviewActive?: boolean;
    sourceDurationFrames?: number;
    onSetDurationFrames?: (itemId: string, durationFrames: number) => void;
    onSetPlaybackSpeed?: (itemId: string, speed: number) => void;
    onSetPitchPreservation?: (itemId: string, preservePitch: boolean) => void;
    onSetTransitionType?: (itemId: string, type: TransitionSelectionV2) => void;
    onSetTransitionTargetTrack?: (itemId: string, trackId: string) => void;
    onSetTransitionDurationFrames?: (itemId: string, durationFrames: number) => void;
    onSetTransitionAudioCrossfade?: (itemId: string, enabled: boolean) => void;
    onSetSceneTransition?: (baseItemId: string, type: TransitionSelectionV2, durationFrames: number) => void;
    onSetEffectSettings?: (itemId: string, effectType: string, parameters: Record<string, JsonValue>) => void;
    onEffectSettingsError?: (message: string) => void;
    onDeleteItem?: () => void;
    onSetSourceStartFrame?: (itemId: string, frame: number) => void;
    onSetSourceEndFrame?: (itemId: string, frame: number) => void;
    onSetAudioFadeFrames?: (itemId: string, field: AudioFadeField, frame: number) => void;
    onAddAudioGainPoint?: (itemId: string, frame: number) => void;
    onUpdateAudioGainPoint?: (itemId: string, index: number, point: AudioGainPointV2) => void;
    onRemoveAudioGainPoint?: (itemId: string, index: number) => void;
    onSetZoomAnimation?: (itemId: string, animation?: ZoomAnimationV2) => void;
    captionAspect?: Aspect;
    captionMeasurement?: { placement: Extract<CaptionPlacementV2, { mode: "center" }>; boxHeight: number };
    onSetCaptionText?: (itemId: string, text: string) => void;
    onSetCaptionNarrationText?: (itemId: string, narrationText: string) => void;
    onSetCaptionVoiceGeneration?: (itemId: string, metadata: VoiceGenerationMetadataV2) => void;
    onApplySpeakerPreset?: (itemId: string, presetId: string) => void;
    captionPlanMeasurementBusy?: boolean;
    voiceEngines?: VoiceEngineAvailability[];
    voiceGenerationBusy?: boolean;
    voiceGenerationMessage?: string;
    pendingVoiceAdoption?: boolean;
    onGenerateVoice?: (itemId: string, metadata: VoiceGenerationMetadataV2) => void;
    onAdoptVoice?: () => void;
    onSetCaptionPlacement?: (itemId: string, aspect: Aspect, field: "x" | "y" | "width" | "lineBreaks", value: number | number[]) => void;
    onSetCommonStyle?: (style: string) => void;
    onSetCommonCaptionStyleValue?: (field: "fontSize" | "font" | "textColor" | "backgroundColor", value: number | string) => void;
    onSetCaptionStyleValue?: (itemId: string, field: "fontSize" | "font" | "textColor" | "backgroundColor", value: number | string) => void;
    speakerPresetNotice?: { itemId: string; message: string };
  }

  const itemTypeLabels: Record<Item["type"], string> = {
    video: "映像",
    image: "画像",
    audio: "音声",
    caption: "字幕",
    transition: "トランジション",
    effect: "エフェクト",
  };
  const trackTypeLabels: Record<Track["type"], string> = {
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
    layoutMode = "wide",
    wideExpanded = true,
    onToggleWide,
    dockOpen = false,
    onClose,
    selectedItemId,
    playheadFrame = 0,
    editError = "",
    captionRollbackVersion = 0,
    editingDisabled = false,
    assetPreviewActive = false,
    sourceDurationFrames,
    onSetDurationFrames,
    onSetPlaybackSpeed,
    onSetPitchPreservation,
    onSetTransitionType,
    onSetTransitionTargetTrack,
    onSetTransitionDurationFrames,
    onSetTransitionAudioCrossfade,
    onSetSceneTransition,
    onSetEffectSettings,
    onEffectSettingsError,
    onDeleteItem,
    onSetSourceStartFrame,
    onSetSourceEndFrame,
    onSetAudioFadeFrames,
    onAddAudioGainPoint,
    onUpdateAudioGainPoint,
    onRemoveAudioGainPoint,
    onSetZoomAnimation,
    captionAspect = "landscape",
    captionMeasurement,
    onSetCaptionText,
    onSetCaptionNarrationText,
    onSetCaptionVoiceGeneration,
    onApplySpeakerPreset,
    captionPlanMeasurementBusy = false,
    voiceEngines = [],
    voiceGenerationBusy = false,
    voiceGenerationMessage = "",
    pendingVoiceAdoption = false,
    onGenerateVoice,
    onAdoptVoice,
    onSetCaptionPlacement,
    onSetCommonStyle,
    onSetCommonCaptionStyleValue,
    onSetCaptionStyleValue,
    speakerPresetNotice,
  }: Props = $props();
  const editorDisabled = $derived(editingDisabled || assetPreviewActive);
  const isNarrowViewport = $derived(layoutMode === "compact");
  let compactExpanded = $state(untrack(() => dockOpen));
  const isExpanded = $derived(isNarrowViewport ? compactExpanded : wideExpanded);
  const isWideCollapsed = $derived(!isNarrowViewport && !isExpanded);
  let voiceEngine = $state<VoiceGenerationMetadataV2["engine"]>("voicevox");
  let voiceSpeaker = $state("1");
  let voiceModel = $state("voicevox");
  let voiceId = $state("1");
  let voiceStability = $state(0.5);
  let voiceSimilarity = $state(0.75);
  let voiceStyle = $state(0);
  let voiceSpeed = $state(1);
  let voiceSpeakerBoost = $state(false);
  let speakerPresetSelect = $state<HTMLSelectElement | undefined>();
  let narrationTextAtFocus: string | undefined;
  const selectedNarration = $derived(
    plan.items.find((candidate) => candidate.id === selectedItemId)?.type === "caption"
      ? plan.items.find((item) => item.type === "audio" && item.sourceCaptionId === selectedItemId)
      : undefined,
  );
  const selectedCaption = $derived(
    plan.items.find(
      (candidate): candidate is CaptionItemV2 =>
        candidate.id === selectedItemId && candidate.type === "caption",
    ),
  );
  const selectedVoiceEngine = $derived(voiceEngines.find((engine) => engine.engine === voiceEngine));
  const elevenLabsSettingsByModel: Record<string, string[]> = {
    eleven_v3: ["stability"],
    eleven_v4: ["stability", "similarityBoost"],
    eleven_v4_turbo: ["stability", "similarityBoost"],
    eleven_multilingual_v2: ["stability", "similarityBoost", "style", "useSpeakerBoost", "speed"],
    eleven_flash_v2_5: ["stability", "similarityBoost", "style", "useSpeakerBoost", "speed"],
    eleven_flash_v2: ["stability", "similarityBoost", "style", "useSpeakerBoost", "speed"],
  };
  function supportsVoiceSetting(setting: string): boolean {
    return elevenLabsSettingsByModel[voiceModel]?.includes(setting) ?? false;
  }
  $effect(() => {
    const metadata = selectedCaption?.settings.voiceGeneration
      ?? (selectedNarration?.type === "audio" ? selectedNarration.settings.voiceGeneration : undefined);
    if (!metadata) {
      voiceEngine = "voicevox";
      voiceSpeaker = "1";
      voiceModel = "voicevox";
      voiceId = "1";
      voiceStability = 0.5;
      voiceSimilarity = 0.75;
      voiceStyle = 0;
      voiceSpeed = 1;
      voiceSpeakerBoost = false;
      return;
    }
    voiceEngine = metadata.engine;
    voiceSpeaker = metadata.speaker;
    voiceModel = metadata.model;
    voiceId = metadata.voiceId;
    voiceStability = metadata.voiceSettings?.stability ?? 0.5;
    voiceSimilarity = metadata.voiceSettings?.similarityBoost ?? 0.75;
    voiceStyle = metadata.voiceSettings?.style ?? 0;
    voiceSpeed = metadata.voiceSettings?.speed ?? 1;
    voiceSpeakerBoost = metadata.voiceSettings?.useSpeakerBoost ?? false;
  });
  function voiceMetadata(text = selectedCaption?.settings.narrationText ?? selectedCaption?.settings.text ?? ""): VoiceGenerationMetadataV2 {
    const fields = {
      speaker: voiceSpeaker,
      model: voiceModel,
      voiceId,
      text,
    };
    if (voiceEngine !== "elevenlabs") return { ...fields, engine: voiceEngine };
    return {
      ...fields,
      engine: "elevenlabs",
      voiceSettings: {
            ...(supportsVoiceSetting("stability") ? { stability: voiceStability } : {}),
            ...(supportsVoiceSetting("similarityBoost") ? { similarityBoost: voiceSimilarity } : {}),
            ...(supportsVoiceSetting("style") ? { style: voiceStyle } : {}),
            ...(supportsVoiceSetting("speed") ? { speed: voiceSpeed } : {}),
            ...(supportsVoiceSetting("useSpeakerBoost") ? { useSpeakerBoost: voiceSpeakerBoost } : {}),
      },
    };
  }
  function commitVoiceSettings(): void {
    if (selectedCaption) onSetCaptionVoiceGeneration?.(selectedCaption.id, voiceMetadata());
  }
  function setVoiceEngine(event: Event): void {
    voiceEngine = (event.currentTarget as HTMLSelectElement).value as VoiceGenerationMetadataV2["engine"];
    voiceModel = voiceEngine === "elevenlabs" ? "eleven_multilingual_v2" : voiceEngine;
    commitVoiceSettings();
  }
  function generateVoice(itemId: string, text: string): void {
    onGenerateVoice?.(itemId, voiceMetadata(text));
  }
  function finishNarrationEdit(event: FocusEvent, item: CaptionItemV2): void {
    const value = (event.currentTarget as HTMLTextAreaElement).value;
    const current = item.settings.narrationText ?? item.settings.text;
    const previous = narrationTextAtFocus ?? current;
    narrationTextAtFocus = undefined;
    if (value !== current) onSetCaptionNarrationText?.(item.id, value);
    if (value !== previous) generateVoice(item.id, value);
  }
  function applySelectedSpeakerPreset(itemId: string): void {
    const presetId = speakerPresetSelect?.value;
    if (presetId) onApplySpeakerPreset?.(itemId, presetId);
  }
  const selectedItem = $derived(plan.items.find((candidate) => candidate.id === selectedItemId));
  const selectedSceneWrapper = $derived(plan.legacyV1?.sceneWrappers.find((wrapper) => wrapper.baseItemId === selectedItemId));
  const selectedTransitionWrapper = $derived(
    selectedItem?.type === "transition"
      ? plan.legacyV1?.sceneWrappers.find((wrapper) => wrapper.transitionOutItemId === selectedItem.id)
      : undefined,
  );
  const selectedSceneTransition = $derived(
    selectedSceneWrapper?.transitionOutItemId
      ? plan.items.find((item) => item.id === selectedSceneWrapper.transitionOutItemId)
      : undefined,
  );
  const selectedSceneTransitionTrack = $derived(
    selectedSceneTransition?.type === "transition"
      ? plan.tracks.find((track) => track.id === selectedSceneTransition.trackId)
      : plan.tracks.find((track) => track.id === "transitions"),
  );
  const selectedSceneIsFinal = $derived(
    selectedItem !== undefined &&
      legacyWrappersByTimelinePosition().at(-1)?.baseItemId === selectedItem.id,
  );
  const selectedTransitionIsFinal = $derived(
    selectedTransitionWrapper !== undefined &&
      legacyWrappersByTimelinePosition().at(-1)?.baseItemId === selectedTransitionWrapper.baseItemId,
  );
  const selectedTrack = $derived(
    selectedItem ? plan.tracks.find((track) => track.id === selectedItem.trackId) : undefined,
  );
  const lockedCaptionAffectsSharedStyle = $derived(plan.items.some(
    (item) => item.type === "caption" && plan.tracks.find((track) => track.id === item.trackId)?.locked,
  ));
  const trimmableItem = $derived(
    selectedItem && isTrimmableItem(selectedItem) ? selectedItem : undefined,
  );
  const playheadIsInSelectedItem = $derived(
    trimmableItem !== undefined &&
      playheadFrame >= trimmableItem.startFrame &&
      playheadFrame < trimmableItem.startFrame + trimmableItem.durationFrames,
  );
  const playheadSourceFrame = $derived(
    playheadIsInSelectedItem && trimmableItem
      ? Math.round(
          trimmableItem.sourceStartFrame +
            (playheadFrame - trimmableItem.startFrame) * (trimmableItem.settings.speed ?? 1),
        )
      : undefined,
  );
  const audioGainPointFrame = $derived(
    selectedItem?.type === "audio" ? playheadFrame - selectedItem.startFrame : -1,
  );
  const playheadCanAddAudioGainPoint = $derived(
    selectedItem?.type === "audio" &&
      audioGainPointFrame >= 0 &&
      audioGainPointFrame <= selectedItem.durationFrames,
  );
  const zoomKeyframeFrame = $derived(
    selectedItem && (selectedItem.type === "video" || selectedItem.type === "image")
      ? playheadFrame - selectedItem.startFrame
      : -1,
  );
  const zoomFrameCanBeAdded = $derived(
    selectedItem && (selectedItem.type === "video" || selectedItem.type === "image") &&
      zoomKeyframeFrame >= 0 && zoomKeyframeFrame <= selectedItem.durationFrames &&
      !(selectedItem.settings.zoomAnimation?.keyframes ?? []).some((point) => point.frame === zoomKeyframeFrame),
  );
  const audioGainPointAtPlayhead = $derived(
    selectedItem?.type === "audio"
      ? (selectedItem.settings.gainPoints ?? []).some((point) => point.frame === audioGainPointFrame)
      : false,
  );
  const maxFadeInFrames = $derived(
    selectedItem?.type === "audio"
      ? Math.max(0, selectedItem.durationFrames - (selectedItem.settings.fadeOutFrames ?? 0))
      : 0,
  );
  const maxFadeOutFrames = $derived(
    selectedItem?.type === "audio"
      ? Math.max(0, selectedItem.durationFrames - (selectedItem.settings.fadeInFrames ?? 0))
      : 0,
  );

  $effect(() => {
    if (isNarrowViewport) compactExpanded = dockOpen;
  });

  function toggleExpanded(): void {
    if (isNarrowViewport) compactExpanded = !compactExpanded;
    else onToggleWide?.();
  }

  function timecode(frame: number): string {
    const totalSeconds = Math.floor(frame / plan.fps);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const framePart = frame % plan.fps;
    return [hours, minutes, seconds, framePart]
      .map((value) => String(value).padStart(2, "0"))
      .join(":");
  }

  function seconds(frame: number): string {
    return `${(frame / plan.fps).toFixed(2)}秒`;
  }

  function itemLabel(item: Item): string {
    if (item.type === "transition") return transitionLabels[item.settings.type] ?? item.settings.type;
    if (item.type === "effect") return item.settings.effectType || "エフェクト";
    return itemTypeLabels[item.type];
  }

  function isMediaItem(item: Item): item is Extract<Item, { type: "video" | "image" | "audio" }> {
    return item.type === "video" || item.type === "image" || item.type === "audio";
  }

  function isTrimmableItem(item: Item): item is TrimmableItem {
    return item.type === "video" || item.type === "audio";
  }

  function updateSourceStart(event: Event, item: TrimmableItem): void {
    const input = event.currentTarget as HTMLInputElement;
    onSetSourceStartFrame?.(item.id, input.valueAsNumber);
    input.value = String(item.sourceStartFrame);
  }

  function sourceEndFrame(item: TrimmableItem): number {
    return Math.round(
      item.sourceStartFrame +
        (item.settings.sourceSpanFrames ??
          item.durationFrames * (item.settings.speed ?? 1)),
    );
  }

  function updateSourceEnd(event: Event, item: TrimmableItem): void {
    const input = event.currentTarget as HTMLInputElement;
    onSetSourceEndFrame?.(item.id, input.valueAsNumber);
    input.value = String(sourceEndFrame(item));
  }

  function updateDuration(event: Event, item: Item): void {
    const input = event.currentTarget as HTMLInputElement;
    onSetDurationFrames?.(item.id, input.valueAsNumber);
    input.value = String(item.durationFrames);
  }

  function updateTransitionDuration(event: Event, item: Extract<Item, { type: "transition" }>): void {
    const input = event.currentTarget as HTMLInputElement;
    onSetTransitionDurationFrames?.(item.id, input.valueAsNumber);
    input.value = String(item.settings.type === "dip" ? item.settings.edgeDurationFrames : item.durationFrames);
  }

  function updateTransitionTargetTrack(event: Event, item: Extract<Item, { type: "transition" }>): void {
    onSetTransitionTargetTrack?.(item.id, (event.currentTarget as HTMLSelectElement).value);
  }

  function updateSceneTransitionType(event: Event): void {
    if (!selectedItem || (selectedItem.type !== "video" && selectedItem.type !== "image") || !selectedSceneWrapper) return;
    const input = event.currentTarget as HTMLSelectElement;
    const transition = selectedSceneTransition?.type === "transition" ? selectedSceneTransition : undefined;
    const incoming = nextLegacySceneBase(selectedSceneWrapper);
    const maxDuration = Math.max(0, Math.min(
      selectedItem.durationFrames,
      input.value === "dip" || !incoming || (incoming.type !== "video" && incoming.type !== "image")
        ? selectedItem.durationFrames
        : incoming.durationFrames,
    ) - 1);
    const currentDuration = transition?.settings.type === "dip"
      ? transition.settings.edgeDurationFrames!
      : transition?.durationFrames;
    const duration = currentDuration === undefined
      ? Math.max(1, Math.min(12, maxDuration))
      : Math.min(currentDuration, maxDuration);
    onSetSceneTransition?.(selectedItem.id, input.value as TransitionSelectionV2, duration);
  }

  function nextLegacySceneBase(wrapper: NonNullable<EditPlanV2["legacyV1"]>["sceneWrappers"][number]): Item | undefined {
    const wrappers = legacyWrappersByTimelinePosition();
    const index = wrappers.findIndex((candidate) => candidate.baseItemId === wrapper.baseItemId);
    const nextWrapper = wrappers[index + 1];
    return nextWrapper ? plan.items.find((item) => item.id === nextWrapper.baseItemId) : undefined;
  }

  function legacyWrappersByTimelinePosition(): NonNullable<EditPlanV2["legacyV1"]>["sceneWrappers"] {
    return orderLegacyWrappers(plan);
  }

  function incomingSceneIsOneFrame(wrapper: NonNullable<EditPlanV2["legacyV1"]>["sceneWrappers"][number]): boolean {
    const incoming = nextLegacySceneBase(wrapper);
    return (incoming?.type === "video" || incoming?.type === "image") && incoming.durationFrames === 1;
  }

  function transitionDurationMax(): number | undefined {
    if (!selectedItem || selectedItem.type !== "transition" || !selectedTransitionWrapper) return undefined;
    const base = plan.items.find((item) => item.id === selectedTransitionWrapper.baseItemId);
    if (!base) return undefined;
    const incoming = nextLegacySceneBase(selectedTransitionWrapper);
    return Math.max(0, Math.min(
      base.durationFrames,
      selectedItem.settings.type === "dip" || !incoming || (incoming.type !== "video" && incoming.type !== "image")
        ? base.durationFrames
        : incoming.durationFrames,
    ) - 1);
  }

  function formatEffectParameters(parameters: Record<string, JsonValue>): string | undefined {
    try {
      return JSON.stringify(parameters, null, 2);
    } catch {
      return undefined;
    }
  }

  function updateSceneTransitionDuration(event: Event): void {
    if (!selectedItem || (selectedItem.type !== "video" && selectedItem.type !== "image") || !selectedSceneWrapper) return;
    const transition = selectedSceneTransition?.type === "transition" ? selectedSceneTransition : undefined;
    const type = transition?.settings.type ?? "crossfade";
    onSetSceneTransition?.(selectedItem.id, type, (event.currentTarget as HTMLInputElement).valueAsNumber);
  }

  function updateEffectParameters(event: Event, item: Extract<Item, { type: "effect" }>): void {
    const input = event.currentTarget as HTMLTextAreaElement;
    try {
      const parameters = JSON.parse(input.value) as Record<string, JsonValue>;
      if (parameters === null || Array.isArray(parameters) || typeof parameters !== "object") {
        throw new Error("JSONオブジェクトを指定してください。");
      }
      onEffectSettingsError?.("");
      onSetEffectSettings?.(item.id, item.settings.effectType, parameters);
    } catch (error) {
      onEffectSettingsError?.(error instanceof Error ? error.message : "設定JSONを読み取れませんでした。");
    }
  }

  function isLegacySceneBase(item: Item): boolean {
    return plan.legacyV1?.sceneWrappers.some((wrapper) => wrapper.baseItemId === item.id) ?? false;
  }

  function isLegacySceneVisual(item: VisualItemV2): boolean {
    return plan.legacyV1?.sceneWrappers.some(
      (wrapper) => wrapper.baseItemId === item.id || wrapper.layerItemIds.includes(item.id),
    ) ?? false;
  }

  function updateAudioFade(
    event: Event,
    item: AudioItemV2,
    field: AudioFadeField,
  ): void {
    const input = event.currentTarget as HTMLInputElement;
    onSetAudioFadeFrames?.(item.id, field, input.valueAsNumber);
    input.value = String(item.settings[field] ?? 0);
  }

  function updateAudioGainPoint(
    item: AudioItemV2,
    index: number,
    changes: Partial<AudioGainPointV2>,
  ): void {
    const points = item.settings.gainPoints ?? [];
    const current = points[index];
    if (!current) return;
    onUpdateAudioGainPoint?.(item.id, index, { ...current, ...changes });
  }

  function setAudioGainPointFrame(event: Event, item: AudioItemV2, index: number): void {
    const input = event.currentTarget as HTMLInputElement;
    updateAudioGainPoint(item, index, { frame: input.valueAsNumber });
    input.value = String(item.settings.gainPoints?.[index]?.frame ?? "");
  }

  function setAudioGainPointValue(event: Event, item: AudioItemV2, index: number): void {
    const input = event.currentTarget as HTMLInputElement;
    updateAudioGainPoint(item, index, { value: input.valueAsNumber });
    input.value = String(item.settings.gainPoints?.[index]?.value ?? "");
  }

  function setAudioGainPointInterpolation(event: Event, item: AudioItemV2, index: number): void {
    const select = event.currentTarget as HTMLSelectElement;
    const interpolation = select.value as AudioGainInterpolationV2;
    const point = item.settings.gainPoints?.[index];
    if (!point) return;
    const next: AudioGainPointV2 = {
      frame: point.frame,
      value: point.value,
      interpolation,
      ...(interpolation === "curve" ? { curve: point.curve ?? 0 } : {}),
    };
    onUpdateAudioGainPoint?.(item.id, index, next);
    select.value = item.settings.gainPoints?.[index]?.interpolation ?? "linear";
  }

  function setAudioGainPointCurve(event: Event, item: AudioItemV2, index: number): void {
    const input = event.currentTarget as HTMLInputElement;
    updateAudioGainPoint(item, index, { curve: input.valueAsNumber });
    input.value = String(item.settings.gainPoints?.[index]?.curve ?? 0);
  }

  function addAudioGainPoint(item: AudioItemV2): void {
    if (audioGainPointFrame < 0 || audioGainPointFrame > item.durationFrames || audioGainPointAtPlayhead) return;
    onAddAudioGainPoint?.(item.id, audioGainPointFrame);
  }

  function setZoomKeyframe(index: number, changes: Partial<ZoomKeyframeV2>): void {
    if (!selectedItem || (selectedItem.type !== "video" && selectedItem.type !== "image")) return;
    const animation = selectedItem.settings.zoomAnimation;
    const point = animation?.keyframes[index];
    if (!animation || !point) return;
    const keyframes = animation.keyframes.map((candidate, candidateIndex) => {
      if (candidateIndex !== index) return candidate;
      const updated = { ...candidate, ...changes };
      if (changes.interpolation !== undefined && changes.interpolation !== "curve") delete updated.curve;
      return updated;
    }).sort((left, right) => left.frame - right.frame);
    if (keyframes.some((point, pointIndex) => pointIndex > 0 && point.frame === keyframes[pointIndex - 1]!.frame)) return;
    onSetZoomAnimation?.(selectedItem.id, { keyframes });
  }

  function setZoomKeyframeFrame(event: Event, index: number): void {
    const input = event.currentTarget as HTMLInputElement;
    setZoomKeyframe(index, { frame: input.valueAsNumber });
    if (!selectedItem || (selectedItem.type !== "video" && selectedItem.type !== "image")) return;
    input.value = String(selectedItem.settings.zoomAnimation?.keyframes[index]?.frame ?? "");
  }

  function addZoomKeyframe(item: VisualItemV2): void {
    if (!zoomFrameCanBeAdded) return;
    const current = item.settings.zoomAnimation
      ? evaluateZoomAnimation(item.settings.zoomAnimation, zoomKeyframeFrame)
      : undefined;
    const keyframes = [...(item.settings.zoomAnimation?.keyframes ?? []), {
      frame: zoomKeyframeFrame,
      magnification: current?.magnification ?? 1,
      pivot: current?.pivot ?? { x: 0.5, y: 0.5 },
      interpolation: "linear" as const,
    }].sort((left, right) => left.frame - right.frame);
    onSetZoomAnimation?.(item.id, { keyframes });
  }

  function removeZoomKeyframe(index: number): void {
    if (!selectedItem || (selectedItem.type !== "video" && selectedItem.type !== "image")) return;
    const keyframes = selectedItem.settings.zoomAnimation?.keyframes.filter((_, pointIndex) => pointIndex !== index) ?? [];
    onSetZoomAnimation?.(selectedItem.id, keyframes.length ? { keyframes } : undefined);
  }

  function toggleZoomAnimation(item: VisualItemV2, enabled: boolean): void {
    onSetZoomAnimation?.(item.id, enabled
      ? { keyframes: [
          { frame: 0, magnification: 1, pivot: { x: 0.5, y: 0.5 }, interpolation: "linear" },
          { frame: Math.min(30, item.durationFrames), magnification: 1.06, pivot: { x: 0.5, y: 0.5 }, interpolation: "hold" },
        ] }
      : undefined);
  }

  function captionPlacement(item: Extract<Item, { type: "caption" }>): Extract<CaptionPlacementV2, { mode: "center" }> {
    const placement = item.settings.placement[captionAspect];
    return placement.mode === "center"
      ? placement
      : captionMeasurement?.placement ?? { mode: "center", x: 0.5, y: 0.9, width: 0.8, lineBreaks: [] };
  }

  function updateCaptionPlacement(item: Extract<Item, { type: "caption" }>, field: "x" | "y" | "width" | "lineBreaks", value: string): void {
    const next = field === "lineBreaks"
      ? value === "" ? [] : value.split(",").map((part) => Number(part.trim()))
      : Number(value);
    onSetCaptionPlacement?.(item.id, captionAspect, field, next);
  }

  function defaultCaptionStyle(): { captionFont: string; captionColor: string; captionPlate: string } {
    const presets = presetStyles as Record<string, { captionFont: string; captionColor: string; captionPlate: string }>;
    return presets[plan.style] ?? { captionFont: "Noto Sans JP", captionColor: "#ffffff", captionPlate: "#080c12" };
  }

  function captionStylePreset(): string {
    const presets = presetStyles as Record<string, { captionFont: string; captionColor: string; captionPlate: string }>;
    const selected = Object.entries(presets).find(([, preset]) =>
      preset.captionFont === (plan.captionStyle?.font ?? defaultCaptionStyle().captionFont) &&
      preset.captionColor === (plan.captionStyle?.textColor ?? defaultCaptionStyle().captionColor) &&
      preset.captionPlate === (plan.captionStyle?.backgroundColor ?? defaultCaptionStyle().captionPlate),
    )?.[0];
    return selected ?? "custom";
  }

  function captionStyleValue(item: CaptionItemV2, field: "fontSize" | "font" | "textColor" | "backgroundColor"): number | string {
    return item.settings.style?.[field] ?? "";
  }
</script>

<section
  class="inspector"
  class:wide={layoutMode === "wide"}
  class:compact={isNarrowViewport}
  class:compact-expanded={isNarrowViewport && isExpanded}
  class:wide-collapsed={isWideCollapsed}
  aria-label={isWideCollapsed ? "クリップ設定" : undefined}
  aria-labelledby={isWideCollapsed ? undefined : "inspector-title"}
>
  <div class="inspector-heading">
    {#if isWideCollapsed}
      <button
        class="rail-toggle"
        data-testid="inspector-panel-toggle"
        type="button"
        aria-label="クリップ設定パネルを展開"
        aria-expanded="false"
        aria-controls="inspector-details"
        onclick={toggleExpanded}
      >
        <svg aria-hidden="true" viewBox="0 0 16 16"><rect x="1.5" y="2" width="13" height="12" rx="1" /><path d="M11 2v12M7.5 6 5 8l2.5 2" /></svg>
      </button>
    {:else}
      <h2 id="inspector-title">クリップ設定</h2>
      {#if isNarrowViewport && !isExpanded && selectedItem}
        <p class="collapsed-summary">{itemTypeLabels[selectedItem.type]} · {itemLabel(selectedItem)}</p>
      {/if}
      {#if !isNarrowViewport && onToggleWide}
        <button
          class="panel-toggle"
          data-testid="inspector-panel-toggle"
          type="button"
          aria-label="クリップ設定パネルを折りたたむ"
          aria-expanded={isExpanded}
          aria-controls="inspector-details"
          onclick={toggleExpanded}
        >
          <svg aria-hidden="true" viewBox="0 0 16 16"><rect x="1.5" y="2" width="13" height="12" rx="1" /><path d="M11 2v12M7.5 6 5 8l2.5 2" /></svg>
        </button>
      {:else if isNarrowViewport && onClose}
        <button
          class="inspector-close"
          data-testid="inspector-close"
          type="button"
          aria-label="選択アイテム設定を閉じる"
          onclick={onClose}
        >閉じる</button>
      {/if}
      {#if isNarrowViewport}
        <button
          class="inspector-toggle"
          data-testid="inspector-toggle"
          type="button"
          aria-label={isExpanded ? "詳細を隠す" : "詳細を表示"}
          aria-expanded={isExpanded}
          aria-controls="inspector-details"
          onclick={toggleExpanded}
        >
          {isExpanded ? "詳細を隠す" : "詳細を表示"}
        </button>
      {/if}
    {/if}
  </div>

  <div
    id="inspector-details"
    class="inspector-content"
    class:narrow={isNarrowViewport}
    hidden={!isExpanded}
  >
    {#if !selectedItem}
      <div class="empty-state" data-testid="inspector-empty">
        <span aria-hidden="true" class="empty-state-icon">✥</span>
        <strong>クリップを選択</strong>
        <p>選択したクリップをここで調整できます</p>
      </div>
    {:else}
      <div class="item-heading">
        <span class={`type-badge type-${selectedItem.type}`}>{itemTypeLabels[selectedItem.type]}</span>
        <strong>{itemLabel(selectedItem)}</strong>
        <span class="item-id">{selectedItem.id}</span>
      </div>

      <dl class="details">
        <div>
          <dt>トラック</dt>
          <dd>{selectedTrack ? `${trackTypeLabels[selectedTrack.type]} · ${selectedTrack.id}` : selectedItem.trackId}</dd>
        </div>
        <div>
          <dt>タイムライン開始</dt>
          <dd>{timecode(selectedItem.startFrame)} <span>({selectedItem.startFrame}f · {seconds(selectedItem.startFrame)})</span></dd>
        </div>
        <div>
          <dt>タイムライン終端（排他）</dt>
          <dd>{timecode(selectedItem.startFrame + selectedItem.durationFrames)} <span>({selectedItem.startFrame + selectedItem.durationFrames}f)</span></dd>
        </div>
        <div>
          <dt>タイムライン尺</dt>
          <dd>
            <input
              type="number"
              min="1"
              max={isTrimmableItem(selectedItem) && sourceDurationFrames !== undefined
                ? Math.floor((sourceDurationFrames - selectedItem.sourceStartFrame) / (selectedItem.type === "video" || selectedItem.type === "audio" ? selectedItem.settings.speed ?? 1 : 1))
                : undefined}
              step="1"
              value={selectedItem.durationFrames}
              aria-label="タイムライン尺フレーム"
              data-testid="item-duration-frames"
              disabled={editorDisabled || selectedTrack?.locked}
              onchange={(event) => updateDuration(event, selectedItem)}
            />
            <span>{timecode(selectedItem.durationFrames)} · {seconds(selectedItem.durationFrames)}</span>
          </dd>
        </div>

        {#if isMediaItem(selectedItem)}
          {#if selectedItem.type === "video" || selectedItem.type === "audio"}
            <section class="inspector-section" aria-label="再生速度">
              <label for="media-playback-speed">速度</label>
              <input id="media-playback-speed" data-testid="media-playback-speed" aria-label="再生速度" type="range" min="0.25" max="10" step="0.05" value={selectedItem.settings.speed ?? 1} disabled={editorDisabled || selectedTrack?.locked} onchange={(event) => onSetPlaybackSpeed?.(selectedItem.id, event.currentTarget.valueAsNumber)} />
              <output>{(selectedItem.settings.speed ?? 1).toFixed(2)}×</output>
              {#if selectedItem.type === "audio"}
                <label><input data-testid="media-preserve-pitch" type="checkbox" checked={selectedItem.settings.preservePitch ?? true} disabled={editorDisabled || selectedTrack?.locked} onchange={(event) => onSetPitchPreservation?.(selectedItem.id, event.currentTarget.checked)} />ピッチ維持</label>
              {/if}
            </section>
          {/if}
          <div class="wide">
            <dt>素材</dt>
            <dd class="asset-path">{selectedItem.asset}</dd>
          </div>
          {#if isTrimmableItem(selectedItem)}
            <div>
              <dt>素材開始フレーム</dt>
              <dd>
                <label class="frame-input-label" for="source-start-frame">{timecode(selectedItem.sourceStartFrame)}</label>
                <input
                  id="source-start-frame"
                  data-testid="source-start-frame"
                  type="number"
                  min="0"
                  max={sourceDurationFrames !== undefined
                    ? sourceEndFrame(selectedItem) - 1
                    : undefined}
                  step="1"
                  value={selectedItem.sourceStartFrame}
                  aria-label="素材開始フレーム"
                  disabled={editorDisabled || selectedTrack?.locked}
                  onchange={(event) => updateSourceStart(event, selectedItem)}
                />
              </dd>
            </div>
            <div>
              <dt>素材終端（排他）フレーム</dt>
              <dd>
                <label class="frame-input-label" for="source-end-frame">{timecode(sourceEndFrame(selectedItem))}</label>
                <input
                  id="source-end-frame"
                  data-testid="source-end-frame"
                  type="number"
                  min="0"
                  max={sourceDurationFrames}
                  step="1"
                  value={sourceEndFrame(selectedItem)}
                  aria-label="素材終端フレーム（排他）"
                  disabled={editorDisabled || selectedTrack?.locked}
                  onchange={(event) => updateSourceEnd(event, selectedItem)}
                />
              </dd>
            </div>
            <div class="wide trim-actions">
              <button
                type="button"
                data-testid="mark-source-in"
                disabled={editorDisabled || selectedTrack?.locked || !playheadIsInSelectedItem}
                onclick={() => onSetSourceStartFrame?.(selectedItem.id, playheadSourceFrame!)}
              >現在のプレビュー位置を素材開始に設定</button>
              <button
                type="button"
                data-testid="mark-source-out"
                disabled={editorDisabled || selectedTrack?.locked || !playheadIsInSelectedItem}
                onclick={() => onSetSourceEndFrame?.(selectedItem.id, playheadSourceFrame! + 1)}
              >現在のプレビュー位置を素材終端に設定</button>
              <p>終端は排他フレームです。プレビュー位置のフレームを含めてカットします。</p>
            </div>
          {:else}
            <div>
              <dt>素材開始</dt>
              <dd>{timecode(selectedItem.sourceStartFrame)} <span>({selectedItem.sourceStartFrame}f)</span></dd>
            </div>
            <div>
              <dt>素材終端（排他）</dt>
              <dd>{timecode(selectedItem.sourceStartFrame + selectedItem.durationFrames)} <span>({selectedItem.sourceStartFrame + selectedItem.durationFrames}f)</span></dd>
            </div>
          {/if}
          {#if selectedItem.type === "video" || selectedItem.type === "image"}
            {#if selectedSceneWrapper}
              {@const sceneTransition = selectedSceneTransition?.type === "transition" ? selectedSceneTransition : undefined}
              <div>
                <dt>シーン切替</dt>
                <dd>
                  <select
                    aria-label="シーン切替種別"
                    data-testid="scene-transition-type"
                    value={sceneTransition?.settings.type ?? "cut"}
                    disabled={editorDisabled || selectedTrack?.locked || selectedSceneTransitionTrack?.locked || selectedSceneIsFinal}
                    onchange={updateSceneTransitionType}
                  >
                    <option value="cut">カット</option>
                    <option value="crossfade" disabled={selectedItem.durationFrames <= 1 || incomingSceneIsOneFrame(selectedSceneWrapper)}>クロスフェード</option>
                    <option value="dip" disabled={selectedItem.durationFrames <= 1}>ディップ</option>
                    <option value="slide-left" disabled={selectedItem.durationFrames <= 1 || incomingSceneIsOneFrame(selectedSceneWrapper)}>左へスライド</option>
                    <option value="slide-right" disabled={selectedItem.durationFrames <= 1 || incomingSceneIsOneFrame(selectedSceneWrapper)}>右へスライド</option>
                    <option value="slide-up" disabled={selectedItem.durationFrames <= 1 || incomingSceneIsOneFrame(selectedSceneWrapper)}>上へスライド</option>
                    <option value="slide-down" disabled={selectedItem.durationFrames <= 1 || incomingSceneIsOneFrame(selectedSceneWrapper)}>下へスライド</option>
                  </select>
                </dd>
              </div>
              {#if sceneTransition?.type === "transition" && sceneTransition.settings.type.startsWith("slide-")}
                <p class="fade-hint" data-testid="slide-render-boundary">スライド切替は編集できますが、現在のV1互換プレビューと書き出しでは利用できません。</p>
              {/if}
              <div>
                <dt>{sceneTransition?.settings.type === "dip" ? "dip片側尺 · frames" : "効果尺 · frames"}</dt>
                <dd>
                  <input
                    type="number"
                    min="1"
                    max={Math.max(0, Math.min(
                      selectedItem.durationFrames,
                      sceneTransition?.settings.type === "crossfade" || sceneTransition?.settings.type.startsWith("slide-")
                        ? (nextLegacySceneBase(selectedSceneWrapper)?.type === "video" || nextLegacySceneBase(selectedSceneWrapper)?.type === "image"
                          ? nextLegacySceneBase(selectedSceneWrapper)!.durationFrames
                          : selectedItem.durationFrames)
                        : selectedItem.durationFrames,
                    ) - 1)}
                    step="1"
                    aria-label="シーン切替尺"
                    data-testid="scene-transition-duration"
                    value={sceneTransition?.settings.type === "dip" ? sceneTransition.settings.edgeDurationFrames : sceneTransition?.durationFrames ?? 12}
                    disabled={editorDisabled || selectedTrack?.locked || selectedSceneTransitionTrack?.locked || !sceneTransition || selectedSceneIsFinal}
                    onchange={updateSceneTransitionDuration}
                  />
                </dd>
              </div>
            {/if}
            <div class="wide gain-points">
              <dt>映像ズーム</dt>
              <dd>
                <label class="zoom-toggle">
                  <input
                    type="checkbox"
                    checked={Boolean(selectedItem.settings.zoomAnimation)}
                    aria-label="キーフレームズームを有効にする"
                    disabled={editorDisabled || selectedTrack?.locked || isLegacySceneVisual(selectedItem)}
                    onchange={(event) => toggleZoomAnimation(selectedItem, (event.currentTarget as HTMLInputElement).checked)}
                  />
                  キーフレームズームを有効にする
                </label>
                {#if isLegacySceneVisual(selectedItem)}
                  <p class="fade-hint">V1移行シーンでは従来ズーム形式だけを利用できます。</p>
                {/if}
                {#if selectedItem.settings.zoomAnimation}
                  <p class="fade-hint">フレームは0〜クリップ尺です。尺フレームはクリップ終端の状態を表します。</p>
                  <button
                    type="button"
                    data-testid="add-zoom-keyframe"
                    disabled={editorDisabled || selectedTrack?.locked || isLegacySceneVisual(selectedItem) || !zoomFrameCanBeAdded}
                    onclick={() => addZoomKeyframe(selectedItem)}
                  >再生ヘッド位置にポイントを追加</button>
                  <ol class="gain-point-list" data-testid="zoom-keyframes">
                    {#each selectedItem.settings.zoomAnimation.keyframes as point, index (point.frame)}
                      <li>
                        <label>
                          <span>フレーム</span>
                          <input type="number" min="0" max={selectedItem.durationFrames} step="1" value={point.frame} aria-label={`ズームポイント${index + 1}のフレーム`} disabled={editorDisabled || selectedTrack?.locked || isLegacySceneVisual(selectedItem)} onchange={(event) => setZoomKeyframeFrame(event, index)} />
                        </label>
                        <label>
                          <span>倍率</span>
                          <input type="number" min="1" max="2" step="0.01" value={point.magnification} aria-label={`ズームポイント${index + 1}の倍率`} disabled={editorDisabled || selectedTrack?.locked || isLegacySceneVisual(selectedItem)} onchange={(event) => setZoomKeyframe(index, { magnification: (event.currentTarget as HTMLInputElement).valueAsNumber })} />
                        </label>
                        <label>
                          <span>ピボットX</span>
                          <input type="number" min="0" max="1" step="0.01" value={point.pivot.x} aria-label={`ズームポイント${index + 1}のピボットX`} disabled={editorDisabled || selectedTrack?.locked || isLegacySceneVisual(selectedItem)} onchange={(event) => setZoomKeyframe(index, { pivot: { ...point.pivot, x: (event.currentTarget as HTMLInputElement).valueAsNumber } })} />
                        </label>
                        <label>
                          <span>ピボットY</span>
                          <input type="number" min="0" max="1" step="0.01" value={point.pivot.y} aria-label={`ズームポイント${index + 1}のピボットY`} disabled={editorDisabled || selectedTrack?.locked || isLegacySceneVisual(selectedItem)} onchange={(event) => setZoomKeyframe(index, { pivot: { ...point.pivot, y: (event.currentTarget as HTMLInputElement).valueAsNumber } })} />
                        </label>
                        <label>
                          <span>補間</span>
                          <select value={point.interpolation} aria-label={`ズームポイント${index + 1}の補間`} disabled={editorDisabled || selectedTrack?.locked || isLegacySceneVisual(selectedItem)} onchange={(event) => setZoomKeyframe(index, { interpolation: (event.currentTarget as HTMLSelectElement).value as ZoomKeyframeV2["interpolation"] })}>
                            <option value="hold">切替</option><option value="linear">直線</option><option value="curve">カーブ</option>
                          </select>
                        </label>
                        {#if point.interpolation === "curve"}
                          <label>
                            <span>曲線</span>
                            <input type="number" min="-1" max="1" step="0.1" value={point.curve ?? 0} aria-label={`ズームポイント${index + 1}の曲線値`} disabled={editorDisabled || selectedTrack?.locked || isLegacySceneVisual(selectedItem)} onchange={(event) => setZoomKeyframe(index, { curve: (event.currentTarget as HTMLInputElement).valueAsNumber })} />
                          </label>
                        {/if}
                        <button type="button" aria-label={`ズームポイント${index + 1}を削除`} disabled={editorDisabled || selectedTrack?.locked || isLegacySceneVisual(selectedItem)} onclick={() => removeZoomKeyframe(index)}>削除</button>
                      </li>
                    {/each}
                  </ol>
                {/if}
              </dd>
            </div>
          {:else if selectedItem.type === "audio"}
            <div>
              <dt>フェードイン（フレーム）</dt>
              <dd>
                <input
                  type="number"
                  data-testid="audio-fade-in"
                  min="0"
                  max={maxFadeInFrames}
                  step="1"
                  value={selectedItem.settings.fadeInFrames ?? 0}
                  aria-label="音声フェードインのフレーム数"
                  disabled={editorDisabled || selectedTrack?.locked}
                  onchange={(event) => updateAudioFade(event, selectedItem, "fadeInFrames")}
                />
                <span class="frame-input-label">{seconds(selectedItem.settings.fadeInFrames ?? 0)}</span>
              </dd>
            </div>
            <div>
              <dt>フェードアウト（フレーム）</dt>
              <dd>
                <input
                  type="number"
                  data-testid="audio-fade-out"
                  min="0"
                  max={maxFadeOutFrames}
                  step="1"
                  value={selectedItem.settings.fadeOutFrames ?? 0}
                  aria-label="音声フェードアウトのフレーム数"
                  disabled={editorDisabled || selectedTrack?.locked}
                  onchange={(event) => updateAudioFade(event, selectedItem, "fadeOutFrames")}
                />
                <span class="frame-input-label">{seconds(selectedItem.settings.fadeOutFrames ?? 0)}</span>
              </dd>
            </div>
            <div class="wide">
              <dt>フェードの範囲</dt>
              <dd class="fade-hint">フェードイン＋フェードアウトの合計がクリップ尺以内になるようにしてください。片方を増やす場合はもう片方を減らしてください。尺を短くする場合は先にフェードを調整します。</dd>
            </div>
            <div class="wide gain-points">
              <dt>音量キーフレーム（クリップ内フレーム）</dt>
              <dd>
                <button
                  type="button"
                  data-testid="add-audio-gain-point"
                  disabled={editorDisabled || selectedTrack?.locked || !playheadCanAddAudioGainPoint || audioGainPointAtPlayhead}
                  onclick={() => addAudioGainPoint(selectedItem)}
                >再生ヘッド位置にポイントを追加</button>
                {#if audioGainPointAtPlayhead}
                  <p class="fade-hint">この位置にはポイントがあります。下の一覧から編集してください。</p>
                {/if}
                {#if (selectedItem.settings.gainPoints ?? []).length === 0}
                  <p class="fade-hint" data-testid="audio-gain-points-empty">ポイントなし（音量倍率1）</p>
                {:else}
                  <ol class="gain-point-list" data-testid="audio-gain-points">
                    {#each selectedItem.settings.gainPoints ?? [] as point, index (point.frame)}
                      <li>
                        <label>
                          <span>フレーム</span>
                          <input
                            type="number"
                            min="0"
                            max={selectedItem.durationFrames}
                            step="1"
                            value={point.frame}
                            aria-label={`音量ポイント${index + 1}のフレーム`}
                            data-testid={`audio-gain-point-frame-${index}`}
                            disabled={editorDisabled || selectedTrack?.locked}
                            onchange={(event) => setAudioGainPointFrame(event, selectedItem, index)}
                          />
                        </label>
                        <label>
                          <span>倍率</span>
                          <input
                            type="number"
                            min="0"
                            step="0.05"
                            value={point.value}
                            aria-label={`音量ポイント${index + 1}の倍率`}
                            data-testid={`audio-gain-point-value-${index}`}
                            disabled={editorDisabled || selectedTrack?.locked}
                            onchange={(event) => setAudioGainPointValue(event, selectedItem, index)}
                          />
                        </label>
                        <label>
                          <span>補間</span>
                          <select
                            value={point.interpolation}
                            aria-label={`音量ポイント${index + 1}の補間方法`}
                            data-testid={`audio-gain-point-interpolation-${index}`}
                            disabled={editorDisabled || selectedTrack?.locked}
                            onchange={(event) => setAudioGainPointInterpolation(event, selectedItem, index)}
                          >
                            <option value="hold">切替</option>
                            <option value="linear">直線</option>
                            <option value="curve">カーブ</option>
                          </select>
                        </label>
                        {#if point.interpolation === "curve"}
                          <label>
                            <span>曲線</span>
                            <input
                              type="number"
                              min="-1"
                              max="1"
                              step="0.1"
                              value={point.curve ?? 0}
                              aria-label={`音量ポイント${index + 1}の曲線値`}
                              data-testid={`audio-gain-point-curve-${index}`}
                              disabled={editorDisabled || selectedTrack?.locked}
                              onchange={(event) => setAudioGainPointCurve(event, selectedItem, index)}
                            />
                          </label>
                        {/if}
                        <button
                          type="button"
                          aria-label={`音量ポイント${index + 1}を削除`}
                          data-testid={`remove-audio-gain-point-${index}`}
                          disabled={editorDisabled || selectedTrack?.locked}
                          onclick={() => onRemoveAudioGainPoint?.(selectedItem.id, index)}
                        >削除</button>
                      </li>
                    {/each}
                  </ol>
                {/if}
              </dd>
            </div>
          {/if}
        {:else if selectedItem.type === "caption"}
          {#key captionRollbackVersion}
          <div class="wide">
            <dt>話者プリセット</dt>
            <dd class="preset-controls">
              <select bind:this={speakerPresetSelect} data-testid="caption-speaker-preset" aria-label="字幕・ナレーションのプリセット" disabled={editorDisabled || selectedTrack?.locked || selectedTrack?.visible === false || voiceGenerationBusy || captionPlanMeasurementBusy || !plan.speakerPresets?.length}>
                <option value="">プリセットを選択</option>
                {#each plan.speakerPresets ?? [] as preset (preset.id)}
                  <option value={preset.id}>{preset.displayName}</option>
                {/each}
              </select>
              <button type="button" data-testid="apply-caption-speaker-preset" disabled={editorDisabled || selectedTrack?.locked || selectedTrack?.visible === false || voiceGenerationBusy || captionPlanMeasurementBusy || !plan.speakerPresets?.length} onclick={() => applySelectedSpeakerPreset(selectedItem.id)}>適用</button>
            </dd>
            {#if captionPlanMeasurementBusy}<p class="inspector-hint" data-testid="caption-preset-measuring-hint">字幕の計測中です。完了後にプリセットを適用できます。</p>{/if}
            {#if speakerPresetNotice?.itemId === selectedItem.id}<p class="inspector-hint" role="status" aria-live="polite" data-testid="caption-speaker-preset-notice">{speakerPresetNotice.message}</p>{/if}
          </div>
          <div class="wide">
            <dt>字幕テキスト</dt>
            <dd><textarea
              class="caption-textarea"
              data-testid="caption-text"
              aria-label="字幕本文"
              value={selectedItem.settings.text}
              disabled={editorDisabled || selectedTrack?.locked}
              onchange={(event) => onSetCaptionText?.(selectedItem.id, event.currentTarget.value)}
            ></textarea></dd>
          </div>
          <div class="wide">
            <dt>読み上げテキスト</dt>
            <dd><textarea
              class="caption-textarea"
              data-testid="caption-narration-text"
              aria-label="読み上げテキスト"
              value={selectedItem.settings.narrationText ?? selectedItem.settings.text}
              disabled={editorDisabled || selectedTrack?.locked}
              onfocus={(event) => (narrationTextAtFocus = event.currentTarget.value)}
              onchange={(event) => onSetCaptionNarrationText?.(selectedItem.id, event.currentTarget.value)}
              onblur={(event) => finishNarrationEdit(event, selectedItem)}
            ></textarea></dd>
          </div>
          <div class="wide voice-generation-controls" data-testid="voice-generation-controls">
            <h3>セリフ音声生成</h3>
            <label><span>エンジン</span>
              <select data-testid="voice-engine" aria-label="音声生成エンジン" value={voiceEngine} disabled={voiceGenerationBusy || editorDisabled || selectedTrack?.locked} onchange={setVoiceEngine}>
                <option value="voicevox">Voicebox (Voicevox)</option>
                <option value="aivis">AivisSpeech</option>
                <option value="elevenlabs">ElevenLabs</option>
              </select>
            </label>
            <label><span>話者 ID</span><input data-testid="voice-speaker" aria-label="音声の話者ID" bind:value={voiceSpeaker} maxlength="100" disabled={voiceGenerationBusy || editorDisabled || selectedTrack?.locked} onchange={commitVoiceSettings} /></label>
            <label><span>モデル</span><input data-testid="voice-model" aria-label="音声モデル" bind:value={voiceModel} maxlength="100" disabled={voiceGenerationBusy || editorDisabled || selectedTrack?.locked} onchange={commitVoiceSettings} /></label>
            <label><span>Voice ID / Style ID</span><input data-testid="voice-id" aria-label="音声のVoice IDまたはStyle ID" bind:value={voiceId} maxlength="256" disabled={voiceGenerationBusy || editorDisabled || selectedTrack?.locked} onchange={commitVoiceSettings} /></label>
            {#if voiceEngine === "elevenlabs"}
              {#if supportsVoiceSetting("stability")}<label><span>安定性</span><input data-testid="voice-stability" aria-label="安定性" type="number" min="0" max="1" step="0.05" bind:value={voiceStability} disabled={voiceGenerationBusy || editorDisabled || selectedTrack?.locked} onchange={commitVoiceSettings} /></label>{/if}
              {#if supportsVoiceSetting("similarityBoost")}<label><span>類似度</span><input data-testid="voice-similarity" aria-label="類似度" type="number" min="0" max="1" step="0.05" bind:value={voiceSimilarity} disabled={voiceGenerationBusy || editorDisabled || selectedTrack?.locked} onchange={commitVoiceSettings} /></label>{/if}
              {#if supportsVoiceSetting("style")}<label><span>スタイル</span><input data-testid="voice-style" aria-label="スタイル" type="number" min="0" max="1" step="0.05" bind:value={voiceStyle} disabled={voiceGenerationBusy || editorDisabled || selectedTrack?.locked} onchange={commitVoiceSettings} /></label>{/if}
              {#if supportsVoiceSetting("speed")}<label><span>速度</span><input data-testid="voice-speed" aria-label="速度" type="number" min="0.7" max="1.2" step="0.05" bind:value={voiceSpeed} disabled={voiceGenerationBusy || editorDisabled || selectedTrack?.locked} onchange={commitVoiceSettings} /></label>{/if}
              {#if supportsVoiceSetting("useSpeakerBoost")}<label><input data-testid="voice-speaker-boost" aria-label="話者ブースト" type="checkbox" bind:checked={voiceSpeakerBoost} disabled={voiceGenerationBusy || editorDisabled || selectedTrack?.locked} onchange={commitVoiceSettings} />話者ブースト</label>{/if}
            {/if}
            {#if !selectedVoiceEngine?.available}
              <p class="inspector-hint" data-testid="voice-engine-unavailable">{selectedVoiceEngine?.reason ?? "エンジンの利用状況を確認中です。"}</p>
            {/if}
            {#if selectedNarration?.type === "audio"}
              <p class="inspector-hint" data-testid="generated-voice-asset">生成済みWAV: {selectedNarration.asset}</p>
            {/if}
            {#if voiceGenerationMessage}<p role="status" aria-live="polite" data-testid="voice-generation-message">{voiceGenerationMessage}</p>{/if}
            <button type="button" data-testid="generate-voice" disabled={voiceGenerationBusy || editorDisabled || selectedTrack?.locked || !selectedVoiceEngine?.available || !selectedItem.settings.narrationText?.trim() && !selectedItem.settings.text.trim()} onclick={() => generateVoice(selectedItem.id, selectedItem.settings.narrationText ?? selectedItem.settings.text)}>
              {voiceGenerationBusy ? "音声生成中…" : selectedNarration ? "音声を再生成" : "音声を生成"}
            </button>
            {#if pendingVoiceAdoption}<button type="button" data-testid="adopt-generated-voice" disabled={voiceGenerationBusy || editorDisabled} onclick={onAdoptVoice}>生成済みWAVを編集計画へ採用</button>{/if}
          </div>
          <div class="wide">
            <dt>共通スタイル（個別設定がない項目に適用。話者ごとの色設定を優先）</dt>
            <dd>
              <select
                data-testid="caption-common-style"
                aria-label="全字幕の共通スタイル"
                value={captionStylePreset()}
                disabled={editorDisabled || lockedCaptionAffectsSharedStyle}
                onchange={(event) => onSetCommonStyle?.(event.currentTarget.value)}
              >
                {#if captionStylePreset() === "custom"}<option value="custom">カスタム</option>{/if}
                <option value="youtuber">YouTuber</option>
                <option value="cinematic">シネマティック</option>
                <option value="clean">クリーン</option>
              </select>
              {#if lockedCaptionAffectsSharedStyle}<p class="inspector-hint" data-testid="caption-style-lock-hint">共通スタイルは全字幕に適用されます。ロック中の字幕があるため変更できません。</p>{/if}</dd>
          </div>
          <div class="wide">
            <dt>この字幕の個別スタイル（空欄は共通から継承）</dt>
            <dd class="caption-style-fields">
              <label><span>文字サイズ（px）</span><input type="number" min="8" max="256" step="1" value={captionStyleValue(selectedItem, "fontSize")} aria-label="選択字幕の文字サイズ" data-testid="caption-item-font-size" disabled={editorDisabled || selectedTrack?.locked || selectedTrack?.visible === false} onchange={(event) => onSetCaptionStyleValue?.(selectedItem.id, "fontSize", event.currentTarget.valueAsNumber)} /></label>
              <label><span>フォント</span><input type="text" maxlength="64" value={captionStyleValue(selectedItem, "font")} aria-label="選択字幕のフォント" data-testid="caption-item-font" disabled={editorDisabled || selectedTrack?.locked || selectedTrack?.visible === false} onchange={(event) => onSetCaptionStyleValue?.(selectedItem.id, "font", event.currentTarget.value)} /></label>
              <label><span>文字色</span><input type="text" placeholder="共通色を使用" value={captionStyleValue(selectedItem, "textColor")} aria-label="選択字幕の文字色" data-testid="caption-item-text-color" disabled={editorDisabled || selectedTrack?.locked || selectedTrack?.visible === false} onchange={(event) => onSetCaptionStyleValue?.(selectedItem.id, "textColor", event.currentTarget.value)} /></label>
              <label><span>背景色</span><input type="text" placeholder="共通色を使用" value={captionStyleValue(selectedItem, "backgroundColor")} aria-label="選択字幕の背景色" data-testid="caption-item-background-color" disabled={editorDisabled || selectedTrack?.locked || selectedTrack?.visible === false} onchange={(event) => onSetCaptionStyleValue?.(selectedItem.id, "backgroundColor", event.currentTarget.value)} /></label>
            </dd>
          </div>
          {@const placement = captionPlacement(selectedItem)}
          {@const canEditPlacement = selectedItem.settings.placement[captionAspect].mode === "center" || captionMeasurement !== undefined}
          <div>
            <dt>{captionAspect === "landscape" ? "横 16:9" : "縦 9:16"} 中心X</dt>
            <dd><input type="number" min="0" max="1" step="0.01" value={placement.x} aria-label="字幕位置X" data-testid="caption-position-x" disabled={editorDisabled || selectedTrack?.locked || !canEditPlacement} onchange={(event) => updateCaptionPlacement(selectedItem, "x", event.currentTarget.value)} /></dd>
          </div>
          <div>
            <dt>中心Y</dt>
            <dd><input type="number" min="0" max="1" step="0.01" value={placement.y} aria-label="字幕位置Y" data-testid="caption-position-y" disabled={editorDisabled || selectedTrack?.locked || !canEditPlacement} onchange={(event) => updateCaptionPlacement(selectedItem, "y", event.currentTarget.value)} /></dd>
          </div>
          <div>
            <dt>テキスト領域幅</dt>
            <dd><input type="number" min="0.01" max="1" step="0.01" value={placement.width} aria-label="字幕幅" data-testid="caption-width" disabled={editorDisabled || selectedTrack?.locked || !canEditPlacement} onchange={(event) => updateCaptionPlacement(selectedItem, "width", event.currentTarget.value)} /></dd>
          </div>
          <div class="wide">
            <dt>改行位置（文字間の番号）</dt>
            <dd><input type="text" value={placement.lineBreaks.join(", ")} aria-label="字幕の手動改行位置" data-testid="caption-line-breaks" disabled={editorDisabled || selectedTrack?.locked || !canEditPlacement} onchange={(event) => updateCaptionPlacement(selectedItem, "lineBreaks", event.currentTarget.value)} /></dd>
          </div>
          <div class="wide">
            <dt>共通スタイルの範囲</dt>
            <dd>全字幕（個別設定が優先）</dd>
          </div>
          <div>
            <dt>文字サイズ（px）</dt>
            <dd><input type="number" min="8" max="256" step="1" value={plan.captionStyle?.fontSize ?? DEFAULT_CAPTION_FONT_SIZE} aria-label="字幕の文字サイズ" data-testid="caption-font-size" disabled={editorDisabled || lockedCaptionAffectsSharedStyle} onchange={(event) => onSetCommonCaptionStyleValue?.("fontSize", event.currentTarget.valueAsNumber)} /></dd>
          </div>
          <div>
            <dt>フォント</dt>
            <dd><input type="text" maxlength="64" value={plan.captionStyle?.font ?? defaultCaptionStyle().captionFont} aria-label="字幕フォント" data-testid="caption-font" disabled={editorDisabled || lockedCaptionAffectsSharedStyle} onchange={(event) => onSetCommonCaptionStyleValue?.("font", event.currentTarget.value)} /></dd>
          </div>
          <div>
            <dt>文字色</dt>
            <dd><input type="color" value={plan.captionStyle?.textColor ?? defaultCaptionStyle().captionColor} aria-label="字幕の文字色" data-testid="caption-text-color" disabled={editorDisabled || lockedCaptionAffectsSharedStyle} onchange={(event) => onSetCommonCaptionStyleValue?.("textColor", event.currentTarget.value.toUpperCase())} /></dd>
          </div>
          <div>
            <dt>背景色</dt>
            <dd><input type="text" value={plan.captionStyle?.backgroundColor ?? defaultCaptionStyle().captionPlate} aria-label="字幕の背景色" data-testid="caption-background-color" disabled={editorDisabled || lockedCaptionAffectsSharedStyle} onchange={(event) => onSetCommonCaptionStyleValue?.("backgroundColor", event.currentTarget.value)} /></dd>
          </div>
          {/key}
        {:else if selectedItem.type === "transition"}
          {#if !selectedTransitionWrapper}
            <div>
              <dt>対象映像トラック</dt>
              <dd>
                <select
                  aria-label="対象映像トラック"
                  data-testid="transition-target-track"
                  value={selectedItem.settings.targetTrackId ?? ""}
                  disabled={editorDisabled || selectedTrack?.locked}
                  onchange={(event) => updateTransitionTargetTrack(event, selectedItem)}
                >
                  {#each plan.tracks.filter((track) => track.type === "video") as track (track.id)}
                    <option value={track.id}>{track.id}</option>
                  {/each}
                </select>
              </dd>
            </div>
          {/if}
          <div>
            <dt>切り替え</dt>
            <dd>
              <select
                aria-label="トランジション種別"
                data-testid="transition-type"
                value={selectedItem.settings.type}
                disabled={editorDisabled || selectedTrack?.locked}
                onchange={(event) => onSetTransitionType?.(selectedItem.id, event.currentTarget.value as TransitionSelectionV2)}
              >
                <option value="crossfade" disabled={selectedTransitionIsFinal || (selectedTransitionWrapper !== undefined && incomingSceneIsOneFrame(selectedTransitionWrapper))}>クロスフェード</option>
                <option value="dip" disabled={selectedTransitionIsFinal}>ディップ</option>
                <option value="slide-left" disabled={selectedTransitionIsFinal || (selectedTransitionWrapper !== undefined && incomingSceneIsOneFrame(selectedTransitionWrapper))}>左へスライド</option>
                <option value="slide-right" disabled={selectedTransitionIsFinal || (selectedTransitionWrapper !== undefined && incomingSceneIsOneFrame(selectedTransitionWrapper))}>右へスライド</option>
                <option value="slide-up" disabled={selectedTransitionIsFinal || (selectedTransitionWrapper !== undefined && incomingSceneIsOneFrame(selectedTransitionWrapper))}>上へスライド</option>
                <option value="slide-down" disabled={selectedTransitionIsFinal || (selectedTransitionWrapper !== undefined && incomingSceneIsOneFrame(selectedTransitionWrapper))}>下へスライド</option>
                <option value="cut">カット</option>
              </select>
            </dd>
          </div>
          <div>
            <dt>{selectedItem.settings.type === "dip" ? "dip片側尺 · frames" : "効果尺 · frames"}</dt>
            <dd>
              <input
                type="number"
                min="1"
                max={transitionDurationMax()}
                step="1"
                aria-label="トランジション尺"
                data-testid="transition-duration"
                value={selectedItem.settings.type === "dip" ? selectedItem.settings.edgeDurationFrames : selectedItem.durationFrames}
                disabled={editorDisabled || selectedTrack?.locked || selectedTransitionIsFinal}
                onchange={(event) => updateTransitionDuration(event, selectedItem)}
              />
            </dd>
          </div>
          {#if !selectedTransitionWrapper}
            <div class="wide">
              <dt>リンク音声</dt>
              <dd>
                <label>
                  <input
                    type="checkbox"
                    data-testid="transition-audio-crossfade"
                    checked={selectedItem.settings.audioCrossfade ?? false}
                    disabled={editorDisabled || selectedTrack?.locked || selectedItem.settings.type === "dip"}
                    onchange={(event) => onSetTransitionAudioCrossfade?.(selectedItem.id, event.currentTarget.checked)}
                  />
                  音声もクロスフェード
                </label>
                {#if selectedItem.settings.type === "dip"}
                  <small>dipは映像の重なりを作らないため、リンク音声は映像のまま切り替わります。</small>
                {/if}
              </dd>
            </div>
          {/if}
        {:else if selectedItem.type === "effect"}
          <div>
            <dt>エフェクト</dt>
            <dd>
              <input
                type="text"
                aria-label="エフェクト種別"
                data-testid="effect-type"
                value={selectedItem.settings.effectType}
                disabled={editorDisabled || selectedTrack?.locked}
                list="supported-effect-types"
                onchange={(event) => onSetEffectSettings?.(selectedItem.id, event.currentTarget.value, selectedItem.settings.parameters)}
              />
              <datalist id="supported-effect-types">
                {#each supportedEffectTypes as effectType (effectType)}
                  <option value={effectType}></option>
                {/each}
              </datalist>
              <p class="fade-hint" data-testid="effect-render-boundary">
                対応効果: blurはradius（0〜100px）、brightness/contrast/saturateはamount（0〜4倍）、grayscale/sepia/invert/opacityはamount（0〜1）、hue-rotateはamount（-360〜360度）、drop-shadowはoffsetX/offsetY（-1000〜1000px）・blur（0〜1000px）・color（CSS色）です。未対応の効果名・設定はプレビューと書き出し時にエラーになります。
              </p>
            </dd>
          </div>
          <div>
            <dt>設定 · JSON</dt>
            <dd>
              <textarea
                aria-label="エフェクト設定JSON"
                data-testid="effect-parameters"
                value={formatEffectParameters(selectedItem.settings.parameters) ?? ""}
                placeholder="設定が深く、表示できません。編集する場合は有効なJSONで置き換えてください。"
                disabled={editorDisabled || selectedTrack?.locked}
                onchange={(event) => updateEffectParameters(event, selectedItem)}
              ></textarea>
            </dd>
          </div>
          <div>
            <dt>効果尺 · frames</dt>
            <dd>
              <input
                type="number"
                min="1"
                step="1"
                aria-label="エフェクト尺"
                data-testid="effect-duration"
                value={selectedItem.durationFrames}
                disabled={editorDisabled || selectedTrack?.locked}
                onchange={(event) => updateDuration(event, selectedItem)}
              />
            </dd>
          </div>
        {/if}
      </dl>
      {#if editError}
        <p class="edit-error" role="alert" data-testid="edit-error">{editError}</p>
      {/if}
      {#if !trimmableItem}
        <p class="inspector-hint">素材内の開始位置と終端は編集できません。</p>
      {/if}
    {/if}
  </div>

  {#if selectedItem}
    <div class="inspector-actions item-actions">
        <button
          type="button"
          data-testid="delete-selected-item"
          disabled={editorDisabled || selectedTrack?.locked}
          onclick={onDeleteItem}
        >{isLegacySceneBase(selectedItem) ? "シーンと関連アイテムを削除" : "選択アイテムを削除"}</button>
        {#if isLegacySceneBase(selectedItem)}
          <p>この映像を削除すると、関連するレイヤー・字幕・音声・切り替えも削除されます。</p>
        {/if}
    </div>
  {/if}
</section>

<style>
  .inspector { display: flex; width: 100%; min-width: 0; flex-direction: column; margin: 0; border: 1px solid #2d352c; border-radius: 7px; background: #171b17; }
  .inspector.wide { height: 100%; min-height: 0; }
  .inspector.compact { min-height: 0; overflow: hidden; }
  .inspector.compact-expanded { height: min(55vh, 420px); }
  .inspector.wide-collapsed { width: 48px; }
  .inspector-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 16px; border-bottom: 1px solid #2a3029; }
  .wide-collapsed .inspector-heading { flex-direction: column; justify-content: flex-start; padding: 8px 4px; border-bottom: 0; }
  .inspector-heading-text { min-width: 0; }
  .eyebrow { margin: 0 0 5px; color: #9ca69a; font-size: 10px; font-weight: 700; letter-spacing: 0.13em; }
  h2 { margin: 0; font-size: 16px; font-weight: 650; }
  .collapsed-summary { overflow: hidden; margin: 5px 0 0; color: #b7c1b0; font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
  .inspector-toggle { flex: none; border: 1px solid #48533f; border-radius: 4px; padding: 6px 9px; background: #20271e; color: #dce5d4; font: inherit; font-size: 11px; cursor: pointer; }
  .inspector-close { flex: none; border: 1px solid #48533f; border-radius: 4px; padding: 6px 9px; background: #20271e; color: #dce5d4; font: inherit; font-size: 11px; cursor: pointer; }
  .panel-toggle, .rail-toggle { display: grid; place-items: center; border: 1px solid #394237; border-radius: 5px; background: #20231f; color: #d6decf; cursor: pointer; }
  .panel-toggle { width: 32px; height: 32px; flex: none; padding: 6px; }
  .rail-toggle { width: 34px; flex: none; padding: 5px 3px; }
  .panel-toggle svg, .rail-toggle svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.5; }
  .panel-toggle:hover, .rail-toggle:hover, .inspector-close:hover { border-color: #b8eb70; }
  .panel-toggle:focus-visible, .rail-toggle:focus-visible { outline: 2px solid #b8eb70; outline-offset: 2px; }
  .inspector-toggle:hover { border-color: #b8eb70; }
  .inspector-close:hover { border-color: #b8eb70; }
  .inspector-toggle:focus-visible { outline: 2px solid #b8eb70; outline-offset: 2px; }
  .inspector-close:focus-visible { outline: 2px solid #b8eb70; outline-offset: 2px; }
  .inspector-content { min-height: 0; flex: 1 1 auto; max-height: none; overflow-y: auto; overscroll-behavior: contain; }
  .inspector-actions { flex: none; }
  .inspector-content[hidden] + .inspector-actions { display: none; }
  .inspector-content[hidden] { display: none; }
  .empty-state { display: grid; min-height: 300px; align-content: center; justify-items: center; gap: 10px; margin: 0; padding: 18px 16px; color: #a9b2a5; font-size: 12px; text-align: center; }
  .empty-state strong { color: #edf0e9; font-size: 14px; }
  .empty-state p { margin: 0; color: #899386; font-size: 10px; }
  .empty-state-icon { display: grid; width: 40px; height: 40px; place-items: center; border: 1px solid #343b33; border-radius: 8px; background: #20231f; color: #a9b2a5; font-size: 18px; }
  .item-heading { display: flex; min-width: 0; flex-wrap: wrap; align-items: center; gap: 10px; padding: 14px 16px 0; }
  .item-heading strong { min-width: 0; overflow-wrap: anywhere; font-size: 13px; }
  .item-id { min-width: 0; max-width: 100%; margin-left: auto; color: #899386; font-size: 10px; overflow-wrap: anywhere; }
  .type-badge { flex: none; border: 1px solid #4a5740; border-radius: 4px; padding: 4px 7px; color: #c8d9b7; font-size: 10px; }
  .type-audio { border-color: #43747a; color: #a6dce0; }
  .type-caption { border-color: #83703d; color: #f3ce79; }
  .type-transition { border-color: #725283; color: #d7a8ef; }
  .type-effect { border-color: #875743; color: #efa58b; }
  .details { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1px; margin: 0; padding: 14px 16px; }
  .details > div { min-width: 0; padding: 10px; background: #121612; }
  .details > .wide { grid-column: 1 / -1; }
  dt { margin-bottom: 5px; color: #899386; font-size: 10px; }
  dd { overflow-wrap: anywhere; margin: 0; color: #e0e6dc; font-size: 12px; font-variant-numeric: tabular-nums; }
  dd span { color: #9da69a; font-size: 10px; }
  .frame-input-label { display: block; margin-bottom: 6px; color: #9da69a; font-size: 10px; }
  .fade-hint { color: #a9b2a5; font-size: 10px; }
  .gain-points dd { display: grid; gap: 8px; }
  .gain-points button, .gain-point-list button { width: max-content; border: 1px solid #3b4438; border-radius: 4px; padding: 6px 8px; background: #172017; color: #d5ddce; font: inherit; font-size: 10px; cursor: pointer; }
  .gain-points button:disabled, .gain-point-list button:disabled { opacity: .55; cursor: default; }
  .gain-point-list { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
  .gain-point-list li { display: flex; flex-wrap: wrap; align-items: end; gap: 6px; padding: 8px; border: 1px solid #2d352c; border-radius: 4px; }
  .gain-point-list label { display: grid; gap: 3px; color: #9da69a; font-size: 9px; }
  .gain-point-list input, .gain-point-list select { width: 92px; border: 1px solid #394237; border-radius: 4px; padding: 5px 6px; background: #111510; color: #edf0e9; font: inherit; font-size: 11px; }
  .details input { width: 100%; border: 1px solid #394237; border-radius: 4px; padding: 7px 8px; background: #111510; color: #edf0e9; font: inherit; font-size: 12px; font-variant-numeric: tabular-nums; }
  .details textarea { display: block; width: 100%; min-width: 0; max-width: 100%; box-sizing: border-box; }
  .preset-controls { display: flex; gap: 8px; }
  .caption-style-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .caption-style-fields label { display: grid; min-width: 0; gap: 4px; color: #9da69a; font-size: 10px; }
  .caption-style-fields input { min-width: 0; }
  .preset-controls select { flex: 1; min-width: 0; border: 1px solid #394237; border-radius: 4px; padding: 7px 8px; background: #111510; color: #edf0e9; font: inherit; font-size: 12px; }
  .preset-controls button { border: 1px solid #48533f; border-radius: 4px; padding: 7px 10px; background: #20271e; color: #dce5d4; font: inherit; font-size: 11px; }
  .details .caption-textarea { resize: vertical; }
  .details input:focus-visible, .trim-actions button:focus-visible { outline: 2px solid #b8eb70; outline-offset: 2px; }
  .details input:disabled { opacity: .55; }
  .trim-actions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .item-actions { display: grid; gap: 7px; padding: 0 16px 14px; }
  .item-actions button { width: max-content; border: 1px solid #70483f; border-radius: 4px; padding: 7px 10px; background: #2b1e1b; color: #ffd5c8; font: inherit; font-size: 11px; cursor: pointer; }
  .item-actions button:disabled { opacity: .5; cursor: default; }
  .item-actions p { margin: 0; color: #d2aa9d; font-size: 10px; }
  .trim-actions button { min-height: 38px; border: 1px solid #48533f; border-radius: 4px; padding: 7px 9px; background: #20271e; color: #dce5d4; font: inherit; font-size: 11px; cursor: pointer; }
  .trim-actions button:hover:not(:disabled) { border-color: #b8eb70; }
  .trim-actions button:disabled { color: #747d70; cursor: default; opacity: .55; }
  .trim-actions p { grid-column: 1 / -1; margin: 0; color: #899386; font-size: 10px; }
  .edit-error { margin: 0; padding: 0 16px 12px; color: #ffd5c8; font-size: 11px; }
  .asset-path { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .item-text { white-space: pre-wrap; line-height: 1.6; }
  .inspector-hint { margin: 0; padding: 0 16px 12px; color: #899386; font-size: 10px; }
  @media (max-width: 480px) { .details { grid-template-columns: minmax(0, 1fr); } .trim-actions { grid-template-columns: minmax(0, 1fr); } }
</style>
