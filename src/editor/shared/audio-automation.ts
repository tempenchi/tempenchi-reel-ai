import type { AudioGainPointV2 } from "./edit-plan-v2.js";

/** Evaluate clip-local gain points using HyperFrames' interpolation; the renderer embeds this self-contained function. */
export function audioAutomationGain(points: readonly AudioGainPointV2[], frame: number): number {
  if (points.length === 0) return 1;
  const first = points[0]!;
  if (frame <= first.frame) return first.value;

  for (let index = 0; index < points.length - 1; index += 1) {
    const left = points[index]!;
    const right = points[index + 1]!;
    if (frame === left.frame) return left.value;
    if (frame >= right.frame) continue;
    if (left.interpolation === "hold") return left.value;
    const progress = (frame - left.frame) / (right.frame - left.frame);
    const shapedProgress =
      left.interpolation === "curve" ? progress ** (2 ** (2 * (left.curve ?? 0))) : progress;
    return left.value + (right.value - left.value) * shapedProgress;
  }

  return points.at(-1)!.value;
}

/** Count points after expanding hold segments into a one-microsecond step. */
export function hyperFramesAutomationPointCount(points: readonly AudioGainPointV2[]): number {
  return (
    points.length + points.slice(0, -1).filter((point) => point.interpolation === "hold").length
  );
}

/** Convert frame points to HyperFrames' clip-local seconds-based automation format. */
export function toHyperFramesAutomation(
  points: readonly AudioGainPointV2[],
  fps: number,
):
  | {
      version: 1;
      lanes: Array<{ target: "volume"; points: Array<{ t: number; v: number; curve?: number }> }>;
    }
  | undefined {
  if (points.length === 0) return undefined;
  if (!Number.isFinite(fps) || fps <= 0)
    throw new RangeError("fpsは正の有限値である必要があります");
  const pointCount = hyperFramesAutomationPointCount(points);
  if (pointCount > 512)
    throw new RangeError("HyperFramesの自動化ポイントは512個以下にしてください");

  const expanded: Array<{ t: number; v: number; curve?: number }> = [];
  points.forEach((point, index) => {
    const time = point.frame / fps;
    const pointValue: { t: number; v: number; curve?: number } = {
      t: time,
      v: point.value,
      ...(point.interpolation === "curve" ? { curve: point.curve ?? 0 } : {}),
    };
    expanded.push(pointValue);

    const next = points[index + 1];
    if (next && point.interpolation === "hold") {
      const nextTime = next.frame / fps;
      const epsilon = Math.min(0.000001, (nextTime - time) / 2);
      const holdEndTime = nextTime - epsilon;
      if (holdEndTime <= time) throw new RangeError("hold区間をHyperFramesへ安全に変換できません");
      expanded.push({ t: holdEndTime, v: point.value });
    }
  });

  if (
    expanded.length !== pointCount ||
    expanded.some((point, index) => index > 0 && point.t <= expanded[index - 1]!.t)
  ) {
    throw new RangeError("HyperFramesの自動化ポイント時刻は重複できません");
  }

  return { version: 1, lanes: [{ target: "volume", points: expanded }] };
}
