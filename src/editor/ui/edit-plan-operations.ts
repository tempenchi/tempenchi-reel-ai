import {
  categorizedLegacyAudioExceedsProjectEnd,
  getLinkedSourceAudioPair,
  legacySceneTimelineEndFrame,
  legacyWrappersByTimelinePosition,
  parseV2,
  transitionOverlapFrames,
  type AudioGainPointV2,
  type AudioItemV2,
  type EditPlanV2,
  type Item,
  type LegacyV1SceneWrapper,
  type VisualItemV2,
} from "../shared/edit-plan-v2";
import { trimZoomAnimation } from "../shared/zoom-animation";
import { resizeTimelineItem } from "../shared/timeline-edit-operations";

type VideoItem = VisualItemV2 & { type: "video" };
type MediaItem = VideoItem | AudioItemV2;

interface SourceRange {
  sourceStartFrame: number;
  sourceEndFrame: number;
}

export type AudioFadeField = "fadeInFrames" | "fadeOutFrames";

function durationFramesForSourceSpan(sourceFrames: number, speed: number): number {
  const durationFrames = Math.max(1, Math.round(sourceFrames / speed));
  return durationFrames > 1 && durationFrames * speed > sourceFrames + 1
    ? durationFrames - 1
    : durationFrames;
}

export function setMediaPlaybackSpeed(plan: EditPlanV2, itemId: string, speed: number): EditPlanV2 {
  if (!Number.isFinite(speed) || speed < 0.25 || speed > 10) {
    throw new Error("再生速度は0.25〜10の範囲で指定してください。");
  }
  const item = mediaItemAt(plan, itemId);
  const previousSpeed = item.settings.speed ?? 1;
  if (previousSpeed === speed) return plan;
  const sourceSpanFrames = item.settings.sourceSpanFrames ?? item.durationFrames * previousSpeed;
  const durationFrames = durationFramesForSourceSpan(sourceSpanFrames, speed);
  const next = structuredClone(plan);
  const selected = mediaItemAt(next, itemId);
  const linkedPair = getLinkedSourceAudioPair(next, itemId);
  for (const target of linkedPair ?? [selected]) {
    target.settings.speed = speed;
    target.settings.sourceSpanFrames = sourceSpanFrames;
    if (target.type === "audio") {
      if (target.settings.gainPoints) {
        const points = new Map<number, AudioGainPointV2>();
        for (const point of target.settings.gainPoints) {
          const frame = Math.round((point.frame * previousSpeed) / speed);
          points.set(frame, { ...point, frame });
        }
        target.settings.gainPoints = [...points.values()];
      }
      for (const field of ["fadeInFrames", "fadeOutFrames"] as const) {
        const fadeFrames = target.settings[field];
        if (fadeFrames !== undefined) {
          target.settings[field] = Math.round((fadeFrames * previousSpeed) / speed);
        }
      }
    } else {
      const scaleFrame = (frame: number) => Math.round((frame * previousSpeed) / speed);
      if (target.settings.zoom) {
        target.settings.zoom.durationFrames = Math.max(
          1,
          scaleFrame(target.settings.zoom.durationFrames),
        );
      }
      if (target.settings.zoomAnimation) {
        const keyframes = new Map<
          number,
          (typeof target.settings.zoomAnimation.keyframes)[number]
        >();
        for (const point of target.settings.zoomAnimation.keyframes) {
          const frame = scaleFrame(point.frame);
          keyframes.set(frame, { ...point, frame });
        }
        target.settings.zoomAnimation.keyframes = [...keyframes.values()];
      }
    }
  }
  const resized = resizeTimelineItem(next, itemId, durationFrames);
  for (const target of getLinkedSourceAudioPair(resized, itemId) ?? [
    mediaItemAt(resized, itemId),
  ]) {
    target.settings.sourceSpanFrames = sourceSpanFrames;
  }
  return resized;
}

function audioItemAt(plan: EditPlanV2, itemId: string): AudioItemV2 {
  const item = itemById(plan, itemId);
  if (item.type !== "audio") throw new Error("音量ポイントを編集できるのは音声アイテムです。");
  return item;
}

function assertFrame(frame: number, label: string): void {
  if (!Number.isSafeInteger(frame) || frame < 0) {
    throw new Error(`${label}は0以上の整数フレームで指定してください。`);
  }
}

function mediaItemAt(plan: EditPlanV2, itemId: string): MediaItem {
  const item = plan.items.find((candidate) => candidate.id === itemId);
  if (!item || (item.type !== "video" && item.type !== "audio")) {
    throw new Error("素材の開始・終端を編集できるのは動画と音声アイテムです。");
  }
  return item as VideoItem | AudioItemV2;
}

function linkedAutoPair(plan: EditPlanV2, item: MediaItem): MediaItem[] {
  return getLinkedSourceAudioPair(plan, item.id) ?? [item];
}

function itemById(plan: EditPlanV2, itemId: string): Item {
  const item = plan.items.find((candidate) => candidate.id === itemId);
  if (!item) throw new Error(`編集対象のアイテムが見つかりません: ${itemId}`);
  return item;
}

function trackLocked(plan: EditPlanV2, item: Item): boolean {
  return plan.tracks.find((track) => track.id === item.trackId)?.locked ?? false;
}

function rejectLockedChanges(plan: EditPlanV2, changedIds: Set<string>): void {
  const lockedItem = [...changedIds]
    .map((id) => itemById(plan, id))
    .find((item) => trackLocked(plan, item));
  if (lockedItem) {
    throw new Error(
      `トラック「${lockedItem.trackId}」はロック中のため、素材範囲を変更できません。`,
    );
  }
}

function mutableItem(plan: EditPlanV2, itemId: string): Item {
  return itemById(plan, itemId);
}

function findWrapperForBase(
  plan: EditPlanV2,
  baseItemId: string,
): LegacyV1SceneWrapper | undefined {
  return plan.legacyV1?.sceneWrappers.find((wrapper) => wrapper.baseItemId === baseItemId);
}

function wrapperBase(plan: EditPlanV2, wrapper: LegacyV1SceneWrapper): VisualItemV2 {
  const base = itemById(plan, wrapper.baseItemId);
  if (base.type !== "video" && base.type !== "image") {
    throw new Error(`legacyV1.sceneWrappers の主映像が不正です: ${wrapper.baseItemId}`);
  }
  return base;
}

function wrapperItems(wrapper: LegacyV1SceneWrapper): string[] {
  return [
    wrapper.baseItemId,
    ...wrapper.layerItemIds,
    ...wrapper.captionItemIds,
    ...(wrapper.sourceAudioItemId ? [wrapper.sourceAudioItemId] : []),
    ...(wrapper.transitionOutItemId ? [wrapper.transitionOutItemId] : []),
  ];
}

function legacyBaseFor(plan: EditPlanV2, media: MediaItem): string | undefined {
  const wrapper = plan.legacyV1?.sceneWrappers.find(
    (candidate) => candidate.baseItemId === media.id || candidate.sourceAudioItemId === media.id,
  );
  return wrapper?.baseItemId;
}

function applyLegacyMainDuration(
  plan: EditPlanV2,
  wrapper: LegacyV1SceneWrapper,
  oldDurationFrames: number,
  changedIds: Set<string>,
): void {
  const wrappers = legacyWrappersByTimelinePosition(plan);
  const index = wrappers.findIndex((candidate) => candidate.baseItemId === wrapper.baseItemId);
  if (index < 0) return;

  const base = wrapperBase(plan, wrapper);
  if (oldDurationFrames === base.durationFrames) return;
  const delta = base.durationFrames - oldDurationFrames;
  const newSceneEnd = base.startFrame + base.durationFrames;

  const outgoing = wrapper.transitionOutItemId
    ? mutableItem(plan, wrapper.transitionOutItemId)
    : undefined;
  const transitionEdgeFrames =
    outgoing?.type !== "transition"
      ? 0
      : outgoing.settings.type === "dip"
        ? outgoing.settings.edgeDurationFrames!
        : outgoing.durationFrames;
  if (base.durationFrames <= transitionEdgeFrames) {
    throw new Error("シーン尺は切り替え効果の尺より長くしてください。");
  }

  if (base.settings.zoom && base.settings.zoom.durationFrames > base.durationFrames) {
    base.settings.zoom.durationFrames = base.durationFrames;
    changedIds.add(base.id);
  }

  for (const childId of [...wrapper.layerItemIds, ...wrapper.captionItemIds]) {
    const child = mutableItem(plan, childId);
    const childEnd = child.startFrame + child.durationFrames;
    if (child.startFrame >= newSceneEnd) {
      throw new Error("シーン尺を短くすると、開始位置が範囲外になる字幕またはレイヤーがあります。");
    }
    if (childEnd > newSceneEnd) {
      child.durationFrames = newSceneEnd - child.startFrame;
      changedIds.add(child.id);
    }
  }

  const rippleSeedIds = new Set<string>();
  if (outgoing?.type === "transition") {
    outgoing.startFrame = newSceneEnd - transitionEdgeFrames;
    changedIds.add(outgoing.id);
    rippleSeedIds.add(outgoing.id);
  }

  for (const laterWrapper of wrappers.slice(index + 1)) {
    for (const affectedId of wrapperItems(laterWrapper)) {
      rippleSeedIds.add(affectedId);
    }
  }

  const rippleGroupIds = new Set<string>();
  for (const seedId of rippleSeedIds) {
    const seed = mutableItem(plan, seedId);
    if (seed.groupId) rippleGroupIds.add(seed.groupId);
  }
  const rippleIds = new Set(rippleSeedIds);
  for (const item of plan.items) {
    if (item.groupId && rippleGroupIds.has(item.groupId)) rippleIds.add(item.id);
  }

  for (const affectedId of rippleIds) {
    if (outgoing?.type === "transition" && affectedId === outgoing.id) continue;
    const affected = mutableItem(plan, affectedId);
    affected.startFrame += delta;
    changedIds.add(affected.id);
  }

  const previousWrapper = wrappers[index - 1];
  if (previousWrapper?.transitionOutItemId) {
    const previousTransition = mutableItem(plan, previousWrapper.transitionOutItemId);
    if (
      previousTransition.type === "transition" &&
      transitionOverlapFrames(previousTransition.settings.type, previousTransition.durationFrames) >
        0 &&
      base.durationFrames <= previousTransition.durationFrames
    ) {
      throw new Error("シーン尺は前シーンの切り替え効果の尺より長くしてください。");
    }
  }

  const totalFrames = legacySceneTimelineEndFrame(plan);
  for (const w of wrappers) {
    if (!w.transitionOutItemId) continue;
    const transition = mutableItem(plan, w.transitionOutItemId);
    if (transition.type === "transition" && transition.settings.type === "dip") {
      const maxDuration = transition.settings.edgeDurationFrames! * 2;
      const clampedDuration = Math.min(maxDuration, totalFrames - transition.startFrame);
      if (transition.durationFrames !== clampedDuration) {
        transition.durationFrames = clampedDuration;
        changedIds.add(transition.id);
      }
    }
  }

  if (categorizedLegacyAudioExceedsProjectEnd(plan)) {
    throw new Error("新しい尺を超える音声クリップがあるため、シーンを短くできません。");
  }
}

function editSourceRange(plan: EditPlanV2, itemId: string, range: SourceRange): EditPlanV2 {
  const selected = mediaItemAt(plan, itemId);
  assertFrame(range.sourceStartFrame, "素材開始");
  assertFrame(range.sourceEndFrame, "素材終端");
  if (range.sourceEndFrame <= range.sourceStartFrame) {
    throw new Error("素材終端は素材開始より後に指定してください。");
  }

  const sourceDurationFrames = range.sourceEndFrame - range.sourceStartFrame;
  const durationFrames = durationFramesForSourceSpan(
    sourceDurationFrames,
    selected.settings.speed ?? 1,
  );
  if (!Number.isSafeInteger(range.sourceStartFrame + durationFrames)) {
    throw new Error("素材範囲が安全な整数フレームの上限を超えています。");
  }
  const targets = linkedAutoPair(plan, selected);
  const next = structuredClone(plan);
  const changedIds = new Set<string>();

  for (const target of targets) {
    const editable = mutableItem(next, target.id);
    if (editable.type !== "video" && editable.type !== "audio") continue;
    if ((editable.settings.speed ?? 1) !== 1 || editable.settings.sourceSpanFrames !== undefined) {
      editable.settings.sourceSpanFrames = sourceDurationFrames;
    }
    if (
      editable.sourceStartFrame !== range.sourceStartFrame ||
      editable.durationFrames !== durationFrames
    ) {
      if (editable.type === "video" && editable.settings.zoomAnimation) {
        editable.settings.zoomAnimation = trimZoomAnimation(
          editable.settings.zoomAnimation,
          Math.round(
            (range.sourceStartFrame - editable.sourceStartFrame) / (editable.settings.speed ?? 1),
          ),
          durationFrames,
        );
      }
      editable.sourceStartFrame = range.sourceStartFrame;
      editable.durationFrames = durationFrames;
      changedIds.add(editable.id);
    }
  }

  const baseId = legacyBaseFor(plan, selected);
  const legacyWrapper = baseId ? findWrapperForBase(next, baseId) : undefined;
  if (legacyWrapper) {
    const base = wrapperBase(next, legacyWrapper);
    if (base.type === "image") {
      throw new Error("静止画には素材内の開始・終端を指定できません。");
    }
    if (changedIds.has(base.id)) {
      const originalBase = wrapperBase(plan, legacyWrapper);
      applyLegacyMainDuration(next, legacyWrapper, originalBase.durationFrames, changedIds);
    }
  }

  for (const wrapper of legacyWrappersByTimelinePosition(next)) {
    const base = wrapperBase(next, wrapper);
    const sceneEnd = base.startFrame + base.durationFrames;
    for (const layerId of wrapper.layerItemIds) {
      const layer = itemById(next, layerId);
      if (
        changedIds.has(layerId) &&
        (layer.startFrame < base.startFrame || layer.startFrame + layer.durationFrames > sceneEnd)
      ) {
        throw new Error("レイヤーのトリム後の尺が所有するシーンの範囲を超えています。");
      }
    }
  }

  if (categorizedLegacyAudioExceedsProjectEnd(next)) {
    throw new Error("新しい尺を超える音声クリップがあるため、音声範囲を編集できません。");
  }

  rejectLockedChanges(next, changedIds);
  return parseV2(next);
}

/** Set source-in and keep the current exclusive source-out fixed. */
export function setMediaSourceStartFrame(
  plan: EditPlanV2,
  itemId: string,
  sourceStartFrame: number,
): EditPlanV2 {
  const item = mediaItemAt(plan, itemId);
  return editSourceRange(plan, itemId, {
    sourceStartFrame,
    sourceEndFrame: Math.round(
      item.sourceStartFrame +
        (item.settings.sourceSpanFrames ?? item.durationFrames * (item.settings.speed ?? 1)),
    ),
  });
}

/** Set the exclusive source-out and keep the current source-in fixed. */
export function setMediaSourceEndFrame(
  plan: EditPlanV2,
  itemId: string,
  sourceEndFrame: number,
): EditPlanV2 {
  const item = mediaItemAt(plan, itemId);
  return editSourceRange(plan, itemId, {
    sourceStartFrame: item.sourceStartFrame,
    sourceEndFrame,
  });
}

/** Set an audio clip edge fade in integer timeline frames. */
export function setAudioFadeFrames(
  plan: EditPlanV2,
  itemId: string,
  field: AudioFadeField,
  durationFrames: number,
): EditPlanV2 {
  assertFrame(durationFrames, "フェード尺");
  const current = itemById(plan, itemId);
  if (current.type !== "audio") throw new Error("フェードを編集できるのは音声アイテムです。");
  if (trackLocked(plan, current)) {
    throw new Error(
      `トラック「${current.trackId}」はロック中のため、音声フェードを変更できません。`,
    );
  }
  const next = structuredClone(plan);
  const item = itemById(next, itemId);
  if (item.type !== "audio") throw new Error("フェードを編集できるのは音声アイテムです。");
  item.settings[field] = durationFrames;
  return parseV2(next);
}

/** Replace an audio item's clip-local gain points and validate the whole edit plan. */
export function setAudioGainPoints(
  plan: EditPlanV2,
  itemId: string,
  gainPoints: AudioGainPointV2[],
): EditPlanV2 {
  const current = audioItemAt(plan, itemId);
  if (trackLocked(plan, current)) {
    throw new Error(
      `トラック「${current.trackId}」はロック中のため、音量ポイントを変更できません。`,
    );
  }
  const next = structuredClone(plan);
  const item = audioItemAt(next, itemId);
  item.settings.gainPoints = structuredClone(gainPoints);
  return parseV2(next);
}

/** Add a point at its explicit frame, or update the existing point at that frame. */
export function upsertAudioGainPoint(
  plan: EditPlanV2,
  itemId: string,
  point: AudioGainPointV2,
): EditPlanV2 {
  const current = audioItemAt(plan, itemId);
  const points = [...(current.settings.gainPoints ?? [])];
  const existingIndex = points.findIndex((candidate) => candidate.frame === point.frame);
  if (existingIndex >= 0) points[existingIndex] = structuredClone(point);
  else points.push(structuredClone(point));
  points.sort((left, right) => left.frame - right.frame);
  return setAudioGainPoints(plan, itemId, points);
}

/** Update one existing audio gain point. Invalid order/ranges are rejected, not normalized. */
export function updateAudioGainPoint(
  plan: EditPlanV2,
  itemId: string,
  index: number,
  point: AudioGainPointV2,
): EditPlanV2 {
  const current = audioItemAt(plan, itemId);
  const points = [...(current.settings.gainPoints ?? [])];
  if (!Number.isSafeInteger(index) || index < 0 || index >= points.length) {
    throw new Error("編集する音量ポイントが見つかりません。");
  }
  points[index] = structuredClone(point);
  return setAudioGainPoints(plan, itemId, points);
}

/** Remove one existing audio gain point. */
export function removeAudioGainPoint(plan: EditPlanV2, itemId: string, index: number): EditPlanV2 {
  const current = audioItemAt(plan, itemId);
  const points = [...(current.settings.gainPoints ?? [])];
  if (!Number.isSafeInteger(index) || index < 0 || index >= points.length) {
    throw new Error("削除する音量ポイントが見つかりません。");
  }
  points.splice(index, 1);
  return setAudioGainPoints(plan, itemId, points);
}
