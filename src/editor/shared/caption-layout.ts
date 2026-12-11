import type { CaptionPlacementV2 } from "./edit-plan-v2.js";

export interface CaptionBoxMetrics {
  width: number;
  height: number;
}

/** Clamp a measured or edited caption box to the visible canvas. Coordinates are normalized. */
export function clampCaptionPlacement(
  placement: Extract<CaptionPlacementV2, { mode: "center" }>,
  box: CaptionBoxMetrics,
): Extract<CaptionPlacementV2, { mode: "center" }> {
  if (
    !Number.isFinite(box.width) ||
    !Number.isFinite(box.height) ||
    box.width <= 0 ||
    box.height <= 0 ||
    box.width > 1 ||
    box.height > 1
  ) {
    throw new RangeError("字幕の表示枠がキャンバスに収まりません");
  }
  if (!Number.isFinite(placement.width) || placement.width <= 0) {
    throw new RangeError("字幕のテキスト領域幅が不正です");
  }
  if (!Number.isFinite(placement.x) || !Number.isFinite(placement.y)) {
    throw new RangeError("字幕の中心位置が不正です");
  }
  const width = Math.min(1, placement.width);
  const horizontalFootprint = Math.max(width, box.width);
  return {
    ...placement,
    width,
    x: Math.min(1 - horizontalFootprint / 2, Math.max(horizontalFootprint / 2, placement.x)),
    y: Math.min(1 - box.height / 2, Math.max(box.height / 2, placement.y)),
  };
}

/** Convert a legacy caption's measured viewport box to explicit normalized placement. */
export function measuredCaptionPlacement(
  rect: { left: number; top: number; width: number; height: number },
  canvas: { width: number; height: number },
  lineBreaks: number[] = [],
): Extract<CaptionPlacementV2, { mode: "center" }> {
  if (canvas.width <= 0 || canvas.height <= 0)
    throw new RangeError("字幕の表示領域を測定できません");
  return clampCaptionPlacement(
    {
      mode: "center",
      x: (rect.left + rect.width / 2) / canvas.width,
      y: (rect.top + rect.height / 2) / canvas.height,
      width: rect.width / canvas.width,
      lineBreaks,
    },
    { width: rect.width / canvas.width, height: rect.height / canvas.height },
  );
}

export function textWithLineBreaks(text: string, lineBreaks: readonly number[]): string {
  const breaks = new Set(lineBreaks);
  return [...text]
    .map((character, index) => `${breaks.has(index) ? "\n" : ""}${character}`)
    .join("");
}
