import { expect, it } from "vite-plus/test";
import { audioAutomationGain } from "./audio-automation";
import { evaluateZoomAnimation } from "./zoom-animation";

const linear = {
  keyframes: [
    { frame: 0, magnification: 1, pivot: { x: 0.2, y: 0.4 }, interpolation: "linear" as const },
    { frame: 10, magnification: 2, pivot: { x: 0.8, y: 0.6 }, interpolation: "hold" as const },
  ],
};

it("evaluates fixed, linear, multi-keyframe, curved and hold zoom segments", () => {
  expect(
    evaluateZoomAnimation({ keyframes: [{ ...linear.keyframes[0], interpolation: "hold" }] }, 8),
  ).toEqual({ magnification: 1, pivot: { x: 0.2, y: 0.4 } });
  expect(evaluateZoomAnimation(linear, 5)).toEqual({
    magnification: 1.5,
    pivot: { x: 0.5, y: 0.5 },
  });
  expect(
    evaluateZoomAnimation(
      {
        keyframes: [
          linear.keyframes[0],
          { frame: 5, magnification: 1.5, pivot: { x: 0.5, y: 0.5 }, interpolation: "hold" },
          linear.keyframes[1],
        ],
      },
      8,
    ),
  ).toEqual({ magnification: 1.5, pivot: { x: 0.5, y: 0.5 } });
  expect(
    evaluateZoomAnimation(
      {
        keyframes: [
          { ...linear.keyframes[0], interpolation: "curve" as const, curve: 1 },
          linear.keyframes[1],
        ],
      },
      5,
    )?.magnification,
  ).toBeCloseTo(1.0625);
  expect(
    evaluateZoomAnimation(
      {
        keyframes: [
          { ...linear.keyframes[0], interpolation: "hold" as const },
          linear.keyframes[1],
        ],
      },
      9,
    )?.magnification,
  ).toBe(1);
});

it("clamps outside the clip-local keyframe range and rejects invalid frame requests", () => {
  expect(evaluateZoomAnimation(linear, -1)).toEqual({
    magnification: 1,
    pivot: { x: 0.2, y: 0.4 },
  });
  expect(evaluateZoomAnimation(linear, 12)).toEqual({
    magnification: 2,
    pivot: { x: 0.8, y: 0.6 },
  });
  expect(() => evaluateZoomAnimation(linear, 1.5)).toThrow(/整数フレーム/);
  expect(() => evaluateZoomAnimation(linear, Number.NaN)).toThrow(/整数フレーム/);
});

it("keeps the browser-embedded audio evaluator self-contained", () => {
  const embedded = new Function(`return (${audioAutomationGain.toString()})`)() as typeof audioAutomationGain;
  expect(embedded([
    { frame: 0, value: 0, interpolation: "linear" },
    { frame: 10, value: 1, interpolation: "linear" },
  ], 5)).toBe(0.5);
});
