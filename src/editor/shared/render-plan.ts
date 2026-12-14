import type {
  AudioGainPointV2,
  AudioItemV2,
  Aspect,
  CaptionPlacementV2,
  CaptionStyleV2,
  EditPlanV2,
  Item,
  LegacyV1SceneWrapper,
  TransitionTypeV2,
  ZoomAnimationV2,
  VisualItemV2,
} from "./edit-plan-v2.js";
import {
  DEFAULT_CAPTION_FONT_SIZE,
  getAdjacentVisualPairs,
  getLinkedSourceAudioPair,
  legacyWrappersByTimelinePosition,
  nativeTransitionMatchesVisualPair,
  nativeTransitionDiagnosticMessage,
  parseV2,
  transitionOverlapFrames,
} from "./edit-plan-v2.js";
import { hyperFramesAutomationPointCount } from "./audio-automation.js";
import {
  V1ProjectionError,
  type EditPlanV1Layer,
  type EditPlanV1Scene,
} from "./project-v2-to-v1.js";
import { resolveEffectStyle, type ResolvedEffectStyle } from "./render-effects.js";

export interface RenderStyle {
  background: string;
  accent: string;
  captionColor: string;
  captionPlate: string;
  captionFont: string;
  captionFontSize?: number;
  captionWeight: number;
  captionOutline: string;
  captionRadius: number;
  titleFont: string;
}

export type RenderSceneLayer = EditPlanV1Layer & {
  absoluteStartFrame: number;
  absoluteEndFrame: number;
  itemId?: string;
  trackOrder?: number;
};

export type RenderScene = Omit<EditPlanV1Scene, "layers" | "transitionOut"> & {
  transitionOut?: { type: "cut" | TransitionTypeV2; durationFrames: number };
  layers?: RenderSceneLayer[];
  startFrame: number;
  endFrame: number;
  trackIndex: number;
  incomingTransition?: { type: "cut" | TransitionTypeV2; durationFrames: number };
  baseVisible?: boolean;
  transitionVisible?: boolean;
  incomingTransitionVisible?: boolean;
  suppressEntranceAnimation?: boolean;
  baseItemId?: string;
  baseTrackOrder?: number;
};

export interface LegacySceneRenderNode {
  kind: "legacy-scene";
  index: number;
  scene: RenderScene;
}

export interface NativeMediaRenderNode {
  kind: "native-media";
  id: string;
  itemId: string;
  trackId: string;
  trackOrder: number;
  itemOrder: number;
  mediaType: "video" | "image";
  asset: string;
  startFrame: number;
  durationFrames: number;
  sourceStartFrame: number;
  speed?: number;
  framing: VisualItemV2["settings"]["framing"];
  layout?: VisualItemV2["settings"]["layout"];
  fit?: VisualItemV2["settings"]["fit"];
  opacity?: number;
  zoom?: VisualItemV2["settings"]["zoom"];
  zoomAnimation?: ZoomAnimationV2;
}

export interface RenderTransitionNode {
  id: string;
  itemId: string;
  type: TransitionTypeV2;
  startFrame: number;
  durationFrames: number;
  edgeDurationFrames?: number;
  fromItemId: string;
  toItemId: string;
}

export interface RenderEffectSegment {
  itemId: string;
  startFrame: number;
  styles: Record<string, string>;
}

export interface CaptionRenderNode {
  kind: "caption";
  id: string;
  trackOrder: number;
  itemOrder: number;
  startFrame: number;
  durationFrames: number;
  text: string;
  speaker?: string;
  placement: Record<Aspect, CaptionPlacementV2>;
  style?: CaptionStyleV2;
  animationDurationFrames?: number;
}

export type VisualRenderNode = LegacySceneRenderNode | NativeMediaRenderNode;

export interface RenderAudioClip {
  kind: "music" | "voice" | "sfx" | "item";
  id: string;
  itemId?: string;
  trackId?: string;
  asset: string;
  startFrame: number;
  durationFrames: number;
  sourceStartFrame: number;
  speed?: number;
  preservePitch?: boolean;
  volume: number;
  fadeInFrames?: number;
  fadeOutFrames?: number;
  gainPoints?: AudioGainPointV2[];
  transitionGainPoints?: AudioGainPointV2[];
  transitionAudioGroupId?: string;
}

export interface RenderAudioGroup {
  id: string;
  gainPoints: AudioGainPointV2[];
}

/** HyperFrames 0.9.28 applies a fixed +12 dB ceiling when rendering data-volume.
 * Linear gain ratio for +12 dB: 10^(12/20) ≈ 3.98 */
export const MAX_HYPERFRAMES_AUDIO_VOLUME = 10 ** (12 / 20);

export interface RenderPlan {
  id: string;
  title?: string;
  fps: number;
  durationFrames: number;
  legacyDurationFrames: number;
  style: RenderStyle;
  captionSpeakers?: Record<string, { label: string; color: string }>;
  visualNodes: VisualRenderNode[];
  transitions?: RenderTransitionNode[];
  transitionDiagnostics?: V2RenderDiagnostic[];
  effectSegments?: RenderEffectSegment[];
  captions?: CaptionRenderNode[];
  audioClips: RenderAudioClip[];
  audioGroups?: RenderAudioGroup[];
  audioExpected: boolean;
  hasNativeVisuals: boolean;
  hasNativeItems: boolean;
  isV2: boolean;
  legacyStackTrackRange?: { minOrder: number; maxOrder: number };
}

export interface V2RenderPlanPartition {
  legacyPlan?: EditPlanV2;
  nativeVisuals: NativeMediaRenderNode[];
  transitions: RenderTransitionNode[];
  transitionDiagnostics: V2RenderDiagnostic[];
  effectSegments: RenderEffectSegment[];
  hasNativeItems: boolean;
  durationFrames: number;
  legacyStackTrackRange?: { minOrder: number; maxOrder: number };
}

export interface V2RenderDiagnostic {
  itemId: string;
  startFrame: number;
  durationFrames: number;
  message: string;
}

export interface ClipPreviewPlan {
  plan: EditPlanV2;
  offset: number;
  durationFrames: number;
}

interface V1RenderSource {
  id: string;
  title?: string;
  fps: number;
  captionSpeakers?: Record<string, { label: string; color: string }>;
}

interface CheckedV1RenderSource {
  timeline: { scenes: RenderScene[]; durationFrames: number };
  styles: RenderStyle;
  audio: {
    music?: Partial<RenderAudioClip> & Pick<RenderAudioClip, "asset" | "volume">;
    voice?: Partial<RenderAudioClip> & Pick<RenderAudioClip, "asset" | "volume">;
    sfx: Array<Partial<RenderAudioClip> & Pick<RenderAudioClip, "asset" | "volume">>;
  };
}

function toRenderAudioClip(
  kind: RenderAudioClip["kind"],
  id: string,
  track: Partial<RenderAudioClip> & Pick<RenderAudioClip, "asset" | "volume">,
): RenderAudioClip {
  if (typeof track.durationFrames !== "number") {
    throw new TypeError(`レンダー音声の尺がありません: ${id}`);
  }
  return {
    kind,
    id,
    asset: track.asset,
    startFrame: track.startFrame ?? 0,
    durationFrames: track.durationFrames,
    sourceStartFrame: track.sourceStartFrame ?? 0,
    ...(track.speed === undefined || track.speed === 1 ? {} : { speed: track.speed }),
    ...(track.preservePitch === undefined || track.preservePitch === true
      ? {}
      : { preservePitch: track.preservePitch }),
    volume: track.volume,
  };
}

/** Convert validated v1 input into an HTML renderer-specific plan without modifying the input. */
export function createV1RenderPlan(
  plan: V1RenderSource,
  checked: CheckedV1RenderSource,
): RenderPlan {
  const audioClips: RenderAudioClip[] = [];
  if (checked.audio.music)
    audioClips.push(toRenderAudioClip("music", "music", checked.audio.music));
  if (checked.audio.voice)
    audioClips.push(toRenderAudioClip("voice", "voiceover", checked.audio.voice));
  checked.audio.sfx.forEach((track, index) => {
    audioClips.push(toRenderAudioClip("sfx", `sfx-${index}`, track));
  });

  const hasSceneAudio = checked.timeline.scenes.some((scene) => scene.hasAudio === true);
  return {
    id: plan.id,
    ...(plan.title === undefined ? {} : { title: plan.title }),
    fps: plan.fps,
    durationFrames: checked.timeline.durationFrames,
    legacyDurationFrames: checked.timeline.durationFrames,
    style: { ...checked.styles },
    ...(plan.captionSpeakers === undefined ? {} : { captionSpeakers: { ...plan.captionSpeakers } }),
    visualNodes: checked.timeline.scenes.map((scene, index) => ({
      kind: "legacy-scene",
      index,
      scene,
    })),
    audioClips,
    audioExpected: audioClips.length > 0 || hasSceneAudio,
    hasNativeVisuals: false,
    hasNativeItems: false,
    isV2: false,
  };
}

function unsupported(path: string, message: string): never {
  throw new V1ProjectionError("UNSUPPORTED_V2_STATE", path, message);
}

function legacyVisualItemIds(plan: EditPlanV2): Set<string> {
  const ids = new Set<string>();
  for (const wrapper of plan.legacyV1?.sceneWrappers ?? []) {
    ids.add(wrapper.baseItemId);
    for (const itemId of wrapper.layerItemIds) ids.add(itemId);
    for (const itemId of wrapper.captionItemIds) ids.add(itemId);
    if (wrapper.transitionOutItemId) ids.add(wrapper.transitionOutItemId);
  }
  return ids;
}

/** Build a renderer-ready plan for one selected item without exposing legacy projection to the UI. */
export function createClipPreviewPlan(
  plan: EditPlanV2,
  selectedItemId: string,
): ClipPreviewPlan | undefined {
  const selected = plan.items.find((item) => item.id === selectedItemId);
  if (!selected) return undefined;
  const legacyPlan = createLegacyClipContext(plan, selected);
  if (legacyPlan) return legacyPlan;

  const linkedAudio = selected.type === "video" ? linkedAudioPartner(plan, selected) : undefined;
  const nativeTransitionMatches =
    selected.type === "transition" ? nativeTransitionVisualMatches(plan, selected) : [];
  const contextVisuals =
    selected.type === "transition"
      ? nativeTransitionMatches.length === 1
        ? nativeTransitionMatches[0]!
        : []
      : selected.type === "effect"
        ? effectPreviewVisuals(plan, selected)
        : [];
  const transitionAudio =
    selected.type === "transition" && nativeTransitionMatches.length === 1
      ? nativeTransitionMatches[0]!
          .map((visual) => getLinkedSourceAudioPair(plan, visual.id)?.[1])
          .filter((audio): audio is AudioItemV2 => audio !== undefined)
      : [];
  const allAudioEnvelopes =
    selected.type === "transition" ? linkedAudioTransitionEnvelopes(plan) : new Map();
  const offset =
    contextVisuals.length > 0
      ? Math.min(selected.startFrame, ...contextVisuals.map((item) => item.startFrame))
      : selected.startFrame;
  const items = [
    withPreviewStart(selected, selected.startFrame - offset),
    ...contextVisuals.map((item) => withPreviewStart(item, item.startFrame - offset)),
    ...(linkedAudio ? [withPreviewStart(linkedAudio, linkedAudio.startFrame - offset)] : []),
    ...transitionAudio
      .filter((audio) => audio.id !== linkedAudio?.id)
      .map((audio) => {
        const previewAudio = withPreviewStart(audio, audio.startFrame - offset);
        const envelopes = allAudioEnvelopes.get(audio.id) ?? [];
        if (envelopes.length > 0 && previewAudio.type === "audio") {
          previewAudio.settings = structuredClone(audio.settings);
          previewAudio.settings.previewTransitionGainPoints = transitionAudioGainPoints(
            audio,
            envelopes,
          );
          delete previewAudio.groupId;
          delete previewAudio.sourceVideoItemId;
        }
        return previewAudio;
      }),
  ];
  const trackIds = new Set(items.map((item) => item.trackId));
  return {
    plan: {
      ...plan,
      tracks: plan.tracks.filter((track) => trackIds.has(track.id)),
      items,
      legacyV1: undefined,
    },
    offset,
    durationFrames:
      contextVisuals.length > 0
        ? Math.max(...items.map((item) => item.startFrame + item.durationFrames))
        : selected.durationFrames,
  };
}

function effectPreviewVisuals(
  plan: EditPlanV2,
  effect: Extract<Item, { type: "effect" }>,
): VisualItemV2[] {
  const effectTrack = plan.tracks.find((track) => track.id === effect.trackId);
  if (!effectTrack || effectTrack.type !== "effect") return [];
  const effectEnd = effect.startFrame + effect.durationFrames;
  return plan.items.filter((item): item is VisualItemV2 => {
    if (item.type !== "video" && item.type !== "image") return false;
    const track = plan.tracks.find((candidate) => candidate.id === item.trackId);
    return (
      track?.type === "video" &&
      track.visible &&
      track.order < effectTrack.order &&
      item.startFrame < effectEnd &&
      item.startFrame + item.durationFrames > effect.startFrame
    );
  });
}

function linkedAudioPartner(plan: EditPlanV2, video: VisualItemV2): AudioItemV2 | undefined {
  if (video.type !== "video") return undefined;
  const audio = getLinkedSourceAudioPair(plan, video.id)?.[1];
  if (!audio) return undefined;
  const track = plan.tracks.find((candidate) => candidate.id === audio.trackId);
  if (
    !track ||
    track.type !== "audio" ||
    !track.visible ||
    track.muted ||
    track.gain <= 0 ||
    audio.settings.gain <= 0
  ) {
    return undefined;
  }
  return audio;
}

function createLegacyClipContext(plan: EditPlanV2, target: Item): ClipPreviewPlan | undefined {
  const legacy = plan.legacyV1;
  if (!legacy || (target.type !== "caption" && target.type !== "transition")) return undefined;
  const itemById = new Map(plan.items.map((item) => [item.id, item]));
  const targetWrapper = legacy.sceneWrappers.find((wrapper) =>
    target.type === "caption"
      ? wrapper.captionItemIds.includes(target.id)
      : wrapper.transitionOutItemId === target.id,
  );
  if (!targetWrapper) return undefined;
  const chronologicalWrappers = legacyWrappersByTimelinePosition(plan);
  const sceneIndex = chronologicalWrappers.findIndex(
    (wrapper) => wrapper.baseItemId === targetWrapper.baseItemId,
  );
  const previousWrapper = chronologicalWrappers[sceneIndex - 1];
  const nextWrapper = chronologicalWrappers[sceneIndex + 1];
  const wrappers =
    target.type === "transition"
      ? nextWrapper
        ? [targetWrapper, nextWrapper]
        : previousWrapper
          ? [previousWrapper, targetWrapper]
          : [targetWrapper]
      : [targetWrapper];
  if (target.type === "transition" && wrappers.length < 2) return undefined;

  const bases = wrappers.map((wrapper) => itemById.get(wrapper.baseItemId));
  if (bases.some((base) => !base || (base.type !== "video" && base.type !== "image")))
    return undefined;
  const offset = Math.min(...bases.map((base) => base!.startFrame));
  const items: Item[] = [];
  const sceneWrappers: LegacyV1SceneWrapper[] = [];
  for (const wrapper of wrappers) {
    const base = itemById.get(wrapper.baseItemId);
    if (!base || (base.type !== "video" && base.type !== "image")) return undefined;
    const layers = wrapper.layerItemIds.map((id) => itemById.get(id));
    const captionIds =
      target.type === "caption"
        ? wrapper.captionItemIds.filter((id) => id === target.id)
        : wrapper.captionItemIds;
    const captions = captionIds.map((id) => itemById.get(id));
    if (layers.some((item) => !item) || captions.some((item) => !item)) return undefined;

    items.push(withPreviewStart(base, base.startFrame - offset, true));
    for (const layer of layers) items.push(withPreviewStart(layer!, layer!.startFrame - offset));
    for (const caption of captions)
      items.push(withPreviewStart(caption!, caption!.startFrame - offset));
    const keepTransition =
      target.type === "transition" && wrapper.baseItemId === targetWrapper.baseItemId;
    if (keepTransition && wrapper.transitionOutItemId) {
      const transition = itemById.get(wrapper.transitionOutItemId);
      if (!transition) return undefined;
      items.push(withPreviewStart(transition, transition.startFrame - offset));
    }
    sceneWrappers.push({
      sourceSceneId: wrapper.sourceSceneId,
      baseItemId: wrapper.baseItemId,
      layerItemIds: [...wrapper.layerItemIds],
      sourceLayerIds: [...wrapper.sourceLayerIds],
      captionItemIds: captionIds,
      ...(keepTransition && wrapper.transitionOutItemId
        ? { transitionOutItemId: wrapper.transitionOutItemId }
        : {}),
    });
  }

  const trackIds = new Set(items.map((item) => item.trackId));
  return {
    plan: {
      ...plan,
      tracks: plan.tracks.filter((track) => trackIds.has(track.id)),
      items,
      legacyV1: {
        sceneWrappers,
        trackOrderIds: legacy.trackOrderIds.filter((id) => trackIds.has(id)),
        audioItems: { sfxItemIds: [] },
      },
    },
    offset,
    durationFrames: Math.max(...items.map((item) => item.startFrame + item.durationFrames)),
  };
}

function withPreviewStart(
  item: Item,
  startFrame: number,
  legacyBase = false,
  preserveSourceAudioLink = false,
): Item {
  if (legacyBase && item.type === "video") {
    const { groupId: _groupId, ...video } = item;
    return {
      ...video,
      startFrame,
      settings: { ...item.settings, sourceAudio: { hasAudio: false, gain: 0 } },
    };
  }
  const previewItem = { ...item, startFrame };
  if (!preserveSourceAudioLink) {
    delete previewItem.groupId;
    if (previewItem.type === "audio") delete previewItem.sourceVideoItemId;
  }
  return previewItem;
}

function createLegacyVisualProjection(
  plan: EditPlanV2,
  visualIds: Set<string>,
): EditPlanV2 | undefined {
  const legacy = plan.legacyV1;
  if (!legacy) return undefined;

  const visualItems = plan.items.filter((item) => visualIds.has(item.id));
  const visualTrackIds = new Set(visualItems.map((item) => item.trackId));
  const trackOrderIds = legacy.trackOrderIds.filter((trackId) => visualTrackIds.has(trackId));
  const baseItemIds = new Set(legacy.sceneWrappers.map((wrapper) => wrapper.baseItemId));
  const projectionDeltas = new Map<string, number>();
  let cursor = 0;
  const chronologicalWrappers = legacyWrappersByTimelinePosition(plan);
  for (const wrapper of chronologicalWrappers) {
    const base = plan.items.find((item) => item.id === wrapper.baseItemId);
    if (!base) continue;
    const delta = cursor - base.startFrame;
    for (const id of [
      wrapper.baseItemId,
      ...wrapper.layerItemIds,
      ...wrapper.captionItemIds,
      ...(wrapper.transitionOutItemId ? [wrapper.transitionOutItemId] : []),
    ]) {
      projectionDeltas.set(id, delta);
    }
    const transition = wrapper.transitionOutItemId
      ? plan.items.find((item) => item.id === wrapper.transitionOutItemId)
      : undefined;
    cursor +=
      base.durationFrames -
      (transition?.type === "transition"
        ? transitionOverlapFrames(transition.settings.type, transition.durationFrames)
        : 0);
  }
  return {
    ...plan,
    tracks: plan.tracks
      .filter((track) => trackOrderIds.includes(track.id))
      .map((track) =>
        track.type === "video" || track.type === "transition" ? { ...track, visible: true } : track,
      ),
    items: visualItems.map((item) => {
      const { groupId: _groupId, ...projectionItem } = item;
      projectionItem.startFrame += projectionDeltas.get(item.id) ?? 0;
      if (projectionItem.type === "caption")
        return {
          ...projectionItem,
          settings: {
            ...projectionItem.settings,
            placement: {
              landscape: { mode: "legacy-v1" as const },
              portrait: { mode: "legacy-v1" as const },
            },
          },
        };
      if (projectionItem.type !== "video" || !baseItemIds.has(projectionItem.id))
        return projectionItem;
      return {
        ...projectionItem,
        settings: {
          ...projectionItem.settings,
          // The linked audio item is rendered separately from the original V2 plan.
          sourceAudio: { hasAudio: false, gain: 0 },
        },
      };
    }),
    legacyV1: {
      sceneWrappers: chronologicalWrappers.map(
        ({ sourceAudioItemId: _sourceAudioItemId, ...wrapper }) => ({
          ...wrapper,
        }),
      ),
      trackOrderIds,
      audioItems: { sfxItemIds: [] },
    },
  };
}

function effectiveV2AudioGain(
  item: Extract<EditPlanV2["items"][number], { type: "audio" }>,
  trackById: Map<string, EditPlanV2["tracks"][number]>,
): number {
  const track = trackById.get(item.trackId);
  if (!track || track.type !== "audio") {
    unsupported(`items.${item.id}.trackId`, "音声トラックが必要です");
  }
  if (!track.visible || track.muted || item.settings.gain <= 0 || track.gain <= 0) return 0;

  const gain = item.settings.gain * track.gain;
  if (!Number.isFinite(gain)) {
    unsupported(`items.${item.id}.settings.gain`, "実効音量を計算できません");
  }
  return gain;
}

/** Reject audio gains HyperFrames would clamp during export; previews may use larger gains. */
export function validateV2AudioExportGains(plan: EditPlanV2): void {
  const trackById = new Map(plan.tracks.map((track) => [track.id, track]));
  for (const item of plan.items) {
    if (item.type !== "audio") continue;
    const gain = effectiveV2AudioGain(item, trackById);
    if (gain < 0) {
      unsupported(
        `items.${item.id}.settings.gain`,
        `実効音量${gain}が負の値です。音量は0以上で指定してください`,
      );
    }
    if (gain > MAX_HYPERFRAMES_AUDIO_VOLUME) {
      unsupported(
        `items.${item.id}.settings.gain`,
        `実効音量${gain}がHyperFrames 0.9.28の書き出し上限${MAX_HYPERFRAMES_AUDIO_VOLUME}（+12 dB）を超えています`,
      );
    }
    if (gain === 0) continue;
    item.settings.gainPoints?.forEach((point, index) => {
      if (point.value > MAX_HYPERFRAMES_AUDIO_VOLUME) {
        unsupported(
          `items.${item.id}.settings.gainPoints[${index}].value`,
          `音量ポイント${point.value}がHyperFrames 0.9.28のレーン上限${MAX_HYPERFRAMES_AUDIO_VOLUME}（+12 dB）を超えています`,
        );
      }
      const effectivePointGain = gain * point.value;
      if (effectivePointGain > MAX_HYPERFRAMES_AUDIO_VOLUME) {
        unsupported(
          `items.${item.id}.settings.gainPoints[${index}].value`,
          `実効音量${effectivePointGain}がHyperFrames 0.9.28の書き出し上限${MAX_HYPERFRAMES_AUDIO_VOLUME}（+12 dB）を超えています`,
        );
      }
    });
  }
}

function resolveNativeTransition(
  plan: EditPlanV2,
  transition: Extract<Item, { type: "transition" }>,
  trackById: Map<string, EditPlanV2["tracks"][number]>,
): RenderTransitionNode | undefined {
  const transitionTrack = trackById.get(transition.trackId);
  if (!transitionTrack || transitionTrack.type !== "transition") {
    unsupported(`items.${transition.id}.trackId`, "transitionトラックが必要です");
  }
  const targetTrackId = transition.settings.targetTrackId;
  const targetTrack = targetTrackId ? trackById.get(targetTrackId) : undefined;
  if (!targetTrack || targetTrack.type !== "video") {
    unsupported(`items.${transition.id}.settings.targetTrackId`, "対象の映像トラックが必要です");
  }
  if (!transitionTrack.visible || !targetTrack.visible) return undefined;

  const matches = nativeTransitionVisualMatches(plan, transition);
  if (matches.length !== 1) {
    unsupported(
      `items.${transition.id}`,
      "対象映像トラック上の隣接クリップとトランジション区間を一致させてください",
    );
  }
  const [from, to] = matches[0]!;
  return {
    id: `transition-${transition.id}`,
    itemId: transition.id,
    type: transition.settings.type,
    startFrame: transition.startFrame,
    durationFrames: transition.durationFrames,
    ...(transition.settings.edgeDurationFrames === undefined
      ? {}
      : { edgeDurationFrames: transition.settings.edgeDurationFrames }),
    fromItemId: from.id,
    toItemId: to.id,
  };
}

function nativeTransitionVisualMatches(
  plan: EditPlanV2,
  transition: Extract<Item, { type: "transition" }>,
): Array<[VisualItemV2, VisualItemV2]> {
  const targetTrackId = transition.settings.targetTrackId;
  if (!targetTrackId) return [];
  return getAdjacentVisualPairs(plan, targetTrackId).filter(([from, to]) =>
    nativeTransitionMatchesVisualPair(transition, from, to),
  );
}

function effectStylesAt(
  effects: Array<{
    item: Extract<Item, { type: "effect" }>;
    trackOrder: number;
    itemOrder: number;
    resolved: ResolvedEffectStyle;
  }>,
  frame: number,
): Record<string, string> {
  const defaults: Record<string, string> = {};
  const values: Record<string, string[]> = {};
  for (const effect of effects) {
    Object.assign(defaults, effect.resolved.defaults);
    if (
      effect.item.startFrame <= frame &&
      effect.item.startFrame + effect.item.durationFrames > frame
    ) {
      for (const [property, value] of Object.entries(effect.resolved.styles)) {
        (values[property] ??= []).push(value);
      }
    }
  }
  const styles = { ...defaults };
  for (const [property, activeValues] of Object.entries(values)) {
    styles[property] =
      property === "filter"
        ? activeValues.filter((value) => value !== "none").join(" ") || "none"
        : activeValues.at(-1)!;
  }
  return styles;
}

function resolveEffectSegments(
  plan: EditPlanV2,
  trackById: Map<string, EditPlanV2["tracks"][number]>,
): RenderEffectSegment[] {
  const effectItems = plan.items.flatMap((item, itemOrder) => {
    if (item.type !== "effect") return [];
    const track = trackById.get(item.trackId);
    if (!track || track.type !== "effect")
      unsupported(`items.${item.id}.trackId`, "effectトラックが必要です");
    let resolved: ResolvedEffectStyle;
    try {
      resolved = resolveEffectStyle(item.settings.effectType, item.settings.parameters);
    } catch (error) {
      unsupported(
        `items.${item.id}.settings`,
        error instanceof Error ? error.message : "エフェクト設定が不正です",
      );
    }
    return track.visible ? [{ item, itemOrder, trackOrder: track.order, resolved }] : [];
  });
  const visuals = plan.items.flatMap((item) => {
    if (item.type !== "video" && item.type !== "image") return [];
    const track = trackById.get(item.trackId);
    return track?.type === "video" && track.visible ? [{ item, trackOrder: track.order }] : [];
  });
  const segments: RenderEffectSegment[] = [];
  for (const visual of visuals) {
    const visualEnd = visual.item.startFrame + visual.item.durationFrames;
    const effects = effectItems
      .filter(
        (effect) =>
          effect.trackOrder > visual.trackOrder &&
          effect.item.startFrame < visualEnd &&
          effect.item.startFrame + effect.item.durationFrames > visual.item.startFrame,
      )
      .sort(
        (left, right) => left.trackOrder - right.trackOrder || left.itemOrder - right.itemOrder,
      );
    if (effects.length === 0) continue;
    const boundaries = [
      visual.item.startFrame,
      visualEnd,
      ...effects.flatMap((effect) => [
        Math.max(visual.item.startFrame, effect.item.startFrame),
        Math.min(visualEnd, effect.item.startFrame + effect.item.durationFrames),
      ]),
    ].sort((left, right) => left - right);
    let previousStyles = "";
    for (const frame of [...new Set(boundaries)].slice(0, -1)) {
      const styles = effectStylesAt(effects, frame);
      const signature = JSON.stringify(styles);
      if (signature === previousStyles) continue;
      previousStyles = signature;
      segments.push({ itemId: visual.item.id, startFrame: frame, styles });
    }
  }
  return segments;
}

/** Partition a structurally validated V2 plan without dropping any native item. */
export function partitionV2RenderPlan(plan: EditPlanV2): V2RenderPlanPartition {
  plan = parseV2(plan);
  const legacyIds = legacyVisualItemIds(plan);
  const nativeItems = plan.items.filter(
    (item) => !legacyIds.has(item.id) && item.type !== "audio" && item.type !== "caption",
  );
  const trackById = new Map(plan.tracks.map((track) => [track.id, track]));
  const legacyPlan = createLegacyVisualProjection(plan, legacyIds);
  const legacyStackTrackOrders = (plan.legacyV1?.sceneWrappers ?? []).flatMap((wrapper) =>
    [
      wrapper.baseItemId,
      ...wrapper.layerItemIds,
      ...wrapper.captionItemIds,
      ...(wrapper.transitionOutItemId ? [wrapper.transitionOutItemId] : []),
    ].flatMap((itemId) => {
      const item = plan.items.find((candidate) => candidate.id === itemId);
      const track = item ? trackById.get(item.trackId) : undefined;
      return track && ["video", "caption", "transition"].includes(track.type) ? [track.order] : [];
    }),
  );
  const legacyStackTrackRange = legacyStackTrackOrders.length
    ? {
        minOrder: Math.min(...legacyStackTrackOrders),
        maxOrder: Math.max(...legacyStackTrackOrders),
      }
    : undefined;
  const legacyItemIds = legacyVisualItemIds(plan);
  plan.items.forEach((item) => {
    if (item.type !== "caption" || legacyItemIds.has(item.id)) return;
    const track = trackById.get(item.trackId);
    if (
      track?.visible &&
      legacyStackTrackRange &&
      track.order >= legacyStackTrackRange.minOrder &&
      track.order <= legacyStackTrackRange.maxOrder
    ) {
      unsupported(
        `tracks.${track.id}.order`,
        "独立字幕トラックはlegacy scene合成の途中へ配置できません。合成範囲の外側へ配置してください",
      );
    }
  });
  const nativeVisuals: NativeMediaRenderNode[] = [];
  const transitions: RenderTransitionNode[] = [];
  const transitionDiagnostics: V2RenderDiagnostic[] = [];

  nativeItems.forEach((item, itemOrder) => {
    if (item.type === "transition") {
      const transitionTrack = trackById.get(item.trackId);
      if (!transitionTrack || transitionTrack.type !== "transition") {
        unsupported(`items.${item.id}.trackId`, "transitionトラックが必要です");
      }
      const targetTrack = item.settings.targetTrackId
        ? trackById.get(item.settings.targetTrackId)
        : undefined;
      if (transitionTrack.visible && targetTrack?.visible !== false) {
        const message = nativeTransitionDiagnosticMessage(plan, item);
        if (message) {
          transitionDiagnostics.push({
            itemId: item.id,
            startFrame: item.startFrame,
            durationFrames: item.durationFrames,
            message,
          });
        } else {
          const transition = resolveNativeTransition(plan, item, trackById);
          if (transition) transitions.push(transition);
        }
      }
      return;
    }
    if (item.type === "effect") return;
    if (item.type !== "video" && item.type !== "image")
      unsupported(`items.${item.id}.type`, `${item.type}アイテムのレンダーはまだ対応していません`);
    const track = trackById.get(item.trackId);
    if (!track || track.type !== "video") {
      unsupported(`items.${item.id}.trackId`, "映像トラックが必要です");
    }
    if (!track.visible) return;
    if (
      legacyStackTrackRange &&
      track.order >= legacyStackTrackRange.minOrder &&
      track.order <= legacyStackTrackRange.maxOrder
    ) {
      unsupported(
        `tracks.${track.id}.order`,
        "独立映像トラックはlegacy scene合成トラック範囲の外側へ配置してください",
      );
    }
    const visual = item as VisualItemV2;
    nativeVisuals.push({
      kind: "native-media",
      id: `native-${visual.id}`,
      itemId: visual.id,
      trackId: visual.trackId,
      trackOrder: track.order,
      itemOrder,
      mediaType: visual.type,
      asset: visual.asset,
      startFrame: visual.startFrame,
      durationFrames: visual.durationFrames,
      sourceStartFrame: visual.sourceStartFrame,
      speed: visual.settings.speed ?? 1,
      framing: structuredClone(visual.settings.framing),
      ...(visual.settings.layout === undefined
        ? {}
        : { layout: structuredClone(visual.settings.layout) }),
      ...(visual.settings.fit === undefined ? {} : { fit: visual.settings.fit }),
      ...(visual.settings.opacity === undefined ? {} : { opacity: visual.settings.opacity }),
      ...(visual.settings.zoom === undefined
        ? {}
        : { zoom: structuredClone(visual.settings.zoom) }),
      ...(visual.settings.zoomAnimation === undefined
        ? {}
        : { zoomAnimation: structuredClone(visual.settings.zoomAnimation) }),
    });
  });

  const effectSegments = resolveEffectSegments(plan, trackById);

  return {
    ...(legacyPlan === undefined ? {} : { legacyPlan }),
    nativeVisuals,
    transitions,
    transitionDiagnostics,
    effectSegments,
    hasNativeItems: nativeItems.length > 0,
    durationFrames: plan.items.reduce(
      (duration, item) => Math.max(duration, item.startFrame + item.durationFrames),
      0,
    ),
    ...(legacyStackTrackRange === undefined ? {} : { legacyStackTrackRange }),
  };
}

interface LinkedAudioTransitionEnvelope {
  mode: "cut" | "crossfade";
  role: "incoming" | "outgoing";
  overlapFrames: number;
  durationFrames: number;
}

function transitionAudioFactor(envelope: LinkedAudioTransitionEnvelope, frame: number): number {
  if (envelope.mode === "cut") {
    const switchFrame =
      envelope.role === "incoming"
        ? Math.ceil(envelope.overlapFrames / 2)
        : envelope.durationFrames - envelope.overlapFrames + Math.ceil(envelope.overlapFrames / 2);
    return envelope.role === "incoming"
      ? frame < switchFrame
        ? 0
        : 1
      : frame < switchFrame
        ? 1
        : 0;
  }
  return envelope.role === "incoming"
    ? Math.min(1, Math.max(0, frame / envelope.overlapFrames))
    : Math.min(1, Math.max(0, (envelope.durationFrames - frame) / envelope.overlapFrames));
}

function transitionAudioGainPoints(
  item: AudioItemV2,
  envelopes: readonly LinkedAudioTransitionEnvelope[],
): AudioGainPointV2[] | undefined {
  if (envelopes.length === 0) return undefined;
  const durationFrames = item.durationFrames;
  const frames = new Set([0, durationFrames]);
  for (const envelope of envelopes) {
    if (envelope.mode === "cut") {
      const switchFrame =
        envelope.role === "incoming"
          ? Math.ceil(envelope.overlapFrames / 2)
          : durationFrames - envelope.overlapFrames + Math.ceil(envelope.overlapFrames / 2);
      frames.add(Math.max(0, switchFrame - 1));
      frames.add(Math.min(durationFrames, switchFrame));
    } else if (envelope.role === "incoming") {
      frames.add(0);
      frames.add(envelope.overlapFrames);
    } else {
      frames.add(durationFrames - envelope.overlapFrames);
      frames.add(durationFrames);
    }
  }
  const ordered = [...frames].sort((left, right) => left - right);
  for (let index = 0; index < ordered.length - 1; index += 1) {
    const start = ordered[index]!;
    const end = ordered[index + 1]!;
    const changing = envelopes.filter(
      (envelope) => transitionAudioFactor(envelope, start) !== transitionAudioFactor(envelope, end),
    );
    if (changing.length > 1) {
      for (let frame = start + 1; frame < end; frame += 1) frames.add(frame);
    }
  }
  const sampledFrames = [...frames].sort((left, right) => left - right);
  const result = sampledFrames.map((frame, index): AudioGainPointV2 => {
    const nextFrame = sampledFrames[index + 1];
    const changingEnvelopes =
      nextFrame === undefined
        ? []
        : envelopes.filter(
            (envelope) =>
              transitionAudioFactor(envelope, frame) !== transitionAudioFactor(envelope, nextFrame),
          );
    const interpolation =
      nextFrame === undefined
        ? "hold"
        : changingEnvelopes.some((envelope) => envelope.mode === "cut")
          ? "hold"
          : "linear";
    return {
      frame,
      value: envelopes.reduce((gain, envelope) => gain * transitionAudioFactor(envelope, frame), 1),
      interpolation,
    };
  });
  if (result.length > 512 || hyperFramesAutomationPointCount(result) > 512) {
    throw new AudioTransitionAutomationLimitError(item.id);
  }
  return result;
}

class AudioTransitionAutomationLimitError extends Error {
  constructor(itemId: string) {
    super(`items.${itemId}: トランジション音声倍率がHyperFramesの512ポイント上限を超えます`);
  }
}

export function assertAudioTransitionAutomationFits(plan: EditPlanV2, transitionId: string): void {
  const transition = plan.items.find(
    (item): item is Extract<Item, { type: "transition" }> =>
      item.type === "transition" && item.id === transitionId,
  );
  if (!transition) return;
  const matches = nativeTransitionVisualMatches(plan, transition);
  if (matches.length !== 1) return;
  const linkedAudioIds = new Set(
    matches[0]!
      .map((visual) => getLinkedSourceAudioPair(plan, visual.id)?.[1].id)
      .filter((id): id is string => id !== undefined),
  );
  const envelopes = linkedAudioTransitionEnvelopes(plan);
  for (const item of plan.items) {
    if (item.type === "audio" && linkedAudioIds.has(item.id)) {
      transitionAudioGainPoints(item, envelopes.get(item.id) ?? []);
    }
  }
}

function linkedAudioTransitionEnvelopes(
  plan: EditPlanV2,
): Map<string, LinkedAudioTransitionEnvelope[]> {
  const byAudioId = new Map<string, LinkedAudioTransitionEnvelope[]>();
  const trackById = new Map(plan.tracks.map((track) => [track.id, track]));
  for (const item of plan.items) {
    if (
      item.type !== "transition" ||
      item.settings.type === "dip" ||
      plan.legacyV1?.sceneWrappers.some((wrapper) => wrapper.transitionOutItemId === item.id)
    ) {
      continue;
    }
    const transitionTrack = trackById.get(item.trackId);
    const targetTrack = item.settings.targetTrackId
      ? trackById.get(item.settings.targetTrackId)
      : undefined;
    if (!transitionTrack?.visible || !targetTrack?.visible) continue;
    const matches = nativeTransitionVisualMatches(plan, item);
    if (matches.length !== 1) continue;
    const [outgoing, incoming] = matches[0]!;
    const outgoingAudio = getLinkedSourceAudioPair(plan, outgoing.id)?.[1];
    const incomingAudio = getLinkedSourceAudioPair(plan, incoming.id)?.[1];
    if (!outgoingAudio || !incomingAudio) continue;
    const mode = item.settings.audioCrossfade ? "crossfade" : "cut";
    const overlapFrames = transitionOverlapFrames(item.settings.type, item.durationFrames);
    for (const [audio, role] of [
      [outgoingAudio, "outgoing"],
      [incomingAudio, "incoming"],
    ] as const) {
      const envelopes = byAudioId.get(audio.id) ?? [];
      envelopes.push({ mode, role, overlapFrames, durationFrames: audio.durationFrames });
      byAudioId.set(audio.id, envelopes);
    }
  }
  return byAudioId;
}

function renderV2AudioClips(plan: EditPlanV2): RenderAudioClip[] {
  const trackById = new Map(plan.tracks.map((track) => [track.id, track]));
  const audioEnvelopes = linkedAudioTransitionEnvelopes(plan);
  const clips: RenderAudioClip[] = [];

  for (const item of plan.items) {
    if (item.type !== "audio") continue;
    const volume = effectiveV2AudioGain(item, trackById);
    if (volume <= 0) continue;
    const transitionGainPoints =
      item.settings.previewTransitionGainPoints ??
      transitionAudioGainPoints(item, audioEnvelopes.get(item.id) ?? []);
    clips.push({
      kind: "item",
      id: `audio-${item.id}`,
      itemId: item.id,
      trackId: item.trackId,
      asset: item.asset,
      startFrame: item.startFrame,
      durationFrames: item.durationFrames,
      sourceStartFrame: item.sourceStartFrame,
      ...(item.settings.speed === undefined || item.settings.speed === 1
        ? {}
        : { speed: item.settings.speed }),
      ...(item.settings.preservePitch === undefined || item.settings.preservePitch === true
        ? {}
        : { preservePitch: item.settings.preservePitch }),
      volume,
      ...(item.settings.fadeInFrames === undefined
        ? {}
        : { fadeInFrames: item.settings.fadeInFrames }),
      ...(item.settings.fadeOutFrames === undefined
        ? {}
        : { fadeOutFrames: item.settings.fadeOutFrames }),
      ...(item.settings.gainPoints === undefined
        ? {}
        : { gainPoints: structuredClone(item.settings.gainPoints) }),
      ...(transitionGainPoints === undefined
        ? {}
        : { transitionGainPoints: structuredClone(transitionGainPoints) }),
    });
  }

  return clips;
}

function assignTransitionAudioGroups(clips: RenderAudioClip[]): RenderAudioGroup[] {
  const buses: Array<{ group: RenderAudioGroup; endFrame: number }> = [];
  const transitionClips = clips
    .filter((clip) => clip.transitionGainPoints?.length)
    .sort(
      (left, right) =>
        left.startFrame - right.startFrame ||
        left.durationFrames - right.durationFrames ||
        left.id.localeCompare(right.id),
    );

  for (const clip of transitionClips) {
    const shiftedPoints = clip.transitionGainPoints!.map((point) => ({
      ...point,
      frame: point.frame + clip.startFrame,
    }));
    const endFrame = clip.startFrame + clip.durationFrames;
    let bus = buses.find((candidate) => {
      if (candidate.endFrame > clip.startFrame) return false;
      const lastPoint = candidate.group.gainPoints.at(-1);
      const firstPoint = shiftedPoints[0];
      if (
        lastPoint &&
        firstPoint &&
        lastPoint.frame === firstPoint.frame &&
        lastPoint.value !== firstPoint.value
      ) {
        return false;
      }
      const merged = mergeAudioGroupGainPoints(candidate.group.gainPoints, shiftedPoints);
      return hyperFramesAutomationPointCount(merged) <= 512;
    });
    if (!bus) {
      const id = `transition-${clip.itemId ?? clip.id}`;
      bus = {
        group: { id, gainPoints: [] },
        endFrame: clip.startFrame,
      };
      buses.push(bus);
    }
    bus.group.gainPoints = mergeAudioGroupGainPoints(bus.group.gainPoints, shiftedPoints);
    bus.endFrame = endFrame;
    clip.transitionAudioGroupId = bus.group.id;
  }

  return buses.map(({ group }) => group);
}

function mergeAudioGroupGainPoints(
  existing: readonly AudioGainPointV2[],
  incoming: readonly AudioGainPointV2[],
): AudioGainPointV2[] {
  const byFrame = new Map(existing.map((point) => [point.frame, point]));
  for (const point of incoming) byFrame.set(point.frame, point);
  return [...byFrame.values()].sort((left, right) => left.frame - right.frame);
}

/** Build a renderer plan from legacy compatibility nodes and native V2 visuals. */
export function createV2RenderPlan(
  plan: EditPlanV2,
  style: RenderStyle,
  partition: V2RenderPlanPartition,
  legacyRenderPlan?: RenderPlan,
): RenderPlan {
  const wrappers = legacyWrappersByTimelinePosition(plan);
  const wrapperBySceneId = new Map(
    wrappers.map((wrapper, index) => [wrapper.sourceSceneId, { wrapper, index }]),
  );
  const itemById = new Map(plan.items.map((item) => [item.id, item]));
  const trackById = new Map(plan.tracks.map((track) => [track.id, track]));
  const itemIsVisible = (itemId: string | undefined): boolean => {
    const item = itemId ? itemById.get(itemId) : undefined;
    return item ? (trackById.get(item.trackId)?.visible ?? true) : true;
  };
  const transitionIsVisible = (wrapper: (typeof wrappers)[number] | undefined): boolean =>
    itemIsVisible(wrapper?.transitionOutItemId);
  const legacyNodes =
    legacyRenderPlan?.visualNodes
      .filter((node): node is LegacySceneRenderNode => node.kind === "legacy-scene")
      .map((node) => {
        const wrapperEntry = wrapperBySceneId.get(node.scene.id);
        const wrapper = wrapperEntry?.wrapper;
        if (!wrapper) return node;
        const base = itemById.get(wrapper.baseItemId);
        if (!base || (base.type !== "video" && base.type !== "image")) return node;
        const baseTrack = trackById.get(base.trackId);

        const sourceLayerIndexes = new Map(
          wrapper.sourceLayerIds.map((sourceLayerId, index) => [sourceLayerId, index]),
        );
        const layers = node.scene.layers
          ?.filter((layer) => {
            const layerIndex = sourceLayerIndexes.get(layer.id);
            return itemIsVisible(
              layerIndex === undefined ? undefined : wrapper.layerItemIds[layerIndex],
            );
          })
          .map((layer) => {
            const layerIndex = sourceLayerIndexes.get(layer.id);
            const sourceLayerId =
              layerIndex === undefined ? undefined : wrapper.layerItemIds[layerIndex];
            const sourceLayer = sourceLayerId ? itemById.get(sourceLayerId) : undefined;
            return sourceLayer && (sourceLayer.type === "video" || sourceLayer.type === "image")
              ? {
                  ...layer,
                  itemId: sourceLayer.id,
                  trackOrder: trackById.get(sourceLayer.trackId)?.order,
                  absoluteStartFrame: sourceLayer.startFrame,
                  absoluteEndFrame: sourceLayer.startFrame + sourceLayer.durationFrames,
                }
              : layer;
          });

        return {
          ...node,
          scene: {
            ...node.scene,
            baseItemId: base.id,
            baseTrackOrder: baseTrack?.order,
            startFrame: base.startFrame,
            endFrame: base.startFrame + base.durationFrames,
            ...(wrapper.transitionOutItemId
              ? (() => {
                  const transition = itemById.get(wrapper.transitionOutItemId!);
                  if (!transition || transition.type !== "transition") return {};
                  return {
                    transitionOut: {
                      type: transition.settings.type,
                      durationFrames:
                        transition.settings.type === "dip"
                          ? transition.settings.edgeDurationFrames!
                          : transition.durationFrames,
                    },
                  };
                })()
              : {}),
            baseVisible: itemIsVisible(wrapper.baseItemId),
            transitionVisible: transitionIsVisible(wrapper),
            incomingTransitionVisible: transitionIsVisible(
              wrapperEntry && wrapperEntry.index > 0 ? wrappers[wrapperEntry.index - 1] : undefined,
            ),
            ...(wrapper.suppressEntranceAnimation ? { suppressEntranceAnimation: true } : {}),
            ...(layers === undefined ? {} : { layers }),
          },
        };
      }) ?? [];
  legacyNodes.sort(
    (left, right) => left.scene.startFrame - right.scene.startFrame || left.index - right.index,
  );
  for (let index = 0; index < legacyNodes.length; index += 1) {
    const previous = legacyNodes[index - 1];
    const current = legacyNodes[index]!;
    current.scene.incomingTransition = previous?.scene.transitionOut ?? {
      type: "cut",
      durationFrames: 0,
    };
    current.scene.incomingTransitionVisible = current.scene.suppressEntranceAnimation
      ? false
      : previous?.scene.transitionVisible;
  }
  const audioClips = renderV2AudioClips(plan);
  const audioGroups = assignTransitionAudioGroups(audioClips);
  const captionStyle = plan.captionStyle;
  const renderStyle = {
    ...style,
    ...(captionStyle?.font === undefined ? {} : { captionFont: captionStyle.font }),
    captionFontSize: captionStyle?.fontSize ?? DEFAULT_CAPTION_FONT_SIZE,
    ...(captionStyle?.textColor === undefined ? {} : { captionColor: captionStyle.textColor }),
    ...(captionStyle?.backgroundColor === undefined
      ? {}
      : { captionPlate: captionStyle.backgroundColor }),
  };
  return {
    id: plan.id,
    ...(plan.title === undefined ? {} : { title: plan.title }),
    fps: plan.fps,
    durationFrames: partition.durationFrames,
    legacyDurationFrames: legacyNodes.reduce(
      (duration, node) => Math.max(duration, node.scene.endFrame),
      0,
    ),
    style: renderStyle,
    ...(plan.captionSpeakers === undefined
      ? {}
      : { captionSpeakers: structuredClone(plan.captionSpeakers) }),
    visualNodes: [...legacyNodes, ...partition.nativeVisuals],
    transitions: structuredClone(partition.transitions),
    ...(partition.transitionDiagnostics.length === 0
      ? {}
      : { transitionDiagnostics: structuredClone(partition.transitionDiagnostics) }),
    effectSegments: structuredClone(partition.effectSegments),
    captions: plan.items.flatMap((item, itemOrder) => {
      if (item.type !== "caption") return [];
      const track = trackById.get(item.trackId);
      if (!track || track.type !== "caption" || !track.visible) return [];
      return [
        {
          kind: "caption" as const,
          id: item.id,
          trackOrder: track.order,
          itemOrder,
          startFrame: item.startFrame,
          durationFrames: Math.max(item.durationFrames, item.settings.animationDurationFrames ?? 0),
          text: item.settings.text,
          placement: structuredClone(item.settings.placement),
          ...(item.settings.style === undefined
            ? {}
            : { style: structuredClone(item.settings.style) }),
          ...(item.settings.speaker === undefined ? {} : { speaker: item.settings.speaker }),
          ...(item.settings.animationDurationFrames === undefined
            ? {}
            : { animationDurationFrames: item.settings.animationDurationFrames }),
        },
      ];
    }),
    audioClips,
    ...(audioGroups.length === 0 ? {} : { audioGroups }),
    audioExpected: audioClips.length > 0,
    hasNativeVisuals: partition.nativeVisuals.length > 0,
    hasNativeItems: partition.hasNativeItems,
    isV2: true,
    ...(partition.legacyStackTrackRange === undefined
      ? {}
      : { legacyStackTrackRange: partition.legacyStackTrackRange }),
  };
}
