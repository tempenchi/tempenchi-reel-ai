import { expect, it } from "vite-plus/test";
import {
  clampCaptionPlacement,
  measuredCaptionPlacement,
  textWithLineBreaks,
} from "./caption-layout";

it("keeps a caption's measured box inside the canvas while preserving width", () => {
  expect(
    clampCaptionPlacement(
      { mode: "center", x: 1.2, y: -0.2, width: 0.9, lineBreaks: [2] },
      { width: 0.9, height: 0.3 },
    ),
  ).toEqual({ mode: "center", x: 0.55, y: 0.15, width: 0.9, lineBreaks: [2] });
});

it("converts a measured legacy caption box to normalized center coordinates", () => {
  expect(
    measuredCaptionPlacement(
      { left: 400, top: 760, width: 1120, height: 120 },
      { width: 1920, height: 1080 },
    ),
  ).toEqual({
    mode: "center",
    x: 0.5,
    y: 0.7592592592592593,
    width: 0.5833333333333334,
    lineBreaks: [],
  });
});

it("keeps an explicit text-area width while constraining its full footprint", () => {
  expect(
    clampCaptionPlacement(
      { mode: "center", x: 0.9, y: 0.5, width: 0.8, lineBreaks: [2, 4] },
      { width: 0.4, height: 0.2 },
    ),
  ).toEqual({ mode: "center", x: 0.6, y: 0.5, width: 0.8, lineBreaks: [2, 4] });
});

it("clamps numeric placement and width to the canvas", () => {
  expect(
    clampCaptionPlacement(
      { mode: "center", x: 0.9, y: 1.2, width: 1.4, lineBreaks: [] },
      { width: 1, height: 0.2 },
    ),
  ).toEqual({ mode: "center", x: 0.5, y: 0.9, width: 1, lineBreaks: [] });
});

it("inserts manual line breaks by Unicode code point index", () => {
  expect(textWithLineBreaks("旅🚃", [1])).toBe("旅\n🚃");
});

it("rejects a caption box that cannot fit on the canvas", () => {
  expect(() =>
    clampCaptionPlacement(
      { mode: "center", x: 0.5, y: 0.5, width: 0.8, lineBreaks: [] },
      { width: 0.8, height: 1.01 },
    ),
  ).toThrow(/表示枠がキャンバスに収まりません/);
  expect(() =>
    clampCaptionPlacement(
      { mode: "center", x: 0.5, y: 0.5, width: 0.8, lineBreaks: [] },
      { width: 1.01, height: 0.4 },
    ),
  ).toThrow(/表示枠がキャンバスに収まりません/);
});
