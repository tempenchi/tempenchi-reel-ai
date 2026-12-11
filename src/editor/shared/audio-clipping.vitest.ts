import { expect, it } from "vite-plus/test";
import { parseV2, type EditPlanV2 } from "./edit-plan-v2";
import { hasPotentialAudioClipping } from "./audio-clipping";

interface AudioTrackInput {
  id: string;
  visible?: boolean;
  locked?: boolean;
  gain?: number;
  muted?: boolean;
}

interface AudioItemInput {
  id: string;
  trackId?: string;
  startFrame?: number;
  durationFrames?: number;
  gain?: number;
  gainPoints?: Array<{ frame: number; value: number; interpolation: "linear" | "hold" | "curve" }>;
  fadeInFrames?: number;
  fadeOutFrames?: number;
}

function planWithAudio(
  audioTracks: AudioTrackInput[],
  audioItems: AudioItemInput[],
  otherItems: Array<Record<string, unknown>> = [],
  otherTracks: Array<Record<string, unknown>> = [],
): EditPlanV2 {
  return parseV2({
    schemaVersion: 2,
    id: "audio-clipping",
    fps: 30,
    style: "default",
    tracks: [
      ...audioTracks.map((track, order) => ({
        id: track.id,
        type: "audio",
        order,
        visible: track.visible ?? true,
        locked: track.locked ?? false,
        gain: track.gain ?? 1,
        muted: track.muted ?? false,
      })),
      ...otherTracks.map((track, index) => ({ order: audioTracks.length + index, ...track })),
    ],
    items: [
      ...audioItems.map((item) => ({
        id: item.id,
        trackId: item.trackId ?? "audio",
        type: "audio",
        asset: "assets/audio.wav",
        sourceStartFrame: 0,
        startFrame: item.startFrame ?? 0,
        durationFrames: item.durationFrames ?? 30,
        settings: {
          gain: item.gain ?? 1,
          ...(item.gainPoints === undefined ? {} : { gainPoints: item.gainPoints }),
          ...(item.fadeInFrames === undefined ? {} : { fadeInFrames: item.fadeInFrames }),
          ...(item.fadeOutFrames === undefined ? {} : { fadeOutFrames: item.fadeOutFrames }),
        },
      })),
      ...otherItems,
    ],
  });
}

it("warns for overlapping audible audio levels", () => {
  const plan = planWithAudio(
    [{ id: "audio" }, { id: "second-audio" }],
    [
      { id: "first", gain: 0.6 },
      { id: "second", trackId: "second-audio", gain: 0.6, gainPoints: [] },
    ],
  );

  expect(hasPotentialAudioClipping(plan)).toBe(true);
});

it("warns when a single item's effective peak exceeds one", () => {
  const plan = planWithAudio([{ id: "audio" }], [{ id: "loud-item", gain: 1.1 }]);

  expect(hasPotentialAudioClipping(plan)).toBe(true);
});

it("does not combine audio items in separate intervals", () => {
  const plan = planWithAudio(
    [{ id: "audio" }],
    [
      { id: "first", startFrame: 0, durationFrames: 30, gain: 0.8 },
      { id: "second", startFrame: 30, durationFrames: 30, gain: 0.8 },
    ],
  );

  expect(hasPotentialAudioClipping(plan)).toBe(false);
});

it("treats touching intervals as non-overlapping", () => {
  const plan = planWithAudio(
    [{ id: "audio" }],
    [
      { id: "first", startFrame: 0, durationFrames: 30, gain: 1 },
      { id: "second", startFrame: 30, durationFrames: 30, gain: 1 },
    ],
  );

  expect(hasPotentialAudioClipping(plan)).toBe(false);
});

it("does not warn when overlapping peaks total exactly one", () => {
  const plan = planWithAudio(
    [{ id: "audio" }, { id: "second-audio" }],
    [
      { id: "first", gain: 0.4 },
      { id: "second", trackId: "second-audio", gain: 0.6 },
    ],
  );

  expect(hasPotentialAudioClipping(plan)).toBe(false);
});

it("does not warn for decimal gains that round slightly above one in binary", () => {
  const plan = planWithAudio(
    [{ id: "audio-one" }, { id: "audio-two" }, { id: "audio-three" }, { id: "audio-four" }],
    [
      { id: "first", trackId: "audio-one", gain: 0.2 },
      { id: "second", trackId: "audio-two", gain: 0.4 },
      { id: "third", trackId: "audio-three", gain: 0.3 },
      { id: "fourth", trackId: "audio-four", gain: 0.1 },
    ],
  );

  expect(hasPotentialAudioClipping(plan)).toBe(false);
});

it("warns for a representable aggregate that is slightly above one", () => {
  const plan = planWithAudio(
    [{ id: "audio-one" }, { id: "audio-two" }],
    [
      { id: "first", trackId: "audio-one", gain: 0.5 },
      { id: "second", trackId: "audio-two", gain: 0.5000000000000002 },
    ],
  );

  expect(hasPotentialAudioClipping(plan)).toBe(true);
});

it("multiplies track and clip gain", () => {
  const plan = planWithAudio(
    [{ id: "audio", gain: 0.5 }, { id: "second-audio" }],
    [
      { id: "first", gain: 0.8 },
      { id: "second", trackId: "second-audio", gain: 0.7 },
    ],
  );

  expect(hasPotentialAudioClipping(plan)).toBe(true);
});

it("uses the maximum automation point and ignores attenuating fades", () => {
  const plan = planWithAudio(
    [{ id: "audio" }, { id: "second-audio" }],
    [
      {
        id: "automated",
        gainPoints: [
          { frame: 0, value: 0.2, interpolation: "linear" },
          { frame: 20, value: 0.8, interpolation: "curve" },
        ],
        fadeInFrames: 10,
        fadeOutFrames: 10,
      },
      { id: "second", trackId: "second-audio", gain: 0.3 },
    ],
  );

  expect(hasPotentialAudioClipping(plan)).toBe(true);
});

it("excludes hidden, muted, and zero-gain tracks and items", () => {
  const plan = planWithAudio(
    [
      { id: "hidden", visible: false, gain: 2 },
      { id: "muted", muted: true, gain: 2 },
      { id: "zero-track", gain: 0 },
      { id: "audio", gain: Number.MAX_VALUE },
    ],
    [
      { id: "hidden-item", trackId: "hidden", gain: 2 },
      { id: "muted-item", trackId: "muted", gain: 2 },
      { id: "zero-track-item", trackId: "zero-track", gain: 2 },
      { id: "zero-clip-item", trackId: "audio", gain: 0 },
      {
        id: "zero-automation-item",
        trackId: "audio",
        gain: Number.MAX_VALUE,
        gainPoints: [{ frame: 0, value: 0, interpolation: "linear" }],
      },
    ],
  );

  expect(hasPotentialAudioClipping(plan)).toBe(false);
});

it("includes locked audio and does not depend on preview-only solo state", () => {
  const plan = planWithAudio(
    [{ id: "audio", locked: true }, { id: "second-audio" }],
    [
      { id: "first", gain: 0.6 },
      { id: "second", trackId: "second-audio", gain: 0.6 },
    ],
  );

  expect(hasPotentialAudioClipping(plan)).toBe(true);
});

it("does not count video source audio metadata in addition to audio items", () => {
  const plan = planWithAudio(
    [{ id: "audio" }],
    [{ id: "audio-item", gain: 0.6 }],
    [
      {
        id: "linked-video",
        trackId: "video",
        type: "video",
        asset: "assets/linked.mp4",
        sourceStartFrame: 0,
        startFrame: 0,
        durationFrames: 30,
        settings: {
          framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
          sourceAudio: { hasAudio: true, gain: 10 },
        },
      },
    ],
    [{ id: "video", type: "video", visible: true, locked: false }],
  );

  expect(hasPotentialAudioClipping(plan)).toBe(false);
});

it("warns before overflow when finite gains multiply to Infinity", () => {
  const plan = planWithAudio(
    [{ id: "audio", gain: Number.MAX_VALUE }],
    [{ id: "extreme", gain: Number.MAX_VALUE }],
  );

  expect(hasPotentialAudioClipping(plan)).toBe(true);
});

it("does not multiply when a factor is zero, even with extreme other gains", () => {
  const plan = planWithAudio(
    [{ id: "audio", gain: 0 }],
    [{ id: "extreme", gain: Number.MAX_VALUE }],
  );

  expect(hasPotentialAudioClipping(plan)).toBe(false);
});

it("returns false for plans without audible audio items", () => {
  const plan: EditPlanV2 = planWithAudio(
    [{ id: "muted", muted: true }],
    [{ id: "muted-item", trackId: "muted" }],
  );

  expect(hasPotentialAudioClipping(plan)).toBe(false);
});
