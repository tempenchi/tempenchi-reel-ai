import {
  legacyWrappersByTimelinePosition,
  parseV2,
  transitionOverlapFrames,
  type AudioItemV2,
  type EditPlanV2,
  type Item,
  type VisualItemV2,
} from "./edit-plan-v2.js";

export interface EditPlanV1Audio {
  asset: string;
  startFrame: number;
  durationFrames: number;
  sourceStartFrame: number;
  volume: number;
  speed?: number;
  sourceSpanFrames?: number;
  preservePitch?: boolean;
}

export interface EditPlanV1Layer {
  id: string;
  type: "video" | "image";
  asset: string;
  startFrame: number;
  durationFrames: number;
  sourceStartFrame: number;
  speed?: number;
  sourceSpanFrames?: number;
  framing: VisualItemV2["settings"]["framing"];
  layout: NonNullable<VisualItemV2["settings"]["layout"]>;
  fit?: "cover" | "contain";
  opacity?: number;
}

export interface EditPlanV1Caption {
  text: string;
  startFrame: number;
  durationFrames: number;
  speaker?: string;
}

export interface EditPlanV1Scene {
  id: string;
  type: "video" | "image";
  asset: string;
  durationFrames: number;
  sourceStartFrame: number;
  speed?: number;
  sourceSpanFrames?: number;
  preservePitch?: boolean;
  transitionOut: { type: "cut" | "crossfade" | "dip"; durationFrames: number };
  framing: VisualItemV2["settings"]["framing"];
  layout?: NonNullable<VisualItemV2["settings"]["layout"]>;
  fit?: "cover" | "contain";
  zoom?: VisualItemV2["settings"]["zoom"];
  hasAudio?: boolean;
  volume?: number;
  layers?: EditPlanV1Layer[];
  captions?: EditPlanV1Caption[];
}

export interface EditPlanV1 {
  schemaVersion: 1;
  id: string;
  title?: string;
  fps: number;
  style: string;
  captionSpeakers?: EditPlanV2["captionSpeakers"];
  scenes: EditPlanV1Scene[];
  audio?: {
    music?: EditPlanV1Audio;
    voice?: EditPlanV1Audio;
    sfx?: EditPlanV1Audio[];
  };
}

export type V1ProjectionErrorCode =
  | "INVALID_V2_PLAN"
  | "MISSING_LEGACY_METADATA"
  | "UNSUPPORTED_V2_STATE";

export class V1ProjectionError extends Error {
  readonly code: V1ProjectionErrorCode;
  readonly path: string;

  constructor(code: V1ProjectionErrorCode, path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = "V1ProjectionError";
    this.code = code;
    this.path = path;
  }
}

function reject(path: string, message: string): never {
  throw new V1ProjectionError("UNSUPPORTED_V2_STATE", path, message);
}

function itemAt(plan: EditPlanV2, id: string, path: string): Item {
  const item = plan.items.find((candidate) => candidate.id === id);
  if (!item) return reject(path, `参照されたアイテムがありません: ${id}`);
  return item;
}

function visualAt(plan: EditPlanV2, id: string, path: string): VisualItemV2 {
  const item = itemAt(plan, id, path);
  if (item.type !== "video" && item.type !== "image")
    return reject(path, `映像アイテムが必要です: ${id}`);
  return item;
}

function audioAt(plan: EditPlanV2, id: string, path: string): AudioItemV2 {
  const item = itemAt(plan, id, path);
  if (item.type !== "audio") return reject(path, `音声アイテムが必要です: ${id}`);
  if ((item.settings.fadeInFrames ?? 0) > 0) {
    reject(
      `items.${item.id}.settings.fadeInFrames`,
      "v1では音声クリップのフェードを表現できません",
    );
  }
  if ((item.settings.fadeOutFrames ?? 0) > 0) {
    reject(
      `items.${item.id}.settings.fadeOutFrames`,
      "v1では音声クリップのフェードを表現できません",
    );
  }
  if ((item.settings.gainPoints?.length ?? 0) > 0) {
    reject(
      `items.${item.id}.settings.gainPoints`,
      "v1では音声クリップの音量ポイントを表現できません",
    );
  }
  return item;
}

function effectiveAudioGain(plan: EditPlanV2, item: AudioItemV2, path: string): number {
  const track = plan.tracks.find((candidate) => candidate.id === item.trackId);
  if (!track || track.type !== "audio")
    return reject(`${path}.trackId`, `音声トラックがありません: ${item.trackId}`);
  const gain = item.settings.gain * track.gain;
  if (!Number.isFinite(gain)) return reject(path, "実効音量を計算できません");
  if (gain > 1 && !track.muted && track.visible)
    return reject(path, "実効音量がv1の上限1を超えています");
  return track.muted || !track.visible ? 0 : gain;
}

function parseV2ForProjection(input: unknown): EditPlanV2 {
  try {
    return parseV2(input);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const path = message.match(/^([^:]+):/)?.[1] ?? "edit-plan";
    const detail = message.startsWith(`${path}: `) ? message.slice(path.length + 2) : message;
    throw new V1ProjectionError("INVALID_V2_PLAN", path, detail);
  }
}

/** Project an unchanged, representable v1 migration into its v1 render shape. */
export function projectMigratedV2ToV1(input: unknown): EditPlanV1 {
  const plan = parseV2ForProjection(input);
  const legacy = plan.legacyV1;
  if (!legacy)
    throw new V1ProjectionError(
      "MISSING_LEGACY_METADATA",
      "legacyV1",
      "v1由来の互換メタデータが必要です",
    );

  const trackById = new Map(plan.tracks.map((track) => [track.id, track]));
  const legacyTrackIds = new Set(legacy.trackOrderIds);
  const trackOrder = [...plan.tracks]
    .sort((left, right) => left.order - right.order)
    .map((track) => track.id)
    .filter((trackId) => legacyTrackIds.has(trackId));
  if (
    trackOrder.length !== legacy.trackOrderIds.length ||
    trackOrder.some((id, index) => legacy.trackOrderIds[index] !== id)
  ) {
    reject("legacyV1.trackOrderIds", "トラック順序が移行時から変更されています");
  }

  const usedVisualIds = new Set<string>();
  const usedCaptionIds = new Set<string>();
  const usedTransitionIds = new Set<string>();
  const usedAudioIds = new Set<string>();
  const visualTrackIds = new Set<string>();
  const scenes: EditPlanV1Scene[] = [];
  let expectedStartFrame = 0;

  for (const [sceneIndex, wrapper] of legacyWrappersByTimelinePosition(plan).entries()) {
    const path = `legacyV1.sceneWrappers[${sceneIndex}]`;
    const base = visualAt(plan, wrapper.baseItemId, `${path}.baseItemId`);
    usedVisualIds.add(base.id);
    visualTrackIds.add(base.trackId);
    if (base.trackId !== "video-main")
      reject(`items.${base.id}.trackId`, "v1由来の主映像トラックvideo-mainが必要です");
    if (base.type === "image" && base.sourceStartFrame !== 0) {
      reject(
        `items.${base.id}.sourceStartFrame`,
        "v1の静止画はsourceStartFrame=0だけを表現できます",
      );
    }
    if (base.startFrame !== expectedStartFrame)
      reject(`items.${base.id}.startFrame`, "シーン列が前シーンの尺と切替から連続していません");
    if (base.settings.opacity !== undefined)
      reject(`items.${base.id}.settings.opacity`, "v1の主映像opacityは表現できません");
    if (base.settings.zoomAnimation !== undefined) {
      const panIndex = base.settings.zoomAnimation.keyframes.findIndex(
        (keyframe) => keyframe.pivot.x !== 0.5 || keyframe.pivot.y !== 0.5,
      );
      if (panIndex >= 0) {
        reject(
          `items.${base.id}.settings.zoomAnimation.keyframes[${panIndex}].pivot`,
          "v1では中央固定ピボットだけを表現できます",
        );
      }
      reject(
        `items.${base.id}.settings.zoomAnimation`,
        "v1ではキーフレームズームを表現できません。既存のzoom形式を使用してください",
      );
    }

    const scene: EditPlanV1Scene = {
      id: wrapper.sourceSceneId,
      type: base.type,
      asset: base.asset,
      durationFrames: base.durationFrames,
      sourceStartFrame: base.sourceStartFrame,
      ...(base.settings.speed === undefined || base.settings.speed === 1
        ? {}
        : { speed: base.settings.speed }),
      ...(base.settings.sourceSpanFrames === undefined
        ? {}
        : { sourceSpanFrames: base.settings.sourceSpanFrames }),
      transitionOut: { type: "cut", durationFrames: 0 },
      framing: structuredClone(base.settings.framing),
    };
    if (base.settings.layout !== undefined) scene.layout = structuredClone(base.settings.layout);
    if (base.settings.fit !== undefined) scene.fit = base.settings.fit;
    if (base.settings.zoom !== undefined) scene.zoom = structuredClone(base.settings.zoom);

    const layers: EditPlanV1Layer[] = [];
    for (const [layerIndex, layerId] of wrapper.layerItemIds.entries()) {
      const layerPath = `${path}.layerItemIds[${layerIndex}]`;
      const layer = visualAt(plan, layerId, layerPath);
      usedVisualIds.add(layer.id);
      visualTrackIds.add(layer.trackId);
      if (layer.trackId !== `video-overlay-${layerIndex + 1}`) {
        reject(`items.${layer.id}.trackId`, "v1由来のレイヤー段トラックを維持してください");
      }
      if (layer.type === "image" && layer.sourceStartFrame !== 0) {
        reject(
          `items.${layer.id}.sourceStartFrame`,
          "v1の静止画レイヤーはsourceStartFrame=0だけを表現できます",
        );
      }
      if (
        layer.startFrame < base.startFrame ||
        layer.startFrame + layer.durationFrames > base.startFrame + base.durationFrames
      ) {
        reject(`items.${layer.id}`, "レイヤーは所有するシーンの範囲内に収めてください");
      }
      if (!layer.settings.layout)
        reject(`items.${layer.id}.settings.layout`, "v1レイヤーには画角別layoutが必要です");
      if (
        layer.settings.zoom !== undefined ||
        layer.settings.zoomAnimation !== undefined ||
        layer.settings.sourceAudio !== undefined
      ) {
        reject(
          layer.settings.zoomAnimation !== undefined
            ? `items.${layer.id}.settings.zoomAnimation`
            : layer.settings.zoom !== undefined
              ? `items.${layer.id}.settings.zoom`
              : `items.${layer.id}.settings`,
          "v1のレイヤー設定で表現できない状態です",
        );
      }
      const layerTrackOrder = trackById.get(layer.trackId)?.order;
      if (
        layerTrackOrder === undefined ||
        layerTrackOrder <= (trackById.get(base.trackId)?.order ?? Number.MAX_SAFE_INTEGER)
      ) {
        reject(`items.${layer.id}.trackId`, "レイヤーは主映像より前面のトラックに置いてください");
      }
      layers.push({
        id: wrapper.sourceLayerIds[layerIndex]!,
        type: layer.type,
        asset: layer.asset,
        startFrame: layer.startFrame - base.startFrame,
        durationFrames: layer.durationFrames,
        sourceStartFrame: layer.sourceStartFrame,
        ...(layer.settings.speed === undefined || layer.settings.speed === 1
          ? {}
          : { speed: layer.settings.speed }),
        ...(layer.settings.sourceSpanFrames === undefined
          ? {}
          : { sourceSpanFrames: layer.settings.sourceSpanFrames }),
        framing: structuredClone(layer.settings.framing),
        layout: structuredClone(layer.settings.layout),
        ...(layer.settings.fit === undefined ? {} : { fit: layer.settings.fit }),
        ...(layer.settings.opacity === undefined ? {} : { opacity: layer.settings.opacity }),
      });
    }
    const orderedLayerTrackIds = [...layers]
      .map((_, index) => wrapper.layerItemIds[index]!)
      .map((id) => visualAt(plan, id, `${path}.layerItemIds`).trackId);
    if (
      orderedLayerTrackIds.some(
        (trackId, index) =>
          index > 0 &&
          (trackById.get(trackId)?.order ?? -1) <=
            (trackById.get(orderedLayerTrackIds[index - 1]!)?.order ?? -1),
      )
    ) {
      reject(`${path}.layerItemIds`, "レイヤー順序がトラック順序と一致していません");
    }
    if (layers.length > 0) scene.layers = layers;

    const baseTrack = trackById.get(base.trackId);
    if (!baseTrack || baseTrack.type !== "video")
      reject(`items.${base.id}.trackId`, "主映像トラックが必要です");
    if (!baseTrack.visible)
      reject(`tracks.${base.trackId}.visible`, "非表示の映像トラックはv1で表現できません");

    const captionTrackIds = new Set<string>();
    const captions = [] as NonNullable<EditPlanV1Scene["captions"]>;
    for (const [captionIndex, captionId] of wrapper.captionItemIds.entries()) {
      const captionPath = `${path}.captionItemIds[${captionIndex}]`;
      const caption = itemAt(plan, captionId, captionPath);
      if (caption.type !== "caption") reject(captionPath, "字幕アイテムが必要です");
      usedCaptionIds.add(caption.id);
      captionTrackIds.add(caption.trackId);
      if (
        caption.startFrame < base.startFrame ||
        caption.startFrame + caption.durationFrames > base.startFrame + base.durationFrames
      ) {
        reject(`items.${caption.id}`, "字幕は所有するシーンの範囲内に収めてください");
      }
      if (
        caption.settings.placement.landscape.mode !== "legacy-v1" ||
        caption.settings.placement.portrait.mode !== "legacy-v1"
      ) {
        reject(
          `items.${caption.id}.settings.placement`,
          "v1の字幕配置で表現できるのはlegacy-v1配置だけです",
        );
      }
      if (
        caption.settings.animationDurationFrames !== undefined &&
        caption.settings.animationDurationFrames > caption.durationFrames
      ) {
        // V2 renders this caption on the global timeline; V1 scene captions cannot carry its independent lifetime.
        continue;
      }
      captions.push({
        text: caption.settings.text,
        startFrame: caption.startFrame - base.startFrame,
        durationFrames: caption.durationFrames,
        ...(caption.settings.speaker === undefined ? {} : { speaker: caption.settings.speaker }),
      });
    }
    if (captionTrackIds.size > 1)
      reject(`${path}.captionItemIds`, "一つのv1字幕トラックだけを表現できます");
    if (captions.length > 0) {
      const captionTrack = trackById.get([...captionTrackIds][0]!);
      if (!captionTrack || captionTrack.type !== "caption")
        reject(`${path}.captionItemIds`, "字幕トラックが必要です");
      if (captionTrack.visible) scene.captions = captions;
    }

    if (base.type === "video") {
      const sourceAudio = base.settings.sourceAudio;
      if (!sourceAudio)
        reject(`items.${base.id}.settings.sourceAudio`, "v1由来の動画音声状態が必要です");
      scene.hasAudio = sourceAudio.hasAudio;
      scene.volume = sourceAudio.gain;
      if (sourceAudio.hasAudio) {
        if (!wrapper.sourceAudioItemId)
          reject(`${path}.sourceAudioItemId`, "hasAudio=trueの動画音声アイテム参照が必要です");
        const sourceAudioItem = audioAt(
          plan,
          wrapper.sourceAudioItemId,
          `${path}.sourceAudioItemId`,
        );
        scene.preservePitch = sourceAudioItem.settings.preservePitch ?? true;
        usedAudioIds.add(sourceAudioItem.id);
        if (
          sourceAudioItem.trackId !== "audio-video" ||
          sourceAudioItem.asset !== base.asset ||
          sourceAudioItem.startFrame !== base.startFrame ||
          sourceAudioItem.durationFrames !== base.durationFrames ||
          sourceAudioItem.sourceStartFrame !== base.sourceStartFrame
        ) {
          reject(
            `items.${sourceAudioItem.id}`,
            "動画音声ペアの素材・時刻・素材トリムを一致させてください",
          );
        }
        const sourceTrack = trackById.get(sourceAudioItem.trackId);
        if (!sourceTrack || sourceTrack.type !== "audio")
          reject(`items.${sourceAudioItem.id}.trackId`, "動画音声トラックが必要です");
        scene.volume = effectiveAudioGain(plan, sourceAudioItem, `items.${sourceAudioItem.id}`);
      } else if (wrapper.sourceAudioItemId !== undefined) {
        reject(
          `${path}.sourceAudioItemId`,
          "hasAudio=falseの動画に音声アイテム参照は設定できません",
        );
      } else if (sourceAudio.gain > 1) {
        reject(`items.${base.id}.settings.sourceAudio.gain`, "v1の動画音量上限1を超えています");
      }
    } else if (wrapper.sourceAudioItemId !== undefined || base.settings.sourceAudio !== undefined) {
      reject(`items.${base.id}.settings.sourceAudio`, "静止画の音声設定はv1で表現できません");
    }

    if (wrapper.transitionOutItemId !== undefined) {
      const transition = itemAt(plan, wrapper.transitionOutItemId, `${path}.transitionOutItemId`);
      if (transition.type !== "transition")
        reject(`${path}.transitionOutItemId`, "transitionアイテムが必要です");
      if (
        transition.settings.type === "crossfade" &&
        transition.settings.animationDurationFrames !== undefined &&
        transition.settings.animationDurationFrames > transition.durationFrames
      )
        reject(
          `items.${transition.id}.settings.animationDurationFrames`,
          "終端で切られたtransitionの元アニメーション尺はv1で表現できません",
        );
      usedTransitionIds.add(transition.id);
      const transitionTrack = trackById.get(transition.trackId);
      if (!transitionTrack || transitionTrack.type !== "transition")
        reject(`items.${transition.id}.trackId`, "transitionトラックが必要です");
      if (!transitionTrack.visible)
        reject(
          `tracks.${transition.trackId}.visible`,
          "非表示のtransitionトラックはv1で表現できません",
        );
      if (transition.settings.type !== "crossfade" && transition.settings.type !== "dip") {
        reject(
          `items.${transition.id}.settings.type`,
          "v1で表現できる切替はcut/crossfade/dipだけです",
        );
      }
      const durationFrames =
        transition.settings.type === "dip"
          ? transition.settings.edgeDurationFrames!
          : transition.durationFrames;
      if (durationFrames >= base.durationFrames)
        reject(
          `items.${transition.id}.durationFrames`,
          "transitionの尺はscene尺より短くしてください",
        );
      const expectedTransitionStart = base.startFrame + base.durationFrames - durationFrames;
      if (
        transition.startFrame !== expectedTransitionStart ||
        (transition.settings.type === "crossfade" && transition.durationFrames !== durationFrames)
      ) {
        reject(
          `items.${transition.id}`,
          "transitionの開始位置または尺がv1のscene境界と一致しません",
        );
      }
      scene.transitionOut = { type: transition.settings.type, durationFrames };
    }

    const outgoing = scene.transitionOut;
    expectedStartFrame =
      base.startFrame +
      base.durationFrames -
      transitionOverlapFrames(
        outgoing.type === "crossfade" ? "crossfade" : "dip",
        outgoing.durationFrames,
      );
    scenes.push(scene);
  }

  if (scenes.length === 0) reject("legacyV1.sceneWrappers", "scene wrapperが必要です");
  if (scenes.at(-1)!.transitionOut.type !== "cut")
    reject("legacyV1.sceneWrappers", "最後のシーンはcutでなければなりません");
  const totalFrames = expectedStartFrame;

  for (const item of plan.items) {
    if (item.type === "video" || item.type === "image") {
      if (!usedVisualIds.has(item.id))
        reject(`items.${item.id}`, "scene wrapperに割り当てられていない映像アイテムです");
      const track = trackById.get(item.trackId);
      if (!track || track.type !== "video" || !track.visible)
        reject(`tracks.${item.trackId}`, "全ての映像トラックを表示状態にしてください");
    } else if (item.type === "caption" && !usedCaptionIds.has(item.id)) {
      reject(`items.${item.id}`, "scene wrapperに割り当てられていない字幕アイテムです");
    } else if (item.type === "transition" && !usedTransitionIds.has(item.id)) {
      reject(`items.${item.id}`, "scene wrapperに割り当てられていないtransitionアイテムです");
    } else if (item.type === "effect") {
      reject(`items.${item.id}`, "effectアイテムはv1で表現できません");
    }
  }

  for (const trackId of visualTrackIds) {
    if (!trackById.get(trackId)?.visible)
      reject(`tracks.${trackId}.visible`, "非表示の映像トラックはv1で表現できません");
  }

  const audio: NonNullable<EditPlanV1["audio"]> = {};
  const addAudioCategory = (
    itemId: string | undefined,
    category: "music" | "voice",
    trackId: string,
  ) => {
    if (itemId === undefined) return;
    const item = audioAt(plan, itemId, `legacyV1.audioItems.${category}ItemId`);
    usedAudioIds.add(item.id);
    if (item.trackId !== trackId)
      reject(`items.${item.id}.trackId`, `${category}音声のトラック設定をv1で表現できません`);
    if (item.startFrame + item.durationFrames > totalFrames)
      reject(`items.${item.id}`, "音声クリップがv1作品尺を超えています");
    const volume = effectiveAudioGain(plan, item, `items.${item.id}`);
    audio[category] = {
      asset: item.asset,
      startFrame: item.startFrame,
      durationFrames: item.durationFrames,
      sourceStartFrame: item.sourceStartFrame,
      ...(item.settings.speed === undefined || item.settings.speed === 1
        ? {}
        : { speed: item.settings.speed }),
      ...(item.settings.sourceSpanFrames === undefined
        ? {}
        : { sourceSpanFrames: item.settings.sourceSpanFrames }),
      ...(item.settings.preservePitch === undefined || item.settings.preservePitch === true
        ? {}
        : { preservePitch: item.settings.preservePitch }),
      volume,
    };
  };
  addAudioCategory(legacy.audioItems.musicItemId, "music", "audio-music");
  addAudioCategory(legacy.audioItems.voiceItemId, "voice", "audio-voice");
  if (legacy.audioItems.sfxItemIds.length > 0) {
    audio.sfx = legacy.audioItems.sfxItemIds.map((itemId) => {
      const item = audioAt(plan, itemId, "legacyV1.audioItems.sfxItemIds");
      usedAudioIds.add(item.id);
      if (item.trackId !== "audio-sfx")
        reject(`items.${item.id}.trackId`, "効果音のトラック設定をv1で表現できません");
      if (item.startFrame + item.durationFrames > totalFrames)
        reject(`items.${item.id}`, "音声クリップがv1作品尺を超えています");
      return {
        asset: item.asset,
        startFrame: item.startFrame,
        durationFrames: item.durationFrames,
        sourceStartFrame: item.sourceStartFrame,
        volume: effectiveAudioGain(plan, item, `items.${item.id}`),
        ...(item.settings.speed === undefined || item.settings.speed === 1
          ? {}
          : { speed: item.settings.speed }),
        ...(item.settings.sourceSpanFrames === undefined
          ? {}
          : { sourceSpanFrames: item.settings.sourceSpanFrames }),
        ...(item.settings.preservePitch === undefined || item.settings.preservePitch === true
          ? {}
          : { preservePitch: item.settings.preservePitch }),
      };
    });
  }

  for (const item of plan.items) {
    if (item.type === "audio" && !usedAudioIds.has(item.id))
      reject(`items.${item.id}`, "legacyV1の明示的な音声参照がありません");
  }

  const allowedTrackIds = new Set([
    ...visualTrackIds,
    ...(usedCaptionIds.size ? ["captions"] : []),
    ...(usedTransitionIds.size ? ["transitions"] : []),
    ...(legacy.sceneWrappers.some((wrapper) => wrapper.sourceAudioItemId) ? ["audio-video"] : []),
    ...(legacy.audioItems.musicItemId ? ["audio-music"] : []),
    ...(legacy.audioItems.voiceItemId ? ["audio-voice"] : []),
    ...(legacy.audioItems.sfxItemIds.length ? ["audio-sfx"] : []),
  ]);
  for (const track of plan.tracks) {
    if (!allowedTrackIds.has(track.id))
      reject(`tracks.${track.id}`, "legacyV1で使われない追加トラックは表現できません");
    if (track.type === "audio" && track.visible === false) {
      // Audio visibility is represented as silence by effectiveAudioGain.
      continue;
    }
  }

  const result: EditPlanV1 = {
    schemaVersion: 1,
    id: plan.id,
    fps: plan.fps,
    style: plan.style,
    scenes,
  };
  if (plan.title !== undefined) result.title = plan.title;
  if (plan.captionSpeakers !== undefined)
    result.captionSpeakers = structuredClone(plan.captionSpeakers);
  if (Object.keys(audio).length > 0) result.audio = audio;
  return result;
}
