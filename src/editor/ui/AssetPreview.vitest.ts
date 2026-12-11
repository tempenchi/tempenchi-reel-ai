import { flushSync, mount, unmount } from "svelte";
import { expect, it } from "vite-plus/test";
import type { AssetCatalogEntry, AssetMetadata } from "../shared/asset-types";
import AssetPreview from "./AssetPreview.svelte";

function render(
  entry: AssetCatalogEntry,
  options: {
    token?: string;
    metadata?: AssetMetadata;
    metadataLoading?: boolean;
    metadataError?: string;
    onRetryMetadata?: () => void;
  } = {},
) {
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(AssetPreview, {
    target,
    props: { entry, ...options, onReturnToTimeline: () => {} },
  });
  flushSync();
  return {
    target,
    dispose() {
      unmount(app);
      target.remove();
    },
  };
}

it("previews a video from the same-origin encoded asset route with native controls", () => {
  const view = render({
    asset: "assets/travel day/station.mp4",
    kind: "video",
    extension: ".mp4",
  });
  const video = view.target.querySelector<HTMLVideoElement>("[data-testid='asset-video']");

  expect(video).not.toBeNull();
  expect(view.target.querySelector("[data-testid='asset-preview-seek']")).not.toBeNull();
  expect(video?.controls).toBe(true);
  expect(video?.preload).toBe("metadata");
  expect(new URL(video!.src).origin).toBe(window.location.origin);
  expect(new URL(video!.src).pathname).toBe("/assets/travel%20day/station.mp4");
  expect(view.target.textContent).toContain("タイムラインの再生位置とは連動しません");

  video!.dispatchEvent(new Event("loadedmetadata"));
  flushSync();
  expect(view.target.querySelector('[role="status"]')).toBeNull();
  view.dispose();
});

it("previews images and audio through their native media elements", () => {
  const image = render({ asset: "assets/map.webp", kind: "image", extension: ".webp" });
  expect(image.target.querySelector<HTMLImageElement>("[data-testid='asset-image']")?.alt).toBe(
    "assets/map.webp",
  );
  expect(image.target.querySelector("[data-testid='asset-preview-seek']")).toBeNull();
  image.target.querySelector("img")!.dispatchEvent(new Event("load"));
  flushSync();
  expect(image.target.querySelector('[role="status"]')).toBeNull();
  image.dispose();

  const audio = render({ asset: "assets/narration.wav", kind: "audio", extension: ".wav" });
  const player = audio.target.querySelector<HTMLAudioElement>("[data-testid='asset-audio']");
  expect(player?.controls).toBe(true);
  expect(player?.preload).toBe("metadata");
  expect(player?.getAttribute("aria-label")).toBe("assets/narration.wav");
  expect(audio.target.querySelector("[data-testid='asset-preview-seek']")).not.toBeNull();
  audio.dispose();
});

it("seeks media with the visible range and follows native playback time", () => {
  const view = render({ asset: "assets/clip.mp4", kind: "video", extension: ".mp4" });
  const video = view.target.querySelector<HTMLVideoElement>("[data-testid='asset-video']")!;
  Object.defineProperty(video, "duration", { configurable: true, value: 15 });
  Object.defineProperty(video, "currentTime", { configurable: true, writable: true, value: 0 });
  video.dispatchEvent(new Event("loadedmetadata"));
  flushSync();

  const seek = view.target.querySelector<HTMLInputElement>("[data-testid='asset-preview-seek']")!;
  expect(seek.disabled).toBe(false);
  expect(seek.max).toBe("15");
  seek.value = "6.5";
  seek.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(video.currentTime).toBe(6.5);
  expect(seek.value).toBe("6.5");

  video.currentTime = 8;
  video.dispatchEvent(new Event("timeupdate"));
  flushSync();
  expect(seek.value).toBe("8");
  view.dispose();

  const audio = render({ asset: "assets/narration.wav", kind: "audio", extension: ".wav" });
  const player = audio.target.querySelector<HTMLAudioElement>("[data-testid='asset-audio']")!;
  Object.defineProperty(player, "duration", { configurable: true, value: 12 });
  Object.defineProperty(player, "currentTime", { configurable: true, writable: true, value: 0 });
  player.dispatchEvent(new Event("loadedmetadata"));
  flushSync();
  const audioSeek = audio.target.querySelector<HTMLInputElement>(
    "[data-testid='asset-preview-seek']",
  )!;
  audioSeek.value = "3.2";
  audioSeek.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(player.currentTime).toBe(3.2);
  audio.dispose();

  const unavailable = render({
    asset: "assets/unknown-duration.mp4",
    kind: "video",
    extension: ".mp4",
  });
  unavailable.target.querySelector("video")!.dispatchEvent(new Event("loadedmetadata"));
  flushSync();
  expect(
    unavailable.target.querySelector<HTMLInputElement>("[data-testid='asset-preview-seek']")
      ?.disabled,
  ).toBe(true);
  unavailable.dispose();
});

it("keeps the source video attached while retrying a failed proxy", async () => {
  const originalFetch = globalThis.fetch;
  let releaseRetry: ((response: Response) => void) | undefined;
  let calls = 0;
  globalThis.fetch = (() => {
    calls += 1;
    if (calls === 1) {
      return Promise.resolve({
        ok: true,
        json: async () => ({ state: "failed", error: "encode failed" }),
      } as Response);
    }
    return new Promise<Response>((resolve) => {
      releaseRetry = resolve;
    });
  }) as typeof fetch;

  try {
    const view = render(
      { asset: "assets/clip.mp4", kind: "video", extension: ".mp4" },
      { token: "test-token" },
    );
    const video = view.target.querySelector<HTMLVideoElement>("[data-testid='asset-video']")!;
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
    const source = new URL("/assets/clip.mp4", window.location.origin).href;
    expect(video.src).toBe(source);
    video.currentTime = 7.25;

    view.target.querySelector<HTMLButtonElement>(".asset-proxy-status button")!.click();
    flushSync();
    expect(video.src).toBe(source);
    expect(video.currentTime).toBe(7.25);
    releaseRetry!({ ok: true, json: async () => ({ state: "processing" }) } as Response);
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
    view.dispose();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

it("shows an error when the browser cannot load an asset", () => {
  const view = render({ asset: "assets/unknown.mkv", kind: "video", extension: ".mkv" });
  view.target.querySelector("video")!.dispatchEvent(new Event("error"));
  flushSync();

  expect(view.target.querySelector('[data-testid="asset-preview-error"]')?.textContent).toContain(
    "ブラウザーでプレビューできません",
  );
  view.dispose();
});

it("shows media metadata appropriate to each asset kind", () => {
  const video = render(
    { asset: "assets/clip.mp4", kind: "video", extension: ".mp4" },
    {
      metadata: {
        asset: "assets/clip.mp4",
        kind: "video",
        extension: ".mp4",
        durationSeconds: 12.5,
        width: 1920,
        height: 1080,
        hasAudio: true,
      },
    },
  );
  expect(video.target.querySelector('[data-testid="asset-metadata"]')?.textContent).toContain(
    "尺 12.5 秒",
  );
  expect(video.target.querySelector('[data-testid="asset-metadata"]')?.textContent).toContain(
    "1920 × 1080 px",
  );
  expect(video.target.querySelector('[data-testid="asset-metadata"]')?.textContent).toContain(
    "形式 MP4",
  );
  video.dispose();

  const audio = render(
    { asset: "assets/voice.wav", kind: "audio", extension: ".wav" },
    {
      metadata: {
        asset: "assets/voice.wav",
        kind: "audio",
        extension: ".wav",
        durationSeconds: 3,
      },
    },
  );
  const audioFacts = audio.target.querySelector('[data-testid="asset-metadata"]')?.textContent;
  expect(audioFacts).toContain("尺 3 秒");
  expect(audioFacts).toContain("形式 WAV");
  expect(audioFacts).not.toContain("px");
  audio.dispose();

  const image = render(
    { asset: "assets/map.webp", kind: "image", extension: ".webp" },
    {
      metadata: {
        asset: "assets/map.webp",
        kind: "image",
        extension: ".webp",
        width: 1280,
        height: 720,
      },
    },
  );
  const imageFacts = image.target.querySelector('[data-testid="asset-metadata"]')?.textContent;
  expect(imageFacts).toContain("1280 × 720 px");
  expect(imageFacts).toContain("形式 WEBP");
  expect(imageFacts).not.toContain("尺");
  image.dispose();
});

it("keeps media preview active when metadata fails and allows retry", () => {
  let retryCalls = 0;
  const view = render(
    { asset: "assets/clip.mp4", kind: "video", extension: ".mp4" },
    { metadataError: "素材情報APIに接続できません", onRetryMetadata: () => (retryCalls += 1) },
  );

  expect(view.target.querySelector("[data-testid='asset-video']")).not.toBeNull();
  expect(
    view.target.querySelector("[data-testid='asset-metadata'] [role='alert']")?.textContent,
  ).toContain("素材情報APIに接続できません");
  view.target.querySelector<HTMLButtonElement>("[data-testid='retry-asset-metadata']")!.click();
  expect(retryCalls).toBe(1);
  view.dispose();
});

it("pauses and releases native media when switching away from an asset preview", () => {
  const originalPause = HTMLMediaElement.prototype.pause;
  const originalLoad = HTMLMediaElement.prototype.load;
  let pauseCalls = 0;
  let loadCalls = 0;
  HTMLMediaElement.prototype.pause = () => {
    pauseCalls += 1;
  };
  HTMLMediaElement.prototype.load = () => {
    loadCalls += 1;
  };

  try {
    const view = render({ asset: "assets/clip.mp4", kind: "video", extension: ".mp4" });
    view.dispose();
    expect(pauseCalls).toBe(1);
    expect(loadCalls).toBe(1);
  } finally {
    HTMLMediaElement.prototype.pause = originalPause;
    HTMLMediaElement.prototype.load = originalLoad;
  }
});
