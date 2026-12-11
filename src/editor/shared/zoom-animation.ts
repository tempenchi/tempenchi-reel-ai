import { audioAutomationGain } from "./audio-automation.js";
import type { ZoomAnimationV2, ZoomKeyframeV2 } from "./edit-plan-v2.js";

export interface EvaluatedZoom {
  magnification: number;
  pivot: { x: number; y: number };
}

/** Evaluate magnification and viewport-local pivot with audio automation's segment rules. */
export function evaluateZoomAnimation(
  animation: ZoomAnimationV2,
  frame: number,
): EvaluatedZoom | undefined {
  if (!Number.isSafeInteger(frame)) throw new RangeError("ズーム評価位置は整数フレームが必要です");
  const { keyframes } = animation;
  if (keyframes.length === 0) return undefined;
  const first = keyframes[0]!;
  if (frame <= first.frame)
    return { magnification: first.magnification, pivot: { ...first.pivot } };
  for (let index = 0; index < keyframes.length - 1; index += 1) {
    const left = keyframes[index]!;
    const right = keyframes[index + 1]!;
    if (frame === left.frame)
      return { magnification: left.magnification, pivot: { ...left.pivot } };
    if (frame >= right.frame) continue;
    if (left.interpolation === "hold")
      return { magnification: left.magnification, pivot: { ...left.pivot } };
    const shaped = audioAutomationGain(
      [
        {
          frame: left.frame,
          value: 0,
          interpolation: left.interpolation,
          ...(left.curve === undefined ? {} : { curve: left.curve }),
        },
        { frame: right.frame, value: 1, interpolation: "linear" },
      ],
      frame,
    );
    const mix = (a: number, b: number) => a + (b - a) * shaped;
    return {
      magnification: mix(left.magnification, right.magnification),
      pivot: { x: mix(left.pivot.x, right.pivot.x), y: mix(left.pivot.y, right.pivot.y) },
    };
  }
  const last = keyframes.at(-1)!;
  return { magnification: last.magnification, pivot: { ...last.pivot } };
}

/** Crop a clip-local zoom animation and rebase its keyframes to the retained range. */
export function trimZoomAnimation(
  animation: ZoomAnimationV2,
  sourceStartOffset: number,
  durationFrames: number,
): ZoomAnimationV2 {
  const sourceEndFrame = sourceStartOffset + durationFrames;
  let keyframes = animation.keyframes;

  if (sourceStartOffset !== 0) {
    const exactStart = keyframes.find((point) => point.frame === sourceStartOffset);
    const first = keyframes[0]!;
    const left = [...keyframes].reverse().find((point) => point.frame < sourceStartOffset);
    const right = keyframes.find((point) => point.frame > sourceStartOffset);
    if (!exactStart && left?.interpolation === "curve" && right) {
      const bakeEndFrame = Math.min(right.frame, sourceEndFrame);
      const retainedFrames = bakeEndFrame - sourceStartOffset;
      const remainingKeyframes =
        right.frame <= sourceEndFrame
          ? keyframes.filter((point) => point.frame > right.frame).length
          : 0;
      // shortcut: curved trims needing over 512 keys are rejected; add curve-phase support to the plan format to remove this limit.
      if (retainedFrames + 1 + remainingKeyframes > 512) {
        throw new Error("曲線ズームの素材トリム後に必要なキーフレームが512個を超えます。");
      }
      const start = evaluateZoomAnimation(animation, sourceStartOffset)!;
      const baked: ZoomKeyframeV2[] = [{ frame: 0, ...start, interpolation: "hold" }];
      for (let frame = sourceStartOffset + 1; frame <= bakeEndFrame; frame += 1) {
        const evaluated = evaluateZoomAnimation(animation, frame)!;
        baked.push({
          frame: frame - sourceStartOffset,
          magnification: evaluated.magnification,
          pivot: evaluated.pivot,
          interpolation: frame === right.frame ? right.interpolation : "hold",
          ...(frame === right.frame && right.curve !== undefined ? { curve: right.curve } : {}),
        });
      }
      keyframes = [
        ...baked,
        ...(right.frame <= sourceEndFrame
          ? keyframes
              .filter((point) => point.frame > right.frame)
              .map((point) => ({ ...point, frame: point.frame - sourceStartOffset }))
          : []),
      ];
    } else {
      const start = exactStart ?? {
        frame: 0,
        ...evaluateZoomAnimation(animation, sourceStartOffset)!,
        interpolation: sourceStartOffset < first.frame ? ("hold" as const) : left!.interpolation,
        ...(sourceStartOffset >= first.frame && left?.curve !== undefined
          ? { curve: left.curve }
          : {}),
      };
      keyframes = [
        { ...start, frame: 0 },
        ...keyframes
          .filter((point) => point.frame > sourceStartOffset)
          .map((point) => ({ ...point, frame: point.frame - sourceStartOffset })),
      ];
    }
  }

  if (animation.keyframes.some((point) => point.frame > sourceEndFrame)) {
    keyframes = keyframes.filter((point) => point.frame <= durationFrames);
    if (keyframes.length === 0) {
      keyframes.push({ ...animation.keyframes[0]!, frame: 0 });
    }
    if (keyframes.at(-1)!.frame < durationFrames) {
      const evaluated = evaluateZoomAnimation(animation, sourceEndFrame)!;
      keyframes.push({
        frame: durationFrames,
        magnification: evaluated.magnification,
        pivot: evaluated.pivot,
        interpolation: "hold",
      });
    }
  }

  return { keyframes };
}
