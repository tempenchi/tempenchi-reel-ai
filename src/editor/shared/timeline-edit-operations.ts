import {
  categorizedLegacyAudioExceedsProjectEnd,
  getAdjacentVisualPairs,
  getLinkedSourceAudioPair,
  legacySceneTimelineEndFrame,
  legacyWrappersByTimelinePosition,
  nativeTransitionMatchesVisualPair,
  parseV2,
  transitionOverlapFrames,
  type AudioItemV2,
  type AudioGainPointV2,
  type EditPlanV2,
  type Item,
  type JsonValue,
  type LegacyV1SceneWrapper,
  type Track,
  type TransitionSelectionV2,
  type TransitionTypeV2,
  type VisualItemV2,
} from "./edit-plan-v2.js";
import { audioAutomationGain } from "./audio-automation.js";
import { evaluateZoomAnimation } from "./zoom-animation.js";
import { trimZoomAnimation } from "./zoom-animation.js";
import { assertAudioTransitionAutomationFits } from "./render-plan.js";

export type EditIdKind = "item" | "track" | "group";
export type EditIdFactory = (kind: EditIdKind) => string;

export interface SnapOptions {
  playheadFrame?: number;
  toleranceFrames: number;
  excludeItemIds?: ReadonlySet<string>;
}

export interface SnapResult {
  frame: number;
  snapped: boolean;
  target?: { kind: "playhead" | "caption-edge" | "clip-edge"; itemId?: string };
}

export interface AddTimelineItemOptions {
  asset: string;
  type: "video" | "image" | "audio";
  startFrame: number;
  /** Full source length, required for video/audio items unless durationFrames is supplied. */
  sourceDurationFrames?: number;
  durationFrames?: number;
  sourceStartFrame?: number;
  trackId?: string;
  audioTrackId?: string;
  hasAudio?: boolean;
  visualSettings?: VisualItemV2["settings"];
  audioSettings?: AudioItemV2["settings"];
  idFactory: EditIdFactory;
}

export interface DuplicateTimelineItemOptions {
  startFrame: number;
  idFactory: EditIdFactory;
  playheadFrame?: number;
  snapToleranceFrames?: number;
}

function trimAudioGainPoints(
  points: readonly AudioGainPointV2[],
  sourceStartOffset: number,
  durationFrames: number,
): AudioGainPointV2[] {
  const sourceEndFrame = sourceStartOffset + durationFrames;
  const exactStart = points.find((point) => point.frame === sourceStartOffset);
  const left = [...points].reverse().find((point) => point.frame < sourceStartOffset);
  const right = points.find((point) => point.frame > sourceStartOffset);
  let startPoint: AudioGainPointV2 = exactStart
    ? { ...exactStart, frame: 0 }
    : {
        frame: 0,
        value: audioAutomationGain(points, sourceStartOffset),
        interpolation: sourceStartOffset === 0 || !left ? "hold" : left.interpolation,
        ...(left?.interpolation === "curve" && left.curve !== undefined
          ? { curve: left.curve }
          : {}),
      };
  let baked: AudioGainPointV2[] = [startPoint];
  let bakedEndFrame = sourceStartOffset;
  if (!exactStart && left?.interpolation === "curve" && right) {
    bakedEndFrame = Math.min(right.frame, sourceEndFrame);
    // shortcut: curves trimmed through over 512 frames are rejected; add curve-phase support to the plan format to remove this limit.
    if (bakedEndFrame - sourceStartOffset + 1 > 512) {
      throw new Error("曲線音量を分割した後に必要な音量ポイントが512個を超えます。");
    }
    startPoint = {
      frame: 0,
      value: audioAutomationGain(points, sourceStartOffset),
      interpolation: "linear",
    };
    baked = [startPoint];
    for (let frame = sourceStartOffset + 1; frame <= bakedEndFrame; frame += 1) {
      baked.push({
        frame: frame - sourceStartOffset,
        value: audioAutomationGain(points, frame),
        interpolation: frame === right.frame ? right.interpolation : "linear",
        ...(frame === right.frame && right.curve !== undefined ? { curve: right.curve } : {}),
      });
    }
  }
  const exactEnd = points.find((point) => point.frame === sourceEndFrame);
  const leftAtEnd = [...points].reverse().find((point) => point.frame < sourceEndFrame);
  const rightAtEnd = points.find((point) => point.frame > sourceEndFrame);
  if (
    !exactEnd &&
    leftAtEnd?.interpolation === "curve" &&
    rightAtEnd &&
    bakedEndFrame < sourceEndFrame
  ) {
    const curveStart = Math.max(sourceStartOffset, leftAtEnd.frame);
    if (sourceEndFrame - curveStart + 1 > 512) {
      throw new Error("曲線音量を分割した後に必要な音量ポイントが512個を超えます。");
    }
    baked =
      curveStart > sourceStartOffset
        ? [
            startPoint,
            ...points
              .filter((point) => point.frame > sourceStartOffset && point.frame < curveStart)
              .map((point) => ({ ...point, frame: point.frame - sourceStartOffset })),
            {
              frame: curveStart - sourceStartOffset,
              value: audioAutomationGain(points, curveStart),
              interpolation: "linear",
            },
          ]
        : [{ frame: 0, value: startPoint.value, interpolation: "linear" }];
    for (let frame = curveStart + 1; frame <= sourceEndFrame; frame += 1) {
      baked.push({
        frame: frame - sourceStartOffset,
        value: audioAutomationGain(points, frame),
        interpolation: "linear",
      });
    }
    bakedEndFrame = sourceEndFrame;
  }
  const interior = points
    .filter(
      (point) =>
        point.frame > Math.max(sourceStartOffset, bakedEndFrame) && point.frame < sourceEndFrame,
    )
    .map((point) => ({ ...point, frame: point.frame - sourceStartOffset }));
  const hasLaterPoint = points.some((point) => point.frame > sourceEndFrame);
  const endPoint = exactEnd
    ? { ...exactEnd, frame: durationFrames }
    : hasLaterPoint
      ? {
          frame: durationFrames,
          value: audioAutomationGain(points, sourceEndFrame),
          interpolation: "hold" as const,
        }
      : undefined;
  return [
    ...baked,
    ...interior,
    ...(endPoint && endPoint.frame !== baked.at(-1)?.frame ? [endPoint] : []),
  ];
}

/** Split a video/audio item at a timeline frame, keeping a linked source-audio pair together. */
export function splitTimelineItem(
  plan: EditPlanV2,
  itemId: string,
  frame: number,
  idFactory: EditIdFactory,
): EditPlanV2 {
  assertFrame(frame, "分割位置");
  const selected = itemAt(plan, itemId);
  if (selected.type !== "video" && selected.type !== "audio") {
    throw new Error("分割できるのは動画・音声アイテムです。");
  }
  const pair = linkedPair(plan, selected);
  const sources: Array<VisualItemV2 | AudioItemV2> = pair ?? [selected];
  const selectedVisual = pair?.[0] ?? selected;
  const legacyWrapperId = plan.legacyV1?.sceneWrappers.find(
    (wrapper) =>
      wrapper.baseItemId === selectedVisual.id || wrapper.layerItemIds.includes(selectedVisual.id),
  )?.baseItemId;
  const startFrame = selected.startFrame;
  const endFrame = frameEnd(startFrame, selected.durationFrames, "分割対象");
  if (frame <= startFrame || frame >= endFrame) {
    throw new Error("分割位置はクリップの開始と終了の間に指定してください。");
  }
  const splitOffset = frame - startFrame;
  if (
    sources.some(
      (item) =>
        item.type === "audio" &&
        ((item.settings.fadeInFrames !== undefined && splitOffset < item.settings.fadeInFrames) ||
          (item.settings.fadeOutFrames !== undefined &&
            splitOffset > item.durationFrames - item.settings.fadeOutFrames)),
    )
  ) {
    throw new Error("音声フェード中は分割できません。");
  }
  if (
    selectedVisual.type === "video" &&
    selectedVisual.settings.zoom &&
    splitOffset < selectedVisual.settings.zoom.durationFrames
  ) {
    throw new Error("ズーム中は分割できません。");
  }
  const legacyOwner = plan.legacyV1?.sceneWrappers.find(
    (wrapper) => wrapper.baseItemId === legacyWrapperId,
  );
  if (legacyOwner?.baseItemId === selectedVisual.id && legacyOwner.sourceAudioItemId && !pair) {
    throw new Error("legacy sceneの音声が独立しているため分割できません。");
  }
  if (legacyOwner && legacyOwner.baseItemId !== selectedVisual.id) {
    throw new Error("legacy sceneの映像レイヤーは個別分割できません。");
  }
  if (
    legacyOwner?.baseItemId === selectedVisual.id &&
    legacyDefaultEntranceFadeInProgress(plan, legacyOwner, frame)
  ) {
    throw new Error("legacy sceneの入口フェード中は分割できません。");
  }
  if (legacyOwner?.baseItemId === selectedVisual.id) {
    if (!legacyLayerSplitPreservesVisibility(plan, legacyOwner, frame)) {
      throw new Error("overlay trackの表示状態を維持できない位置では分割できません。");
    }
    if (!legacyLayerSplitPreservesEffectScope(plan, legacyOwner, frame)) {
      throw new Error("overlay trackのeffect範囲を維持できない位置では分割できません。");
    }
  }
  if (
    selectedVisual.type === "video" &&
    plan.items.some(
      (item) =>
        item.type === "transition" &&
        !plan.legacyV1?.sceneWrappers.some((wrapper) => wrapper.transitionOutItemId === item.id) &&
        item.settings.targetTrackId === selectedVisual.trackId &&
        frame >= item.startFrame &&
        frame < item.startFrame + item.durationFrames,
    )
  ) {
    throw new Error("ネイティブ遷移中は分割できません。");
  }
  if (legacyOwner?.baseItemId === selectedVisual.id && legacyOwner.transitionOutItemId) {
    const outgoing = itemAt(plan, legacyOwner.transitionOutItemId);
    const edgeFrames =
      outgoing.type !== "transition"
        ? 0
        : outgoing.settings.type === "dip"
          ? outgoing.settings.edgeDurationFrames!
          : outgoing.durationFrames;
    if (endFrame - frame <= edgeFrames) {
      throw new Error("分割後のシーン尺は切り替え効果の尺より長くしてください。");
    }
  }
  if (legacyOwner?.baseItemId === selectedVisual.id) {
    const wrappers = legacyWrappersByTimelinePosition(plan);
    const wrapperIndex = wrappers.findIndex(
      (wrapper) => wrapper.baseItemId === legacyOwner.baseItemId,
    );
    const previous = wrapperIndex > 0 ? wrappers[wrapperIndex - 1] : undefined;
    const incoming = previous?.transitionOutItemId
      ? itemAt(plan, previous.transitionOutItemId)
      : undefined;
    if (
      incoming?.type === "transition" &&
      (incoming.settings.type === "crossfade" || incoming.settings.type.startsWith("slide-")) &&
      splitOffset < incoming.durationFrames
    ) {
      throw new Error(
        incoming.settings.type === "crossfade"
          ? "クロスフェード中は分割できません。"
          : "スライド切り替え中は分割できません。",
      );
    }
  }
  assertItemsUnlocked(plan, sources);

  const next = structuredClone(plan);
  const legacyWrapper = next.legacyV1?.sceneWrappers.find(
    (wrapper) => wrapper.baseItemId === legacyWrapperId,
  );
  const rightIds = sources.map(() => uniqueId(next, "item", idFactory));
  assertNewItemIds(next, rightIds);
  const rightGroupId = pair ? idFactory("group") : undefined;
  if (
    rightGroupId !== undefined &&
    (!/^[a-z0-9][a-z0-9_-]*$/.test(rightGroupId) ||
      next.items.some((item) => item.groupId === rightGroupId))
  ) {
    throw new Error(`group IDが不正または重複しています: ${rightGroupId}`);
  }

  const rightItems = sources.map((source, index) => {
    const left = itemAt(next, source.id);
    left.durationFrames = splitOffset;
    if (
      (left.type === "video" || left.type === "audio") &&
      ((left.settings.speed ?? 1) !== 1 || left.settings.sourceSpanFrames !== undefined)
    )
      left.settings.sourceSpanFrames = splitOffset * (left.settings.speed ?? 1);
    const right = structuredClone(source);
    right.id = rightIds[index]!;
    right.startFrame = frame;
    right.sourceStartFrame += Math.round(splitOffset * (source.settings.speed ?? 1));
    right.durationFrames = endFrame - frame;
    if (
      (right.type === "video" || right.type === "audio") &&
      ((right.settings.speed ?? 1) !== 1 || right.settings.sourceSpanFrames !== undefined)
    )
      right.settings.sourceSpanFrames = right.durationFrames * (right.settings.speed ?? 1);
    if (rightGroupId) right.groupId = rightGroupId;
    if (
      source.type === "video" &&
      left.type === "video" &&
      right.type === "video" &&
      source.settings.zoomAnimation
    ) {
      left.settings.zoomAnimation = trimZoomAnimation(
        source.settings.zoomAnimation,
        0,
        splitOffset,
      );
      right.settings.zoomAnimation = trimZoomAnimation(
        source.settings.zoomAnimation,
        splitOffset,
        endFrame - frame,
      );
    }
    if (
      source.type === "video" &&
      left.type === "video" &&
      right.type === "video" &&
      source.settings.zoom &&
      splitOffset >= source.settings.zoom.durationFrames
    ) {
      right.settings.zoom = {
        from: source.settings.zoom.to,
        to: source.settings.zoom.to,
        durationFrames: 1,
      };
    }
    if (source.type === "audio" && left.type === "audio" && right.type === "audio") {
      const { fadeInFrames, fadeOutFrames, gainPoints } = source.settings;
      if (fadeInFrames !== undefined) {
        left.settings.fadeInFrames = fadeInFrames;
        delete right.settings.fadeInFrames;
      }
      delete left.settings.fadeOutFrames;
      if (fadeOutFrames !== undefined) {
        delete left.settings.fadeOutFrames;
        right.settings.fadeOutFrames = fadeOutFrames;
      }
      if (gainPoints !== undefined) {
        left.settings.gainPoints = trimAudioGainPoints(gainPoints, 0, splitOffset);
        right.settings.gainPoints = trimAudioGainPoints(gainPoints, splitOffset, endFrame - frame);
      }
    }
    next.items.push(right);
    return right;
  });
  if (pair) {
    const rightVideo = rightItems.find((item) => item.type === "video");
    const rightAudio = rightItems.find((item) => item.type === "audio");
    if (rightVideo?.type === "video" && rightAudio?.type === "audio") {
      rightAudio.sourceVideoItemId = rightVideo.id;
    }
  }
  if (legacyWrapper && selectedVisual.type === "video") {
    const rightVideo = rightItems.find((item) => item.type === "video");
    if (!rightVideo || rightVideo.type !== "video")
      throw new Error("分割後のlegacy映像を作成できません。");
    const originalLayerIds = [...legacyWrapper.layerItemIds];
    const originalSourceLayerIds = [...legacyWrapper.sourceLayerIds];
    const originalCaptionIds = [...legacyWrapper.captionItemIds];
    const sceneId = `split-${rightVideo.id}`;
    if (next.legacyV1!.sceneWrappers.some((wrapper) => wrapper.sourceSceneId === sceneId)) {
      throw new Error(`scene IDが既存データと重複しています: ${sceneId}`);
    }
    const rightWrapper = {
      sourceSceneId: sceneId,
      baseItemId: rightVideo.id,
      layerItemIds: [] as string[],
      sourceLayerIds: [] as string[],
      captionItemIds: [] as string[],
      ...(legacyWrapper.sourceAudioItemId
        ? { sourceAudioItemId: rightItems.find((item) => item.type === "audio")?.id }
        : {}),
      ...(legacyWrapper.transitionOutItemId
        ? { transitionOutItemId: legacyWrapper.transitionOutItemId }
        : {}),
      suppressEntranceAnimation: true,
    };
    delete legacyWrapper.transitionOutItemId;
    for (const [index, childId] of originalLayerIds.entries()) {
      const child = itemAt(next, childId);
      const sourceLayerId = legacyWrapper.sourceLayerIds[index]!;
      const childEnd = frameEnd(child.startFrame, child.durationFrames, "legacy layer");
      if (child.startFrame >= frame) {
        assertItemsUnlocked(plan, [child]);
        rightWrapper.layerItemIds.push(child.id);
        rightWrapper.sourceLayerIds.push(sourceLayerId);
      } else if (childEnd > frame) {
        assertItemsUnlocked(plan, [child]);
        child.durationFrames = frame - child.startFrame;
        if (
          (child.type === "video" || child.type === "audio") &&
          ((child.settings.speed ?? 1) !== 1 || child.settings.sourceSpanFrames !== undefined)
        )
          child.settings.sourceSpanFrames = child.durationFrames * (child.settings.speed ?? 1);
        const rightChild = structuredClone(child);
        rightChild.id = uniqueId(next, "item", idFactory);
        rightChild.startFrame = frame;
        rightChild.durationFrames = childEnd - frame;
        if (rightChild.type === "video" || rightChild.type === "audio") {
          rightChild.sourceStartFrame += Math.round(
            (frame - child.startFrame) * (rightChild.settings.speed ?? 1),
          );
          if (
            (rightChild.settings.speed ?? 1) !== 1 ||
            rightChild.settings.sourceSpanFrames !== undefined
          ) {
            rightChild.settings.sourceSpanFrames =
              rightChild.durationFrames * (rightChild.settings.speed ?? 1);
          }
        }
        next.items.push(rightChild);
        rightWrapper.layerItemIds.push(rightChild.id);
        rightWrapper.sourceLayerIds.push(sourceLayerId);
      }
    }
    for (const childId of originalCaptionIds) {
      const child = itemAt(next, childId);
      const childEnd = frameEnd(child.startFrame, child.durationFrames, "legacy caption");
      if (child.startFrame >= frame) {
        assertItemsUnlocked(plan, [child]);
        rightWrapper.captionItemIds.push(child.id);
      } else if (childEnd > frame) {
        assertItemsUnlocked(plan, [child]);
        if (child.type === "caption") {
          child.settings.animationDurationFrames ??= child.durationFrames;
          child.durationFrames = frame - child.startFrame;
          continue;
        }
        child.durationFrames = frame - child.startFrame;
        const rightChild = structuredClone(child);
        rightChild.id = uniqueId(next, "item", idFactory);
        rightChild.startFrame = frame;
        rightChild.durationFrames = childEnd - frame;
        next.items.push(rightChild);
      }
    }
    const movedLayerIds = new Set(
      originalLayerIds.filter((id) => itemAt(next, id).startFrame >= frame),
    );
    const movedCaptionIds = new Set(
      originalCaptionIds.filter((id) => itemAt(next, id).startFrame >= frame),
    );
    legacyWrapper.layerItemIds = originalLayerIds.filter((id) => !movedLayerIds.has(id));
    legacyWrapper.sourceLayerIds = originalLayerIds.flatMap((id, index) =>
      movedLayerIds.has(id) ? [] : [originalSourceLayerIds[index]!],
    );
    legacyWrapper.captionItemIds = originalCaptionIds.filter((id) => !movedCaptionIds.has(id));
    next.legacyV1!.sceneWrappers.push(rightWrapper);
    reindexLegacyWrapperLayers(next, legacyWrapper, plan);
    reindexLegacyWrapperLayers(next, rightWrapper, plan);
  }
  return validateTimelineEdit(next, plan);
}

/** Return the empty timeline interval containing a frame, if one exists. */
export function timelineGapAt(
  plan: EditPlanV2,
  frame: number,
): { startFrame: number; endFrame: number } | undefined {
  assertFrame(frame, "空白区間の位置");
  if (
    plan.items.some(
      (item) => frame >= item.startFrame && frame < item.startFrame + item.durationFrames,
    )
  ) {
    return undefined;
  }
  const startFrame = plan.items.reduce(
    (end, item) =>
      item.startFrame + item.durationFrames <= frame
        ? Math.max(end, item.startFrame + item.durationFrames)
        : end,
    0,
  );
  const endFrame = plan.items.reduce(
    (start, item) => (item.startFrame > frame ? Math.min(start, item.startFrame) : start),
    Number.POSITIVE_INFINITY,
  );
  return Number.isFinite(endFrame) && endFrame > frame && frame >= startFrame
    ? { startFrame, endFrame }
    : undefined;
}

/** Remove the part of the gap from the playhead to the next item and ripple later items left. */
export function trimTimelineGap(plan: EditPlanV2, frame: number): EditPlanV2 {
  const gap = timelineGapAt(plan, frame);
  if (!gap) throw new Error("シーク位置に空白区間がありません。");
  const delta = gap.endFrame - frame;
  const shifted = plan.items.filter((item) => item.startFrame >= gap.endFrame);
  assertItemsUnlocked(plan, shifted);
  const next = structuredClone(plan);
  for (const item of next.items) {
    if (item.startFrame >= gap.endFrame) item.startFrame -= delta;
  }
  return validateTimelineEdit(next, plan);
}

export interface MoveTimelineItemOptions {
  startFrame: number;
  trackId?: string;
  playheadFrame?: number;
  snapToleranceFrames?: number;
  idFactory?: EditIdFactory;
}

function assertFrame(frame: number, label: string): void {
  if (!Number.isSafeInteger(frame) || frame < 0) {
    throw new Error(`${label}は0以上の安全な整数フレームで指定してください。`);
  }
}

function frameEnd(startFrame: number, durationFrames: number, label: string): number {
  assertFrame(startFrame, `${label}の開始位置`);
  if (!Number.isSafeInteger(durationFrames) || durationFrames < 1) {
    throw new Error(`${label}の尺は1以上の安全な整数フレームで指定してください。`);
  }
  const end = startFrame + durationFrames;
  if (!Number.isSafeInteger(end)) throw new Error(`${label}の終端フレームが上限を超えています。`);
  return end;
}

function refreshLegacyDipDurations(plan: EditPlanV2, lockPlan: EditPlanV2 = plan): Item[] {
  if (!plan.legacyV1) return [];
  const projectEndFrame = legacySceneTimelineEndFrame(plan);
  const changed: Item[] = [];
  for (const wrapper of plan.legacyV1.sceneWrappers) {
    if (!wrapper.transitionOutItemId) continue;
    const transition = itemAt(plan, wrapper.transitionOutItemId);
    if (transition.type !== "transition" || transition.settings.type !== "dip") continue;
    const durationFrames = Math.min(
      transition.settings.edgeDurationFrames! * 2,
      projectEndFrame - transition.startFrame,
    );
    if (!Number.isSafeInteger(durationFrames) || durationFrames < 1) {
      throw new Error("dip transitionの尺が新しい作品終端に収まりません。");
    }
    if (transition.durationFrames === durationFrames) continue;
    const original = itemAt(lockPlan, transition.id);
    if (trackAt(lockPlan, original.trackId).locked) {
      throw new Error(
        `トラック「${original.trackId}」はロック中のためdip transitionの尺変更を拒否しました。`,
      );
    }
    transition.durationFrames = durationFrames;
    frameEnd(transition.startFrame, transition.durationFrames, "dip transition");
    changed.push(transition);
  }
  return changed;
}

function itemAt(plan: EditPlanV2, itemId: string): Item {
  const item = plan.items.find((candidate) => candidate.id === itemId);
  if (!item) throw new Error(`編集対象のアイテムが見つかりません: ${itemId}`);
  return item;
}

function trackAt(plan: EditPlanV2, trackId: string): Track {
  const track = plan.tracks.find((candidate) => candidate.id === trackId);
  if (!track) throw new Error(`編集先のトラックが見つかりません: ${trackId}`);
  return track;
}

function expectedTrackType(item: Item): Track["type"] {
  return item.type === "video" || item.type === "image" ? "video" : item.type;
}

function assertTrackAccepts(track: Track, item: Item): void {
  if (track.type !== expectedTrackType(item)) {
    throw new Error(`${item.type}アイテムを「${track.id}」トラックへ配置できません。`);
  }
  if (track.locked) throw new Error(`トラック「${track.id}」はロック中です。`);
}

function assertItemsUnlocked(plan: EditPlanV2, items: readonly Item[]): void {
  const locked = items.find((item) => trackAt(plan, item.trackId).locked);
  if (locked) throw new Error(`トラック「${locked.trackId}」はロック中のため編集できません。`);
}

function reindexLegacyWrapperLayers(
  plan: EditPlanV2,
  wrapper: LegacyV1SceneWrapper,
  lockPlan: EditPlanV2,
): void {
  wrapper.layerItemIds.forEach((itemId, index) => {
    const layer = itemAt(plan, itemId);
    const trackId = `video-overlay-${index + 1}`;
    if (layer.trackId === trackId) return;
    assertItemsUnlocked(lockPlan, [layer]);
    if (trackAt(plan, trackId).locked) {
      throw new Error(`トラック「${trackId}」はロック中のためlegacyレイヤーを並べ替えできません。`);
    }
    layer.trackId = trackId;
  });
}

export function legacyLayerSplitPreservesVisibility(
  plan: EditPlanV2,
  wrapper: LegacyV1SceneWrapper,
  frame: number,
): boolean {
  const left: string[] = [];
  const right: string[] = [];
  for (const itemId of wrapper.layerItemIds) {
    const layer = itemAt(plan, itemId);
    if (layer.startFrame >= frame) {
      right.push(itemId);
    } else {
      left.push(itemId);
      if (layer.startFrame + layer.durationFrames > frame) right.push(itemId);
    }
  }
  return [left, right].every((layers) =>
    layers.every((itemId, index) => {
      const layer = itemAt(plan, itemId);
      const sourceTrack = trackAt(plan, layer.trackId);
      const targetTrack = trackAt(plan, `video-overlay-${index + 1}`);
      return sourceTrack.visible === targetTrack.visible;
    }),
  );
}

export function legacyDefaultEntranceFadeInProgress(
  plan: EditPlanV2,
  wrapper: LegacyV1SceneWrapper,
  frame: number,
): boolean {
  if (wrapper.suppressEntranceAnimation) return false;
  const base = itemAt(plan, wrapper.baseItemId);
  if (base.type !== "video") return false;
  const wrappers = legacyWrappersByTimelinePosition(plan);
  const wrapperIndex = wrappers.findIndex(
    (candidate) => candidate.baseItemId === wrapper.baseItemId,
  );
  if (wrapperIndex < 0) return false;
  if (wrapperIndex > 0) {
    const previous = wrappers[wrapperIndex - 1]!;
    const incoming = previous.transitionOutItemId
      ? itemAt(plan, previous.transitionOutItemId)
      : undefined;
    if (incoming?.type === "transition") return false;
  }
  return frame - base.startFrame < Math.min(12, base.durationFrames);
}

export function legacyLayerSplitPreservesEffectScope(
  plan: EditPlanV2,
  wrapper: LegacyV1SceneWrapper,
  frame: number,
): boolean {
  const effects = plan.items.flatMap((item) =>
    item.type === "effect" ? [{ item, track: trackAt(plan, item.trackId) }] : [],
  );
  return [
    { startFrame: 0, endFrame: frame, includes: (layer: Item) => layer.startFrame < frame },
    {
      startFrame: frame,
      endFrame: Number.MAX_SAFE_INTEGER,
      includes: (layer: Item) => layer.startFrame + layer.durationFrames > frame,
    },
  ].every(({ startFrame, endFrame, includes }) =>
    wrapper.layerItemIds
      .map((id) => itemAt(plan, id))
      .filter(includes)
      .every((layer, index) => {
        const portionStart = Math.max(startFrame, layer.startFrame);
        const portionEnd = Math.min(endFrame, layer.startFrame + layer.durationFrames);
        const sourceOrder = trackAt(plan, layer.trackId).order;
        const targetOrder = trackAt(plan, `video-overlay-${index + 1}`).order;
        return effects.every(({ item, track }) => {
          const overlaps = intervalsOverlap(
            portionStart,
            portionEnd,
            item.startFrame,
            item.startFrame + item.durationFrames,
          );
          const scopeUnchanged = track.order > sourceOrder === track.order > targetOrder;
          return !overlaps || scopeUnchanged;
        });
      }),
  );
}

function uniqueId(plan: EditPlanV2, kind: EditIdKind, idFactory: EditIdFactory): string {
  const id = idFactory(kind);
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw new Error(`${kind} IDの形式が不正です: ${id}`);
  const existing =
    kind === "track"
      ? plan.tracks.some((candidate) => candidate.id === id)
      : plan.items.some((candidate) => candidate.id === id);
  if (existing) throw new Error(`${kind} IDが既存データと重複しています: ${id}`);
  return id;
}

function trackIdFor(plan: EditPlanV2, type: Track["type"], preferred?: string): string | undefined {
  if (preferred !== undefined) {
    const track = trackAt(plan, preferred);
    if (track.type !== type)
      throw new Error(`「${preferred}」トラックは${type}アイテムに使えません。`);
    if (track.locked) throw new Error(`トラック「${preferred}」はロック中です。`);
    return preferred;
  }
  return plan.tracks
    .filter((track) => track.type === type && !track.locked)
    .sort((left, right) => left.order - right.order)[0]?.id;
}

function legacyStackTrackOrderRange(
  plan: EditPlanV2,
): { minOrder: number; maxOrder: number } | undefined {
  const orders: number[] = [];
  for (const wrapper of plan.legacyV1?.sceneWrappers ?? []) {
    for (const itemId of [
      wrapper.baseItemId,
      ...wrapper.layerItemIds,
      ...wrapper.captionItemIds,
      ...(wrapper.transitionOutItemId ? [wrapper.transitionOutItemId] : []),
    ]) {
      const track = trackAt(plan, itemAt(plan, itemId).trackId);
      if (track.type === "video" || track.type === "caption" || track.type === "transition") {
        orders.push(track.order);
      }
    }
  }
  if (orders.length === 0) return undefined;
  return { minOrder: Math.min(...orders), maxOrder: Math.max(...orders) };
}

function isInsideTrackOrderRange(
  order: number,
  range: { minOrder: number; maxOrder: number } | undefined,
): boolean {
  return range !== undefined && order >= range.minOrder && order <= range.maxOrder;
}

function addTrack(
  plan: EditPlanV2,
  type: Track["type"],
  idFactory: EditIdFactory,
  order?: number,
): string {
  const id = uniqueId(plan, "track", idFactory);
  const insertionOrder = order ?? Math.max(-1, ...plan.tracks.map((track) => track.order)) + 1;
  if (!Number.isSafeInteger(insertionOrder)) {
    throw new Error("トラック順序を安全な整数で指定してください。");
  }
  for (const track of plan.tracks) {
    if (track.order >= insertionOrder) {
      if (!Number.isSafeInteger(track.order + 1)) {
        throw new Error("トラック順序を変更すると安全な整数の範囲を超えます。");
      }
      track.order += 1;
    }
  }
  const track: Track =
    type === "audio"
      ? { id, type, order: insertionOrder, visible: true, locked: false, gain: 1, muted: false }
      : { id, type, order: insertionOrder, visible: true, locked: false };
  plan.tracks.push(track);
  return id;
}

function intervalsOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

function validateTimelineEdit(next: EditPlanV2, previous: EditPlanV2): EditPlanV2 {
  const endOf = (items: Item[]) =>
    items.reduce((end, item) => Math.max(end, item.startFrame + item.durationFrames), 0);
  const previousEnd = endOf(previous.items);
  const nextEnd = endOf(next.items);
  for (const item of next.items) {
    const previousItem = previous.items.find((candidate) => candidate.id === item.id);
    const nextOwner = next.legacyV1?.sceneWrappers.find((wrapper) =>
      wrapper.captionItemIds.includes(item.id),
    );
    const nextBase = next.items.find((candidate) => candidate.id === nextOwner?.baseItemId);
    // Restore the animation tail that was hidden only by the old work boundary.
    if (
      item.type === "caption" &&
      previousItem?.type === "caption" &&
      item.durationFrames === previousItem.durationFrames &&
      previousItem.startFrame + previousItem.durationFrames === previousEnd &&
      item.settings.animationDurationFrames !== undefined &&
      item.settings.animationDurationFrames > item.durationFrames &&
      (nextEnd > previousEnd || item.startFrame + item.durationFrames < previousEnd)
    ) {
      const ownerEnd = nextBase
        ? nextBase.startFrame + nextBase.durationFrames
        : Number.POSITIVE_INFINITY;
      const restoredDuration = Math.min(
        item.settings.animationDurationFrames,
        Math.max(0, ownerEnd - item.startFrame),
      );
      if (restoredDuration !== item.durationFrames) {
        assertItemsUnlocked(next, [item]);
        item.durationFrames = restoredDuration;
      }
    }
  }
  return parseV2(next);
}

function defaultVisualSettings(type: "video" | "image"): VisualItemV2["settings"] {
  return {
    framing: {
      landscape: { x: 0.5, y: 0.5 },
      portrait: { x: 0.5, y: 0.5 },
    },
    ...(type === "video" ? { sourceAudio: { hasAudio: false, gain: 1 } } : {}),
  };
}

function assertNewItemIds(plan: EditPlanV2, ids: string[]): void {
  const set = new Set<string>();
  for (const id of ids) {
    if (
      !/^[a-z0-9][a-z0-9_-]*$/.test(id) ||
      set.has(id) ||
      plan.items.some((item) => item.id === id)
    ) {
      throw new Error(`item IDが不正または重複しています: ${id}`);
    }
    set.add(id);
  }
}

/** Add a new use of a media file. The asset path is reused; no file operation occurs here. */
export function addTimelineItem(plan: EditPlanV2, options: AddTimelineItemOptions): EditPlanV2 {
  assertFrame(options.startFrame, "配置位置");
  const sourceStartFrame = options.sourceStartFrame ?? 0;
  assertFrame(sourceStartFrame, "素材開始");
  if (
    options.sourceDurationFrames !== undefined &&
    (!Number.isSafeInteger(options.sourceDurationFrames) || options.sourceDurationFrames < 1)
  ) {
    throw new Error("素材尺は1以上の安全な整数フレームで指定してください。");
  }
  const durationFrames =
    options.durationFrames ??
    (options.type === "image"
      ? plan.fps * 5
      : options.sourceDurationFrames === undefined
        ? undefined
        : options.sourceDurationFrames - sourceStartFrame);
  if (durationFrames === undefined) throw new Error("動画・音声の追加には素材尺が必要です。");
  frameEnd(options.startFrame, durationFrames, "アイテム");
  frameEnd(sourceStartFrame, durationFrames, "素材範囲");
  if (
    options.sourceDurationFrames !== undefined &&
    sourceStartFrame + durationFrames > options.sourceDurationFrames
  ) {
    throw new Error("素材範囲が素材尺を超えています。");
  }
  if (options.type === "image" && sourceStartFrame !== 0) {
    throw new Error("静止画の素材開始位置は0で指定してください。");
  }

  const next = structuredClone(plan);
  let videoTrackId: string | undefined;
  let audioTrackId: string | undefined;
  if (options.type === "video" || options.type === "image") {
    const legacyStackRange = legacyStackTrackOrderRange(next);
    if (options.trackId !== undefined) {
      videoTrackId = trackIdFor(next, "video", options.trackId);
      if (isInsideTrackOrderRange(trackAt(next, options.trackId).order, legacyStackRange)) {
        throw new Error("独立映像アイテムはlegacy scene合成トラック範囲の外側へ配置してください。");
      }
    } else {
      videoTrackId = next.tracks
        .filter(
          (track) =>
            track.type === "video" &&
            !track.locked &&
            !isInsideTrackOrderRange(track.order, legacyStackRange),
        )
        .sort((left, right) => left.order - right.order)[0]?.id;
    }
    if (!videoTrackId) {
      const insertionOrder = legacyStackRange ? legacyStackRange.maxOrder + 1 : undefined;
      videoTrackId = addTrack(next, "video", options.idFactory, insertionOrder);
    }
  } else {
    audioTrackId = trackIdFor(next, "audio", options.trackId);
    if (!audioTrackId) audioTrackId = addTrack(next, "audio", options.idFactory);
  }

  const hasAudio = options.type === "video" && options.hasAudio === true;
  if (hasAudio) {
    audioTrackId = trackIdFor(next, "audio", options.audioTrackId);
    if (!audioTrackId) audioTrackId = addTrack(next, "audio", options.idFactory);
  }

  const itemId = uniqueId(next, "item", options.idFactory);
  const itemIds = [itemId];
  let audioItemId: string | undefined;
  let groupId: string | undefined;
  if (hasAudio) {
    audioItemId = uniqueId(next, "item", options.idFactory);
    groupId = options.idFactory("group");
    if (
      !/^[a-z0-9][a-z0-9_-]*$/.test(groupId) ||
      next.items.some((item) => item.groupId === groupId)
    ) {
      throw new Error(`group IDが不正または重複しています: ${groupId}`);
    }
    itemIds.push(audioItemId);
  }
  assertNewItemIds(next, itemIds);

  if (videoTrackId) {
    const end = options.startFrame + durationFrames;
    const overlaps = next.items.some(
      (item) =>
        item.trackId === videoTrackId &&
        (item.type === "video" || item.type === "image") &&
        intervalsOverlap(
          options.startFrame,
          end,
          item.startFrame,
          item.startFrame + item.durationFrames,
        ),
    );
    if (overlaps) {
      const oldOrder = trackAt(next, videoTrackId).order;
      videoTrackId = addTrack(next, "video", options.idFactory, oldOrder);
    }
  }

  if (videoTrackId) {
    const visualSettings = {
      ...defaultVisualSettings(options.type as "video" | "image"),
      ...options.visualSettings,
      ...(options.type === "video"
        ? { sourceAudio: { hasAudio, gain: options.visualSettings?.sourceAudio?.gain ?? 1 } }
        : {}),
    };
    const visual: VisualItemV2 = {
      id: itemId,
      trackId: videoTrackId,
      type: options.type as "video" | "image",
      asset: options.asset,
      sourceStartFrame,
      startFrame: options.startFrame,
      durationFrames,
      ...(groupId === undefined ? {} : { groupId }),
      settings: visualSettings,
    };
    next.items.push(visual);
  }
  if (audioTrackId && (options.type === "audio" || hasAudio)) {
    const audio: AudioItemV2 = {
      id: options.type === "audio" ? itemId : audioItemId!,
      trackId: audioTrackId,
      type: "audio",
      asset: options.asset,
      sourceStartFrame,
      startFrame: options.startFrame,
      durationFrames,
      ...(groupId === undefined ? {} : { groupId }),
      ...(hasAudio ? { sourceVideoItemId: itemId } : {}),
      settings: structuredClone(options.audioSettings ?? { gain: 1 }),
    };
    next.items.push(audio);
  }
  return validateTimelineEdit(next, plan);
}

function linkedPair(
  plan: EditPlanV2,
  item: Item,
): [VisualItemV2 & { type: "video" }, AudioItemV2] | undefined {
  return getLinkedSourceAudioPair(plan, item.id);
}

/** Duplicate a timeline use at a new position, retaining the shared asset path only. */
export function duplicateTimelineItem(
  plan: EditPlanV2,
  itemId: string,
  options: DuplicateTimelineItemOptions,
): EditPlanV2 {
  const source = itemAt(plan, itemId);
  assertFrame(options.startFrame, "複製位置");
  const wrapper = legacyWrapperFor(plan, source.id);
  const previousEnd = plan.items.reduce(
    (end, item) => Math.max(end, item.startFrame + item.durationFrames),
    0,
  );
  let duplicateDurationFrames =
    source.type === "caption" &&
    source.settings.animationDurationFrames !== undefined &&
    source.settings.animationDurationFrames > source.durationFrames &&
    source.startFrame + source.durationFrames === previousEnd
      ? source.settings.animationDurationFrames
      : source.durationFrames;
  if (source.type === "transition" && wrapper?.transitionOutItemId === source.id) {
    throw new Error("legacy sceneのトランジションは独立して複製できません。");
  }
  const legacyCaptionWrapper =
    source.type === "caption" && wrapper?.captionItemIds.includes(source.id) ? wrapper : undefined;
  assertCaptionTrackOrderSupported(plan, source, source.trackId);
  const pair = linkedPair(plan, source);
  const sources = pair ?? [source];
  const next = structuredClone(plan);
  const newIds = sources.map(() => uniqueId(next, "item", options.idFactory));
  assertNewItemIds(next, newIds);
  let startFrame = options.startFrame;
  if (options.snapToleranceFrames !== undefined) {
    const sourceIds = new Set(sources.map((item) => item.id));
    const startSnap = snapTimelineFrame(plan, startFrame, {
      playheadFrame: options.playheadFrame,
      toleranceFrames: options.snapToleranceFrames,
      excludeItemIds: sourceIds,
    });
    const duration = sources[0]!.durationFrames;
    const endSnap = snapTimelineFrame(plan, startFrame + duration, {
      playheadFrame: options.playheadFrame,
      toleranceFrames: options.snapToleranceFrames,
      excludeItemIds: sourceIds,
    });
    const startDistance = Math.abs(startSnap.frame - startFrame);
    const endDistance = Math.abs(endSnap.frame - (startFrame + duration));
    if (startSnap.snapped && (!endSnap.snapped || startDistance <= endDistance))
      startFrame = startSnap.frame;
    else if (endSnap.snapped) startFrame += endSnap.frame - (startFrame + duration);
  }
  if (legacyCaptionWrapper) {
    const base = itemAt(plan, legacyCaptionWrapper.baseItemId);
    const sceneEnd = frameEnd(base.startFrame, base.durationFrames, "legacy scene");
    if (
      startFrame < base.startFrame ||
      frameEnd(startFrame, source.durationFrames, "複製字幕") > sceneEnd
    ) {
      throw new Error("複製字幕は所有するlegacy sceneの範囲内に配置してください。");
    }
    duplicateDurationFrames = Math.min(duplicateDurationFrames, sceneEnd - startFrame);
  }
  frameEnd(startFrame, duplicateDurationFrames, "複製アイテム");
  const cloned = sources.map((item, index) => {
    const copy = structuredClone(item);
    copy.id = newIds[index]!;
    copy.startFrame = startFrame;
    if (copy.type === "caption") copy.durationFrames = duplicateDurationFrames;
    delete copy.groupId;
    return copy;
  });
  const clonedVideo = cloned.find((item) => item.type === "video");
  const clonedAudio = cloned.find((item) => item.type === "audio");
  if (pair && clonedVideo?.type === "video" && clonedAudio?.type === "audio")
    clonedAudio.sourceVideoItemId = clonedVideo.id;
  if (legacyCaptionWrapper) {
    const nextWrapper = next.legacyV1?.sceneWrappers.find(
      (candidate) => candidate.baseItemId === legacyCaptionWrapper.baseItemId,
    );
    const clonedCaption = cloned.find((item) => item.type === "caption");
    if (!nextWrapper || !clonedCaption) {
      throw new Error("複製したlegacy captionをwrapperへ登録できません。");
    }
    nextWrapper.captionItemIds.push(clonedCaption.id);
  }
  if (pair) {
    const groupId = options.idFactory("group");
    if (
      !/^[a-z0-9][a-z0-9_-]*$/.test(groupId) ||
      plan.items.some((item) => item.groupId === groupId)
    ) {
      throw new Error(`group IDが不正または重複しています: ${groupId}`);
    }
    for (const item of cloned) item.groupId = groupId;
  }
  assertItemsUnlocked(plan, sources);
  const visual = cloned.find((item) => item.type === "video" || item.type === "image");
  if (visual) {
    const sourceTrack = trackAt(next, visual.trackId);
    const legacyStackRange = legacyStackTrackOrderRange(next);
    if (isInsideTrackOrderRange(sourceTrack.order, legacyStackRange)) {
      const nativeTrack = next.tracks
        .filter(
          (track) =>
            track.type === "video" &&
            !track.locked &&
            !isInsideTrackOrderRange(track.order, legacyStackRange),
        )
        .sort((left, right) => left.order - right.order)[0];
      visual.trackId =
        nativeTrack?.id ??
        addTrack(
          next,
          "video",
          options.idFactory,
          legacyStackRange ? legacyStackRange.maxOrder + 1 : undefined,
        );
    }
    const targetTrack = trackAt(next, visual.trackId);
    const visualEnd = visual.startFrame + visual.durationFrames;
    const clonedIds = new Set(cloned.map((item) => item.id));
    const overlaps = next.items.some(
      (candidate) =>
        !clonedIds.has(candidate.id) &&
        candidate.trackId === targetTrack.id &&
        (candidate.type === "video" || candidate.type === "image") &&
        intervalsOverlap(
          visual.startFrame,
          visualEnd,
          candidate.startFrame,
          candidate.startFrame + candidate.durationFrames,
        ),
    );
    if (overlaps) visual.trackId = addTrack(next, "video", options.idFactory, targetTrack.order);
  }
  next.items.push(...cloned);
  return validateTimelineEdit(next, plan);
}

function snapCandidates(
  plan: EditPlanV2,
  options: SnapOptions,
): Array<{
  frame: number;
  kind: NonNullable<SnapResult["target"]>["kind"];
  itemId?: string;
}> {
  const candidates: Array<{
    frame: number;
    kind: NonNullable<SnapResult["target"]>["kind"];
    itemId?: string;
  }> = [];
  if (options.playheadFrame !== undefined) {
    assertFrame(options.playheadFrame, "再生ヘッド");
    candidates.push({ frame: options.playheadFrame, kind: "playhead" });
  }
  for (const item of plan.items) {
    if (options.excludeItemIds?.has(item.id)) continue;
    const kind = item.type === "caption" ? "caption-edge" : "clip-edge";
    candidates.push(
      { frame: item.startFrame, kind, itemId: item.id },
      { frame: item.startFrame + item.durationFrames, kind, itemId: item.id },
    );
  }
  return candidates;
}

/** Snap a requested frame to the nearest playhead, clip edge, or caption edge. */
export function snapTimelineFrame(
  plan: EditPlanV2,
  frame: number,
  options: SnapOptions,
): SnapResult {
  assertFrame(frame, "スナップ対象");
  if (!Number.isSafeInteger(options.toleranceFrames) || options.toleranceFrames < 0) {
    throw new Error("スナップ許容幅は0以上の安全な整数フレームで指定してください。");
  }
  const priority = { playhead: 0, "caption-edge": 1, "clip-edge": 2 } as const;
  const candidate = snapCandidates(plan, options)
    .map((target) => ({ ...target, distance: Math.abs(target.frame - frame) }))
    .filter((target) => target.distance <= options.toleranceFrames)
    .sort((left, right) => {
      const leftItemId = left.itemId ?? "";
      const rightItemId = right.itemId ?? "";
      return (
        left.distance - right.distance ||
        priority[left.kind] - priority[right.kind] ||
        left.frame - right.frame ||
        (leftItemId < rightItemId ? -1 : leftItemId > rightItemId ? 1 : 0)
      );
    })[0];
  if (!candidate) return { frame, snapped: false };
  return {
    frame: candidate.frame,
    snapped: true,
    target: {
      kind: candidate.kind,
      ...(candidate.itemId === undefined ? {} : { itemId: candidate.itemId }),
    },
  };
}

function legacyWrapperFor(plan: EditPlanV2, itemId: string) {
  return plan.legacyV1?.sceneWrappers.find(
    (wrapper) =>
      wrapper.baseItemId === itemId ||
      wrapper.layerItemIds.includes(itemId) ||
      wrapper.captionItemIds.includes(itemId) ||
      wrapper.sourceAudioItemId === itemId ||
      wrapper.transitionOutItemId === itemId,
  );
}

function assertCaptionTrackOrderSupported(
  plan: EditPlanV2,
  item: Item,
  targetTrackId: string,
): void {
  if (item.type !== "caption" || legacyWrapperFor(plan, item.id)?.captionItemIds.includes(item.id))
    return;
  const track = trackAt(plan, targetTrackId);
  const range = legacyStackTrackOrderRange(plan);
  if (track.visible && range && track.order >= range.minOrder && track.order <= range.maxOrder) {
    throw new Error(
      "独立字幕トラックはlegacy scene合成の途中へ配置できません。合成範囲の外側へ配置してください",
    );
  }
}

function groupMembers(plan: EditPlanV2, item: Item): Item[] {
  const members = item.groupId
    ? plan.items.filter((candidate) => candidate.groupId === item.groupId)
    : [item];
  return members.some((candidate) => candidate.id === item.id) ? members : [item];
}

/** Resolve every item that moves together with the selected timeline item. */
export function resolveTimelineMoveItems(plan: EditPlanV2, itemId: string): Item[] {
  const selected = itemAt(plan, itemId);
  const members = groupMembers(plan, selected);
  const linkedGroup = selected.groupId !== undefined && members.length > 1;
  const wrapper = legacyWrapperFor(plan, selected.id);
  const wrappersToMove =
    plan.legacyV1?.sceneWrappers.filter((candidate) =>
      members.some((member) => member.id === candidate.baseItemId),
    ) ?? [];
  if (linkedGroup && wrappersToMove.length > 0) {
    const ids = new Set(members.map((member) => member.id));
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const candidate of plan.legacyV1?.sceneWrappers ?? []) {
        if (!ids.has(candidate.baseItemId)) continue;
        for (const id of legacyWrapperItemIds(candidate)) {
          if (ids.has(id)) continue;
          ids.add(id);
          expanded = true;
        }
      }
      const groupIds = new Set(
        plan.items
          .filter((candidate) => ids.has(candidate.id) && candidate.groupId)
          .map((candidate) => candidate.groupId),
      );
      for (const candidate of plan.items) {
        if (!candidate.groupId || !groupIds.has(candidate.groupId) || ids.has(candidate.id))
          continue;
        ids.add(candidate.id);
        expanded = true;
      }
    }
    return plan.items.filter((candidate) => ids.has(candidate.id));
  }
  if (wrapper?.baseItemId === selected.id) {
    const ids = new Set(legacyWrapperItemIds(wrapper));
    return plan.items.filter(
      (candidate) => ids.has(candidate.id) || members.some((member) => member.id === candidate.id),
    );
  }
  return members;
}

/** Move an item or group by a shared timeline offset. */
export function moveTimelineItem(
  plan: EditPlanV2,
  itemId: string,
  options: MoveTimelineItemOptions,
): EditPlanV2 {
  assertFrame(options.startFrame, "移動先");
  const selected = itemAt(plan, itemId);
  const members = groupMembers(plan, selected);
  const linkedGroup = selected.groupId !== undefined && members.length > 1;
  const wrapper = legacyWrapperFor(plan, selected.id);
  const moving = resolveTimelineMoveItems(plan, itemId);
  const movingLegacyBaseWrapper = plan.legacyV1?.sceneWrappers.find((candidate) =>
    moving.some((member) => member.id === candidate.baseItemId),
  );
  assertItemsUnlocked(plan, moving);
  let targetStart = options.startFrame;
  if (options.snapToleranceFrames !== undefined) {
    if (!Number.isSafeInteger(options.snapToleranceFrames) || options.snapToleranceFrames < 0) {
      throw new Error("スナップ許容幅は0以上の安全な整数フレームで指定してください。");
    }
    const movingIds = new Set(moving.map((item) => item.id));
    const shift = options.startFrame - selected.startFrame;
    const boundsStart = Math.min(...moving.map((item) => item.startFrame));
    const boundsEnd = Math.max(...moving.map((item) => item.startFrame + item.durationFrames));
    const snapStart = snapTimelineFrame(plan, boundsStart + shift, {
      playheadFrame: options.playheadFrame,
      toleranceFrames: options.snapToleranceFrames,
      excludeItemIds: movingIds,
    });
    const snapEnd = snapTimelineFrame(plan, boundsEnd + shift, {
      playheadFrame: options.playheadFrame,
      toleranceFrames: options.snapToleranceFrames,
      excludeItemIds: movingIds,
    });
    const startDistance = Math.abs(snapStart.frame - (boundsStart + shift));
    const endDistance = Math.abs(snapEnd.frame - (boundsEnd + shift));
    if (snapStart.snapped && (!snapEnd.snapped || startDistance <= endDistance))
      targetStart += snapStart.frame - (boundsStart + shift);
    else if (snapEnd.snapped) targetStart += snapEnd.frame - (boundsEnd + shift);
  }
  const delta = targetStart - selected.startFrame;
  if (!Number.isSafeInteger(delta))
    throw new Error("移動距離が安全な整数フレームの範囲を超えています。");
  const targetTrackId = linkedGroup ? selected.trackId : (options.trackId ?? selected.trackId);
  const targetTrack = trackAt(plan, targetTrackId);
  assertTrackAccepts(targetTrack, selected);
  assertCaptionTrackOrderSupported(plan, selected, targetTrackId);
  if (
    wrapper?.transitionOutItemId === selected.id &&
    selected.type === "transition" &&
    targetTrackId !== "transitions"
  ) {
    throw new Error("legacy scene transitionはtransitionsトラックに配置してください。");
  }
  const legacyLayerIndex = wrapper?.layerItemIds.indexOf(selected.id) ?? -1;
  if (legacyLayerIndex >= 0 && targetTrackId !== `video-overlay-${legacyLayerIndex + 1}`) {
    throw new Error("legacy sceneレイヤーは対応するvideo-overlayトラックから移動できません。");
  }
  if (wrapper?.captionItemIds.includes(selected.id)) {
    if (targetTrackId !== "captions") {
      throw new Error("legacy scene字幕はcaptionsトラックに配置してください。");
    }
    const resultingCaptionTracks = wrapper.captionItemIds.map((captionId) =>
      captionId === selected.id ? targetTrackId : itemAt(plan, captionId).trackId,
    );
    if (new Set(resultingCaptionTracks).size > 1) {
      throw new Error("同じlegacy sceneの字幕は単一トラックに配置してください。");
    }
  }
  if (movingLegacyBaseWrapper && !linkedGroup) {
    if (
      selected.id === movingLegacyBaseWrapper.baseItemId &&
      (selected.trackId !== "video-main" || targetTrackId !== "video-main")
    ) {
      throw new Error("legacy sceneの主映像はvideo-mainトラックから移動できません。");
    }
    if (delta === 0 && targetTrackId === selected.trackId) return plan;
    throw new Error("legacy sceneの主映像は独立して移動できません。");
  }
  if (
    !wrapper &&
    (selected.type === "video" || selected.type === "image") &&
    isInsideTrackOrderRange(trackAt(plan, targetTrackId).order, legacyStackTrackOrderRange(plan))
  ) {
    throw new Error("独立映像アイテムはlegacy scene合成トラック範囲の外側へ配置してください。");
  }
  const next = structuredClone(plan);
  for (const current of moving) {
    const moved = itemAt(next, current.id);
    moved.startFrame += delta;
    frameEnd(moved.startFrame, moved.durationFrames, "アイテム");
  }
  let resultingTrackId = targetTrackId;
  const movingIds = new Set(moving.map((item) => item.id));
  const movingVisuals = moving.filter(
    (item): item is VisualItemV2 => item.type === "video" || item.type === "image",
  );
  for (const movingVisual of movingVisuals) {
    const visualWrapper = legacyWrapperFor(plan, movingVisual.id);
    const visualLayerIndex = visualWrapper?.layerItemIds.indexOf(movingVisual.id) ?? -1;
    if (visualLayerIndex >= 0) continue;

    const visualTrackId = linkedGroup
      ? movingVisual.trackId
      : movingVisual.id === selected.id
        ? targetTrackId
        : movingVisual.trackId;
    const visualTrack = trackAt(next, visualTrackId);
    const movedVisual = itemAt(next, movingVisual.id);
    movedVisual.trackId = visualTrackId;
    const movedStart = movedVisual.startFrame;
    const movedEnd = movedStart + movedVisual.durationFrames;
    const overlaps = next.items.some(
      (candidate) =>
        !movingIds.has(candidate.id) &&
        candidate.trackId === visualTrackId &&
        (candidate.type === "video" || candidate.type === "image") &&
        intervalsOverlap(
          movedStart,
          movedEnd,
          candidate.startFrame,
          candidate.startFrame + candidate.durationFrames,
        ),
    );
    if (overlaps && linkedGroup) {
      throw new Error("リンクグループは同じ映像トラック上の他の映像と重なる位置へ移動できません。");
    }
    if (overlaps) {
      if (!options.idFactory)
        throw new Error("重なる映像レーンを作成するためidFactoryが必要です。");
      const newTrackId = addTrack(next, "video", options.idFactory, visualTrack.order);
      movedVisual.trackId = newTrackId;
      if (movingVisual.id === selected.id) resultingTrackId = newTrackId;
    }
  }
  if (resultingTrackId !== selected.trackId) itemAt(next, selected.id).trackId = resultingTrackId;
  if (next.legacyV1) {
    const referencedTrackIds = new Set<string>();
    const referencedItemIds = new Set(
      next.legacyV1.sceneWrappers.flatMap((entry) => [
        entry.baseItemId,
        ...entry.layerItemIds,
        ...entry.captionItemIds,
        ...(entry.sourceAudioItemId ? [entry.sourceAudioItemId] : []),
        ...(entry.transitionOutItemId ? [entry.transitionOutItemId] : []),
      ]),
    );
    for (const id of [
      next.legacyV1.audioItems.musicItemId,
      next.legacyV1.audioItems.voiceItemId,
      ...next.legacyV1.audioItems.sfxItemIds,
    ])
      if (id) referencedItemIds.add(id);
    for (const item of next.items)
      if (referencedItemIds.has(item.id)) referencedTrackIds.add(item.trackId);
    next.legacyV1.trackOrderIds = next.tracks
      .filter((track) => referencedTrackIds.has(track.id))
      .sort((left, right) => left.order - right.order)
      .map((track) => track.id);
  }
  if (wrapper?.baseItemId === selected.id && wrapper.transitionOutItemId) {
    const base = itemAt(next, wrapper.baseItemId);
    const transition = itemAt(next, wrapper.transitionOutItemId);
    if (transition.type === "transition") {
      const edgeFrames =
        transition.settings.type === "dip"
          ? transition.settings.edgeDurationFrames!
          : transition.durationFrames;
      transition.startFrame = base.startFrame + base.durationFrames - edgeFrames;
    }
  }
  if (next.legacyV1) {
    const movedIds = new Set(moving.map((item) => item.id));
    for (const owner of next.legacyV1.sceneWrappers) {
      const base = itemAt(next, owner.baseItemId);
      const sceneEnd = frameEnd(base.startFrame, base.durationFrames, "legacy scene");
      for (const childId of [...owner.layerItemIds, ...owner.captionItemIds]) {
        if (!movedIds.has(childId)) continue;
        const child = itemAt(next, childId);
        const childEnd = frameEnd(child.startFrame, child.durationFrames, "legacy child");
        if (child.startFrame < base.startFrame || childEnd > sceneEnd) {
          throw new Error("字幕またはレイヤーを所有するlegacy sceneの範囲外へ移動できません。");
        }
      }
    }
  }
  return validateTimelineEdit(next, plan);
}

/** Link selected items without changing their tracks or timeline positions. */
export function linkTimelineItems(
  plan: EditPlanV2,
  itemIds: readonly string[],
  idFactory: EditIdFactory,
): EditPlanV2 {
  const selectedIds = new Set(itemIds);
  if (selectedIds.size < 2 || selectedIds.size !== itemIds.length)
    throw new Error("リンクするアイテムを2つ以上選択してください。");
  const selected = plan.items.filter((item) => selectedIds.has(item.id));
  if (selected.length !== selectedIds.size) throw new Error("選択したアイテムが見つかりません。");
  const groupIds = new Set(selected.map((item) => item.groupId).filter((id): id is string => !!id));
  const members = plan.items.filter(
    (item) => selectedIds.has(item.id) || (!!item.groupId && groupIds.has(item.groupId)),
  );
  assertItemsUnlocked(plan, members);
  const next = structuredClone(plan);
  next.sourceAudioLinksVersion = 1;
  const groupId = idFactory("group");
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(groupId) || plan.items.some((item) => item.groupId === groupId))
    throw new Error(`group IDが不正または重複しています: ${groupId}`);
  for (const item of next.items)
    if (members.some((member) => member.id === item.id)) item.groupId = groupId;
  return validateTimelineEdit(next, plan);
}

/** Unlink one item, leaving any other group members linked together. */
export function unlinkTimelineItem(plan: EditPlanV2, itemId: string): EditPlanV2 {
  const item = itemAt(plan, itemId);
  if (!item.groupId) return plan;
  const members = plan.items.filter((candidate) => candidate.groupId === item.groupId);
  assertItemsUnlocked(plan, members);
  const next = structuredClone(plan);
  next.sourceAudioLinksVersion = 1;
  const pair = getLinkedSourceAudioPair(plan, itemId);
  if (pair) {
    const audio = itemAt(next, pair[1].id);
    if (audio.type === "audio") delete audio.sourceVideoItemId;
  }
  delete itemAt(next, itemId).groupId;
  detachGroupIfSingleton(next, item.groupId, itemId);
  return validateTimelineEdit(next, plan);
}

function detachGroupIfSingleton(
  plan: EditPlanV2,
  groupId: string | undefined,
  removedId: string,
): void {
  if (!groupId) return;
  const remaining = plan.items.filter((item) => item.id !== removedId && item.groupId === groupId);
  if (remaining.length === 1) {
    const item = remaining[0]!;
    if (trackAt(plan, item.trackId).locked)
      throw new Error(`トラック「${item.trackId}」はロック中のためグループを解除できません。`);
    delete item.groupId;
  }
}

function cleanLegacyReferences(plan: EditPlanV2, item: Item): void {
  const legacy = plan.legacyV1;
  if (!legacy) return;
  const wrapper = legacy.sceneWrappers.find(
    (candidate) =>
      candidate.baseItemId === item.id ||
      candidate.layerItemIds.includes(item.id) ||
      candidate.captionItemIds.includes(item.id) ||
      candidate.sourceAudioItemId === item.id ||
      candidate.transitionOutItemId === item.id,
  );
  if (wrapper?.baseItemId === item.id) {
    throw new Error("legacyV1の主映像は単独削除できません。シーン全体を削除する操作が必要です。");
  }
  if (wrapper) {
    const layerIndex = wrapper.layerItemIds.indexOf(item.id);
    if (layerIndex >= 0) {
      const affectedLayerTrackIds = new Set([item.trackId]);
      const layerMoves = wrapper.layerItemIds.slice(layerIndex + 1).map((layerId, offset) => {
        const layer = itemAt(plan, layerId);
        if (layer.type !== "video" && layer.type !== "image") {
          throw new Error(`legacy layer itemが映像ではありません: ${layerId}`);
        }
        const destinationTrackId = `video-overlay-${layerIndex + offset + 1}`;
        const sourceTrack = trackAt(plan, layer.trackId);
        const destinationTrack = trackAt(plan, destinationTrackId);
        if (destinationTrack.type !== "video") {
          throw new Error(`legacy layerの移動先は映像トラックが必要です: ${destinationTrackId}`);
        }
        if (sourceTrack.locked || destinationTrack.locked) {
          throw new Error(
            `トラック「${sourceTrack.locked ? sourceTrack.id : destinationTrack.id}」はロック中のためlayerの並べ替えを拒否しました。`,
          );
        }
        affectedLayerTrackIds.add(sourceTrack.id);
        affectedLayerTrackIds.add(destinationTrack.id);
        return { layerId, destinationTrackId };
      });
      for (const move of layerMoves) {
        itemAt(plan, move.layerId).trackId = move.destinationTrackId;
      }
      wrapper.layerItemIds.splice(layerIndex, 1);
      wrapper.sourceLayerIds.splice(layerIndex, 1);
      const usedTrackIds = new Set(
        plan.items
          .filter((candidate) => candidate.id !== item.id)
          .map((candidate) => candidate.trackId),
      );
      plan.tracks = plan.tracks.filter(
        (track) => !affectedLayerTrackIds.has(track.id) || usedTrackIds.has(track.id),
      );
    }
    wrapper.captionItemIds = wrapper.captionItemIds.filter((id) => id !== item.id);
    if (wrapper.transitionOutItemId === item.id) delete wrapper.transitionOutItemId;
    if (wrapper.sourceAudioItemId === item.id) {
      delete wrapper.sourceAudioItemId;
      const base = plan.items.find((candidate) => candidate.id === wrapper.baseItemId);
      if (base && trackAt(plan, base.trackId).locked) {
        throw new Error(
          `トラック「${base.trackId}」はロック中のため動画音声リンクを解除できません。`,
        );
      }
      if (base?.type === "video" && base.settings.sourceAudio)
        base.settings.sourceAudio.hasAudio = false;
    }
  }
  const audio = legacy.audioItems;
  if (audio.musicItemId === item.id) delete audio.musicItemId;
  if (audio.voiceItemId === item.id) delete audio.voiceItemId;
  audio.sfxItemIds = audio.sfxItemIds.filter((id) => id !== item.id);
  updateLegacyTrackOrder(plan);
}

function legacyTransitionDeleteRipple(
  plan: EditPlanV2,
  wrapper: NonNullable<EditPlanV2["legacyV1"]>["sceneWrappers"][number],
  transition: Item,
): { itemIds: string[]; delta: number } | undefined {
  if (
    transition.type !== "transition" ||
    transitionOverlapFrames(transition.settings.type, transition.durationFrames) === 0
  ) {
    return undefined;
  }
  const delta = transitionOverlapFrames(transition.settings.type, transition.durationFrames);
  return legacyTransitionRipple(plan, wrapper, transition, delta, "transition cut後", false);
}

function legacyTransitionRipple(
  plan: EditPlanV2,
  wrapper: NonNullable<EditPlanV2["legacyV1"]>["sceneWrappers"][number],
  transition: Item,
  delta: number,
  context: string,
  includeTransitionInGroupCheck = true,
): { itemIds: string[]; delta: number } | undefined {
  const wrappers = legacyWrappersByTimelinePosition(plan);
  const wrapperIndex = wrappers.findIndex(
    (candidate) => candidate.baseItemId === wrapper.baseItemId,
  );
  if (wrapperIndex < 0) return undefined;

  const rippleSeedIds = new Set(wrappers.slice(wrapperIndex + 1).flatMap(legacyWrapperItemIds));
  const rippleGroupIds = new Set<string>();
  for (const id of rippleSeedIds) {
    const seed = itemAt(plan, id);
    if (seed.groupId) rippleGroupIds.add(seed.groupId);
  }
  const wrapperOwnerByItemId = new Map<string, number>();
  for (const [ownerIndex, owner] of wrappers.entries()) {
    for (const id of legacyWrapperItemIds(owner)) wrapperOwnerByItemId.set(id, ownerIndex);
  }
  for (const groupId of rippleGroupIds) {
    const earlierWrapperMember = plan.items.find(
      (candidate) =>
        (includeTransitionInGroupCheck || candidate.id !== transition.id) &&
        candidate.groupId === groupId &&
        (wrapperOwnerByItemId.get(candidate.id) ?? Number.MAX_SAFE_INTEGER) <= wrapperIndex,
    );
    if (earlierWrapperMember) {
      throw new Error(
        `groupId ${groupId} は移動対象より前のlegacy scene wrapperのアイテムを含むため、${context}できません。`,
      );
    }
  }

  const rippleIds = new Set(rippleSeedIds);
  for (const candidate of plan.items) {
    if (candidate.groupId && rippleGroupIds.has(candidate.groupId)) rippleIds.add(candidate.id);
  }
  rippleIds.delete(transition.id);
  const rippleItems = [...rippleIds].map((id) => itemAt(plan, id));
  assertItemsUnlocked(plan, rippleItems);
  for (const item of rippleItems) {
    frameEnd(item.startFrame + delta, item.durationFrames, `${context}の移動アイテム`);
  }
  return { itemIds: [...rippleIds], delta };
}

function legacyWrapperItemIds(
  wrapper: NonNullable<EditPlanV2["legacyV1"]>["sceneWrappers"][number],
): string[] {
  return [
    wrapper.baseItemId,
    ...wrapper.layerItemIds,
    ...wrapper.captionItemIds,
    ...(wrapper.sourceAudioItemId ? [wrapper.sourceAudioItemId] : []),
    ...(wrapper.transitionOutItemId ? [wrapper.transitionOutItemId] : []),
  ];
}

function updateLegacyTrackOrder(plan: EditPlanV2): void {
  const legacy = plan.legacyV1;
  if (!legacy) return;
  const referencedItems = new Set(legacy.sceneWrappers.flatMap(legacyWrapperItemIds));
  for (const id of [
    legacy.audioItems.musicItemId,
    legacy.audioItems.voiceItemId,
    ...legacy.audioItems.sfxItemIds,
  ]) {
    if (id) referencedItems.add(id);
  }
  const referencedTracks = new Set(
    plan.items.filter((item) => referencedItems.has(item.id)).map((item) => item.trackId),
  );
  legacy.trackOrderIds = plan.tracks
    .filter((track) => referencedTracks.has(track.id))
    .sort((left, right) => left.order - right.order)
    .map((track) => track.id);
}

function legacyWrappersAreContiguous(plan: EditPlanV2): boolean {
  let cursor = 0;
  for (const wrapper of legacyWrappersByTimelinePosition(plan)) {
    const base = itemAt(plan, wrapper.baseItemId);
    if (base.startFrame !== cursor) return false;
    const transition = wrapper.transitionOutItemId
      ? itemAt(plan, wrapper.transitionOutItemId)
      : undefined;
    cursor +=
      base.durationFrames -
      (transition?.type === "transition"
        ? transitionOverlapFrames(transition.settings.type, transition.durationFrames)
        : 0);
  }
  return true;
}

function cascadeDeleteLegacyWrapper(plan: EditPlanV2, wrapperId: string): EditPlanV2 {
  const next = structuredClone(plan);
  const legacy = next.legacyV1;
  if (!legacy) throw new Error("legacyV1 wrapperが見つかりません。");
  const wrappers = legacyWrappersByTimelinePosition(next);
  const wrapperIndex = wrappers.findIndex((candidate) => candidate.baseItemId === wrapperId);
  if (wrapperIndex < 0) throw new Error(`legacyV1 wrapperが見つかりません: ${wrapperId}`);
  const wrapper = wrappers[wrapperIndex]!;
  const reflowSurvivors = legacyWrappersAreContiguous(plan);
  const removedIds = new Set(legacyWrapperItemIds(wrapper));
  const remainingWrappers = wrappers.filter((candidate) => candidate.baseItemId !== wrapperId);
  const remainingStoredWrappers = legacy.sceneWrappers.filter(
    (candidate) => candidate.baseItemId !== wrapperId,
  );

  if (remainingWrappers.length > 0) {
    const lastWrapper = remainingWrappers.at(-1)!;
    if (lastWrapper.transitionOutItemId) {
      const transition = itemAt(next, lastWrapper.transitionOutItemId);
      if (transition.type !== "transition") {
        throw new Error("最後のlegacy scene transition参照が不正です。");
      }
      removedIds.add(transition.id);
      delete lastWrapper.transitionOutItemId;
    }
  }

  const removedItems = plan.items.filter((candidate) => removedIds.has(candidate.id));
  assertItemsUnlocked(plan, removedItems);
  for (const item of next.items) {
    if (item.type === "audio" && item.sourceCaptionId && removedIds.has(item.sourceCaptionId))
      delete item.sourceCaptionId;
  }
  legacy.sceneWrappers = remainingStoredWrappers;
  legacy.audioItems.sfxItemIds = legacy.audioItems.sfxItemIds.filter((id) => !removedIds.has(id));
  if (legacy.audioItems.musicItemId && removedIds.has(legacy.audioItems.musicItemId)) {
    delete legacy.audioItems.musicItemId;
  }
  if (legacy.audioItems.voiceItemId && removedIds.has(legacy.audioItems.voiceItemId)) {
    delete legacy.audioItems.voiceItemId;
  }

  const positionDeltas = new Map<string, number>();
  let cursor = 0;
  let positionedSceneEnd = 0;
  for (const [index, retained] of remainingWrappers.entries()) {
    const base = itemAt(next, retained.baseItemId);
    frameEnd(cursor, base.durationFrames, "legacy scene");
    const delta = cursor - base.startFrame;
    positionedSceneEnd = Math.max(
      positionedSceneEnd,
      frameEnd(base.startFrame, base.durationFrames, "legacy scene"),
    );
    if (reflowSurvivors) {
      for (const id of legacyWrapperItemIds(retained)) positionDeltas.set(id, delta);
    }

    const previousWrapper = remainingWrappers[index - 1];
    if (previousWrapper?.transitionOutItemId) {
      const incoming = itemAt(next, previousWrapper.transitionOutItemId);
      if (
        incoming.type === "transition" &&
        transitionOverlapFrames(incoming.settings.type, incoming.durationFrames) > 0 &&
        base.durationFrames <= incoming.durationFrames
      ) {
        throw new Error("次のシーン尺は前シーンのトランジション尺より長くしてください。");
      }
    }

    if (retained.transitionOutItemId) {
      const transition = itemAt(next, retained.transitionOutItemId);
      if (transition.type !== "transition") {
        throw new Error(`legacy scene transitionが不正です: ${transition.id}`);
      }
      const edgeFrames =
        transition.settings.type === "dip"
          ? transition.settings.edgeDurationFrames!
          : transition.durationFrames;
      if (edgeFrames >= base.durationFrames) {
        throw new Error("切り詰め後のlegacy scene尺は切り替え効果より長くしてください。");
      }
    }

    const outgoing = retained.transitionOutItemId
      ? itemAt(next, retained.transitionOutItemId)
      : undefined;
    const overlapFrames =
      outgoing?.type === "transition"
        ? transitionOverlapFrames(outgoing.settings.type, outgoing.durationFrames)
        : 0;
    cursor += base.durationFrames - overlapFrames;
    if (!Number.isSafeInteger(cursor))
      throw new Error("legacy scene終端が安全な整数の上限を超えています。");
  }
  const deletionEndFrame = reflowSurvivors ? cursor : positionedSceneEnd;

  if (remainingWrappers.length > 0) {
    const categorizedAudioIds = [
      legacy.audioItems.musicItemId,
      legacy.audioItems.voiceItemId,
      ...legacy.audioItems.sfxItemIds,
    ];
    for (const id of categorizedAudioIds) {
      if (!id) continue;
      const audio = itemAt(next, id);
      if (
        audio.type === "audio" &&
        frameEnd(audio.startFrame, audio.durationFrames, "legacy audio") > deletionEndFrame
      ) {
        throw new Error("削除後のlegacy scene尺を音声クリップが超えます。");
      }
    }
  }

  const groupDeltas = new Map<string, number>();
  for (const [id, delta] of positionDeltas) {
    if (removedIds.has(id) || delta === 0) continue;
    const item = itemAt(next, id);
    if (!item.groupId) continue;
    const previousDelta = groupDeltas.get(item.groupId);
    if (previousDelta !== undefined && previousDelta !== delta) {
      throw new Error(
        `groupId ${item.groupId} はlegacy scene境界をまたぐため、この削除では移動できません。`,
      );
    }
    groupDeltas.set(item.groupId, delta);
  }
  for (const [groupId, delta] of groupDeltas) {
    for (const member of next.items) {
      if (removedIds.has(member.id) || member.groupId !== groupId) continue;
      const ownerDelta = positionDeltas.get(member.id);
      if (ownerDelta !== undefined && ownerDelta !== delta) {
        throw new Error(
          `groupId ${groupId} はlegacy scene境界をまたぐため、この削除では移動できません。`,
        );
      }
      positionDeltas.set(member.id, delta);
    }
  }

  const changedIds = new Set<string>();
  for (const [id, delta] of positionDeltas) {
    if (removedIds.has(id) || delta === 0) continue;
    const item = itemAt(next, id);
    item.startFrame += delta;
    frameEnd(item.startFrame, item.durationFrames, "legacy scene移動後のアイテム");
    changedIds.add(id);
  }
  for (const retained of remainingWrappers) {
    const base = itemAt(next, retained.baseItemId);
    if (!retained.transitionOutItemId) continue;
    const transition = itemAt(next, retained.transitionOutItemId);
    if (transition.type !== "transition") throw new Error("legacy scene transitionが不正です。");
    const edgeFrames =
      transition.settings.type === "dip"
        ? transition.settings.edgeDurationFrames!
        : transition.durationFrames;
    const expectedStartFrame = base.startFrame + base.durationFrames - edgeFrames;
    if (transition.startFrame !== expectedStartFrame) {
      transition.startFrame = expectedStartFrame;
      changedIds.add(transition.id);
    }
    if (reflowSurvivors && transition.settings.type === "dip") {
      const clampedDurationFrames = Math.min(
        edgeFrames * 2,
        deletionEndFrame - transition.startFrame,
      );
      if (!Number.isSafeInteger(clampedDurationFrames) || clampedDurationFrames < 1) {
        throw new Error("dip transitionの尺が削除後の作品終端に収まりません。");
      }
      if (transition.durationFrames !== clampedDurationFrames) {
        transition.durationFrames = clampedDurationFrames;
        changedIds.add(transition.id);
      }
    }
    frameEnd(transition.startFrame, transition.durationFrames, "legacy scene transition");
  }

  const removedGroupIds = new Set(
    removedItems.map((target) => target.groupId).filter((id): id is string => id !== undefined),
  );
  for (const groupId of removedGroupIds) {
    const survivors = next.items.filter(
      (candidate) => !removedIds.has(candidate.id) && candidate.groupId === groupId,
    );
    if (survivors.length === 1) {
      const survivor = survivors[0]!;
      if (trackAt(plan, survivor.trackId).locked) {
        throw new Error(
          `トラック「${survivor.trackId}」はロック中のためグループを解除できません。`,
        );
      }
      delete survivor.groupId;
      changedIds.add(survivor.id);
    }
  }
  next.items = next.items.filter((candidate) => !removedIds.has(candidate.id));

  if (remainingWrappers.length === 0) {
    delete next.legacyV1;
  } else {
    updateLegacyTrackOrder(next);
  }

  const lockedChanged = [...changedIds]
    .map((id) => itemAt(plan, id))
    .find((candidate) => trackAt(plan, candidate.trackId).locked);
  if (lockedChanged) {
    throw new Error(
      `トラック「${lockedChanged.trackId}」はロック中のためシーン削除に伴う調整を拒否しました。`,
    );
  }
  return validateTimelineEdit(next, plan);
}

/** Delete an item and keep groups and v1 compatibility references valid. */
export interface DeleteTimelineItemOptions {
  /** Delete an entire legacy v1 scene wrapper and all items it explicitly owns. */
  cascadeLegacyWrapper?: boolean;
}

export function deleteTimelineItem(
  plan: EditPlanV2,
  itemId: string,
  options: DeleteTimelineItemOptions = {},
): EditPlanV2 {
  const item = itemAt(plan, itemId);
  const linkedSourceAudioPair = getLinkedSourceAudioPair(plan, itemId);
  const wrapper = legacyWrapperFor(plan, itemId);
  if (wrapper?.baseItemId === itemId) {
    if (!options.cascadeLegacyWrapper) {
      throw new Error("legacyV1の主映像を削除するにはcascadeLegacyWrapperを明示してください。");
    }
    return cascadeDeleteLegacyWrapper(plan, itemId);
  }
  if (item.type === "transition" && !wrapper) return deleteNativeTransition(plan, item);

  const next = structuredClone(plan);
  next.sourceAudioLinksVersion = 1;
  const removed = itemAt(next, itemId);
  assertItemsUnlocked(
    plan,
    item.type === "video" && linkedSourceAudioPair ? [item, linkedSourceAudioPair[1]] : [item],
  );
  if (wrapper?.transitionOutItemId === itemId) {
    const base = itemAt(plan, wrapper.baseItemId);
    assertItemsUnlocked(plan, [base]);
  }
  const ripple =
    wrapper && wrapper.transitionOutItemId === itemId
      ? legacyTransitionDeleteRipple(plan, wrapper, item)
      : undefined;
  if (ripple) {
    for (const rippleId of ripple.itemIds) {
      const moved = itemAt(next, rippleId);
      moved.startFrame += ripple.delta;
      frameEnd(moved.startFrame, moved.durationFrames, "crossfade削除後の移動アイテム");
    }
  }
  cleanLegacyReferences(next, removed);
  if (removed.type === "video" && linkedSourceAudioPair) {
    const audio = itemAt(next, linkedSourceAudioPair[1].id);
    if (audio.type === "audio") delete audio.sourceVideoItemId;
  }
  detachGroupIfSingleton(next, removed.groupId, itemId);
  if (removed.type === "caption") {
    for (const candidate of next.items) {
      if (candidate.type === "audio" && candidate.sourceCaptionId === removed.id)
        delete candidate.sourceCaptionId;
    }
  }
  next.items = next.items.filter((candidate) => candidate.id !== itemId);
  if (
    wrapper &&
    wrapper.transitionOutItemId === itemId &&
    item.type === "transition" &&
    !next.items.some((candidate) => candidate.trackId === item.trackId)
  ) {
    next.tracks = next.tracks.filter((track) => track.id !== item.trackId);
    updateLegacyTrackOrder(next);
  }
  if (ripple) refreshLegacyDipDurations(next, plan);
  return validateTimelineEdit(next, plan);
}

export interface ResizeTimelineItemOptions {
  playheadFrame?: number;
  snapToleranceFrames?: number;
}

/** Change the timeline duration, syncing an automatic video/audio pair. */
export function resizeTimelineItem(
  plan: EditPlanV2,
  itemId: string,
  durationFrames: number,
  options: ResizeTimelineItemOptions = {},
): EditPlanV2 {
  if (!Number.isSafeInteger(durationFrames) || durationFrames < 1) {
    throw new Error("アイテムの尺は1以上の安全な整数フレームで指定してください。");
  }
  const selected = itemAt(plan, itemId);
  const pair = linkedPair(plan, selected);
  const changedItems: Item[] = pair ?? [selected];
  let nextDurationFrames = durationFrames;
  if (options.snapToleranceFrames !== undefined) {
    const excluded = new Set(groupMembers(plan, selected).map((item) => item.id));
    const requestedEnd = selected.startFrame + durationFrames;
    const snap = snapTimelineFrame(plan, requestedEnd, {
      playheadFrame: options.playheadFrame,
      toleranceFrames: options.snapToleranceFrames,
      excludeItemIds: excluded,
    });
    if (snap.snapped) nextDurationFrames = snap.frame - selected.startFrame;
  }
  if (!Number.isSafeInteger(nextDurationFrames) || nextDurationFrames < 1) {
    throw new Error("スナップ後のアイテム尺は1以上の安全な整数フレームである必要があります。");
  }
  assertItemsUnlocked(plan, changedItems);
  for (const item of changedItems) {
    frameEnd(item.startFrame, nextDurationFrames, "アイテム");
    if (
      (item.type === "video" || item.type === "audio") &&
      item.sourceStartFrame + nextDurationFrames > Number.MAX_SAFE_INTEGER
    ) {
      throw new Error("素材終端フレームが安全な整数の上限を超えています。");
    }
  }

  const wrapper = legacyWrapperFor(plan, selected.id);
  const resizedBase = wrapper
    ? changedItems.find((current) => current.id === wrapper.baseItemId)
    : undefined;
  if (
    wrapper?.transitionOutItemId === selected.id &&
    selected.type === "transition" &&
    selected.settings.type === "dip" &&
    nextDurationFrames !== selected.durationFrames
  ) {
    throw new Error(
      "legacy dip transitionの尺はedgeDurationFramesから決まるため直接変更できません。",
    );
  }
  if (
    wrapper?.transitionOutItemId === selected.id &&
    selected.type === "transition" &&
    selected.settings.type !== "dip"
  ) {
    return setTransitionDuration(plan, itemId, nextDurationFrames);
  }
  if (selected.type === "transition" && !wrapper) {
    return setTransitionDuration(
      plan,
      itemId,
      selected.settings.type === "dip" ? Math.ceil(nextDurationFrames / 2) : nextDurationFrames,
    );
  }
  const changedIds = new Set<string>();
  if (wrapper && resizedBase) {
    const sceneEnd = resizedBase.startFrame + nextDurationFrames;
    for (const childId of [...wrapper.layerItemIds, ...wrapper.captionItemIds]) {
      const child = itemAt(plan, childId);
      if (child.startFrame >= sceneEnd) {
        throw new Error("シーン尺を短くすると、開始位置が範囲外になるアイテムがあります。");
      }
    }
    if (wrapper.transitionOutItemId) {
      const transition = itemAt(plan, wrapper.transitionOutItemId);
      if (transition.type === "transition") {
        const edgeFrames =
          transition.settings.type === "dip"
            ? transition.settings.edgeDurationFrames!
            : transition.durationFrames;
        if (nextDurationFrames <= edgeFrames)
          throw new Error("シーン尺は切り替え効果の尺より長くしてください。");
      }
    }
  }

  const next = structuredClone(plan);
  for (const current of changedItems) {
    const resized = itemAt(next, current.id);
    if (resized.durationFrames !== nextDurationFrames) {
      resized.durationFrames = nextDurationFrames;
      changedIds.add(resized.id);
    }
    if (
      (resized.type === "video" || resized.type === "audio") &&
      ((resized.settings.speed ?? 1) !== 1 || resized.settings.sourceSpanFrames !== undefined)
    ) {
      resized.settings.sourceSpanFrames = nextDurationFrames * (resized.settings.speed ?? 1);
    }
    if (
      resized.type === "caption" &&
      nextDurationFrames !== current.durationFrames &&
      resized.settings.animationDurationFrames !== undefined &&
      (nextDurationFrames < current.durationFrames ||
        resized.settings.animationDurationFrames < nextDurationFrames)
    ) {
      delete resized.settings.animationDurationFrames;
      changedIds.add(resized.id);
    }
    if (
      (resized.type === "video" || resized.type === "image") &&
      resized.settings.zoom &&
      resized.settings.zoom.durationFrames > nextDurationFrames
    ) {
      resized.settings.zoom.durationFrames = nextDurationFrames;
      changedIds.add(resized.id);
    }
    if (
      (resized.type === "video" || resized.type === "image") &&
      (current.type === "video" || current.type === "image") &&
      resized.settings.zoomAnimation?.keyframes.some((point) => point.frame > nextDurationFrames)
    ) {
      const keyframes = resized.settings.zoomAnimation.keyframes.filter(
        (point) => point.frame <= nextDurationFrames,
      );
      if (keyframes.length === 0) {
        // Keyframes before their first point evaluate to that point, so preserve the clip-start state.
        keyframes.push({ ...resized.settings.zoomAnimation.keyframes[0]!, frame: 0 });
      } else if (keyframes.at(-1)!.frame < nextDurationFrames) {
        const evaluated = evaluateZoomAnimation(
          current.settings.zoomAnimation!,
          nextDurationFrames,
        )!;
        keyframes.push({
          frame: nextDurationFrames,
          magnification: evaluated.magnification,
          pivot: evaluated.pivot,
          interpolation: "hold",
        });
      }
      resized.settings.zoomAnimation.keyframes = keyframes;
      changedIds.add(resized.id);
    }
  }
  if (
    wrapper &&
    (resizedBase !== undefined ||
      wrapper.layerItemIds.includes(selected.id) ||
      wrapper.captionItemIds.includes(selected.id))
  ) {
    const base = itemAt(next, wrapper.baseItemId);
    if (resizedBase) {
      const sceneEnd = base.startFrame + nextDurationFrames;
      for (const childId of [...wrapper.layerItemIds, ...wrapper.captionItemIds]) {
        const child = itemAt(next, childId);
        if (child.startFrame + child.durationFrames > sceneEnd) {
          child.durationFrames = sceneEnd - child.startFrame;
          if (
            (child.type === "video" || child.type === "audio") &&
            ((child.settings.speed ?? 1) !== 1 || child.settings.sourceSpanFrames !== undefined)
          ) {
            child.settings.sourceSpanFrames = child.durationFrames * (child.settings.speed ?? 1);
          }
          changedIds.add(child.id);
        }
      }
      if (wrapper.transitionOutItemId) {
        const transition = itemAt(next, wrapper.transitionOutItemId);
        if (transition.type === "transition") {
          const edgeFrames =
            transition.settings.type === "dip"
              ? transition.settings.edgeDurationFrames!
              : transition.durationFrames;
          const transitionStartFrame = sceneEnd - edgeFrames;
          if (transition.startFrame !== transitionStartFrame) {
            transition.startFrame = transitionStartFrame;
            changedIds.add(transition.id);
          }
        }
      }
    } else if (
      selected.startFrame < base.startFrame ||
      selected.startFrame + nextDurationFrames > base.startFrame + base.durationFrames
    ) {
      throw new Error("字幕またはレイヤーの尺が所有するシーンの範囲を超えます。");
    }
  }

  if (wrapper && resizedBase && nextDurationFrames !== resizedBase.durationFrames) {
    const wrappers = legacyWrappersByTimelinePosition(next);
    const wrapperIndex = wrappers.findIndex(
      (candidate) => candidate.baseItemId === wrapper.baseItemId,
    );
    if (wrappers && wrapperIndex >= 0) {
      const delta = nextDurationFrames - resizedBase.durationFrames;
      const rippleSeedIds = new Set<string>();
      for (const laterWrapper of wrappers.slice(wrapperIndex + 1)) {
        rippleSeedIds.add(laterWrapper.baseItemId);
        for (const id of [
          ...laterWrapper.layerItemIds,
          ...laterWrapper.captionItemIds,
          ...(laterWrapper.sourceAudioItemId ? [laterWrapper.sourceAudioItemId] : []),
          ...(laterWrapper.transitionOutItemId ? [laterWrapper.transitionOutItemId] : []),
        ])
          rippleSeedIds.add(id);
      }
      const outgoingId = wrapper.transitionOutItemId;
      if (outgoingId) rippleSeedIds.add(outgoingId);
      const rippleGroupIds = new Set<string>();
      for (const seedId of rippleSeedIds) {
        const seed = itemAt(next, seedId);
        if (seed.groupId) rippleGroupIds.add(seed.groupId);
      }
      const wrapperOwnerByItemId = new Map<string, number>();
      for (const [ownerIndex, owner] of wrappers.entries()) {
        for (const id of [
          owner.baseItemId,
          ...owner.layerItemIds,
          ...owner.captionItemIds,
          ...(owner.sourceAudioItemId ? [owner.sourceAudioItemId] : []),
          ...(owner.transitionOutItemId ? [owner.transitionOutItemId] : []),
        ])
          wrapperOwnerByItemId.set(id, ownerIndex);
      }
      for (const groupId of rippleGroupIds) {
        const earlierWrapperMember = next.items.find(
          (candidate) =>
            candidate.groupId === groupId &&
            (wrapperOwnerByItemId.get(candidate.id) ?? Number.MAX_SAFE_INTEGER) <= wrapperIndex,
        );
        if (earlierWrapperMember) {
          throw new Error(
            `groupId ${groupId} はリップル対象より前のlegacy scene wrapperのアイテムを含むため、シーン尺を変更できません。`,
          );
        }
      }
      const rippleIds = new Set(rippleSeedIds);
      for (const candidate of next.items) {
        if (candidate.groupId && rippleGroupIds.has(candidate.groupId)) rippleIds.add(candidate.id);
      }
      for (const rippleId of rippleIds) {
        if (rippleId === outgoingId) continue;
        const item = itemAt(next, rippleId);
        item.startFrame += delta;
        frameEnd(item.startFrame, item.durationFrames, "リップル移動後のアイテム");
        changedIds.add(item.id);
      }
      const incoming = wrappers[wrapperIndex - 1];
      if (incoming?.transitionOutItemId) {
        const transition = itemAt(next, incoming.transitionOutItemId);
        if (
          transition.type === "transition" &&
          transitionOverlapFrames(transition.settings.type, transition.durationFrames) > 0 &&
          nextDurationFrames <= transition.durationFrames
        ) {
          throw new Error("シーン尺は前シーンの切り替え効果の尺より長くしてください。");
        }
      }
    }
  }

  if (resizedBase && nextDurationFrames !== resizedBase.durationFrames) {
    for (const dip of refreshLegacyDipDurations(next, plan)) changedIds.add(dip.id);
  }

  if (
    resizedBase &&
    nextDurationFrames !== resizedBase.durationFrames &&
    categorizedLegacyAudioExceedsProjectEnd(next)
  ) {
    throw new Error("新しい尺を超える音声クリップがあるため、シーンを短くできません。");
  }

  const lockedChanged = [...changedIds]
    .map((id) => itemAt(plan, id))
    .find((item) => trackAt(plan, item.trackId).locked);
  if (lockedChanged) {
    throw new Error(
      `トラック「${lockedChanged.trackId}」はロック中のため、尺変更に伴うアイテム調整を拒否しました。`,
    );
  }
  return validateTimelineEdit(next, plan);
}

function nativeTransitionPair(
  plan: EditPlanV2,
  transition: Extract<Item, { type: "transition" }>,
): [VisualItemV2, VisualItemV2] | undefined {
  const trackId = transition.settings.targetTrackId;
  if (!trackId) return undefined;
  const matches = getAdjacentVisualPairs(plan, trackId).filter(([from, to]) =>
    nativeTransitionMatchesVisualPair(transition, from, to),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function nativeTransitionBoundary(transition: Extract<Item, { type: "transition" }>): number {
  return transition.settings.type === "dip"
    ? transition.startFrame + transition.settings.edgeDurationFrames!
    : transition.startFrame + transition.durationFrames;
}

function nativeVisualPairAtCut(
  plan: EditPlanV2,
  trackId: string,
  boundary: number,
): [VisualItemV2, VisualItemV2] | undefined {
  const pairs = getAdjacentVisualPairs(plan, trackId).filter(
    ([from, to]) =>
      from.startFrame + from.durationFrames === boundary && to.startFrame === boundary,
  );
  return pairs.length === 1 ? pairs[0] : undefined;
}

function shiftNativeTransitionFollowers(
  plan: EditPlanV2,
  trackId: string,
  incomingId: string,
  delta: number,
  excludedTransitionId?: string,
): void {
  if (delta === 0) return;
  const incoming = itemAt(plan, incomingId);
  if (incoming.type !== "video" && incoming.type !== "image") {
    throw new Error("後続クリップの開始位置を特定できません。");
  }
  const visuals = plan.items.filter(
    (item): item is VisualItemV2 =>
      (item.type === "video" || item.type === "image") &&
      item.trackId === trackId &&
      item.startFrame >= incoming.startFrame,
  );
  const moved = new Map<string, Item>();
  for (const visual of visuals) {
    moved.set(visual.id, visual);
    const linkedAudio = getLinkedSourceAudioPair(plan, visual.id)?.[1];
    if (linkedAudio) moved.set(linkedAudio.id, linkedAudio);
    const wrapper = plan.legacyV1?.sceneWrappers.find(
      (candidate) => candidate.baseItemId === visual.id,
    );
    if (wrapper) {
      for (const childId of [
        ...wrapper.layerItemIds,
        ...wrapper.captionItemIds,
        ...(wrapper.sourceAudioItemId ? [wrapper.sourceAudioItemId] : []),
        ...(wrapper.transitionOutItemId ? [wrapper.transitionOutItemId] : []),
      ]) {
        if (childId !== excludedTransitionId) moved.set(childId, itemAt(plan, childId));
      }
    }
  }
  for (const transition of plan.items) {
    if (
      transition.type === "transition" &&
      transition.id !== excludedTransitionId &&
      transition.settings.targetTrackId === trackId &&
      transition.startFrame >= incoming.startFrame
    ) {
      moved.set(transition.id, transition);
    }
  }
  assertItemsUnlocked(plan, [...moved.values()]);
  for (const item of moved.values()) {
    item.startFrame += delta;
    frameEnd(item.startFrame, item.durationFrames, "トランジション調整後のアイテム");
  }
}

function setNativeTransitionGeometry(
  plan: EditPlanV2,
  itemId: string,
  type: TransitionTypeV2,
  requestedFrames: number,
  targetTrackId: string,
  audioCrossfade?: boolean,
): EditPlanV2 {
  const current = itemAt(plan, itemId);
  if (current.type !== "transition") throw new Error("トランジションアイテムが見つかりません。");
  if (!Number.isSafeInteger(requestedFrames) || requestedFrames < 1) {
    throw new Error("トランジション尺は1以上の整数フレームで指定してください。");
  }
  const transitionTrack = trackAt(plan, current.trackId);
  if (transitionTrack.locked)
    throw new Error(`トラック「${transitionTrack.id}」はロック中のため変更できません。`);
  const targetTrack = trackAt(plan, targetTrackId);
  if (targetTrack.type !== "video") throw new Error("対象の映像トラックを選択してください。");
  if (targetTrack.locked)
    throw new Error(`トラック「${targetTrack.id}」はロック中のため変更できません。`);
  const oldPair = nativeTransitionPair(plan, current);
  const boundary = oldPair
    ? oldPair[0].startFrame + oldPair[0].durationFrames
    : nativeTransitionBoundary(current);
  const sameTarget = targetTrackId === current.settings.targetTrackId;
  const pair =
    sameTarget && oldPair ? oldPair : nativeVisualPairAtCut(plan, targetTrackId, boundary);
  if (!pair) {
    throw new Error(
      "対象トラックのcutに隣接する2つの映像クリップがありません。手動の重なりは保持されます。",
    );
  }
  const [outgoing, incoming] = pair;
  if (requestedFrames >= outgoing.durationFrames || requestedFrames >= incoming.durationFrames) {
    throw new Error("トランジション尺は前後のクリップ尺より短くしてください。");
  }
  assertItemsUnlocked(plan, [current, outgoing, incoming]);

  const oldOverlap = oldPair
    ? transitionOverlapFrames(current.settings.type, current.durationFrames)
    : 0;
  const newOverlap = transitionOverlapFrames(type, requestedFrames);
  const next = structuredClone(plan);
  if (sameTarget) {
    shiftNativeTransitionFollowers(
      next,
      targetTrackId,
      incoming.id,
      oldOverlap - newOverlap,
      itemId,
    );
  } else {
    if (oldPair && oldOverlap > 0) {
      shiftNativeTransitionFollowers(
        next,
        current.settings.targetTrackId!,
        oldPair[1].id,
        oldOverlap,
        itemId,
      );
    }
    if (newOverlap > 0) {
      shiftNativeTransitionFollowers(next, targetTrackId, incoming.id, -newOverlap, itemId);
    }
  }
  const transition = itemAt(next, itemId);
  if (transition.type !== "transition") throw new Error("トランジションアイテムが見つかりません。");
  transition.startFrame = boundary - (type === "dip" ? requestedFrames : newOverlap);
  transition.durationFrames = type === "dip" ? requestedFrames * 2 : requestedFrames;
  transition.settings = {
    type,
    targetTrackId,
    ...(audioCrossfade ? { audioCrossfade: true } : {}),
    ...(type === "dip" ? { edgeDurationFrames: requestedFrames } : {}),
    ...(type === "crossfade" && current.settings.animationDurationFrames !== undefined
      ? { animationDurationFrames: requestedFrames }
      : {}),
  };
  assertAudioTransitionAutomationFits(next, itemId);
  return validateTimelineEdit(next, plan);
}

function deleteNativeTransition(
  plan: EditPlanV2,
  current: Extract<Item, { type: "transition" }>,
): EditPlanV2 {
  assertItemsUnlocked(plan, [current]);
  const pair = nativeTransitionPair(plan, current);
  const overlap = pair ? transitionOverlapFrames(current.settings.type, current.durationFrames) : 0;
  const next = structuredClone(plan);
  if (pair && overlap > 0 && current.settings.targetTrackId) {
    shiftNativeTransitionFollowers(
      next,
      current.settings.targetTrackId,
      pair[1].id,
      overlap,
      current.id,
    );
  }
  next.items = next.items.filter((item) => item.id !== current.id);
  return validateTimelineEdit(next, plan);
}

/** Add a native transition at an exact cut and select its generated item in the caller. */
export function addNativeTransitionAtCut(
  plan: EditPlanV2,
  outgoingId: string,
  idFactory: EditIdFactory,
): { plan: EditPlanV2; itemId: string } {
  const outgoing = itemAt(plan, outgoingId);
  if (outgoing.type !== "video" && outgoing.type !== "image") {
    throw new Error("映像クリップを選択してください。");
  }
  const boundary = outgoing.startFrame + outgoing.durationFrames;
  const pair = getAdjacentVisualPairs(plan, outgoing.trackId).find(
    ([from, to]) => from.id === outgoing.id && to.startFrame === boundary,
  );
  if (!pair) throw new Error("同じ映像トラック上に隣接するクリップが見つかりません。");
  const [from, to] = pair;
  assertItemsUnlocked(plan, [from, to]);
  const edgeFrames = Math.min(12, from.durationFrames - 1, Math.floor(to.durationFrames / 2));
  if (edgeFrames < 1) {
    throw new Error("トランジションを作成するには前後のクリップに十分な尺が必要です。");
  }
  if (
    plan.items.some(
      (item) => item.type === "transition" && nativeTransitionMatchesVisualPair(item, from, to),
    )
  ) {
    throw new Error("このcutにはすでにトランジションがあります。");
  }
  const next = structuredClone(plan);
  let track = next.tracks.find(
    (candidate) => candidate.type === "transition" && candidate.visible && !candidate.locked,
  );
  if (!track) {
    const trackId = addTrack(next, "transition", idFactory);
    track = trackAt(next, trackId);
  }
  const itemId = uniqueId(next, "item", idFactory);
  next.items.push({
    id: itemId,
    trackId: track.id,
    type: "transition",
    startFrame: boundary - edgeFrames,
    durationFrames: edgeFrames * 2,
    settings: { type: "dip", targetTrackId: from.trackId, edgeDurationFrames: edgeFrames },
  });
  return { plan: validateTimelineEdit(next, plan), itemId };
}

/** Change a transition kind, using no item for a cut and keeping legacy scene timing coherent. */
export function setTransitionType(
  plan: EditPlanV2,
  itemId: string,
  type: TransitionSelectionV2,
): EditPlanV2 {
  const current = itemAt(plan, itemId);
  if (current.type !== "transition") throw new Error("トランジションアイテムが見つかりません。");
  if (type === "cut") return deleteTimelineItem(plan, itemId);
  const durationFrames =
    current.settings.type === "dip" ? current.settings.edgeDurationFrames! : current.durationFrames;
  return setTransitionDurationAndType(plan, itemId, type, durationFrames);
}

/** Select the video track whose adjacent clips a standalone transition joins. */
export function setTransitionTargetTrack(
  plan: EditPlanV2,
  itemId: string,
  targetTrackId: string,
): EditPlanV2 {
  const current = itemAt(plan, itemId);
  if (current.type !== "transition") throw new Error("トランジションアイテムが見つかりません。");
  const targetTrack = trackAt(plan, targetTrackId);
  if (targetTrack.type !== "video") throw new Error("対象の映像トラックを選択してください。");
  if (targetTrack.locked)
    throw new Error(`トラック「${targetTrack.id}」はロック中のため変更できません。`);
  if (!legacyWrapperFor(plan, itemId)) {
    return setNativeTransitionGeometry(
      plan,
      itemId,
      current.settings.type,
      current.settings.type === "dip"
        ? current.settings.edgeDurationFrames!
        : current.durationFrames,
      targetTrackId,
      current.settings.audioCrossfade,
    );
  }
  assertItemsUnlocked(plan, [current]);
  const next = structuredClone(plan);
  const transition = itemAt(next, itemId);
  if (transition.type !== "transition") throw new Error("トランジションアイテムが見つかりません。");
  transition.settings.targetTrackId = targetTrackId;
  return validateTimelineEdit(next, plan);
}

/** Set an outgoing transition from a migrated scene, creating its item when leaving a cut. */
export function setLegacySceneTransition(
  plan: EditPlanV2,
  baseItemId: string,
  type: TransitionSelectionV2,
  durationFrames: number,
  idFactory: EditIdFactory,
): EditPlanV2 {
  const wrapper = plan.legacyV1?.sceneWrappers.find(
    (candidate) => candidate.baseItemId === baseItemId,
  );
  if (!wrapper) throw new Error("legacy scene wrapperが見つかりません。");
  if (type !== "cut" && (!Number.isSafeInteger(durationFrames) || durationFrames < 1)) {
    throw new Error("トランジション尺は1以上の整数フレームで指定してください。");
  }
  if (!wrapper.transitionOutItemId && type === "cut") return plan;
  const base = itemAt(plan, baseItemId);
  if (base.type !== "video" && base.type !== "image") throw new Error("主映像アイテムが必要です。");
  assertItemsUnlocked(plan, [base]);
  if (wrapper.transitionOutItemId) {
    if (type === "cut") return setTransitionType(plan, wrapper.transitionOutItemId, type);
    const next = structuredClone(plan);
    clearIncomingEntranceSuppression(next, baseItemId);
    return setTransitionDurationAndType(next, wrapper.transitionOutItemId, type, durationFrames);
  }
  if (type === "cut") return plan;
  const wrappers = legacyWrappersByTimelinePosition(plan);
  const wrapperIndex = wrappers.findIndex((candidate) => candidate.baseItemId === baseItemId);
  const incomingWrapper = wrappers[wrapperIndex + 1];
  if (!incomingWrapper) throw new Error("最後のシーンにはcut以外の切り替えを設定できません。");
  const incomingBase = itemAt(plan, incomingWrapper.baseItemId);

  if (
    durationFrames >= base.durationFrames ||
    (transitionOverlapFrames(type, durationFrames) > 0 &&
      durationFrames >= incomingBase.durationFrames)
  )
    throw new Error("トランジション尺はシーン尺より短くしてください。");
  const next = structuredClone(plan);
  let transitionTrack = next.tracks.find((candidate) => candidate.id === "transitions");
  if (transitionTrack && transitionTrack.type !== "transition") {
    throw new Error("canonical transitions IDは別種別のトラックで使用されています。");
  }
  if (!transitionTrack) {
    const legacyVideoTrackIds = next.legacyV1!.sceneWrappers.flatMap((wrapper) => [
      wrapper.baseItemId,
      ...wrapper.layerItemIds,
    ]);
    const insertionOrder =
      (legacyStackTrackOrderRange(next)?.maxOrder ??
        Math.max(
          ...legacyVideoTrackIds.map((id) => trackAt(next, itemAt(next, id).trackId).order),
        )) + 1;
    if (!Number.isSafeInteger(insertionOrder)) {
      throw new Error("トラック順序を安全な整数で指定してください。");
    }
    for (const track of next.tracks) {
      if (track.order >= insertionOrder) {
        if (!Number.isSafeInteger(track.order + 1)) {
          throw new Error("トラック順序を変更すると安全な整数の範囲を超えます。");
        }
        track.order += 1;
      }
    }
    transitionTrack = {
      id: "transitions",
      type: "transition",
      order: insertionOrder,
      visible: true,
      locked: false,
    };
    next.tracks.push(transitionTrack);
  }
  if (transitionTrack.locked)
    throw new Error(
      `トラック「${transitionTrack.id}」はロック中のためトランジションを変更できません。`,
    );
  clearIncomingEntranceSuppression(next, baseItemId);
  const itemId = uniqueId(next, "item", idFactory);
  next.items.push({
    id: itemId,
    trackId: transitionTrack.id,
    type: "transition",
    startFrame: base.startFrame + base.durationFrames - durationFrames,
    durationFrames: durationFrames * 2,
    settings: { type: "dip", edgeDurationFrames: durationFrames },
  });
  next.legacyV1!.sceneWrappers.find(
    (candidate) => candidate.baseItemId === baseItemId,
  )!.transitionOutItemId = itemId;
  updateLegacyTrackOrder(next);
  return setTransitionDurationAndType(next, itemId, type, durationFrames);
}

function clearIncomingEntranceSuppression(plan: EditPlanV2, baseItemId: string): void {
  const wrappers = legacyWrappersByTimelinePosition(plan);
  const index = wrappers.findIndex((wrapper) => wrapper.baseItemId === baseItemId);
  const incomingWrapper = wrappers[index + 1];
  if (incomingWrapper) delete incomingWrapper.suppressEntranceAnimation;
}

/** Update a transition's visible duration (dip uses the duration of one fade edge). */
export function setTransitionDuration(
  plan: EditPlanV2,
  itemId: string,
  durationFrames: number,
): EditPlanV2 {
  if (!Number.isSafeInteger(durationFrames) || durationFrames < 1) {
    throw new Error("トランジション尺は1以上の整数フレームで指定してください。");
  }
  const current = itemAt(plan, itemId);
  if (current.type !== "transition") throw new Error("トランジションアイテムが見つかりません。");
  if (!legacyWrapperFor(plan, itemId)) {
    if (!current.settings.targetTrackId) {
      throw new Error("対象の映像トラックを選択してください。");
    }
    return setNativeTransitionGeometry(
      plan,
      itemId,
      current.settings.type,
      durationFrames,
      current.settings.targetTrackId,
      current.settings.audioCrossfade,
    );
  }
  return setTransitionDurationAndType(plan, itemId, current.settings.type, durationFrames);
}

export function setTransitionAudioCrossfade(
  plan: EditPlanV2,
  itemId: string,
  enabled: boolean,
): EditPlanV2 {
  const current = itemAt(plan, itemId);
  if (current.type !== "transition") throw new Error("トランジションアイテムが見つかりません。");
  if (legacyWrapperFor(plan, itemId)) {
    throw new Error("音声クロスフェードは独立したトランジションだけに設定できます。");
  }
  if (!current.settings.targetTrackId) {
    throw new Error("対象の映像トラックを選択してください。");
  }
  return setNativeTransitionGeometry(
    plan,
    itemId,
    current.settings.type,
    current.settings.type === "dip" ? current.settings.edgeDurationFrames! : current.durationFrames,
    current.settings.targetTrackId,
    enabled,
  );
}

function setTransitionDurationAndType(
  plan: EditPlanV2,
  itemId: string,
  type: TransitionTypeV2,
  requestedFrames: number,
): EditPlanV2 {
  const current = itemAt(plan, itemId);
  if (current.type !== "transition") throw new Error("トランジションアイテムが見つかりません。");
  const wrapper = plan.legacyV1?.sceneWrappers.find(
    (candidate) => candidate.transitionOutItemId === itemId,
  );
  if (!wrapper) {
    if (!current.settings.targetTrackId) {
      throw new Error("対象の映像トラックを選択してください。");
    }
    return setNativeTransitionGeometry(
      plan,
      itemId,
      type,
      requestedFrames,
      current.settings.targetTrackId,
      current.settings.audioCrossfade,
    );
  }
  const track = trackAt(plan, current.trackId);
  if (track.locked)
    throw new Error(`トラック「${track.id}」はロック中のためトランジションを変更できません。`);

  const next = structuredClone(plan);
  const transition = itemAt(next, itemId);
  if (transition.type !== "transition") throw new Error("トランジションアイテムが見つかりません。");
  const targetTrackId = transition.settings.targetTrackId;
  const base = wrapper ? itemAt(next, wrapper.baseItemId) : undefined;
  const sceneEnd = base ? base.startFrame + base.durationFrames : undefined;
  const wrappers = legacyWrappersByTimelinePosition(next);
  const wrapperIndex = wrapper
    ? wrappers.findIndex((candidate) => candidate.baseItemId === wrapper.baseItemId)
    : -1;
  if (wrapper && wrapperIndex < 0) throw new Error("legacy scene wrapperが見つかりません。");
  if (wrapper && wrapperIndex === wrappers.length - 1) {
    throw new Error("最後のシーンにはcut以外の切り替えを設定できません。");
  }
  const oldOverlap = transitionOverlapFrames(current.settings.type, current.durationFrames);
  const newOverlap = transitionOverlapFrames(type, requestedFrames);

  if (wrapper) {
    const wrappers = legacyWrappersByTimelinePosition(next);
    const index = wrappers.findIndex((candidate) => candidate.baseItemId === wrapper.baseItemId);
    const incomingWrapper = wrappers[index + 1];
    if (incomingWrapper) {
      const incomingBase = itemAt(next, incomingWrapper.baseItemId);
      if (
        transitionOverlapFrames(type, requestedFrames) > 0 &&
        requestedFrames >= incomingBase.durationFrames
      ) {
        throw new Error("トランジション尺は前後のシーン尺より短くしてください。");
      }
    }
  }

  if (type === "dip") {
    const edgeDurationFrames = requestedFrames;
    transition.settings = {
      type,
      ...(targetTrackId === undefined ? {} : { targetTrackId }),
      edgeDurationFrames,
    };
    if (sceneEnd !== undefined) {
      if (edgeDurationFrames >= base!.durationFrames) {
        throw new Error("dipのフェード端はシーン尺より短くしてください。");
      }
      transition.startFrame = sceneEnd - edgeDurationFrames;
      const projectEnd = legacySceneTimelineEndFrame(next);
      transition.durationFrames = Math.min(
        edgeDurationFrames * 2,
        projectEnd - transition.startFrame,
      );
    } else {
      transition.durationFrames = edgeDurationFrames * 2;
    }
  } else {
    const hasAnimationDuration = transition.settings.animationDurationFrames !== undefined;
    // An edited crossfade length becomes its full animation length and remains V1-projectable.
    transition.settings = {
      type,
      ...(targetTrackId === undefined ? {} : { targetTrackId }),
      ...(type === "crossfade" && hasAnimationDuration
        ? { animationDurationFrames: requestedFrames }
        : {}),
    };
    transition.durationFrames = requestedFrames;
    if (sceneEnd !== undefined) {
      if (requestedFrames >= base!.durationFrames)
        throw new Error("トランジション尺はシーン尺より短くしてください。");
      transition.startFrame = sceneEnd - requestedFrames;
    }
  }

  if (wrapper && sceneEnd !== undefined && oldOverlap !== newOverlap) {
    const delta = oldOverlap - newOverlap;
    const ripple = legacyTransitionRipple(next, wrapper, transition, delta, "transition尺変更");
    for (const id of ripple?.itemIds ?? []) {
      const item = itemAt(next, id);
      item.startFrame += delta;
    }
  }
  if (wrapper) {
    refreshLegacyDipDurations(next, plan);
  }
  if (wrapper && base) assertItemsUnlocked(plan, [base]);
  if (wrapper && categorizedLegacyAudioExceedsProjectEnd(next)) {
    throw new Error("新しい尺を超える音声クリップがあるため、トランジション尺を変更できません。");
  }
  return validateTimelineEdit(next, plan);
}

/** Replace the editable type and JSON settings of a material-free effect. */
export function setEffectSettings(
  plan: EditPlanV2,
  itemId: string,
  effectType: string,
  parameters: Record<string, JsonValue>,
): EditPlanV2 {
  const current = itemAt(plan, itemId);
  if (current.type !== "effect") throw new Error("エフェクトアイテムが見つかりません。");
  assertItemsUnlocked(plan, [current]);
  const next = structuredClone(plan);
  const effect = itemAt(next, itemId);
  if (effect.type !== "effect") throw new Error("エフェクトアイテムが見つかりません。");
  effect.settings = { effectType, parameters: structuredClone(parameters) };
  return parseV2(next);
}
