import { assetExtensions, isSafeAssetPath } from "./asset-types.js";
import { hyperFramesAutomationPointCount } from "./audio-automation.js";

export type Aspect = "landscape" | "portrait";

export const DEFAULT_CAPTION_FONT_SIZE = 72;

export type TrackType = "video" | "audio" | "caption" | "transition" | "effect";

export interface AudioTrackV2 {
  id: string;
  type: "audio";
  order: number;
  visible: boolean;
  locked: boolean;
  gain: number;
  muted: boolean;
}

export interface TrackV2 {
  id: string;
  type: Exclude<TrackType, "audio">;
  order: number;
  visible: boolean;
  locked: boolean;
}

export type Track = TrackV2 | AudioTrackV2;

export interface Point {
  x: number;
  y: number;
}

export interface Rectangle extends Point {
  width: number;
  height: number;
}

export type AspectPoints = Record<Aspect, Point>;
export type AspectRectangles = Record<Aspect, Rectangle>;

export interface ZoomV2 {
  from: number;
  to: number;
  durationFrames: number;
}

export interface ZoomKeyframeV2 {
  frame: number;
  magnification: number;
  pivot: Point;
  interpolation: AudioGainInterpolationV2;
  curve?: number;
}

export interface ZoomAnimationV2 {
  keyframes: ZoomKeyframeV2[];
}

export interface VisualSettingsV2 {
  framing: AspectPoints;
  layout?: AspectRectangles;
  fit?: "cover" | "contain";
  opacity?: number;
  speed?: number;
  sourceSpanFrames?: number;
  zoom?: ZoomV2;
  zoomAnimation?: ZoomAnimationV2;
  /** Preserves the source audio state represented by a v1 scene. */
  sourceAudio?: { hasAudio: boolean; gain: number };
}

export interface AudioSettingsV2 {
  gain: number;
  speed?: number;
  sourceSpanFrames?: number;
  preservePitch?: boolean;
  fadeInFrames?: number;
  fadeOutFrames?: number;
  gainPoints?: AudioGainPointV2[];
  /** Temporary clip-preview context; source plans never populate this field. */
  previewTransitionGainPoints?: AudioGainPointV2[];
  voiceGeneration?: VoiceGenerationMetadataV2;
}

interface VoiceGenerationMetadataBaseV2 {
  speaker: string;
  model: string;
  voiceId: string;
  text: string;
}

export interface ElevenLabsVoiceSettingsV2 {
  stability?: number;
  similarityBoost?: number;
  style?: number;
  useSpeakerBoost?: boolean;
  speed?: number;
}

export type VoiceGenerationMetadataV2 =
  | (VoiceGenerationMetadataBaseV2 & { engine: "voicevox"; voiceSettings?: never })
  | (VoiceGenerationMetadataBaseV2 & { engine: "aivis"; voiceSettings?: never })
  | (VoiceGenerationMetadataBaseV2 & {
      engine: "elevenlabs";
      voiceSettings?: ElevenLabsVoiceSettingsV2;
    });

const elevenLabsVoiceSettingsByModel = {
  eleven_v3: ["stability"],
  eleven_v4: ["stability", "similarityBoost"],
  eleven_v4_turbo: ["stability", "similarityBoost"],
  eleven_multilingual_v2: ["stability", "similarityBoost", "style", "useSpeakerBoost", "speed"],
  eleven_flash_v2_5: ["stability", "similarityBoost", "style", "useSpeakerBoost", "speed"],
  eleven_flash_v2: ["stability", "similarityBoost", "style", "useSpeakerBoost", "speed"],
} as const;

export function isKnownElevenLabsModel(model: string): boolean {
  return Object.hasOwn(elevenLabsVoiceSettingsByModel, model);
}

export function unsupportedElevenLabsVoiceSetting(model: string, setting: string): boolean {
  const supported =
    elevenLabsVoiceSettingsByModel[model as keyof typeof elevenLabsVoiceSettingsByModel];
  return !supported || !(supported as readonly string[]).includes(setting);
}

export const voiceGenerationLimits = {
  speaker: 100,
  model: 100,
  voiceId: 256,
  text: { voicevox: 100, aivis: 100, elevenlabs: 5000 },
} as const;

function characterCount(value: string): number {
  return Array.from(value).length;
}

export type AudioGainInterpolationV2 = "hold" | "linear" | "curve";

export interface AudioGainPointV2 {
  frame: number;
  value: number;
  /** Interpolation from this point to the next point. */
  interpolation: AudioGainInterpolationV2;
  /** HyperFrames curve parameter in [-1, 1], only used when interpolation is curve. */
  curve?: number;
}

export type CaptionPlacementV2 =
  | { mode: "legacy-v1" }
  | { mode: "center"; x: number; y: number; width: number; lineBreaks: number[] };

export interface CaptionSettingsV2 {
  text: string;
  narrationText?: string;
  voiceGeneration?: VoiceGenerationMetadataV2;
  speaker?: string;
  style?: CaptionStyleV2;
  placement: Record<Aspect, CaptionPlacementV2>;
  /** Full caption animation length when its visible item is clipped by an owner or work boundary. */
  animationDurationFrames?: number;
}

export interface CaptionStyleV2 {
  fontSize?: number;
  font?: string;
  textColor?: string;
  backgroundColor?: string;
}

export interface SpeakerPresetV2 {
  id: string;
  displayName: string;
  voice: Omit<VoiceGenerationMetadataV2, "text">;
  captionStyle: Required<Pick<CaptionStyleV2, "font" | "textColor" | "backgroundColor">>;
}

export type TransitionTypeV2 =
  | "crossfade"
  | "dip"
  | "slide-left"
  | "slide-right"
  | "slide-up"
  | "slide-down";
export type TransitionSelectionV2 = TransitionTypeV2 | "cut";

/** Crossfade and slide consume the same overlap; dip stays within its scene. */
export function transitionOverlapFrames(type: TransitionTypeV2, durationFrames: number): number {
  return type === "crossfade" || type.startsWith("slide-") ? durationFrames : 0;
}

export interface TransitionSettingsV2 {
  type: TransitionTypeV2;
  targetTrackId?: string;
  /** Crossfade linked source audio during a native visual overlap. */
  audioCrossfade?: boolean;
  /** Full crossfade animation length when the visible item is clipped by the work boundary. */
  animationDurationFrames?: number;
  /** For dip, the fade-in and fade-out edge length. */
  edgeDurationFrames?: number;
}

interface ItemBaseV2 {
  id: string;
  trackId: string;
  startFrame: number;
  durationFrames: number;
  groupId?: string;
}

export interface VisualItemV2 extends ItemBaseV2 {
  type: "video" | "image";
  asset: string;
  sourceStartFrame: number;
  settings: VisualSettingsV2;
}

export interface AudioItemV2 extends ItemBaseV2 {
  type: "audio";
  asset: string;
  sourceStartFrame: number;
  sourceVideoItemId?: string;
  sourceCaptionId?: string;
  settings: AudioSettingsV2;
}

export interface CaptionItemV2 extends ItemBaseV2 {
  type: "caption";
  settings: CaptionSettingsV2;
}

export interface TransitionItemV2 extends ItemBaseV2 {
  type: "transition";
  settings: TransitionSettingsV2;
}

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface EffectItemV2 extends ItemBaseV2 {
  type: "effect";
  settings: { effectType: string; parameters: Record<string, JsonValue> };
}

export type Item = VisualItemV2 | AudioItemV2 | CaptionItemV2 | TransitionItemV2 | EffectItemV2;

export interface LegacyV1SceneWrapper {
  sourceSceneId: string;
  baseItemId: string;
  layerItemIds: string[];
  sourceLayerIds: string[];
  captionItemIds: string[];
  sourceAudioItemId?: string;
  transitionOutItemId?: string;
  suppressEntranceAnimation?: boolean;
}

export interface LegacyV1AudioItems {
  musicItemId?: string;
  voiceItemId?: string;
  sfxItemIds: string[];
}

export interface LegacyV1Metadata {
  sceneWrappers: LegacyV1SceneWrapper[];
  /** Relative order of tracks represented by the legacy wrappers/categories only. */
  trackOrderIds: string[];
  audioItems: LegacyV1AudioItems;
}

export interface EditPlanV2 {
  schemaVersion: 2;
  sourceAudioLinksVersion?: 1;
  id: string;
  title?: string;
  fps: number;
  style: string;
  captionSpeakers?: Record<string, { label: string; color: string }>;
  captionStyle?: CaptionStyleV2;
  speakerPresets?: SpeakerPresetV2[];
  tracks: Track[];
  items: Item[];
  /** Rendering-only compatibility for scene wrapper ordering in v1. */
  legacyV1?: LegacyV1Metadata;
}

export function getAdjacentVisualPairs(
  plan: Pick<EditPlanV2, "items">,
  targetTrackId?: string,
): Array<[VisualItemV2, VisualItemV2]> {
  const visuals = plan.items
    .filter(
      (item): item is VisualItemV2 =>
        (item.type === "video" || item.type === "image") &&
        (targetTrackId === undefined || item.trackId === targetTrackId),
    )
    .sort(
      (left, right) =>
        (targetTrackId === undefined ? left.trackId.localeCompare(right.trackId) : 0) ||
        left.startFrame - right.startFrame ||
        left.id.localeCompare(right.id),
    );
  const pairs: Array<[VisualItemV2, VisualItemV2]> = [];
  for (let index = 1; index < visuals.length; index += 1) {
    const from = visuals[index - 1]!;
    const to = visuals[index]!;
    if (from.trackId === to.trackId) pairs.push([from, to]);
  }
  return pairs;
}

export function nativeTransitionMatchesVisualPair(
  transition: TransitionItemV2,
  from: VisualItemV2,
  to: VisualItemV2,
): boolean {
  if (from.trackId !== to.trackId || transition.settings.targetTrackId !== from.trackId)
    return false;
  const boundary = from.startFrame + from.durationFrames;
  if (transition.settings.type === "dip") {
    const edgeFrames = transition.settings.edgeDurationFrames;
    return (
      edgeFrames !== undefined &&
      to.startFrame === boundary &&
      transition.startFrame === boundary - edgeFrames &&
      transition.durationFrames === edgeFrames * 2 &&
      transition.startFrame >= from.startFrame &&
      transition.startFrame + transition.durationFrames <= to.startFrame + to.durationFrames
    );
  }
  return (
    to.startFrame < boundary &&
    boundary - to.startFrame === transition.durationFrames &&
    transition.startFrame === to.startFrame &&
    transition.startFrame + transition.durationFrames <= to.startFrame + to.durationFrames &&
    transition.durationFrames ===
      transitionOverlapFrames(transition.settings.type, transition.durationFrames)
  );
}

export function nativeTransitionDiagnosticMessage(
  plan: Pick<EditPlanV2, "items" | "tracks">,
  transition: TransitionItemV2,
): string | undefined {
  const target = plan.tracks.find((track) => track.id === transition.settings.targetTrackId);
  if (!target || target.type !== "video") return "対象の映像トラックがありません";
  const matches = getAdjacentVisualPairs(plan, target.id).filter(([from, to]) =>
    nativeTransitionMatchesVisualPair(transition, from, to),
  );
  return matches.length === 1
    ? undefined
    : "対象映像トラック上の隣接クリップとトランジション区間が一致しません";
}

export function getLinkedSourceAudioPair(
  plan: EditPlanV2,
  itemId: string,
): [VisualItemV2 & { type: "video" }, AudioItemV2] | undefined {
  const item = plan.items.find((candidate) => candidate.id === itemId);
  if (!item) return undefined;
  let video: (VisualItemV2 & { type: "video" }) | undefined;
  let audio: AudioItemV2 | undefined;
  if (item.type === "video") {
    video = item as VisualItemV2 & { type: "video" };
    audio = plan.items.find(
      (candidate): candidate is AudioItemV2 =>
        candidate.type === "audio" && candidate.sourceVideoItemId === item.id,
    );
  } else if (item.type === "audio" && item.sourceVideoItemId) {
    audio = item;
    video = plan.items.find(
      (candidate): candidate is VisualItemV2 & { type: "video" } =>
        candidate.type === "video" && candidate.id === item.sourceVideoItemId,
    );
  }
  if (
    !video ||
    !audio ||
    video.id !== audio.sourceVideoItemId ||
    !video.groupId ||
    video.groupId !== audio.groupId
  ) {
    return undefined;
  }
  return [video, audio];
}

/** Read legacy wrappers in timeline order without changing their persisted array order. */
export function legacyWrappersByTimelinePosition(plan: EditPlanV2): LegacyV1SceneWrapper[] {
  const items = new Map(plan.items.map((item) => [item.id, item]));
  return [...(plan.legacyV1?.sceneWrappers ?? [])].sort((left, right) => {
    const leftStart = items.get(left.baseItemId)?.startFrame ?? 0;
    const rightStart = items.get(right.baseItemId)?.startFrame ?? 0;
    return (
      leftStart - rightStart ||
      (left.baseItemId < right.baseItemId ? -1 : left.baseItemId > right.baseItemId ? 1 : 0)
    );
  });
}

/** Wrapper scene partition end; excludes unrelated native items outside the scene sequence. */
export function projectedSceneDurationFrames(plan: EditPlanV2): number {
  const wrappers = legacyWrappersByTimelinePosition(plan);
  let total = 0;
  for (const [index, wrapper] of wrappers.entries()) {
    const base = plan.items.find((item) => item.id === wrapper.baseItemId);
    if (!base) continue;
    const transition = wrapper.transitionOutItemId
      ? plan.items.find((item) => item.id === wrapper.transitionOutItemId)
      : undefined;
    // V1 rejects slide and terminal transitions, so neither can shorten its rendered duration.
    total +=
      base.durationFrames -
      (index < wrappers.length - 1 && transition?.type === "transition"
        ? transitionOverlapFrames(transition.settings.type, transition.durationFrames)
        : 0);
  }
  return total;
}

/** Absolute end of the legacy scene timeline, preserving V2 start-frame gaps and overlaps. */
export function legacySceneTimelineEndFrame(plan: EditPlanV2): number {
  return legacyWrappersByTimelinePosition(plan).reduce((endFrame, wrapper) => {
    const base = plan.items.find((item) => item.id === wrapper.baseItemId);
    return base ? Math.max(endFrame, base.startFrame + base.durationFrames) : endFrame;
  }, 0);
}

export function categorizedLegacyAudioExceedsProjectEnd(plan: EditPlanV2): boolean {
  const audio = plan.legacyV1?.audioItems;
  if (!audio) return false;
  const endFrame = legacySceneTimelineEndFrame(plan);
  return [audio.musicItemId, audio.voiceItemId, ...audio.sfxItemIds].some((id) => {
    const item = id ? plan.items.find((candidate) => candidate.id === id) : undefined;
    return item?.type === "audio" && item.startFrame + item.durationFrames > endFrame;
  });
}

type RecordValue = Record<string, unknown>;

const idPattern = /^[a-z0-9][a-z0-9_-]*$/;
const fpsValues = new Set([24, 25, 30, 50, 60]);
const trackTypes = new Set<TrackType>(["video", "audio", "caption", "transition", "effect"]);
const transitionTypes = new Set<TransitionTypeV2>([
  "crossfade",
  "dip",
  "slide-left",
  "slide-right",
  "slide-up",
  "slide-down",
]);
function fail(path: string, message: string): never {
  throw new Error(`${path}: ${message}`);
}

function record(value: unknown, path: string): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail(path, "オブジェクトが必要です");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null)
    fail(path, "通常のオブジェクトが必要です");
  return value as RecordValue;
}

function onlyKeys(value: RecordValue, allowed: readonly string[], path: string): void {
  const unsupported = Object.keys(value).find((key) => !allowed.includes(key));
  if (unsupported) fail(path, `未対応の項目です: ${unsupported}`);
}

function string(value: unknown, path: string, nonEmpty = true): string {
  if (typeof value !== "string" || (nonEmpty && value.trim() === ""))
    fail(path, "文字列が必要です");
  return value as string;
}

function identifier(value: unknown, path: string): string {
  const result = string(value, path);
  if (!idPattern.test(result)) fail(path, "小文字英数字、_、-で始まるIDが必要です");
  return result;
}

function integer(value: unknown, path: string, minimum = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    fail(path, ` ${minimum}以上の整数が必要です`);
  }
  return value as number;
}

function validateFrameEnd(startFrame: number, durationFrames: number, path: string): void {
  if (!Number.isSafeInteger(startFrame + durationFrames))
    fail(path, "終端フレームが安全な整数の範囲を超えています");
}

function finiteNumber(value: unknown, path: string, minimum = Number.NEGATIVE_INFINITY): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum) {
    fail(path, "有限の数値が必要です");
  }
  return value as number;
}

function boolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") fail(path, "真偽値が必要です");
  return value as boolean;
}

function array(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(path, "配列が必要です");
  return value as unknown[];
}

function validateAsset(
  value: unknown,
  mediaType: "video" | "image" | "audio",
  path: string,
  allowVideoAsAudioSource = false,
): string {
  const asset = string(value, path);
  if (!isSafeAssetPath(asset)) fail(path, "assets/以下の安全な相対パスが必要です");
  const parts = asset.split("/");
  const extension = `.${parts.at(-1)?.split(".").at(-1)?.toLowerCase() ?? ""}`;
  const supportedExtensions =
    mediaType === "audio" && allowVideoAsAudioSource
      ? new Set([...assetExtensions.audio, ...assetExtensions.video])
      : assetExtensions[mediaType];
  if (!supportedExtensions.has(extension)) fail(path, `${mediaType}形式に対応していません`);
  return asset;
}

function validatePoint(value: unknown, path: string): Point {
  const point = record(value, path);
  onlyKeys(point, ["x", "y"], path);
  return {
    x: finiteNumber(point.x, `${path}.x`, 0),
    y: finiteNumber(point.y, `${path}.y`, 0),
  };
}

function validateNormalizedPoint(value: unknown, path: string): Point {
  const point = validatePoint(value, path);
  if (point.x > 1 || point.y > 1) fail(path, "x/yは0〜1の範囲にしてください");
  return point;
}

function validateAspectPair<T>(
  value: unknown,
  path: string,
  validate: (item: unknown, itemPath: string) => T,
): Record<Aspect, T> {
  const pair = record(value, path);
  onlyKeys(pair, ["landscape", "portrait"], path);
  return {
    landscape: validate(pair.landscape, `${path}.landscape`),
    portrait: validate(pair.portrait, `${path}.portrait`),
  };
}

function validateRectangle(value: unknown, path: string): Rectangle {
  const rectangle = record(value, path);
  onlyKeys(rectangle, ["x", "y", "width", "height"], path);
  const x = finiteNumber(rectangle.x, `${path}.x`, 0);
  const y = finiteNumber(rectangle.y, `${path}.y`, 0);
  const width = finiteNumber(rectangle.width, `${path}.width`, Number.MIN_VALUE);
  const height = finiteNumber(rectangle.height, `${path}.height`, Number.MIN_VALUE);
  if (x + width > 1 || y + height > 1) fail(path, "矩形が画面内に収まりません");
  return { x, y, width, height };
}

function validateZoom(value: unknown, path: string): ZoomV2 {
  const zoom = record(value, path);
  onlyKeys(zoom, ["from", "to", "durationFrames"], path);
  const from = finiteNumber(zoom.from, `${path}.from`, 1);
  const to = finiteNumber(zoom.to, `${path}.to`, 1);
  if (from > 2 || to > 2) fail(path, "倍率は1〜2の範囲にしてください");
  return { from, to, durationFrames: integer(zoom.durationFrames, `${path}.durationFrames`, 1) };
}

function validateZoomAnimation(
  value: unknown,
  path: string,
  durationFrames: number,
): ZoomAnimationV2 {
  const zoom = record(value, path);
  onlyKeys(zoom, ["keyframes"], path);
  let previousFrame = -1;
  const rawKeyframes = array(zoom.keyframes, `${path}.keyframes`);
  if (rawKeyframes.length > 512)
    fail(`${path}.keyframes`, "ズームキーフレームは512個以下にしてください");
  const keyframes: ZoomKeyframeV2[] = rawKeyframes.map((raw, index) => {
    const pointPath = `${path}.keyframes[${index}]`;
    const point = record(raw, pointPath);
    onlyKeys(point, ["frame", "magnification", "pivot", "interpolation", "curve"], pointPath);
    const frame = integer(point.frame, `${pointPath}.frame`);
    if (frame > durationFrames)
      fail(`${pointPath}.frame`, "durationFrames以下の整数フレームが必要です");
    if (index > 0 && frame <= previousFrame)
      fail(`${pointPath}.frame`, "キーフレームは昇順で重複できません");
    previousFrame = frame;
    const magnification = finiteNumber(point.magnification, `${pointPath}.magnification`, 1);
    if (magnification > 2) fail(`${pointPath}.magnification`, "倍率は1〜2の範囲にしてください");
    const interpolation = point.interpolation;
    if (interpolation !== "hold" && interpolation !== "linear" && interpolation !== "curve")
      fail(`${pointPath}.interpolation`, "hold、linear、curveのいずれかが必要です");
    const curve =
      point.curve === undefined ? undefined : finiteNumber(point.curve, `${pointPath}.curve`, -1);
    if (curve !== undefined && curve > 1)
      fail(`${pointPath}.curve`, "曲線値は-1〜1の範囲にしてください");
    if (interpolation !== "curve" && curve !== undefined)
      fail(`${pointPath}.curve`, "curve補間以外には曲線値を指定できません");
    return {
      frame,
      magnification,
      pivot: validateNormalizedPoint(point.pivot, `${pointPath}.pivot`),
      interpolation,
      ...(curve === undefined ? {} : { curve }),
    };
  });
  if (keyframes.length === 0) fail(`${path}.keyframes`, "1つ以上のキーフレームが必要です");
  return { keyframes };
}

function validateVisualSettings(
  value: unknown,
  path: string,
  itemType: "video" | "image",
  durationFrames: number,
): VisualSettingsV2 {
  const settings = record(value, path);
  const allowed = [
    "framing",
    "layout",
    "fit",
    "opacity",
    "speed",
    "sourceSpanFrames",
    "zoom",
    "zoomAnimation",
    ...(itemType === "video" ? ["sourceAudio"] : []),
  ];
  onlyKeys(settings, allowed, path);
  const result: VisualSettingsV2 = {
    framing: validateAspectPair(settings.framing, `${path}.framing`, validateNormalizedPoint),
  };
  if (settings.layout !== undefined)
    result.layout = validateAspectPair(settings.layout, `${path}.layout`, validateRectangle);
  if (settings.fit !== undefined) {
    if (settings.fit !== "cover" && settings.fit !== "contain")
      fail(`${path}.fit`, "coverまたはcontainが必要です");
    result.fit = settings.fit;
  }
  if (settings.opacity !== undefined) {
    const opacity = finiteNumber(settings.opacity, `${path}.opacity`, 0);
    if (opacity > 1) fail(`${path}.opacity`, "0〜1の範囲にしてください");
    result.opacity = opacity;
  }
  if (settings.speed !== undefined && itemType === "video")
    result.speed = finiteNumber(settings.speed, `${path}.speed`, 0.25);
  if (settings.speed !== undefined && itemType === "image")
    fail(`${path}.speed`, "videoだけに設定できます");
  if ((result.speed ?? 1) > 10) fail(`${path}.speed`, "0.25〜10の範囲にしてください");
  if (settings.sourceSpanFrames !== undefined) {
    result.sourceSpanFrames = finiteNumber(
      settings.sourceSpanFrames,
      `${path}.sourceSpanFrames`,
      0,
    );
    if (result.sourceSpanFrames === 0) fail(`${path}.sourceSpanFrames`, "0より大きい値が必要です");
    const consumedFrames = durationFrames * (result.speed ?? 1);
    if (
      result.sourceSpanFrames < consumedFrames - 1.000001 ||
      result.sourceSpanFrames > consumedFrames + (result.speed ?? 1) / 2 + 1.000001
    ) {
      fail(`${path}.sourceSpanFrames`, "durationFramesとspeedの素材尺に対して丸め誤差の範囲外です");
    }
  }
  if (settings.zoom !== undefined) result.zoom = validateZoom(settings.zoom, `${path}.zoom`);
  if (settings.zoomAnimation !== undefined)
    result.zoomAnimation = validateZoomAnimation(
      settings.zoomAnimation,
      `${path}.zoomAnimation`,
      durationFrames,
    );
  if (result.zoom !== undefined && result.zoomAnimation !== undefined)
    fail(path, "zoomとzoomAnimationは同時に指定できません");
  if (itemType === "video" && settings.sourceAudio !== undefined) {
    const sourceAudio = record(settings.sourceAudio, `${path}.sourceAudio`);
    onlyKeys(sourceAudio, ["hasAudio", "gain"], `${path}.sourceAudio`);
    result.sourceAudio = {
      hasAudio: boolean(sourceAudio.hasAudio, `${path}.sourceAudio.hasAudio`),
      gain: finiteNumber(sourceAudio.gain, `${path}.sourceAudio.gain`, 0),
    };
  }
  return result;
}

function validateCaptionPlacement(value: unknown, path: string): CaptionPlacementV2 {
  const placement = record(value, path);
  if (placement.mode === "legacy-v1") {
    onlyKeys(placement, ["mode"], path);
    return { mode: "legacy-v1" };
  }
  if (placement.mode !== "center") fail(`${path}.mode`, "centerまたはlegacy-v1が必要です");
  onlyKeys(placement, ["mode", "x", "y", "width", "lineBreaks"], path);
  const x = finiteNumber(placement.x, `${path}.x`, 0);
  const y = finiteNumber(placement.y, `${path}.y`, 0);
  const width = finiteNumber(placement.width, `${path}.width`, Number.MIN_VALUE);
  if (x > 1 || y > 1 || width > 1 || x - width / 2 < 0 || x + width / 2 > 1) {
    fail(path, "字幕の位置と幅は画面内に収まる0〜1の値にしてください");
  }
  const lineBreaks = array(placement.lineBreaks, `${path}.lineBreaks`).map((lineBreak, index) =>
    integer(lineBreak, `${path}.lineBreaks[${index}]`, 1),
  );
  if (lineBreaks.some((lineBreak, index) => index > 0 && lineBreak <= lineBreaks[index - 1])) {
    fail(`${path}.lineBreaks`, "改行位置は昇順で重複なしにしてください");
  }
  return { mode: "center", x, y, width, lineBreaks };
}

function validateVoiceGeneration(value: unknown, path: string): VoiceGenerationMetadataV2 {
  const generation = record(value, path);
  onlyKeys(generation, ["engine", "speaker", "model", "voiceId", "text", "voiceSettings"], path);
  if (
    generation.engine !== "voicevox" &&
    generation.engine !== "aivis" &&
    generation.engine !== "elevenlabs"
  )
    fail(`${path}.engine`, "voicevox、aivis、elevenlabsのいずれかが必要です");
  const fields = {
    speaker: string(generation.speaker, `${path}.speaker`),
    model: string(generation.model, `${path}.model`),
    voiceId: string(generation.voiceId, `${path}.voiceId`),
    text: string(generation.text, `${path}.text`, false),
  };
  for (const field of ["speaker", "model", "voiceId"] as const) {
    if (characterCount(fields[field]) > voiceGenerationLimits[field])
      fail(`${path}.${field}`, `${voiceGenerationLimits[field]}文字以内にしてください`);
    if (containsCredential(fields[field]))
      fail(`${path}.${field}`, "APIキーなどの認証情報は設定できません");
  }
  if (characterCount(fields.text) > voiceGenerationLimits.text[generation.engine])
    fail(
      `${path}.text`,
      `${generation.engine}の読み上げテキストは${voiceGenerationLimits.text[generation.engine]}文字以内にしてください`,
    );
  if (generation.engine !== "elevenlabs" && generation.voiceSettings !== undefined)
    fail(`${path}.voiceSettings`, "ElevenLabs専用設定です");
  if (generation.engine === "elevenlabs" && !isKnownElevenLabsModel(fields.model))
    fail(`${path}.model`, `未登録のElevenLabsモデルです: ${fields.model}`);
  if (generation.voiceSettings !== undefined) {
    const settings = record(generation.voiceSettings, `${path}.voiceSettings`);
    onlyKeys(
      settings,
      ["stability", "similarityBoost", "style", "useSpeakerBoost", "speed"],
      `${path}.voiceSettings`,
    );
    if (Object.keys(settings).some((key) => unsupportedElevenLabsVoiceSetting(fields.model, key)))
      fail(`${path}.voiceSettings`, `${fields.model}では指定したvoiceSettingsに対応していません`);
    const normalized: ElevenLabsVoiceSettingsV2 = {};
    for (const key of ["stability", "similarityBoost", "style"] as const) {
      if (settings[key] !== undefined)
        normalized[key] = finiteNumber(settings[key], `${path}.voiceSettings.${key}`, 0);
      if (normalized[key] !== undefined && normalized[key]! > 1)
        fail(`${path}.voiceSettings.${key}`, "0〜1の範囲にしてください");
    }
    if (settings.useSpeakerBoost !== undefined)
      normalized.useSpeakerBoost = boolean(
        settings.useSpeakerBoost,
        `${path}.voiceSettings.useSpeakerBoost`,
      );
    if (settings.speed !== undefined) {
      normalized.speed = finiteNumber(settings.speed, `${path}.voiceSettings.speed`, 0.7);
      if (normalized.speed > 1.2)
        fail(`${path}.voiceSettings.speed`, "0.7〜1.2の範囲にしてください");
    }
    return { ...fields, engine: "elevenlabs", voiceSettings: normalized };
  }
  return { ...fields, engine: generation.engine };
}

export function parseVoiceGenerationMetadata(value: unknown): VoiceGenerationMetadataV2 {
  return validateVoiceGeneration(value, "voiceGeneration");
}

function validateCaptionSettings(value: unknown, path: string): CaptionSettingsV2 {
  const settings = record(value, path);
  onlyKeys(
    settings,
    [
      "text",
      "narrationText",
      "voiceGeneration",
      "speaker",
      "style",
      "placement",
      "animationDurationFrames",
    ],
    path,
  );
  const textValue = string(settings.text, `${path}.text`);
  const narrationText =
    settings.narrationText === undefined
      ? textValue
      : string(settings.narrationText, `${path}.narrationText`, false);
  const placement = validateAspectPair(
    settings.placement,
    `${path}.placement`,
    validateCaptionPlacement,
  );
  for (const aspect of ["landscape", "portrait"] as const) {
    const current = placement[aspect];
    if (
      current.mode === "center" &&
      current.lineBreaks.some((lineBreak) => lineBreak >= [...textValue].length)
    ) {
      fail(`${path}.placement.${aspect}.lineBreaks`, "改行位置は本文の文字数未満にしてください");
    }
  }
  const result: CaptionSettingsV2 = {
    text: textValue,
    narrationText,
    placement,
    ...(settings.voiceGeneration === undefined
      ? {}
      : {
          voiceGeneration: validateVoiceGeneration(
            settings.voiceGeneration,
            `${path}.voiceGeneration`,
          ),
        }),
  };
  if (settings.speaker !== undefined)
    result.speaker = identifier(settings.speaker, `${path}.speaker`);
  if (settings.style !== undefined)
    result.style = validateCaptionStyle(settings.style, `${path}.style`);
  if (settings.animationDurationFrames !== undefined) {
    result.animationDurationFrames = integer(
      settings.animationDurationFrames,
      `${path}.animationDurationFrames`,
      1,
    );
  }
  return result;
}

function validateTransitionSettings(value: unknown, path: string): TransitionSettingsV2 {
  const settings = record(value, path);
  onlyKeys(
    settings,
    ["type", "targetTrackId", "audioCrossfade", "animationDurationFrames", "edgeDurationFrames"],
    path,
  );
  if (
    typeof settings.type !== "string" ||
    !transitionTypes.has(settings.type as TransitionTypeV2)
  ) {
    fail(`${path}.type`, "対応するトランジション種別が必要です");
  }
  const result: TransitionSettingsV2 = { type: settings.type as TransitionTypeV2 };
  if (settings.targetTrackId !== undefined)
    result.targetTrackId = identifier(settings.targetTrackId, `${path}.targetTrackId`);
  if (settings.audioCrossfade !== undefined)
    result.audioCrossfade = boolean(settings.audioCrossfade, `${path}.audioCrossfade`);
  if (settings.animationDurationFrames !== undefined) {
    result.animationDurationFrames = integer(
      settings.animationDurationFrames,
      `${path}.animationDurationFrames`,
      1,
    );
  }
  if (settings.edgeDurationFrames !== undefined) {
    result.edgeDurationFrames = integer(
      settings.edgeDurationFrames,
      `${path}.edgeDurationFrames`,
      1,
    );
  }
  if (result.type !== "crossfade" && result.animationDurationFrames !== undefined) {
    fail(`${path}.animationDurationFrames`, "animationDurationFramesはcrossfadeだけに指定できます");
  }
  if (result.type === "dip" && result.edgeDurationFrames === undefined)
    fail(path, "dipにはedgeDurationFramesが必要です");
  if (result.type !== "dip" && result.edgeDurationFrames !== undefined)
    fail(path, "edgeDurationFramesはdipだけに指定できます");
  return result;
}

function validateJsonValue(value: unknown, path: string): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(path, "JSON数値は有限値にしてください");
    return value;
  }
  if (Array.isArray(value))
    return value.map((item, index) => validateJsonValue(item, `${path}[${index}]`));
  const object = record(value, path);
  const result: Record<string, JsonValue> = {};
  for (const [key, item] of Object.entries(object)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      fail(`${path}.${key}`, "prototype関連のキーは使用できません");
    }
    Object.defineProperty(result, key, {
      value: validateJsonValue(item, `${path}.${key}`),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

function validateEffectSettings(value: unknown, path: string): EffectItemV2["settings"] {
  const settings = record(value, path);
  onlyKeys(settings, ["effectType", "parameters"], path);
  const effectType = string(settings.effectType, `${path}.effectType`);
  const parameters = record(settings.parameters, `${path}.parameters`);
  return {
    effectType,
    parameters: validateJsonValue(parameters, `${path}.parameters`) as Record<string, JsonValue>,
  };
}

function validateCaptionSpeakers(value: unknown): Record<string, { label: string; color: string }> {
  const speakers = record(value, "captionSpeakers");
  const result: Record<string, { label: string; color: string }> = {};
  for (const [speakerId, rawSpeaker] of Object.entries(speakers)) {
    identifier(speakerId, `captionSpeakers.${speakerId}`);
    const speaker = record(rawSpeaker, `captionSpeakers.${speakerId}`);
    onlyKeys(speaker, ["label", "color"], `captionSpeakers.${speakerId}`);
    const label = string(speaker.label, `captionSpeakers.${speakerId}.label`);
    const color = string(speaker.color, `captionSpeakers.${speakerId}.color`);
    if (!/^#[\da-f]{6}$/i.test(color))
      fail(`captionSpeakers.${speakerId}.color`, "#RRGGBB形式が必要です");
    result[speakerId] = { label, color };
  }
  return result;
}

function validateCaptionColor(value: unknown, path: string): string {
  const color = string(value, path);
  if (/^#[\da-f]{6}$/i.test(color)) return color;
  const rgba = color.match(
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/i,
  );
  const alphaMismatch = color.toLowerCase().startsWith("rgba(") !== (rgba?.[4] !== undefined);
  if (
    !rgba ||
    alphaMismatch ||
    rgba.slice(1, 4).some((channel) => Number(channel) > 255) ||
    (rgba[4] !== undefined && Number(rgba[4]) > 1)
  ) {
    fail(path, "#RRGGBBまたは有効なrgb()/rgba()形式が必要です");
  }
  return color;
}

function validateCaptionStyle(value: unknown, path = "captionStyle"): CaptionStyleV2 {
  const style = record(value, path);
  onlyKeys(style, ["fontSize", "font", "textColor", "backgroundColor"], path);
  const result: CaptionStyleV2 = {};
  if (style.fontSize !== undefined) {
    const fontSize = finiteNumber(style.fontSize, `${path}.fontSize`, 8);
    if (fontSize > 256) fail(`${path}.fontSize`, "8〜256pxの範囲にしてください");
    result.fontSize = fontSize;
  }
  if (style.font !== undefined) {
    const font = string(style.font, `${path}.font`);
    if (!/^[\p{L}\p{N}_ -]{1,64}$/u.test(font))
      fail(`${path}.font`, "フォント名に使えない文字が含まれています");
    result.font = font;
  }
  if (style.textColor !== undefined)
    result.textColor = validateCaptionColor(style.textColor, `${path}.textColor`);
  if (style.backgroundColor !== undefined)
    result.backgroundColor = validateCaptionColor(style.backgroundColor, `${path}.backgroundColor`);
  return result;
}

function containsCredential(value: string): boolean {
  return /(?:sk[-_][A-Za-z0-9_-]{16,}|xi-api-key\b|Bearer\s+\S+|gh[pousr]_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,})/i.test(
    value,
  );
}

function validateSpeakerPresets(value: unknown): SpeakerPresetV2[] {
  const presets = array(value, "speakerPresets");
  if (presets.length > 100) fail("speakerPresets", "100件以下にしてください");
  const ids = new Set<string>();
  return presets.map((raw, index) => {
    const path = `speakerPresets[${index}]`;
    const preset = record(raw, path);
    onlyKeys(preset, ["id", "displayName", "voice", "captionStyle"], path);
    const voice = record(preset.voice, `${path}.voice`);
    onlyKeys(voice, ["engine", "speaker", "model", "voiceId", "voiceSettings"], `${path}.voice`);
    for (const [field, rawValue] of [
      ["id", preset.id],
      ["displayName", preset.displayName],
      ["speaker", voice.speaker],
      ["model", voice.model],
      ["voiceId", voice.voiceId],
    ] as const) {
      if (typeof rawValue === "string" && containsCredential(rawValue))
        fail(`${path}.${field}`, "APIキーなどの認証情報は設定できません");
    }
    const { text: _text, ...validatedVoice } = validateVoiceGeneration(
      { ...voice, text: "" },
      `${path}.voice`,
    );
    const displayName = string(preset.displayName, `${path}.displayName`);
    if (!displayName.trim()) fail(`${path}.displayName`, "表示名が必要です");
    if (characterCount(displayName) > 100) fail(`${path}.displayName`, "100文字以内にしてください");
    const style = validateCaptionStyle(preset.captionStyle);
    if (style.font && containsCredential(style.font))
      fail(`${path}.captionStyle.font`, "APIキーなどの認証情報は設定できません");
    if (!style.font || !style.textColor || !style.backgroundColor)
      fail(`${path}.captionStyle`, "font、textColor、backgroundColorが必要です");
    const id = identifier(preset.id, `${path}.id`);
    if (ids.has(id)) fail(`${path}.id`, "プリセットIDが重複しています");
    ids.add(id);
    return {
      id,
      displayName,
      voice: validatedVoice,
      captionStyle: {
        font: style.font,
        textColor: style.textColor,
        backgroundColor: style.backgroundColor,
      },
    } as SpeakerPresetV2;
  });
}

function parseV2Value(input: unknown): EditPlanV2 {
  const plan = record(input, "edit-plan");
  onlyKeys(
    plan,
    [
      "schemaVersion",
      "sourceAudioLinksVersion",
      "id",
      "title",
      "fps",
      "style",
      "captionSpeakers",
      "captionStyle",
      "speakerPresets",
      "tracks",
      "items",
      "legacyV1",
    ],
    "edit-plan",
  );
  if (plan.schemaVersion !== 2) fail("schemaVersion", "2が必要です");
  const sourceAudioLinksVersion =
    plan.sourceAudioLinksVersion === undefined
      ? undefined
      : integer(plan.sourceAudioLinksVersion, "sourceAudioLinksVersion", 1);
  if (sourceAudioLinksVersion !== undefined && sourceAudioLinksVersion !== 1) {
    fail("sourceAudioLinksVersion", "1が必要です");
  }
  const id = identifier(plan.id, "id");
  const fps = integer(plan.fps, "fps", 1);
  if (!fpsValues.has(fps)) fail("fps", "24/25/30/50/60のいずれかが必要です");
  const style = string(plan.style, "style");
  const title = plan.title === undefined ? undefined : string(plan.title, "title", false);
  const captionSpeakers =
    plan.captionSpeakers === undefined ? undefined : validateCaptionSpeakers(plan.captionSpeakers);
  const captionStyle =
    plan.captionStyle === undefined ? undefined : validateCaptionStyle(plan.captionStyle);
  const speakerPresets =
    plan.speakerPresets === undefined ? undefined : validateSpeakerPresets(plan.speakerPresets);
  const tracks = array(plan.tracks, "tracks").map((rawTrack, index): Track => {
    const path = `tracks[${index}]`;
    const track = record(rawTrack, path);
    if (track.type === "audio") {
      onlyKeys(track, ["id", "type", "order", "visible", "locked", "gain", "muted"], path);
      return {
        id: identifier(track.id, `${path}.id`),
        type: "audio",
        order: integer(track.order, `${path}.order`),
        visible: boolean(track.visible, `${path}.visible`),
        locked: boolean(track.locked, `${path}.locked`),
        gain: finiteNumber(track.gain, `${path}.gain`, 0),
        muted: boolean(track.muted, `${path}.muted`),
      };
    }
    onlyKeys(track, ["id", "type", "order", "visible", "locked"], path);
    if (
      typeof track.type !== "string" ||
      !trackTypes.has(track.type as TrackType) ||
      track.type === "audio"
    ) {
      fail(`${path}.type`, "video/caption/transition/effectのいずれかが必要です");
    }
    return {
      id: identifier(track.id, `${path}.id`),
      type: track.type as Exclude<TrackType, "audio">,
      order: integer(track.order, `${path}.order`),
      visible: boolean(track.visible, `${path}.visible`),
      locked: boolean(track.locked, `${path}.locked`),
    };
  });
  if (tracks.length === 0) fail("tracks", "1つ以上のトラックが必要です");
  const trackIds = new Set<string>();
  const trackOrders = new Set<number>();
  for (const track of tracks) {
    if (trackIds.has(track.id)) fail("tracks", `IDが重複しています: ${track.id}`);
    if (trackOrders.has(track.order)) fail("tracks", `orderが重複しています: ${track.order}`);
    trackIds.add(track.id);
    trackOrders.add(track.order);
  }

  const items = array(plan.items, "items").map((rawItem, index): Item => {
    const path = `items[${index}]`;
    const item = record(rawItem, path);
    const type = string(item.type, `${path}.type`);
    const base: ItemBaseV2 = {
      id: identifier(item.id, `${path}.id`),
      trackId: identifier(item.trackId, `${path}.trackId`),
      startFrame: integer(item.startFrame, `${path}.startFrame`),
      durationFrames: integer(item.durationFrames, `${path}.durationFrames`, 1),
    };
    validateFrameEnd(base.startFrame, base.durationFrames, `${path}.startFrame + durationFrames`);
    if (item.groupId !== undefined) base.groupId = identifier(item.groupId, `${path}.groupId`);
    if (type === "video" || type === "image" || type === "audio") {
      onlyKeys(
        item,
        [
          "id",
          "trackId",
          "type",
          "asset",
          "startFrame",
          "durationFrames",
          "sourceStartFrame",
          "sourceCaptionId",
          "sourceVideoItemId",
          "groupId",
          "settings",
        ],
        path,
      );
      const asset = validateAsset(item.asset, type, `${path}.asset`, type === "audio");
      const sourceStartFrame = integer(item.sourceStartFrame, `${path}.sourceStartFrame`);
      if (type !== "audio" && item.sourceVideoItemId !== undefined)
        fail(`${path}.sourceVideoItemId`, "audioアイテムだけに設定できます");
      if (type === "audio") {
        const speed =
          item.settings && typeof item.settings === "object"
            ? Number((item.settings as Record<string, unknown>).speed ?? 1)
            : 1;
        if (
          !Number.isFinite(sourceStartFrame + base.durationFrames * speed) ||
          sourceStartFrame + base.durationFrames * speed > Number.MAX_SAFE_INTEGER
        ) {
          fail(
            `${path}.sourceStartFrame + durationFrames`,
            "素材終端フレームが安全な整数の上限を超えています",
          );
        }
      } else
        validateFrameEnd(
          sourceStartFrame,
          base.durationFrames,
          `${path}.sourceStartFrame + durationFrames`,
        );
      if (type === "audio") {
        if (item.sourceVideoItemId !== undefined)
          (base as AudioItemV2).sourceVideoItemId = identifier(
            item.sourceVideoItemId,
            `${path}.sourceVideoItemId`,
          );
        if (item.sourceCaptionId !== undefined)
          (base as AudioItemV2).sourceCaptionId = identifier(
            item.sourceCaptionId,
            `${path}.sourceCaptionId`,
          );
        const settings = record(item.settings, `${path}.settings`);
        onlyKeys(
          settings,
          [
            "gain",
            "speed",
            "sourceSpanFrames",
            "preservePitch",
            "fadeInFrames",
            "fadeOutFrames",
            "gainPoints",
            "previewTransitionGainPoints",
            "voiceGeneration",
          ],
          `${path}.settings`,
        );
        const fadeInFrames =
          settings.fadeInFrames === undefined
            ? undefined
            : integer(settings.fadeInFrames, `${path}.settings.fadeInFrames`);
        const fadeOutFrames =
          settings.fadeOutFrames === undefined
            ? undefined
            : integer(settings.fadeOutFrames, `${path}.settings.fadeOutFrames`);
        if ((fadeInFrames ?? 0) + (fadeOutFrames ?? 0) > base.durationFrames) {
          fail(
            `${path}.settings`,
            "フェードの合計が音声クリップの尺を超えています。フェードを調整してから尺を短くしてください。",
          );
        }
        const parseGainPoints = (
          rawPoints: unknown,
          field: "gainPoints" | "previewTransitionGainPoints",
        ): AudioGainPointV2[] | undefined => {
          let previousFrame = -1;
          const points =
            rawPoints === undefined
              ? undefined
              : array(rawPoints, `${path}.settings.${field}`).map((rawPoint, pointIndex) => {
                  const pointPath = `${path}.settings.${field}[${pointIndex}]`;
                  const point = record(rawPoint, pointPath);
                  onlyKeys(point, ["frame", "value", "interpolation", "curve"], pointPath);
                  const frame = integer(point.frame, `${pointPath}.frame`);
                  // The exclusive end frame is valid as the final value of the clip-local envelope.
                  if (frame > base.durationFrames)
                    fail(`${pointPath}.frame`, "音声クリップ尺の範囲内にしてください");
                  if (frame <= previousFrame)
                    fail(`${pointPath}.frame`, "音量ポイントのフレームは重複せず昇順にしてください");
                  previousFrame = frame;
                  const value = finiteNumber(point.value, `${pointPath}.value`, 0);
                  const interpolation =
                    point.interpolation === undefined
                      ? "linear"
                      : string(point.interpolation, `${pointPath}.interpolation`);
                  if (!new Set(["hold", "linear", "curve"]).has(interpolation))
                    fail(`${pointPath}.interpolation`, "hold、linear、curveのいずれかが必要です");
                  let curve: number | undefined;
                  if (interpolation === "curve") {
                    curve =
                      point.curve === undefined
                        ? 0
                        : finiteNumber(point.curve, `${pointPath}.curve`, -1);
                    if (curve > 1) fail(`${pointPath}.curve`, "曲線値は-1〜1の範囲にしてください");
                  } else if (point.curve !== undefined) {
                    fail(`${pointPath}.curve`, "curve補間以外には曲線値を指定できません");
                  }
                  return {
                    frame,
                    value,
                    interpolation: interpolation as AudioGainInterpolationV2,
                    ...(curve === undefined ? {} : { curve }),
                  };
                });
          if (points && points.length > 512)
            fail(`${path}.settings.${field}`, "音量ポイントは512個以下にしてください");
          if (points && hyperFramesAutomationPointCount(points) > 512) {
            fail(
              `${path}.settings.${field}`,
              "hold区間を含む音量ポイントは書き出し時に512個以下である必要があります",
            );
          }
          return points;
        };
        const gainPoints = parseGainPoints(settings.gainPoints, "gainPoints");
        const previewTransitionGainPoints = parseGainPoints(
          settings.previewTransitionGainPoints,
          "previewTransitionGainPoints",
        );
        const voiceGeneration =
          settings.voiceGeneration === undefined
            ? undefined
            : validateVoiceGeneration(settings.voiceGeneration, `${path}.settings.voiceGeneration`);
        const speed =
          settings.speed === undefined
            ? undefined
            : finiteNumber(settings.speed, `${path}.settings.speed`, 0.25);
        if (speed !== undefined && speed > 10)
          fail(`${path}.settings.speed`, "0.25〜10の範囲にしてください");
        const sourceSpanFrames =
          settings.sourceSpanFrames === undefined
            ? undefined
            : finiteNumber(settings.sourceSpanFrames, `${path}.settings.sourceSpanFrames`, 0);
        if (sourceSpanFrames === 0)
          fail(`${path}.settings.sourceSpanFrames`, "0より大きい値が必要です");
        if (sourceSpanFrames !== undefined) {
          const consumedFrames = base.durationFrames * (speed ?? 1);
          if (
            sourceSpanFrames < consumedFrames - 1.000001 ||
            sourceSpanFrames > consumedFrames + (speed ?? 1) / 2 + 1.000001
          ) {
            fail(
              `${path}.settings.sourceSpanFrames`,
              "durationFramesとspeedの素材尺に対して丸め誤差の範囲外です",
            );
          }
        }
        return {
          ...base,
          type,
          asset,
          sourceStartFrame,
          settings: {
            gain: finiteNumber(settings.gain, `${path}.settings.gain`, 0),
            ...(speed === undefined ? {} : { speed }),
            ...(sourceSpanFrames === undefined ? {} : { sourceSpanFrames }),
            ...(settings.preservePitch === undefined
              ? {}
              : {
                  preservePitch: boolean(settings.preservePitch, `${path}.settings.preservePitch`),
                }),
            ...(fadeInFrames === undefined ? {} : { fadeInFrames }),
            ...(fadeOutFrames === undefined ? {} : { fadeOutFrames }),
            ...(gainPoints === undefined ? {} : { gainPoints }),
            ...(previewTransitionGainPoints === undefined ? {} : { previewTransitionGainPoints }),
            ...(voiceGeneration === undefined ? {} : { voiceGeneration }),
          },
        };
      }
      const settings = validateVisualSettings(
        item.settings,
        `${path}.settings`,
        type,
        base.durationFrames,
      );
      if (
        !Number.isFinite(sourceStartFrame + base.durationFrames * (settings.speed ?? 1)) ||
        sourceStartFrame + base.durationFrames * (settings.speed ?? 1) > Number.MAX_SAFE_INTEGER
      ) {
        fail(
          `${path}.sourceStartFrame + durationFrames`,
          "素材終端フレームが安全な整数の上限を超えています",
        );
      }
      return { ...base, type, asset, sourceStartFrame, settings };
    }
    onlyKeys(
      item,
      ["id", "trackId", "type", "startFrame", "durationFrames", "groupId", "settings"],
      path,
    );
    if (type === "caption") {
      const settings = validateCaptionSettings(item.settings, `${path}.settings`);
      if (
        settings.animationDurationFrames !== undefined &&
        base.durationFrames > settings.animationDurationFrames
      ) {
        fail(`${path}.settings.animationDurationFrames`, "表示尺より短くできません");
      }
      return { ...base, type, settings };
    }
    if (type === "transition") {
      const settings = validateTransitionSettings(item.settings, `${path}.settings`);
      if (
        settings.animationDurationFrames !== undefined &&
        base.durationFrames > settings.animationDurationFrames
      ) {
        fail(`${path}.settings.animationDurationFrames`, "表示尺より短くできません");
      }
      return { ...base, type, settings };
    }
    if (type === "effect")
      return { ...base, type, settings: validateEffectSettings(item.settings, `${path}.settings`) };
    return fail(`${path}.type`, "未対応のアイテム種別です");
  });
  const itemIds = new Set<string>();
  const itemById = new Map<string, Item>();
  const groupCounts = new Map<string, number>();
  for (const item of items) {
    if (itemIds.has(item.id)) fail("items", `IDが重複しています: ${item.id}`);
    itemIds.add(item.id);
    itemById.set(item.id, item);
    const track = tracks.find((candidate) => candidate.id === item.trackId);
    if (!track) fail(`items.${item.id}.trackId`, `存在しないトラックです: ${item.trackId}`);
    const expectedTrackType = item.type === "video" || item.type === "image" ? "video" : item.type;
    if (track.type !== expectedTrackType)
      fail(`items.${item.id}.trackId`, `${item.type}アイテムに対応するトラックが必要です`);
    if (item.groupId) groupCounts.set(item.groupId, (groupCounts.get(item.groupId) ?? 0) + 1);
  }
  for (const [groupId, count] of groupCounts) {
    if (count < 2) fail("items", `groupId ${groupId} は2つ以上のアイテムに設定してください`);
  }

  const hasExplicitSourceAudioLinks = items.some(
    (item) => item.type === "audio" && item.sourceVideoItemId !== undefined,
  );
  let migratedSourceAudioLinks = false;
  if (sourceAudioLinksVersion === undefined) {
    const explicitlyLinkedVideoIds = new Set(
      items.flatMap((item) =>
        item.type === "audio" && item.sourceVideoItemId ? [item.sourceVideoItemId] : [],
      ),
    );
    const explicitGroupKeys = new Set(
      items.flatMap((item) =>
        item.type === "audio" && item.sourceVideoItemId && item.groupId
          ? [JSON.stringify([item.groupId, item.asset])]
          : [],
      ),
    );
    const candidates = new Map<string, { videos: VisualItemV2[]; audios: AudioItemV2[] }>();
    for (const item of items) {
      if (!item.groupId) continue;
      if (item.type === "video") {
        if (item.settings.sourceAudio?.hasAudio !== true || explicitlyLinkedVideoIds.has(item.id))
          continue;
      } else if (item.type === "audio") {
        if (item.sourceVideoItemId !== undefined) continue;
      } else {
        continue;
      }
      const key = JSON.stringify([item.groupId, item.asset]);
      const group = candidates.get(key) ?? { videos: [], audios: [] };
      if (item.type === "video") group.videos.push(item);
      else if (item.type === "audio") group.audios.push(item);
      candidates.set(key, group);
    }
    for (const [key, { videos, audios }] of candidates) {
      if (explicitGroupKeys.has(key) || videos.length !== 1 || audios.length !== 1) continue;
      const video = videos[0]!;
      const audio = audios[0]!;
      if (video.type !== "video") continue;
      if (
        video.startFrame !== audio.startFrame ||
        video.durationFrames !== audio.durationFrames ||
        video.sourceStartFrame !== audio.sourceStartFrame
      ) {
        continue;
      }
      audio.sourceVideoItemId = video.id;
      migratedSourceAudioLinks = true;
    }
  }

  const linkedVideoIds = new Set<string>();
  for (const item of items) {
    if (item.type !== "audio" || item.sourceVideoItemId === undefined) continue;
    const path = `items.${item.id}.sourceVideoItemId`;
    const video = itemById.get(item.sourceVideoItemId);
    if (
      !video ||
      video.type !== "video" ||
      video.settings.sourceAudio?.hasAudio !== true ||
      video.asset !== item.asset
    ) {
      fail(path, "sourceVideoItemIdには同じ素材のhasAudio=trueの動画が必要です");
    }
    if (!item.groupId || video.groupId !== item.groupId) {
      fail(path, "自動動画音声ペアは同じリンクグループに配置してください");
    }
    if (
      video.startFrame !== item.startFrame ||
      video.durationFrames !== item.durationFrames ||
      video.sourceStartFrame !== item.sourceStartFrame
    ) {
      fail(path, "自動動画音声ペアの時刻と素材内開始位置を一致させてください");
    }
    if (linkedVideoIds.has(video.id)) fail(path, "動画には自動音声アイテムを1つだけ設定できます");
    linkedVideoIds.add(video.id);
  }

  for (const item of items) {
    if (item.type === "caption" && item.settings.speaker && captionSpeakers) {
      if (!Object.hasOwn(captionSpeakers, item.settings.speaker)) {
        fail(
          `items.${item.id}.settings.speaker`,
          `captionSpeakersに存在しません: ${item.settings.speaker}`,
        );
      }
    } else if (item.type === "caption" && item.settings.speaker) {
      fail(
        `items.${item.id}.settings.speaker`,
        `captionSpeakersに存在しません: ${item.settings.speaker}`,
      );
    }
  }

  let legacyV1: EditPlanV2["legacyV1"];
  if (plan.legacyV1 !== undefined) {
    const legacy = record(plan.legacyV1, "legacyV1");
    onlyKeys(legacy, ["sceneWrappers", "trackOrderIds", "audioItems"], "legacyV1");
    const trackOrderIds = array(legacy.trackOrderIds, "legacyV1.trackOrderIds").map(
      (trackId, index) => identifier(trackId, `legacyV1.trackOrderIds[${index}]`),
    );
    if (
      new Set(trackOrderIds).size !== trackOrderIds.length ||
      trackOrderIds.some((trackId) => !trackIds.has(trackId))
    ) {
      fail("legacyV1.trackOrderIds", "既存のトラックIDだけを重複なく指定してください");
    }
    const audioItemsValue = record(legacy.audioItems, "legacyV1.audioItems");
    onlyKeys(audioItemsValue, ["musicItemId", "voiceItemId", "sfxItemIds"], "legacyV1.audioItems");
    const audioItems: LegacyV1AudioItems = {
      sfxItemIds: array(audioItemsValue.sfxItemIds, "legacyV1.audioItems.sfxItemIds").map(
        (itemId, index) => identifier(itemId, `legacyV1.audioItems.sfxItemIds[${index}]`),
      ),
    };
    if (audioItemsValue.musicItemId !== undefined)
      audioItems.musicItemId = identifier(
        audioItemsValue.musicItemId,
        "legacyV1.audioItems.musicItemId",
      );
    if (audioItemsValue.voiceItemId !== undefined)
      audioItems.voiceItemId = identifier(
        audioItemsValue.voiceItemId,
        "legacyV1.audioItems.voiceItemId",
      );
    const wrappers = array(legacy.sceneWrappers, "legacyV1.sceneWrappers").map(
      (rawWrapper, index) => {
        const path = `legacyV1.sceneWrappers[${index}]`;
        const wrapper = record(rawWrapper, path);
        onlyKeys(
          wrapper,
          [
            "sourceSceneId",
            "baseItemId",
            "layerItemIds",
            "sourceLayerIds",
            "captionItemIds",
            "sourceAudioItemId",
            "transitionOutItemId",
            "suppressEntranceAnimation",
          ],
          path,
        );
        const sourceSceneId = identifier(wrapper.sourceSceneId, `${path}.sourceSceneId`);
        const baseItemId = identifier(wrapper.baseItemId, `${path}.baseItemId`);
        const layerItemIds = array(wrapper.layerItemIds, `${path}.layerItemIds`).map(
          (layerId, layerIndex) => identifier(layerId, `${path}.layerItemIds[${layerIndex}]`),
        );
        const sourceLayerIds = array(wrapper.sourceLayerIds, `${path}.sourceLayerIds`).map(
          (layerId, layerIndex) => identifier(layerId, `${path}.sourceLayerIds[${layerIndex}]`),
        );
        const captionItemIds = array(wrapper.captionItemIds, `${path}.captionItemIds`).map(
          (captionId, captionIndex) =>
            identifier(captionId, `${path}.captionItemIds[${captionIndex}]`),
        );
        if (
          layerItemIds.length !== sourceLayerIds.length ||
          new Set(sourceLayerIds).size !== sourceLayerIds.length
        ) {
          fail(path, "layerItemIdsとsourceLayerIdsを一対一で重複なく指定してください");
        }
        const result: LegacyV1SceneWrapper = {
          sourceSceneId,
          baseItemId,
          layerItemIds,
          sourceLayerIds,
          captionItemIds,
        };
        if (wrapper.sourceAudioItemId !== undefined)
          result.sourceAudioItemId = identifier(
            wrapper.sourceAudioItemId,
            `${path}.sourceAudioItemId`,
          );
        if (wrapper.transitionOutItemId !== undefined)
          result.transitionOutItemId = identifier(
            wrapper.transitionOutItemId,
            `${path}.transitionOutItemId`,
          );
        if (wrapper.suppressEntranceAnimation !== undefined)
          result.suppressEntranceAnimation = boolean(
            wrapper.suppressEntranceAnimation,
            `${path}.suppressEntranceAnimation`,
          );
        return result;
      },
    );
    const wrappedVisualIds = new Set<string>();
    const wrappedCaptionIds = new Set<string>();
    const wrappedSourceAudioIds = new Set<string>();
    const wrappedTransitionIds = new Set<string>();
    const wrappedBaseIds = new Set(wrappers.map((wrapper) => wrapper.baseItemId));
    const sourceSceneIds = new Set<string>();
    for (const wrapper of wrappers) {
      if (sourceSceneIds.has(wrapper.sourceSceneId))
        fail("legacyV1.sceneWrappers", `sourceSceneIdが重複しています: ${wrapper.sourceSceneId}`);
      sourceSceneIds.add(wrapper.sourceSceneId);
      for (const itemId of [wrapper.baseItemId, ...wrapper.layerItemIds]) {
        const visual = itemById.get(itemId);
        if (!visual || (visual.type !== "video" && visual.type !== "image"))
          fail("legacyV1.sceneWrappers", `存在しない映像アイテムです: ${itemId}`);
        if (wrappedVisualIds.has(itemId))
          fail("legacyV1.sceneWrappers", `映像アイテムが複数のwrapperに含まれています: ${itemId}`);
        wrappedVisualIds.add(itemId);
      }
      for (const captionId of wrapper.captionItemIds) {
        const caption = itemById.get(captionId);
        if (!caption || caption.type !== "caption")
          fail("legacyV1.sceneWrappers", `存在しない字幕アイテムです: ${captionId}`);
        if (wrappedCaptionIds.has(captionId))
          fail(
            "legacyV1.sceneWrappers",
            `字幕アイテムが複数のwrapperから参照されています: ${captionId}`,
          );
        wrappedCaptionIds.add(captionId);
      }
      if (wrapper.sourceAudioItemId) {
        const sourceAudio = itemById.get(wrapper.sourceAudioItemId);
        const base = itemById.get(wrapper.baseItemId);
        if (!sourceAudio || sourceAudio.type !== "audio")
          fail(
            "legacyV1.sceneWrappers",
            `存在しない動画音声アイテムです: ${wrapper.sourceAudioItemId}`,
          );
        if (!base || base.type !== "video" || base.settings.sourceAudio?.hasAudio !== true) {
          fail("legacyV1.sceneWrappers", "sourceAudioItemIdにはhasAudio=trueの動画が必要です");
        }
        if (wrappedSourceAudioIds.has(wrapper.sourceAudioItemId))
          fail(
            "legacyV1.sceneWrappers",
            `動画音声アイテムが複数のwrapperから参照されています: ${wrapper.sourceAudioItemId}`,
          );
        wrappedSourceAudioIds.add(wrapper.sourceAudioItemId);
      }
      if (wrapper.transitionOutItemId) {
        const transition = itemById.get(wrapper.transitionOutItemId);
        if (!transition || transition.type !== "transition")
          fail(
            "legacyV1.sceneWrappers",
            `存在しないtransitionアイテムです: ${wrapper.transitionOutItemId}`,
          );
        if (wrappedTransitionIds.has(wrapper.transitionOutItemId))
          fail(
            "legacyV1.sceneWrappers",
            `transitionアイテムが複数のwrapperから参照されています: ${wrapper.transitionOutItemId}`,
          );
        const base = itemById.get(wrapper.baseItemId);
        if (!base || (base.type !== "video" && base.type !== "image"))
          fail("legacyV1.sceneWrappers", `存在しない主映像アイテムです: ${wrapper.baseItemId}`);
        const sceneEndFrame = base.startFrame + base.durationFrames;
        let transitionEndAtScene = transition.startFrame + transition.durationFrames;
        if (transition.settings.type === "dip") {
          if (transition.settings.edgeDurationFrames === undefined)
            fail("legacyV1.sceneWrappers", "dipのedgeDurationFramesが必要です");
          transitionEndAtScene = transition.startFrame + transition.settings.edgeDurationFrames;
        }
        if (transitionEndAtScene !== sceneEndFrame)
          fail(
            "legacyV1.sceneWrappers",
            `transitionの位置がwrapperのscene終端と一致しません: ${transition.id}`,
          );
        wrappedTransitionIds.add(wrapper.transitionOutItemId);
      }
    }
    const categorizedAudioIds = [
      audioItems.musicItemId,
      audioItems.voiceItemId,
      ...audioItems.sfxItemIds,
    ].filter((itemId): itemId is string => itemId !== undefined);
    if (
      new Set(categorizedAudioIds).size !== categorizedAudioIds.length ||
      categorizedAudioIds.some((itemId) => wrappedSourceAudioIds.has(itemId))
    ) {
      fail("legacyV1.audioItems", "音声アイテムの参照を重複させないでください");
    }
    for (const [itemId, expectedTrackId] of [
      [audioItems.musicItemId, "audio-music"],
      [audioItems.voiceItemId, "audio-voice"],
      ...audioItems.sfxItemIds.map((itemId) => [itemId, "audio-sfx"] as const),
    ] as const) {
      if (itemId === undefined) continue;
      const audio = itemById.get(itemId);
      if (!audio || audio.type !== "audio" || audio.trackId !== expectedTrackId) {
        fail("legacyV1.audioItems", `カテゴリに対応する音声アイテムではありません: ${itemId}`);
      }
    }
    const legacyTrackIds = new Set<string>();
    const addLegacyTrack = (itemId: string): void => {
      const item = itemById.get(itemId);
      if (item) legacyTrackIds.add(item.trackId);
    };
    for (const wrapper of wrappers) {
      for (const itemId of [
        wrapper.baseItemId,
        ...wrapper.layerItemIds,
        ...wrapper.captionItemIds,
      ]) {
        addLegacyTrack(itemId);
      }
      if (wrapper.sourceAudioItemId) addLegacyTrack(wrapper.sourceAudioItemId);
      if (wrapper.transitionOutItemId) addLegacyTrack(wrapper.transitionOutItemId);
    }
    for (const itemId of categorizedAudioIds) addLegacyTrack(itemId);
    if (
      trackOrderIds.length !== legacyTrackIds.size ||
      trackOrderIds.some((trackId) => !legacyTrackIds.has(trackId))
    ) {
      fail(
        "legacyV1.trackOrderIds",
        "scene wrapper/categoryで使うlegacyトラックIDだけを指定してください",
      );
    }
    if (
      items.some(
        (item) =>
          item.type === "video" &&
          wrappedBaseIds.has(item.id) &&
          item.settings.sourceAudio?.hasAudio === true &&
          !wrappers.some(
            (wrapper) => wrapper.baseItemId === item.id && wrapper.sourceAudioItemId !== undefined,
          ),
      )
    ) {
      fail("legacyV1.sceneWrappers", "hasAudio=trueの動画にはsourceAudioItemIdが必要です");
    }
    const itemsById = new Map(items.map((item) => [item.id, item]));
    wrappers.sort((left, right) => {
      const leftStart = itemsById.get(left.baseItemId)!.startFrame;
      const rightStart = itemsById.get(right.baseItemId)!.startFrame;
      return (
        leftStart - rightStart ||
        (left.baseItemId < right.baseItemId ? -1 : left.baseItemId > right.baseItemId ? 1 : 0)
      );
    });
    legacyV1 = { sceneWrappers: wrappers, trackOrderIds, audioItems };
  }

  const legacyTransitionIds = new Set(
    legacyV1?.sceneWrappers.flatMap((wrapper) =>
      wrapper.transitionOutItemId ? [wrapper.transitionOutItemId] : [],
    ) ?? [],
  );
  for (const item of items) {
    if (item.type !== "transition") continue;
    if (item.settings.targetTrackId !== undefined) {
      const targetTrack = tracks.find((track) => track.id === item.settings.targetTrackId);
      if (!targetTrack || targetTrack.type !== "video")
        fail(`items.${item.id}.settings.targetTrackId`, "対象の映像トラックが必要です");
    }
    if (
      item.settings.type === "dip" &&
      !legacyTransitionIds.has(item.id) &&
      item.durationFrames > item.settings.edgeDurationFrames! * 2
    ) {
      fail(`items.${item.id}`, "dipの尺はedgeDurationFramesの2倍以下にしてください");
    }
  }

  const result: EditPlanV2 = { schemaVersion: 2, id, fps, style, tracks, items };
  if (
    sourceAudioLinksVersion !== undefined ||
    hasExplicitSourceAudioLinks ||
    migratedSourceAudioLinks
  ) {
    result.sourceAudioLinksVersion = 1;
  }
  if (title !== undefined) result.title = title;
  if (captionSpeakers !== undefined) result.captionSpeakers = captionSpeakers;
  if (captionStyle !== undefined) result.captionStyle = captionStyle;
  if (speakerPresets !== undefined) result.speakerPresets = speakerPresets;
  if (legacyV1 !== undefined) result.legacyV1 = legacyV1;
  return result;
}

/** Validate a v2 plan and return an independent, normalized copy. */
export function parseV2(input: unknown): EditPlanV2 {
  return structuredClone(parseV2Value(input));
}

function v1Record(input: unknown, path: string, keys: readonly string[]): RecordValue {
  const result = record(input, path);
  onlyKeys(result, keys, path);
  return result;
}

function v1Integer(value: unknown, path: string, minimum = 0): number {
  return integer(value, path, minimum);
}

function v1Number(
  value: unknown,
  path: string,
  minimum = Number.NEGATIVE_INFINITY,
  maximum = Number.POSITIVE_INFINITY,
): number {
  const result = finiteNumber(value, path, minimum);
  if (result > maximum) fail(path, ` ${maximum}以下の数値が必要です`);
  return result;
}

function v1Asset(value: unknown, mediaType: "video" | "image" | "audio", path: string): string {
  return validateAsset(value, mediaType, path);
}

function v1AspectPoints(value: unknown, path: string): AspectPoints {
  if (value === undefined || value === null) {
    return { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } };
  }
  const pair = record(value, path);
  onlyKeys(pair, ["landscape", "portrait"], path);
  const center = { x: 0.5, y: 0.5 };
  return {
    landscape:
      pair.landscape == null
        ? { ...center }
        : validateNormalizedPoint(pair.landscape, `${path}.landscape`),
    portrait:
      pair.portrait == null
        ? { ...center }
        : validateNormalizedPoint(pair.portrait, `${path}.portrait`),
  };
}

function v1AspectRectangles(value: unknown, path: string): AspectRectangles {
  return validateAspectPair(value, path, validateRectangle);
}

function v1Fit(value: unknown, path: string): "cover" | "contain" | undefined {
  if (value === undefined) return undefined;
  if (value !== "cover" && value !== "contain") fail(path, "coverまたはcontainが必要です");
  return value;
}

function v1Transition(
  value: unknown,
  path: string,
  isLastScene: boolean,
): { type: "cut" | "crossfade" | "dip"; durationFrames: number } {
  if (value === undefined || value === null) return { type: "cut", durationFrames: 0 };
  const transition = v1Record(value, path, ["type", "durationFrames"]);
  const type = transition.type;
  if (type !== "cut" && type !== "crossfade" && type !== "dip")
    fail(`${path}.type`, "未対応のトランジションです");
  const durationFrames = v1Integer(transition.durationFrames ?? 0, `${path}.durationFrames`);
  if (type === "cut" && durationFrames !== 0) fail(path, "cutのdurationFramesは0にしてください");
  if (type !== "cut" && durationFrames <= 0) fail(path, `${type}には正のdurationFramesが必要です`);
  if (isLastScene && type !== "cut") fail(path, "最後のシーンはcutにしてください");
  return { type, durationFrames };
}

function v1CaptionSpeakers(
  value: unknown,
): Record<string, { label: string; color: string }> | undefined {
  if (value === undefined) return undefined;
  const speakers = validateCaptionSpeakers(value);
  return structuredClone(speakers);
}

function createV1AudioItem(
  asset: string,
  id: string,
  trackId: string,
  startFrame: number,
  durationFrames: number,
  sourceStartFrame: number,
  gain: number,
  groupId?: string,
  sourceVideoItemId?: string,
): AudioItemV2 {
  const item: AudioItemV2 = {
    id,
    type: "audio",
    trackId,
    asset,
    startFrame,
    durationFrames,
    sourceStartFrame,
    ...(sourceVideoItemId === undefined ? {} : { sourceVideoItemId }),
    settings: { gain },
  };
  if (groupId) item.groupId = groupId;
  return item;
}

/** Convert a v1 plan without filesystem access or modifying the input. */
export function migrateV1(input: unknown): EditPlanV2 {
  const plan = v1Record(input, "edit-plan", [
    "schemaVersion",
    "id",
    "title",
    "fps",
    "style",
    "captionSpeakers",
    "scenes",
    "audio",
  ]);
  if (plan.schemaVersion !== 1) fail("schemaVersion", "1が必要です");
  const id = identifier(plan.id, "id");
  const fps = v1Integer(plan.fps, "fps", 1);
  if (!fpsValues.has(fps)) fail("fps", "24/25/30/50/60のいずれかが必要です");
  const style = string(plan.style, "style");
  const title = plan.title === undefined ? undefined : string(plan.title, "title", false);
  const captionSpeakers = v1CaptionSpeakers(plan.captionSpeakers);
  const scenesInput = array(plan.scenes, "scenes");
  if (scenesInput.length === 0) fail("scenes", "1つ以上のシーンが必要です");
  const sceneIds = new Set<string>();
  const cursorStarts: number[] = [];
  let cursor = 0;
  const transitions: Array<{ type: "cut" | "crossfade" | "dip"; durationFrames: number }> = [];

  for (const [index, rawScene] of scenesInput.entries()) {
    const path = `scenes[${index}]`;
    const scene = v1Record(rawScene, path, [
      "id",
      "type",
      "asset",
      "durationFrames",
      "sourceStartFrame",
      "speed",
      "sourceSpanFrames",
      "preservePitch",
      "hasAudio",
      "volume",
      "transitionOut",
      "framing",
      "layout",
      "fit",
      "zoom",
      "layers",
      "captions",
      "opacity",
    ]);
    const sceneId = identifier(scene.id, `${path}.id`);
    if (sceneIds.has(sceneId)) fail(`${path}.id`, `重複しています: ${sceneId}`);
    sceneIds.add(sceneId);
    if (scene.opacity !== undefined)
      fail(`${path}.opacity`, "未対応です。透過はlayersのopacityで指定してください");
    if (scene.type !== "video" && scene.type !== "image")
      fail(`${path}.type`, "videoまたはimageが必要です");
    const durationFrames = v1Integer(scene.durationFrames, `${path}.durationFrames`, 1);
    const transition = v1Transition(
      scene.transitionOut,
      `${path}.transitionOut`,
      index === scenesInput.length - 1,
    );
    if (transition.type !== "cut" && transition.durationFrames >= durationFrames)
      fail(`${path}.transitionOut`, "トランジションはシーン尺より短くしてください");
    cursorStarts.push(cursor);
    transitions.push(transition);
    cursor += durationFrames - (transition.type === "crossfade" ? transition.durationFrames : 0);
  }
  const totalFrames =
    cursorStarts.at(-1)! +
    v1Integer(
      record(scenesInput.at(-1), "scenes[last]").durationFrames,
      "scenes[last].durationFrames",
      1,
    );

  const wrappers: LegacyV1SceneWrapper[] = [];
  const items: Item[] = [];
  const maxLayerCount = scenesInput.reduce<number>((maximum, rawScene, sceneIndex) => {
    const scene = record(rawScene, `scenes[${sceneIndex}]`);
    const layers =
      scene.layers === undefined ? [] : array(scene.layers, `scenes[${sceneIndex}].layers`);
    return Math.max(maximum, layers.length);
  }, 0);
  const tracks: Track[] = [
    { id: "video-main", type: "video", order: 0, visible: true, locked: false },
    ...Array.from({ length: maxLayerCount }, (_, index) => ({
      id: `video-overlay-${index + 1}`,
      type: "video" as const,
      order: index + 1,
      visible: true,
      locked: false,
    })),
  ];
  const mediaItemIds = new Set<string>();
  let hasVideoAudio = false;
  let hasCaptions = false;
  let hasTransitions = false;

  for (const [sceneIndex, rawScene] of scenesInput.entries()) {
    const path = `scenes[${sceneIndex}]`;
    const scene = record(rawScene, path);
    const sceneId = scene.id as string;
    const type = scene.type as "video" | "image";
    const durationFrames = scene.durationFrames as number;
    const startFrame = cursorStarts[sceneIndex];
    const sourceStartFrame =
      scene.sourceStartFrame === undefined || scene.sourceStartFrame === null
        ? 0
        : v1Integer(scene.sourceStartFrame, `${path}.sourceStartFrame`);
    const speed = scene.speed === undefined ? 1 : v1Number(scene.speed, `${path}.speed`, 0.25, 10);
    if (type === "image" && sourceStartFrame !== 0)
      fail(`${path}.sourceStartFrame`, "静止画では0だけを指定できます");
    const asset = v1Asset(scene.asset, type, `${path}.asset`);
    if (scene.framing === undefined) fail(`${path}.framing`, "オブジェクトが必要です");
    const framing = v1AspectPoints(scene.framing, `${path}.framing`);
    const visibleDurationFrames = Math.min(durationFrames, totalFrames - startFrame);
    const settings: VisualSettingsV2 = { framing };
    if (type === "video" && speed !== 1) settings.speed = speed;
    else if (type === "image" && speed !== 1)
      fail(`${path}.speed`, "静止画には速度を設定できません");
    if (scene.sourceSpanFrames !== undefined) {
      if (type !== "video") fail(`${path}.sourceSpanFrames`, "videoだけに設定できます");
      settings.sourceSpanFrames = v1Number(
        scene.sourceSpanFrames,
        `${path}.sourceSpanFrames`,
        0,
        Number.MAX_SAFE_INTEGER,
      );
      if (settings.sourceSpanFrames === 0)
        fail(`${path}.sourceSpanFrames`, "0より大きい値が必要です");
    }
    if (scene.layout !== undefined)
      settings.layout = v1AspectRectangles(scene.layout, `${path}.layout`);
    const fit = v1Fit(scene.fit, `${path}.fit`);
    if (fit !== undefined) settings.fit = fit;
    if (scene.zoom !== undefined && scene.zoom !== null) {
      const zoom = v1Record(scene.zoom, `${path}.zoom`, ["from", "to", "durationFrames"]);
      const from = v1Number(zoom.from, `${path}.zoom.from`, 1, 2);
      const to = v1Number(zoom.to, `${path}.zoom.to`, 1, 2);
      const zoomDurationFrames = v1Integer(zoom.durationFrames, `${path}.zoom.durationFrames`, 1);
      if (zoomDurationFrames > durationFrames)
        fail(`${path}.zoom.durationFrames`, "シーン尺を超えています");
      settings.zoom = { from, to, durationFrames: zoomDurationFrames };
    }
    let sourceAudio: { hasAudio: boolean; gain: number } | undefined;
    if (type === "video") {
      if (scene.hasAudio !== undefined && typeof scene.hasAudio !== "boolean")
        fail(`${path}.hasAudio`, "真偽値が必要です");
      const hasAudio = scene.hasAudio === true;
      if (scene.preservePitch !== undefined && !hasAudio)
        fail(`${path}.preservePitch`, "hasAudio=trueの動画だけに設定できます");
      const gain = scene.volume === undefined ? 1 : v1Number(scene.volume, `${path}.volume`, 0, 1);
      sourceAudio = { hasAudio, gain };
      settings.sourceAudio = sourceAudio;
      if (scene.preservePitch !== undefined && typeof scene.preservePitch !== "boolean")
        fail(`${path}.preservePitch`, "真偽値が必要です");
    } else {
      if (scene.preservePitch !== undefined)
        fail(`${path}.preservePitch`, "hasAudio=trueの動画だけに設定できます");
      // v1のvalidatePlanは画像シーンでもhasAudio/volumeを受け付けるため、
      // 移行時はそれらの音声に関係しない値を無視する。
    }
    const baseItemId = `legacy-v1-scene-${sceneIndex}-${sceneId}-base`;
    const baseItem: VisualItemV2 = {
      id: baseItemId,
      trackId: "video-main",
      type,
      asset,
      startFrame,
      durationFrames: visibleDurationFrames,
      sourceStartFrame,
      settings,
    };
    mediaItemIds.add(baseItem.id);
    items.push(baseItem);
    const layerIds = new Set<string>();
    const sourceLayerIds: string[] = [];
    const layerItems = (
      scene.layers === undefined ? [] : array(scene.layers, `${path}.layers`)
    ).flatMap((rawLayer, layerIndex) => {
      const layerPath = `${path}.layers[${layerIndex}]`;
      const layer = v1Record(rawLayer, layerPath, [
        "id",
        "type",
        "asset",
        "startFrame",
        "durationFrames",
        "sourceStartFrame",
        "speed",
        "sourceSpanFrames",
        "layout",
        "fit",
        "framing",
        "opacity",
      ]);
      const layerId = identifier(layer.id, `${layerPath}.id`);
      if (layerIds.has(layerId)) fail(`${layerPath}.id`, `重複しています: ${layerId}`);
      layerIds.add(layerId);
      if (layer.type !== "video" && layer.type !== "image")
        fail(`${layerPath}.type`, "videoまたはimageが必要です");
      const layerDuration = v1Integer(layer.durationFrames, `${layerPath}.durationFrames`, 1);
      const layerStart = v1Integer(layer.startFrame ?? 0, `${layerPath}.startFrame`);
      if (layerStart + layerDuration > durationFrames)
        fail(`${layerPath}.durationFrames`, "シーン内に収まる必要があります");
      const layerSourceStart =
        layer.sourceStartFrame === undefined || layer.sourceStartFrame === null
          ? 0
          : v1Integer(layer.sourceStartFrame, `${layerPath}.sourceStartFrame`);
      const layerSpeed =
        layer.speed === undefined ? 1 : v1Number(layer.speed, `${layerPath}.speed`, 0.25, 10);
      if (layer.type === "image" && layerSourceStart !== 0)
        fail(`${layerPath}.sourceStartFrame`, "静止画では0だけを指定できます");
      const layerAsset = v1Asset(layer.asset, layer.type, `${layerPath}.asset`);
      const layerSettings: VisualSettingsV2 = {
        framing:
          layer.framing === undefined
            ? { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } }
            : v1AspectPoints(layer.framing, `${layerPath}.framing`),
        layout: v1AspectRectangles(layer.layout, `${layerPath}.layout`),
      };
      if (layer.type === "video" && layerSpeed !== 1) layerSettings.speed = layerSpeed;
      else if (layer.type === "image" && layerSpeed !== 1)
        fail(`${layerPath}.speed`, "静止画には速度を設定できません");
      if (layer.sourceSpanFrames !== undefined) {
        if (layer.type !== "video")
          fail(`${layerPath}.sourceSpanFrames`, "videoだけに設定できます");
        layerSettings.sourceSpanFrames = v1Number(
          layer.sourceSpanFrames,
          `${layerPath}.sourceSpanFrames`,
          0,
          Number.MAX_SAFE_INTEGER,
        );
        if (layerSettings.sourceSpanFrames === 0)
          fail(`${layerPath}.sourceSpanFrames`, "0より大きい値が必要です");
      }
      const layerFit = v1Fit(layer.fit, `${layerPath}.fit`);
      if (layerFit !== undefined) layerSettings.fit = layerFit;
      if (layer.opacity !== undefined)
        layerSettings.opacity = v1Number(layer.opacity, `${layerPath}.opacity`, 0, 1);
      const itemId = `legacy-v1-scene-${sceneIndex}-${sceneId}-layer-${layerIndex}-${layerId}`;
      if (mediaItemIds.has(itemId)) fail(layerPath, `移行後のIDが重複しています: ${itemId}`);
      const absoluteStartFrame = startFrame + layerStart;
      if (absoluteStartFrame >= totalFrames) return [];
      const item: VisualItemV2 = {
        id: itemId,
        trackId: `video-overlay-${sourceLayerIds.length + 1}`,
        type: layer.type,
        asset: layerAsset,
        startFrame: absoluteStartFrame,
        durationFrames: Math.min(layerDuration, totalFrames - absoluteStartFrame),
        sourceStartFrame: layerSourceStart,
        settings: layerSettings,
      };
      sourceLayerIds.push(layerId);
      mediaItemIds.add(item.id);
      items.push(item);
      return item;
    });
    const captions = (
      scene.captions === undefined ? [] : array(scene.captions, `${path}.captions`)
    ).flatMap((rawCaption, captionIndex) => {
      const captionPath = `${path}.captions[${captionIndex}]`;
      const caption = v1Record(rawCaption, captionPath, [
        "text",
        "startFrame",
        "durationFrames",
        "speaker",
      ]);
      const text = string(caption.text, `${captionPath}.text`);
      const captionStart = v1Integer(caption.startFrame, `${captionPath}.startFrame`);
      const captionDuration = v1Integer(caption.durationFrames, `${captionPath}.durationFrames`, 1);
      if (captionStart + captionDuration > durationFrames)
        fail(captionPath, "字幕の範囲がシーン外です");
      const settings: CaptionSettingsV2 = {
        text,
        narrationText: text,
        placement: { landscape: { mode: "legacy-v1" }, portrait: { mode: "legacy-v1" } },
      };
      if (caption.speaker !== undefined) {
        const speaker = identifier(caption.speaker, `${captionPath}.speaker`);
        if (!captionSpeakers || !Object.hasOwn(captionSpeakers, speaker))
          fail(`${captionPath}.speaker`, `captionSpeakersに存在しません: ${speaker}`);
        settings.speaker = speaker;
      }
      const absoluteStartFrame = startFrame + captionStart;
      if (absoluteStartFrame >= totalFrames) return [];
      const visibleDurationFrames = Math.min(captionDuration, totalFrames - absoluteStartFrame);
      if (visibleDurationFrames < captionDuration) {
        settings.animationDurationFrames = captionDuration;
      }
      return [
        {
          id: `legacy-v1-scene-${sceneIndex}-${sceneId}-caption-${captionIndex}`,
          type: "caption" as const,
          trackId: "captions",
          startFrame: absoluteStartFrame,
          durationFrames: visibleDurationFrames,
          settings,
        },
      ];
    });
    items.push(...captions);
    let transitionItem: TransitionItemV2 | undefined;
    const transition = transitions[sceneIndex];
    if (transition.type !== "cut") {
      const isDip = transition.type === "dip";
      const itemId = `legacy-v1-scene-${sceneIndex}-${sceneId}-transition`;
      const transitionStartFrame = startFrame + durationFrames - transition.durationFrames;
      const visibleDurationFrames = Math.min(
        transition.durationFrames * (isDip ? 2 : 1),
        totalFrames - transitionStartFrame,
      );
      transitionItem = {
        id: itemId,
        type: "transition",
        trackId: "transitions",
        startFrame: transitionStartFrame,
        durationFrames: visibleDurationFrames,
        settings: isDip
          ? {
              type: "dip",
              edgeDurationFrames: transition.durationFrames,
              targetTrackId: baseItem.trackId,
            }
          : visibleDurationFrames < transition.durationFrames
            ? {
                type: "crossfade",
                animationDurationFrames: transition.durationFrames,
                targetTrackId: baseItem.trackId,
              }
            : { type: "crossfade", targetTrackId: baseItem.trackId },
      };
      items.push(transitionItem);
    }
    const wrapper: LegacyV1SceneWrapper = {
      sourceSceneId: sceneId,
      baseItemId,
      layerItemIds: layerItems.map((layer) => layer.id),
      sourceLayerIds,
      captionItemIds: captions.map((caption) => caption.id),
    };
    if (transitionItem) wrapper.transitionOutItemId = transitionItem.id;
    wrappers.push(wrapper);
    if (sourceAudio?.hasAudio) {
      hasVideoAudio = true;
      const groupId = `legacy-v1-link-${sceneIndex}-${sceneId}`;
      baseItem.groupId = groupId;
      const sourceAudioItem = createV1AudioItem(
        asset,
        `legacy-v1-scene-${sceneIndex}-${sceneId}-audio`,
        "audio-video",
        startFrame,
        visibleDurationFrames,
        sourceStartFrame,
        sourceAudio.gain,
        groupId,
        baseItemId,
      );
      sourceAudioItem.settings.speed = speed;
      if (settings.sourceSpanFrames !== undefined)
        sourceAudioItem.settings.sourceSpanFrames = settings.sourceSpanFrames;
      sourceAudioItem.settings.preservePitch =
        scene.preservePitch === undefined
          ? true
          : boolean(scene.preservePitch, `${path}.preservePitch`);
      wrapper.sourceAudioItemId = sourceAudioItem.id;
      items.push(sourceAudioItem);
    }
    hasCaptions ||= captions.length > 0;
    hasTransitions ||= transitionItem !== undefined;
  }

  const usedVisualTrackIds = new Set(
    items
      .filter((item) => item.type === "video" || item.type === "image")
      .map((item) => item.trackId),
  );
  for (let index = tracks.length - 1; index >= 0; index--) {
    if (!usedVisualTrackIds.has(tracks[index]!.id)) tracks.splice(index, 1);
  }

  const audio =
    plan.audio === undefined || plan.audio === null
      ? {}
      : v1Record(plan.audio, "audio", ["music", "voice", "sfx"]);
  const audioTracks: Array<"music" | "voice" | "sfx"> = ["music", "voice", "sfx"];
  const audioTrackOrder: Record<(typeof audioTracks)[number], number> = {
    music: maxLayerCount + 4,
    voice: maxLayerCount + 5,
    sfx: maxLayerCount + 6,
  };
  const legacyAudioItems: LegacyV1AudioItems = { sfxItemIds: [] };
  for (const kind of audioTracks) {
    const rawTrack = audio[kind];
    if (rawTrack === undefined || rawTrack === null) continue;
    const isList = kind === "sfx";
    const rawItems = isList ? array(rawTrack, `audio.${kind}`) : [rawTrack];
    if (rawItems.length === 0) continue;
    const trackId = `audio-${kind}`;
    tracks.push({
      id: trackId,
      type: "audio",
      order: audioTrackOrder[kind],
      visible: true,
      locked: false,
      gain: 1,
      muted: false,
    });
    for (const [index, rawAudio] of rawItems.entries()) {
      const audioPath = isList ? `audio.${kind}[${index}]` : `audio.${kind}`;
      const item = v1Record(rawAudio, audioPath, [
        "asset",
        "startFrame",
        "durationFrames",
        "sourceStartFrame",
        "speed",
        "sourceSpanFrames",
        "preservePitch",
        "volume",
      ]);
      const asset = v1Asset(item.asset, "audio", `${audioPath}.asset`);
      const startFrame = v1Integer(item.startFrame ?? 0, `${audioPath}.startFrame`);
      const durationFrames =
        item.durationFrames === undefined && kind === "music"
          ? totalFrames
          : v1Integer(item.durationFrames, `${audioPath}.durationFrames`, 1);
      const sourceStartFrame = v1Integer(
        item.sourceStartFrame ?? 0,
        `${audioPath}.sourceStartFrame`,
      );
      const gain =
        item.volume === undefined || item.volume === null
          ? 1
          : v1Number(item.volume, `${audioPath}.volume`, 0, 1);
      if (startFrame + durationFrames > totalFrames) fail(audioPath, "作品尺を超えています");
      const audioItem = createV1AudioItem(
        asset,
        `legacy-v1-audio-${kind}-${index}`,
        trackId,
        startFrame,
        durationFrames,
        sourceStartFrame,
        gain,
      );
      const audioSpeed =
        item.speed === undefined ? 1 : v1Number(item.speed, `${audioPath}.speed`, 0.25, 10);
      if (audioSpeed !== 1) audioItem.settings.speed = audioSpeed;
      if (item.sourceSpanFrames !== undefined) {
        audioItem.settings.sourceSpanFrames = v1Number(
          item.sourceSpanFrames,
          `${audioPath}.sourceSpanFrames`,
          0,
          Number.MAX_SAFE_INTEGER,
        );
        if (audioItem.settings.sourceSpanFrames === 0)
          fail(`${audioPath}.sourceSpanFrames`, "0より大きい値が必要です");
      }
      if (item.preservePitch !== undefined)
        audioItem.settings.preservePitch = boolean(
          item.preservePitch,
          `${audioPath}.preservePitch`,
        );
      items.push(audioItem);
      if (kind === "music") legacyAudioItems.musicItemId = audioItem.id;
      else if (kind === "voice") legacyAudioItems.voiceItemId = audioItem.id;
      else legacyAudioItems.sfxItemIds.push(audioItem.id);
    }
  }
  if (hasVideoAudio)
    tracks.push({
      id: "audio-video",
      type: "audio",
      order: maxLayerCount + 7,
      visible: true,
      locked: false,
      gain: 1,
      muted: false,
    });
  if (hasCaptions)
    tracks.push({
      id: "captions",
      type: "caption",
      order: maxLayerCount + 3,
      visible: true,
      locked: false,
    });
  if (hasTransitions)
    tracks.push({
      id: "transitions",
      type: "transition",
      order: maxLayerCount + 2,
      visible: true,
      locked: false,
    });

  const result: EditPlanV2 = {
    schemaVersion: 2,
    sourceAudioLinksVersion: 1,
    id,
    fps,
    style,
    tracks,
    items,
    legacyV1: {
      sceneWrappers: wrappers,
      trackOrderIds: [...tracks]
        .sort((left, right) => left.order - right.order)
        .map((track) => track.id),
      audioItems: legacyAudioItems,
    },
  };
  if (title !== undefined) result.title = title;
  if (captionSpeakers !== undefined) result.captionSpeakers = captionSpeakers;
  return parseV2(result);
}
