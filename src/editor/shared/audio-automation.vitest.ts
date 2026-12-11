import { expect, it } from "vite-plus/test";
import {
  audioAutomationGain,
  hyperFramesAutomationPointCount,
  toHyperFramesAutomation,
} from "./audio-automation";
import type { AudioGainPointV2 } from "./edit-plan-v2";

const points: AudioGainPointV2[] = [
  { frame: 10, value: 1, interpolation: "linear" },
  { frame: 20, value: 0.5, interpolation: "curve", curve: 0.5 },
  { frame: 30, value: 0.25, interpolation: "hold" },
  { frame: 40, value: 0.75, interpolation: "linear" },
];

it("holds endpoint values and evaluates linear, curved, and hold segments", () => {
  expect(audioAutomationGain([], 15)).toBe(1);
  expect(audioAutomationGain([{ frame: 10, value: 0.4, interpolation: "linear" }], 25)).toBe(0.4);
  expect(audioAutomationGain(points, 0)).toBe(1);
  expect(audioAutomationGain(points, 15)).toBe(0.75);
  expect(audioAutomationGain(points, 25)).toBeCloseTo(0.5 + (0.25 - 0.5) * 0.5 ** 2);
  expect(audioAutomationGain(points, 29.999)).toBeCloseTo(0.25);
  expect(audioAutomationGain(points, 39.999)).toBe(0.25);
  expect(audioAutomationGain(points, 40)).toBe(0.75);
  expect(audioAutomationGain(points, 100)).toBe(0.75);
});

it("expands hold segments into distinct HyperFrames points and keeps curve interpolation", () => {
  expect(hyperFramesAutomationPointCount(points)).toBe(5);
  expect(toHyperFramesAutomation(points, 30)).toEqual({
    version: 1,
    lanes: [
      {
        target: "volume",
        points: [
          { t: 10 / 30, v: 1 },
          { t: 20 / 30, v: 0.5, curve: 0.5 },
          { t: 30 / 30, v: 0.25 },
          { t: 40 / 30 - 0.000001, v: 0.25 },
          { t: 40 / 30, v: 0.75 },
        ],
      },
    ],
  });
  expect(toHyperFramesAutomation([], 30)).toBeUndefined();
});

it("rejects hold expansion above HyperFrames' 512 point limit", () => {
  const points: AudioGainPointV2[] = Array.from({ length: 257 }, (_, frame) => ({
    frame,
    value: 1,
    interpolation: frame === 256 ? "linear" : "hold",
  }));
  expect(hyperFramesAutomationPointCount(points)).toBe(513);
  expect(() => toHyperFramesAutomation(points, 30)).toThrow(/512個以下/);
});
