import { flushSync, mount, unmount } from "svelte";
import { expect, it, vi } from "vite-plus/test";
import type { AssetCatalog, AssetCatalogEntry, AssetMetadata } from "../shared/asset-types";
import {
  migrateV1,
  parseV2,
  type CaptionPlacementV2,
  type EditPlanV2,
} from "../shared/edit-plan-v2";
import { developmentNotice } from "./editor-bootstrap";
import type { AssetImportFileResult, EditorAssetApi } from "./editor-asset-api";
import {
  EditorVoiceApiError,
  type EditorVoiceApi,
  type VoicePlanSnapshot,
} from "./editor-voice-api";
import App from "./App.svelte";
import {
  EditorPlanApiError,
  type EditorPlanApi,
  type EditorPlanSnapshot,
  type EditorSession,
} from "./editor-plan-api";

const session: EditorSession = {
  projectId: "fixture-travel",
  origin: "http://localhost:4173",
  token: "a".repeat(48),
};

function samplePlan(title = "旅行動画"): EditPlanV2 {
  return parseV2({
    schemaVersion: 2,
    id: session.projectId,
    title,
    fps: 30,
    style: "default",
    tracks: [{ id: "captions", type: "caption", order: 0, visible: true, locked: false }],
    items: [
      {
        id: "caption-one",
        trackId: "captions",
        type: "caption",
        startFrame: 0,
        durationFrames: 30,
        settings: {
          text: "こんにちは",
          placement: { landscape: { mode: "legacy-v1" }, portrait: { mode: "legacy-v1" } },
        },
      },
    ],
  });
}

function sampleVideoPlan(): EditPlanV2 {
  return parseV2({
    schemaVersion: 2,
    id: session.projectId,
    title: "トリム検証",
    fps: 30,
    style: "default",
    tracks: [{ id: "video", type: "video", order: 0, visible: true, locked: false }],
    items: [
      {
        id: "video-one",
        trackId: "video",
        type: "video",
        asset: "assets/station.mp4",
        sourceStartFrame: 5,
        startFrame: 0,
        durationFrames: 30,
        settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
      },
    ],
  });
}

function sampleAudioPlan(): EditPlanV2 {
  return parseV2({
    schemaVersion: 2,
    id: session.projectId,
    title: "音声ソロ検証",
    fps: 30,
    style: "default",
    tracks: [
      { id: "music", type: "audio", order: 0, visible: true, locked: false, gain: 1, muted: false },
      { id: "voice", type: "audio", order: 1, visible: true, locked: false, gain: 1, muted: true },
      {
        id: "hidden",
        type: "audio",
        order: 2,
        visible: false,
        locked: false,
        gain: 1,
        muted: false,
      },
    ],
    items: [
      {
        id: "music-item",
        trackId: "music",
        type: "audio",
        asset: "assets/music.wav",
        sourceStartFrame: 0,
        startFrame: 0,
        durationFrames: 30,
        settings: { gain: 1 },
      },
    ],
  });
}

function snapshot(plan = samplePlan(), revision = "revision-1"): EditorPlanSnapshot {
  return { plan, revision, sourceSchemaVersion: 1, durationFrames: 30 };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 3; index += 1) {
    await Promise.resolve();
    flushSync();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function finishCaptionMeasurement(
  requestId: number,
  itemIds = ["caption-one"],
  boxHeight: number | Partial<Record<"landscape" | "portrait", number>> = 0.12,
): Promise<void> {
  await settle();
  for (const aspect of ["landscape", "portrait"] as const) {
    const frame = [...document.querySelectorAll<HTMLIFrameElement>("iframe")]
      .filter((candidate) => candidate.title === `字幕計測 ${aspect}`)
      .at(-1);
    if (!frame?.contentWindow)
      throw new Error(
        `${aspect}の字幕計測iframeが見つかりません: ${[...document.querySelectorAll<HTMLIFrameElement>("iframe")].map((candidate) => candidate.title).join(",")}`,
      );
    frame.dispatchEvent(new Event("load"));
    const aspectHeight = typeof boxHeight === "number" ? boxHeight : (boxHeight[aspect] ?? 0.12);
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        source: frame.contentWindow,
        data: {
          type: "video-studio-caption-plan-measured",
          requestId,
          aspect,
          measurements: Object.fromEntries(
            itemIds.map((itemId) => [
              itemId,
              {
                placement: {
                  mode: "center",
                  x: 0.5,
                  y: aspectHeight > 0.2 ? 0.94 : 0.9,
                  width: 0.8,
                  lineBreaks: [],
                },
                boxHeight: aspectHeight,
              },
            ]),
          ),
        },
      }),
    );
  }
  flushSync();
  await settle();
}

const emptyAssetCatalog: AssetCatalog = { assets: [], folders: ["assets"], truncated: false };
const unusedAssetImports = {
  prepareImport: async () => ({ ticket: "unused", files: [] as AssetImportFileResult[] }),
  uploadImportFile: async (): Promise<AssetImportFileResult> => {
    throw new Error("素材取り込みのテスト用応答がありません");
  },
};

function imageMetadata(asset: string, width: number): AssetMetadata {
  return {
    asset,
    kind: "image",
    extension: ".png",
    width,
    height: 300,
  };
}

function fallbackAssetMetadata(asset: string): AssetMetadata {
  const extension = `.${asset.split("/").at(-1)?.split(".").at(-1)?.toLowerCase() ?? ""}`;
  if ([".mp4", ".mov", ".webm", ".m4v", ".mkv"].includes(extension)) {
    return {
      asset,
      kind: "video",
      extension,
      durationSeconds: 10,
      width: 1920,
      height: 1080,
      hasAudio: false,
    };
  }
  if ([".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg"].includes(extension)) {
    return { asset, kind: "audio", extension, durationSeconds: 10 };
  }
  return { asset, kind: "image", extension, width: 640, height: 480 };
}

function render(
  api: EditorPlanApi,
  notice?: string,
  assetApi: EditorAssetApi = {
    ...unusedAssetImports,
    list: async () => emptyAssetCatalog,
    metadata: async (asset) => fallbackAssetMetadata(asset),
  },
  voiceApi: EditorVoiceApi = {
    catalog: async () => [],
    availability: async () => [],
    generate: async () => {
      throw new Error("音声生成APIが設定されていません");
    },
    adopt: async () => {
      throw new Error("音声採用APIが設定されていません");
    },
  },
  viewportWidth = 1280,
  flush = true,
) {
  const previousWidth = window.innerWidth;
  const previewMessages: Array<{
    type: string;
    frame?: number;
    trackIds?: string[];
    requestId?: number;
    itemId?: string;
    placement?: Extract<CaptionPlacementV2, { mode: "center" }>;
    text?: string;
  }> = [];
  Object.defineProperty(window, "innerWidth", { configurable: true, value: viewportWidth });
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(App, {
    target,
    props: {
      session,
      api,
      assetApi,
      voiceApi,
      notice,
      sendPreviewMessage: (_target, message) => previewMessages.push(message),
    },
  });
  if (flush) flushSync();
  return {
    target,
    previewMessages,
    async close() {
      unmount(app);
      target.remove();
      Object.defineProperty(window, "innerWidth", { configurable: true, value: previousWidth });
      window.dispatchEvent(new Event("resize"));
    },
  };
}

it("keeps audio solo temporary, supports multiple muted or hidden tracks, and syncs without rebuilding preview", async () => {
  const audioPlan = sampleAudioPlan();
  let previewRequests = 0;
  let saveRequests = 0;
  const api: EditorPlanApi = {
    load: async () => snapshot(audioPlan),
    save: async () => {
      saveRequests += 1;
      return snapshot(audioPlan);
    },
    preview: async () => {
      previewRequests += 1;
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();

  const soloMessages = () =>
    view.previewMessages.filter((message) => message.type === "video-studio-solo");
  expect(previewRequests).toBe(1);
  const iframe = view.target.querySelector("iframe");
  if (!iframe) throw new Error("プレビューiframeが見つかりません");
  iframe.dispatchEvent(new Event("load"));
  flushSync();
  expect(soloMessages().at(-1)?.trackIds).toEqual([]);

  view.target.querySelector<HTMLButtonElement>("[aria-label='ソロ: music']")?.click();
  view.target.querySelector<HTMLButtonElement>("[aria-label='ソロ: voice']")?.click();
  view.target.querySelector<HTMLButtonElement>("[aria-label='ソロ: hidden']")?.click();
  flushSync();
  expect(soloMessages().at(-1)?.trackIds).toEqual(["music", "voice", "hidden"]);
  expect(
    view.target
      .querySelector<HTMLButtonElement>("[aria-label='ソロ: voice']")
      ?.getAttribute("aria-pressed"),
  ).toBe("true");
  expect(
    view.target
      .querySelector<HTMLButtonElement>("[aria-label='ソロ: hidden']")
      ?.getAttribute("aria-pressed"),
  ).toBe("true");
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  expect(view.target.querySelector<HTMLButtonElement>(".save-button")?.disabled).toBe(true);
  expect(
    view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")?.disabled,
  ).toBe(true);
  expect(previewRequests).toBe(1);
  expect(saveRequests).toBe(0);

  view.target.querySelector<HTMLButtonElement>("[aria-label='ソロ: music']")?.click();
  view.target.querySelector<HTMLButtonElement>("[aria-label='ソロ: hidden']")?.click();
  flushSync();
  expect(soloMessages().at(-1)?.trackIds).toEqual(["voice"]);
  expect(
    view.target
      .querySelector<HTMLButtonElement>("[aria-label='ソロ: voice']")
      ?.getAttribute("aria-pressed"),
  ).toBe("true");
  view.target.querySelector<HTMLButtonElement>("[aria-label='ソロ: voice']")?.click();
  flushSync();
  expect(soloMessages().at(-1)?.trackIds).toEqual([]);
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  expect(saveRequests).toBe(0);

  await view.close();
});

it("manages speaker presets from the top bar and persists them in the edit plan", async () => {
  let persistedPlan = samplePlan();
  const api: EditorPlanApi = {
    load: async () => snapshot(structuredClone(persistedPlan)),
    save: async (plan) => {
      persistedPlan = parseV2(plan);
      return snapshot(structuredClone(persistedPlan), "revision-speaker-preset");
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  try {
    await settle();
    const settings = Array.from(view.target.querySelectorAll(".topbar button")).find(
      (button) => button.textContent === "設定",
    );
    expect(settings).toBeDefined();
    settings!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    flushSync();
    view.target.querySelector<HTMLButtonElement>(".dialog > button")!.click();
    await settle();
    const background = Array.from(view.target.querySelectorAll<HTMLLabelElement>(".dialog label"))
      .find((label) => label.textContent?.startsWith("字幕背景色"))
      ?.querySelector<HTMLInputElement>("input");
    background!.value = "red";
    background!.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(view.target.querySelector<HTMLElement>(".dialog [role='alert']")?.textContent).toMatch(
      /RRGGBB/,
    );
    expect(background!.value).toBe("rgba(8, 12, 18, 0.78)");
    const engine = view.target.querySelectorAll<HTMLSelectElement>(".dialog select")[0]!;
    engine.value = "elevenlabs";
    engine.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    const numericSettings = view.target.querySelectorAll<HTMLInputElement>(
      ".dialog input[type='number']",
    );
    numericSettings[0]!.value = "0.5";
    numericSettings[0]!.dispatchEvent(new Event("change", { bubbles: true }));
    numericSettings[2]!.value = "0.5";
    numericSettings[2]!.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    const model = view.target.querySelectorAll<HTMLSelectElement>(".dialog select")[2]!;
    model.value = "eleven_v3";
    model.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(persistedPlan.speakerPresets).toBeUndefined();
    view.target.querySelector<HTMLButtonElement>(".actions .save-button")!.click();
    await settle();
    expect(persistedPlan.speakerPresets).toHaveLength(1);
    expect(persistedPlan.speakerPresets?.[0]?.captionStyle.font).toBe("Noto Sans JP");
    expect(persistedPlan.speakerPresets?.[0]?.voice).toMatchObject({
      engine: "elevenlabs",
      model: "eleven_v3",
      voiceSettings: { stability: 0.5 },
    });
    expect(persistedPlan.speakerPresets?.[0]?.voice).not.toHaveProperty("voiceSettings.style");
  } finally {
    await view.close();
  }
});

it("locks preset edits while the plan is saving", async () => {
  let resolveSave: (() => void) | undefined;
  let saveValue: EditPlanV2 | undefined;
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async (plan) => {
      saveValue = parseV2(plan);
      return new Promise((resolve) => {
        resolveSave = () => resolve(snapshot(saveValue!, "revision-speaker-preset"));
      });
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  try {
    await settle();
    view.target.querySelector<HTMLButtonElement>(".topbar .settings-button")!.click();
    flushSync();
    view.target.querySelector<HTMLButtonElement>(".dialog > button")!.click();
    await settle();
    view.target.querySelector<HTMLButtonElement>(".actions .save-button")!.click();
    await settle();
    expect(view.target.querySelector<HTMLFieldSetElement>(".dialog fieldset")?.disabled).toBe(true);
    expect(view.target.querySelector<HTMLButtonElement>(".dialog > button")?.disabled).toBe(true);
    resolveSave?.();
    await settle();
    expect(saveValue?.speakerPresets).toHaveLength(1);
  } finally {
    resolveSave?.();
    await view.close();
  }
});

it("saves the current draft before preflight and starts with the saved revision", async () => {
  const originalFetch = globalThis.fetch;
  const originalConfirm = window.confirm;
  const plan = samplePlan();
  let saveRevision = "";
  let confirmations = 0;
  const requests: Array<{ path: string; body?: Record<string, unknown> }> = [];
  window.confirm = () => {
    confirmations += 1;
    return true;
  };
  const api: EditorPlanApi = {
    load: async () => snapshot(plan, "revision-1"),
    save: async (_plan, revision) => {
      saveRevision = revision;
      return snapshot(plan, "revision-2");
    },
    preview: async () => "<html></html>",
  };
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;
    requests.push({ path: url.pathname, body });
    const value = url.pathname.endsWith("/active")
      ? { job: null }
      : url.pathname.endsWith("/preflight")
        ? {
            revision: "revision-2",
            revisionMatches: true,
            activeJob: null,
            outputs: {
              landscape: { exists: true, path: "output/fixture-travel-landscape.mp4" },
              portrait: { exists: true, path: "output/fixture-travel-portrait.mp4" },
            },
          }
        : url.pathname === "/api/render-jobs"
          ? {
              job: {
                id: "job-1",
                status: "queued",
                phase: "queued",
                cleanup: { status: "pending" },
                aspects: { landscape: { status: "queued", phase: "queued" } },
              },
            }
          : url.pathname === "/api/render-jobs/job-1"
            ? {
                job: {
                  id: "job-1",
                  status: "succeeded",
                  phase: "complete",
                  cleanup: { status: "complete" },
                  aspects: {
                    landscape: { status: "succeeded" },
                    portrait: { status: "succeeded" },
                  },
                },
              }
            : {
                job: {
                  id: "job-1",
                  status: "running",
                  phase: "render:landscape",
                  cleanup: { status: "pending" },
                  aspects: { landscape: { status: "rendering", phase: "render" } },
                },
              };
    return new Response(JSON.stringify(value), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  const view = render(api);
  try {
    await settle();
    const title = view.target.querySelector<HTMLInputElement>("#project-title");
    if (!title) throw new Error("作品タイトル入力欄が見つかりません");
    title.value = "編集済みタイトル";
    title.dispatchEvent(new Event("input", { bubbles: true }));
    title.dispatchEvent(new Event("blur"));
    flushSync();
    view.target.querySelector<HTMLButtonElement>(".topbar .export-button")?.click();
    await settle();
    const rangeStart = view.target.querySelector<HTMLInputElement>("[aria-label='書き出し開始秒']");
    const rangeEnd = view.target.querySelector<HTMLInputElement>("[aria-label='書き出し終了秒']");
    if (!rangeStart || !rangeEnd) throw new Error("書き出し範囲入力欄が見つかりません");
    rangeStart.value = "0.2";
    rangeStart.dispatchEvent(new Event("input", { bubbles: true }));
    rangeEnd.value = "0.8";
    rangeEnd.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    view.target.querySelector<HTMLButtonElement>(".export-dialog .export-button")?.click();
    await settle();
    expect(saveRevision).toBe("revision-1");
    const preflight = requests.find((request) => request.path === "/api/render-jobs/preflight");
    const start = requests.find((request) => request.path === "/api/render-jobs");
    expect(preflight?.body?.revision).toBe("revision-2");
    expect(start?.body?.revision).toBe("revision-2");
    expect(start?.body?.aspects).toEqual({ landscape: "overwrite", portrait: "overwrite" });
    expect(start?.body?.range).toEqual({ startSeconds: 0.2, endSeconds: 0.8 });
    expect(confirmations).toBe(2);
    expect(view.target.textContent).toContain("完了");
  } finally {
    await view.close();
    const pollCount = requests.filter(
      (request) => request.path === "/api/render-jobs/job-1",
    ).length;
    await new Promise((resolve) => setTimeout(resolve, 750));
    expect(requests.filter((request) => request.path === "/api/render-jobs/job-1")).toHaveLength(
      pollCount,
    );
    globalThis.fetch = originalFetch;
    window.confirm = originalConfirm;
  }
});

it("waits for pending caption measurement before saving and starting export", async () => {
  const originalFetch = globalThis.fetch;
  const originalConfirm = window.confirm;
  const initialPlan = samplePlan();
  let persistedPlan = structuredClone(initialPlan);
  let saveCount = 0;
  let startedBody: Record<string, unknown> | undefined;
  const requests: Array<{ path: string; body?: Record<string, unknown> }> = [];
  window.confirm = () => true;
  const api: EditorPlanApi = {
    load: async () => snapshot(structuredClone(persistedPlan), "revision-1"),
    save: async (value) => {
      saveCount += 1;
      persistedPlan = parseV2(value);
      return snapshot(persistedPlan, "revision-caption");
    },
    preview: async () => "<html></html>",
  };
  globalThis.fetch = (async (input, init) => {
    const path = new URL(String(input)).pathname;
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;
    requests.push({ path, body });
    if (path === "/api/render-jobs") startedBody = body;
    const value = path.endsWith("/active")
      ? { job: null }
      : path.endsWith("/preflight")
        ? {
            revision: body?.revision,
            revisionMatches: body?.revision === "revision-caption",
            activeJob: null,
            outputs: {
              landscape: { exists: false, path: "output/fixture-travel-landscape.mp4" },
              portrait: { exists: false, path: "output/fixture-travel-portrait.mp4" },
            },
          }
        : path === "/api/render-jobs"
          ? {
              job: {
                id: "job-caption-measured",
                status: "queued",
                phase: "queued",
                cleanup: { status: "pending" },
                aspects: { landscape: { status: "queued", phase: "queued" } },
              },
            }
          : {
              job: {
                id: "job-caption-measured",
                status: "succeeded",
                phase: "complete",
                cleanup: { status: "complete" },
                aspects: { landscape: { status: "succeeded" } },
              },
            };
    return new Response(JSON.stringify(value), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  const view = render(api);
  try {
    await settle();
    view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
    await settle();
    const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
    text.value = "計測完了後に保存する字幕";
    text.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    const measurement = view.previewMessages
      .filter((message) => message.type === "video-studio-measure-caption-plan")
      .at(-1);
    expect(measurement?.requestId).toBeDefined();

    view.target.querySelector<HTMLButtonElement>(".topbar .export-button")?.click();
    await settle();
    view.target.querySelector<HTMLButtonElement>(".export-dialog .export-button")?.click();
    await settle();
    expect(saveCount).toBe(0);
    expect(requests.some((request) => request.path.endsWith("/preflight"))).toBe(false);

    await finishCaptionMeasurement(measurement!.requestId!);
    await settle();
    expect(persistedPlan.items.find((item) => item.type === "caption")?.settings.text).toBe(
      "計測完了後に保存する字幕",
    );
    expect(saveCount).toBe(1);
    expect(startedBody?.revision).toBe("revision-caption");
    expect(requests.find((request) => request.path.endsWith("/preflight"))?.body?.revision).toBe(
      "revision-caption",
    );
  } finally {
    await view.close();
    globalThis.fetch = originalFetch;
    window.confirm = originalConfirm;
  }
});

it("does not save or start export when pending caption measurement fails", async () => {
  const originalFetch = globalThis.fetch;
  let persistedPlan = samplePlan();
  let saveCount = 0;
  const pendingMeasurementRejects: Array<(error: Error) => void> = [];
  const requestPaths: string[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(structuredClone(persistedPlan), "revision-1"),
    save: async (value) => {
      saveCount += 1;
      persistedPlan = parseV2(value);
      return snapshot(persistedPlan, "revision-saved");
    },
    preview: async (value) => {
      const caption = value.items.find((item) => item.type === "caption");
      if (caption?.type === "caption" && caption.settings.text === "計測に失敗する字幕") {
        return await new Promise<string>((_resolve, reject) =>
          pendingMeasurementRejects.push(reject),
        );
      }
      return "<html></html>";
    },
  };
  globalThis.fetch = (async (input) => {
    const path = new URL(String(input)).pathname;
    requestPaths.push(path);
    return new Response(JSON.stringify({ job: null }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  const view = render(api);
  try {
    await settle();
    view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
    await settle();
    const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
    text.value = "計測に失敗する字幕";
    text.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(pendingMeasurementRejects).toHaveLength(2);

    view.target.querySelector<HTMLButtonElement>(".topbar .export-button")?.click();
    await settle();
    view.target.querySelector<HTMLButtonElement>(".export-dialog .export-button")?.click();
    await settle();
    pendingMeasurementRejects.forEach((reject) => reject(new Error("measurement failed")));
    await settle();

    expect(saveCount).toBe(0);
    expect(requestPaths).toEqual(["/api/render-jobs/active"]);
    expect(view.target.querySelector('[role="alert"]')?.textContent).toContain(
      "字幕の計測が完了しなかったため",
    );
  } finally {
    await view.close();
    globalThis.fetch = originalFetch;
  }
});

it("aborts export after the caption measurement wait times out", async () => {
  const originalFetch = globalThis.fetch;
  const originalConfirm = window.confirm;
  let saveCount = 0;
  let measurementPreviewCalls = 0;
  const requestPaths: string[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async (value) => {
      saveCount += 1;
      return snapshot(parseV2(value), "revision-saved");
    },
    preview: async (value) => {
      const caption = value.items.find((item) => item.type === "caption");
      if (caption?.type === "caption" && caption.settings.text === "計測が停止した字幕") {
        measurementPreviewCalls += 1;
        return await new Promise<string>(() => {});
      }
      return "<html></html>";
    },
  };
  globalThis.fetch = (async (input) => {
    const path = new URL(String(input)).pathname;
    requestPaths.push(path);
    return new Response(JSON.stringify({ job: null }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  const view = render(api);
  try {
    await settle();
    view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
    await settle();
    const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
    text.value = "計測が停止した字幕";
    text.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(measurementPreviewCalls).toBe(2);

    vi.useFakeTimers();
    view.target.querySelector<HTMLButtonElement>(".topbar .export-button")?.click();
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
    view.target.querySelector<HTMLButtonElement>(".export-dialog .export-button")?.click();
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
    expect(
      view.target.querySelector<HTMLButtonElement>(".export-dialog .export-button")?.textContent,
    ).toContain("準備中");

    await vi.advanceTimersByTimeAsync(15_000);
    flushSync();
    expect(
      view.target.querySelector<HTMLButtonElement>(".export-dialog .export-button")?.textContent,
    ).toContain("書き出し開始");
    expect(view.target.querySelector('[role="alert"]')?.textContent).toContain(
      "字幕の計測が完了しなかったため",
    );
    expect(saveCount).toBe(0);
    expect(requestPaths).toEqual(["/api/render-jobs/active"]);
  } finally {
    await view.close();
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    window.confirm = originalConfirm;
  }
});

it("skips only the aspect whose overwrite confirmation is declined", async () => {
  const originalFetch = globalThis.fetch;
  const originalConfirm = window.confirm;
  const starts: Array<Record<string, unknown>> = [];
  const confirmAnswers = [false, true];
  window.confirm = () => confirmAnswers.shift() ?? false;
  globalThis.fetch = (async (input, init) => {
    const pathname = new URL(String(input)).pathname;
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;
    if (pathname === "/api/render-jobs") starts.push(body ?? {});
    const value = pathname.endsWith("/active")
      ? { job: null }
      : pathname.endsWith("/preflight")
        ? {
            revision: "revision-1",
            revisionMatches: true,
            activeJob: null,
            outputs: {
              landscape: { exists: true, path: "output/fixture-travel-landscape.mp4" },
              portrait: { exists: true, path: "output/fixture-travel-portrait.mp4" },
            },
          }
        : pathname === "/api/render-jobs"
          ? {
              job: {
                id: "job-decline",
                status: "queued",
                phase: "queued",
                cleanup: { status: "pending" },
                aspects: { portrait: { status: "queued" } },
              },
            }
          : {
              job: {
                id: "job-decline",
                status: "succeeded",
                phase: "complete",
                cleanup: { status: "complete" },
                aspects: { portrait: { status: "succeeded" } },
              },
            };
    return new Response(JSON.stringify(value), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  const view = render({
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  });
  try {
    await settle();
    view.target.querySelector<HTMLButtonElement>(".topbar .export-button")?.click();
    await settle();
    view.target.querySelector<HTMLButtonElement>(".export-dialog .export-button")?.click();
    await settle();
    expect(starts).toHaveLength(1);
    expect(starts[0].aspects).toEqual({ landscape: "skip", portrait: "overwrite" });
  } finally {
    await view.close();
    globalThis.fetch = originalFetch;
    window.confirm = originalConfirm;
  }
});

it("shows recovery for an active job with missing aspects and rejects malformed job DTOs safely", async () => {
  const originalFetch = globalThis.fetch;
  let jobReads = 0;
  let activeJob: unknown = {
    id: "job-recovery",
    status: "recoveryRequired",
    phase: "recoveryRequired",
    recoveryProtected: true,
  };
  globalThis.fetch = (async (input) => {
    if (!new URL(String(input)).pathname.endsWith("/active")) jobReads += 1;
    return new Response(JSON.stringify({ job: activeJob }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  const view = render({
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  });
  try {
    await settle();
    view.target.querySelector<HTMLButtonElement>(".topbar .export-button")?.click();
    await settle();
    expect(view.target.querySelector(".export-progress [role='status']")?.textContent).toContain(
      "回復確認が必要",
    );
    expect(view.target.querySelectorAll(".export-aspect-state")).toHaveLength(0);
    expect(jobReads).toBe(0);

    view.target.querySelector<HTMLButtonElement>(".export-dialog [aria-label='閉じる']")?.click();
    activeJob = { status: "running", phase: "render:landscape", aspects: {} };
    view.target.querySelector<HTMLButtonElement>(".topbar .export-button")?.click();
    await settle();
    expect(view.target.querySelector('[role="alert"]')?.textContent).toContain(
      "jobの応答形式が不正",
    );
  } finally {
    await view.close();
    globalThis.fetch = originalFetch;
  }
});

it("tries dead-owner recovery once, then stops while the job remains protected", async () => {
  const originalFetch = globalThis.fetch;
  let recoveryReads = 0;
  globalThis.fetch = (async (input) => {
    const pathname = new URL(String(input)).pathname;
    const value = pathname.endsWith("/active")
      ? {
          job: {
            id: "job-dead-owner",
            status: "running",
            phase: "render:landscape",
            recoveryRequired: true,
            cleanup: { status: "pending" },
            aspects: { landscape: { status: "rendering", phase: "render" } },
          },
        }
      : ((recoveryReads += 1),
        {
          job: {
            id: "job-dead-owner",
            status: "running",
            phase: "render:landscape",
            recoveryRequired: true,
            recoveryProtected: true,
            cleanup: { status: "pending" },
            aspects: { landscape: { status: "failed", phase: "failed" } },
          },
        });
    return new Response(JSON.stringify(value), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  const view = render({
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  });
  try {
    await settle();
    view.target.querySelector<HTMLButtonElement>(".topbar .export-button")?.click();
    await settle();
    expect(recoveryReads).toBe(1);
    expect(view.target.querySelector(".export-progress [role='status']")?.textContent).toContain(
      "回復確認が必要",
    );
    await new Promise((resolve) => setTimeout(resolve, 750));
    expect(recoveryReads).toBe(1);
  } finally {
    await view.close();
    globalThis.fetch = originalFetch;
  }
});

it("displays terminal failure and cancellation after cleanup completes", async () => {
  const originalFetch = globalThis.fetch;
  let job: Record<string, unknown> = {
    id: "job-terminal",
    status: "failed",
    phase: "failed",
    cleanup: { status: "complete" },
    aspects: { landscape: { status: "failed" } },
  };
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ job }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  try {
    await settle();
    view.target.querySelector<HTMLButtonElement>(".topbar .export-button")?.click();
    await settle();
    expect(view.target.querySelector(".export-job-heading strong")?.textContent).toBe("失敗");
    view.target.querySelector<HTMLButtonElement>(".export-dialog [aria-label='閉じる']")?.click();

    job = {
      id: "job-terminal",
      status: "cancelled",
      phase: "cancelled",
      cleanup: { status: "complete" },
      aspects: { landscape: { status: "cancelled" } },
    };
    view.target.querySelector<HTMLButtonElement>(".topbar .export-button")?.click();
    await settle();
    expect(view.target.querySelector(".export-job-heading strong")?.textContent).toBe(
      "キャンセル済み",
    );
  } finally {
    await view.close();
    globalThis.fetch = originalFetch;
  }
});

it("stops polling on both close paths and resumes the active job after reopening", async () => {
  const originalFetch = globalThis.fetch;
  let pollCount = 0;
  let activeCount = 0;
  const activeJob = {
    id: "job-resume",
    source: "editor",
    status: "running",
    phase: "render:landscape",
    cleanup: { status: "pending" },
    aspects: { landscape: { status: "rendering", phase: "render" } },
  };
  globalThis.fetch = (async (input) => {
    const pathname = new URL(String(input)).pathname;
    const value = pathname.endsWith("/active")
      ? { job: activeJob }
      : {
          job:
            ++pollCount === 2
              ? {
                  ...activeJob,
                  status: "succeeded",
                  phase: "complete",
                  cleanup: { status: "complete" },
                  aspects: { landscape: { status: "succeeded" } },
                }
              : activeJob,
        };
    if (pathname.endsWith("/active")) activeCount += 1;
    return new Response(JSON.stringify(value), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  const view = render({
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  });
  try {
    await settle();
    vi.useFakeTimers();
    view.target.querySelector<HTMLButtonElement>(".topbar .export-button")?.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(pollCount).toBe(1);
    view.target.querySelector<HTMLButtonElement>(".export-dialog [aria-label='閉じる']")?.click();
    flushSync();
    expect(view.target.querySelector(".export-backdrop")).toBeNull();
    await vi.advanceTimersByTimeAsync(10000);
    expect(pollCount).toBe(1);

    view.target.querySelector<HTMLButtonElement>(".topbar .export-button")?.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(activeCount).toBe(2);
    expect(pollCount).toBe(2);
    expect(view.target.querySelector(".export-job-heading strong")?.textContent).toBe("完了");

    view.target.querySelector<HTMLButtonElement>(".topbar .export-button")?.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(pollCount).toBe(3);
    view.target
      .querySelector<HTMLElement>(".export-backdrop")
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    flushSync();
    expect(view.target.querySelector(".export-backdrop")).toBeNull();
    await vi.advanceTimersByTimeAsync(10000);
    expect(pollCount).toBe(3);
  } finally {
    await view.close();
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
  }
});

it("backs off and stops polling a job that never leaves cleanup pending", async () => {
  const originalFetch = globalThis.fetch;
  let pollCount = 0;
  const job = {
    id: "job-stuck",
    status: "running",
    phase: "render:landscape",
    cleanup: { status: "pending" },
    aspects: { landscape: { status: "rendering", phase: "render" } },
  };
  globalThis.fetch = (async (input) => {
    const value = new URL(String(input)).pathname.endsWith("/active")
      ? { job }
      : ((pollCount += 1), { job });
    return new Response(JSON.stringify(value), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  const view = render({
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  });
  try {
    await settle();
    vi.useFakeTimers();
    view.target.querySelector<HTMLButtonElement>(".topbar .export-button")?.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(pollCount).toBe(1);
    await vi.advanceTimersByTimeAsync(699);
    expect(pollCount).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pollCount).toBe(2);
    await vi.advanceTimersByTimeAsync(1399);
    expect(pollCount).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(pollCount).toBe(3);
    await vi.advanceTimersByTimeAsync(120000);
    expect(pollCount).toBe(20);
    expect(view.target.textContent).toContain("状態の更新が一定時間確認できません");
    expect(view.target.textContent).toContain("状態の更新が一定時間確認できません");
  } finally {
    await view.close();
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
  }
});

it("loads the v2 plan and shows the saved title", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();

  expect(view.target.querySelector<HTMLInputElement>("#project-title")?.value).toBe("旅行動画");
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  expect(view.target.querySelector(".topbar #project-title")).not.toBeNull();
  expect(view.target.querySelector(".topbar .save-button")).not.toBeNull();
  expect(view.target.querySelector(".topbar .export-button")).not.toBeNull();
  expect(view.target.textContent).toContain("fixture-travel");
  await view.close();
});

it("places an always-visible inspector in the third wide editor column", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();

  const upperRow = view.target.querySelector<HTMLElement>("[data-testid='editor-upper-row']");
  const assets = view.target.querySelector<HTMLElement>(".asset-browser");
  const previewColumn = view.target.querySelector<HTMLElement>("[data-testid='preview-column']");
  const preview = view.target.querySelector<HTMLElement>(".preview-panel");
  const inspector = view.target.querySelector<HTMLElement>(".inspector");
  const dock = view.target.querySelector<HTMLElement>("[data-testid='inspector-dock']");
  const timeline = view.target.querySelector<HTMLElement>(".timeline-panel");
  expect(upperRow).not.toBeNull();
  expect(view.target.querySelector("main")?.classList.contains("compact")).toBe(false);
  expect(upperRow?.contains(assets)).toBe(true);
  expect(upperRow?.contains(previewColumn)).toBe(true);
  expect(previewColumn?.contains(preview)).toBe(true);
  expect(upperRow?.contains(dock)).toBe(true);
  expect(dock?.contains(inspector)).toBe(true);
  expect(dock?.hidden).toBe(false);
  expect(dock?.style.position).toBe("");
  expect(inspector?.querySelector("[data-testid='inspector-empty']")).not.toBeNull();
  expect(upperRow?.style.getPropertyValue("--asset-column")).toMatch(/^\d+(?:\.\d+)?px$/);
  expect(upperRow?.style.getPropertyValue("--inspector-column")).toMatch(/^\d+(?:\.\d+)?px$/);
  expect(upperRow?.contains(timeline)).toBe(false);
  expect(inspector).not.toBeNull();
  expect(assets).not.toBeNull();
  expect(timeline).not.toBeNull();
  expect(assets!.compareDocumentPosition(dock!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  expect(dock!.compareDocumentPosition(timeline!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  await view.close();
});

it("resizes the wide editor columns by pointer and keyboard while keeping the preview minimum", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();

  const upperRow = view.target.querySelector<HTMLElement>("[data-testid='editor-upper-row']")!;
  const assetDivider = view.target.querySelector<HTMLElement>(
    "[data-testid='asset-column-resize']",
  )!;
  const inspectorDivider = view.target.querySelector<HTMLElement>(
    "[data-testid='inspector-column-resize']",
  )!;
  const startingAssetWidth = Number.parseFloat(upperRow.style.getPropertyValue("--asset-column"));
  assetDivider.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      pointerId: 7,
      button: 0,
      clientX: 100,
    }),
  );
  assetDivider.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      pointerId: 7,
      clientX: 180,
    }),
  );
  flushSync();
  expect(upperRow.style.getPropertyValue("--asset-column")).toBe(
    `${Math.round(startingAssetWidth + 80)}px`,
  );
  assetDivider.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 7 }));
  assetDivider.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowLeft" }));
  flushSync();
  expect(upperRow.style.getPropertyValue("--asset-column")).toBe(
    `${Math.round(startingAssetWidth + 56)}px`,
  );

  const startingInspectorWidth = Number.parseFloat(
    upperRow.style.getPropertyValue("--inspector-column"),
  );
  inspectorDivider.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowLeft" }));
  flushSync();
  expect(upperRow.style.getPropertyValue("--inspector-column")).toBe(
    `${startingInspectorWidth + 24}px`,
  );
  expect(assetDivider.getAttribute("aria-valuemin")).toBe("220");
  expect(inspectorDivider.getAttribute("aria-valuemin")).toBe("240");
  await view.close();
});

it("re-clamps expanded columns when the viewport narrows", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  };
  const view = render(api, undefined, undefined, undefined, 1600);
  await settle();

  const upperRow = view.target.querySelector<HTMLElement>("[data-testid='editor-upper-row']")!;
  const assetDivider = view.target.querySelector<HTMLElement>(
    "[data-testid='asset-column-resize']",
  )!;
  const inspectorDivider = view.target.querySelector<HTMLElement>(
    "[data-testid='inspector-column-resize']",
  )!;
  for (const [divider, endX] of [
    [assetDivider, 10_000],
    [inspectorDivider, -10_000],
  ] as const) {
    divider.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, pointerId: 8, button: 0, clientX: 100 }),
    );
    divider.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true, pointerId: 8, clientX: endX }),
    );
    divider.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 8 }));
  }
  flushSync();
  expect(upperRow.style.getPropertyValue("--asset-column")).toBe("480px");
  expect(upperRow.style.getPropertyValue("--inspector-column")).toBe("480px");

  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
  window.dispatchEvent(new Event("resize"));
  flushSync();
  expect(
    Number.parseFloat(upperRow.style.getPropertyValue("--asset-column")) +
      Number.parseFloat(upperRow.style.getPropertyValue("--inspector-column")),
  ).toBeLessThanOrEqual(888);
  await view.close();
});

it("collapses either wide side rail independently while preserving preview space", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();

  const upperRow = view.target.querySelector<HTMLElement>("[data-testid='editor-upper-row']")!;
  const assets = view.target.querySelector<HTMLElement>("[data-testid='asset-browser']")!;
  const inspector = view.target.querySelector<HTMLElement>(".inspector")!;
  const assetToggle = () =>
    view.target.querySelector<HTMLButtonElement>("[data-testid='asset-browser-toggle']")!;
  const inspectorToggle = () =>
    view.target.querySelector<HTMLButtonElement>("[data-testid='inspector-panel-toggle']")!;
  const state = () => [
    assetToggle().getAttribute("aria-expanded"),
    inspectorToggle().getAttribute("aria-expanded"),
  ];
  const assetWidth = upperRow.style.getPropertyValue("--asset-column");
  const assetDivider = view.target.querySelector<HTMLElement>(
    "[data-testid='asset-column-resize']",
  )!;

  expect(state()).toEqual(["true", "true"]);
  assetToggle().click();
  flushSync();
  await settle();
  expect(state()).toEqual(["false", "true"]);
  expect(document.activeElement?.getAttribute("data-testid")).toBe("asset-browser-toggle");
  expect(view.target.querySelector<HTMLElement>("#asset-browser-content")?.hidden).toBe(true);
  expect(assets.classList.contains("wide-collapsed")).toBe(true);
  expect(upperRow.style.getPropertyValue("--asset-column")).toBe("48px");
  assetDivider.dispatchEvent(
    new PointerEvent("pointerdown", { bubbles: true, pointerId: 9, button: 0, clientX: 100 }),
  );
  assetDivider.dispatchEvent(
    new PointerEvent("pointermove", { bubbles: true, pointerId: 9, clientX: 300 }),
  );
  assetDivider.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
  flushSync();

  inspectorToggle().click();
  flushSync();
  await settle();
  expect(state()).toEqual(["false", "false"]);
  expect(document.activeElement?.getAttribute("data-testid")).toBe("inspector-panel-toggle");
  expect(view.target.querySelector<HTMLElement>("#inspector-details")?.hidden).toBe(true);
  expect(inspector.classList.contains("wide-collapsed")).toBe(true);
  expect(upperRow.style.getPropertyValue("--inspector-column")).toBe("48px");
  expect(view.target.querySelector("[data-testid='preview-column']")).not.toBeNull();

  assetToggle().click();
  flushSync();
  await settle();
  expect(state()).toEqual(["true", "false"]);
  expect(upperRow.style.getPropertyValue("--asset-column")).toBe(assetWidth);
  inspectorToggle().click();
  flushSync();
  await settle();
  expect(state()).toEqual(["true", "true"]);
  expect(view.target.querySelector<HTMLElement>("#inspector-details")?.hidden).toBe(false);
  await view.close();
});

it("opens the wide inspector on timeline selection and preserves it across collapse and reopen", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(sampleVideoPlan()),
    save: async () => snapshot(sampleVideoPlan()),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();

  const dock = view.target.querySelector<HTMLElement>("[data-testid='inspector-dock']");
  const inspectorToggle = () =>
    dock?.querySelector<HTMLButtonElement>("[data-testid='inspector-panel-toggle']");
  expect(view.target.querySelector("[data-testid='inspector-dock-toggle']")).toBeNull();
  expect(dock?.hidden).toBe(false);
  expect(dock?.querySelector("[data-testid='inspector-empty']")).not.toBeNull();

  view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!.click();
  flushSync();
  expect(dock?.hidden).toBe(false);
  expect(dock?.querySelector(".item-id")?.textContent).toBe("video-one");

  inspectorToggle()?.click();
  flushSync();
  expect(dock?.hidden).toBe(false);
  expect(dock?.querySelector<HTMLElement>("#inspector-details")?.hidden).toBe(true);
  expect(dock?.querySelector(".item-id")?.textContent).toBe("video-one");

  inspectorToggle()?.click();
  flushSync();
  expect(dock?.querySelector<HTMLElement>("#inspector-details")?.hidden).toBe(false);
  expect(dock?.querySelector(".item-id")?.textContent).toBe("video-one");
  await view.close();
});

it("starts in compact mode before mount effects on narrow viewports", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  };
  const view = render(api, undefined, undefined, undefined, 1279, false);

  expect(view.target.querySelector("main")?.classList.contains("compact")).toBe(true);
  await settle();
  expect(view.target.querySelector<HTMLElement>("#asset-browser-content")?.hidden).toBe(true);
  expect(view.target.querySelector<HTMLElement>("#inspector-details")?.hidden).toBe(true);
  await view.close();
});

it("collapses side panels below 1280px while keeping preview and timeline available", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();

  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1279 });
  window.dispatchEvent(new Event("resize"));
  flushSync();

  expect(view.target.querySelector("main")?.classList.contains("compact")).toBe(true);
  expect(
    view.target
      .querySelector<HTMLButtonElement>("[data-testid='asset-browser-toggle']")
      ?.getAttribute("aria-expanded"),
  ).toBe("false");
  expect(view.target.querySelector<HTMLElement>("#asset-browser-content")?.hidden).toBe(true);
  expect(
    view.target
      .querySelector<HTMLButtonElement>("[data-testid='inspector-toggle']")
      ?.getAttribute("aria-expanded"),
  ).toBe("false");
  expect(view.target.querySelector<HTMLElement>("#inspector-details")?.hidden).toBe(true);
  expect(view.target.querySelector<HTMLElement>("[data-testid='inspector-dock']")?.hidden).toBe(
    true,
  );
  expect(view.target.querySelector(".preview-panel")).not.toBeNull();
  expect(view.target.querySelector(".timeline-panel")).not.toBeNull();
  expect(view.target.querySelector(".topbar #project-title")).not.toBeNull();
  expect(view.target.querySelector(".topbar .history-button")).not.toBeNull();
  await view.close();
});

it("opens the compact settings dock as an overlay without changing the preview and timeline", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(sampleVideoPlan()),
    save: async () => snapshot(sampleVideoPlan()),
    preview: async () => "<html></html>",
  };
  const view = render(api, undefined, undefined, undefined, 1279);
  await settle();

  const upperRow = view.target.querySelector<HTMLElement>("[data-testid='editor-upper-row']");
  const dock = view.target.querySelector<HTMLElement>("[data-testid='inspector-dock']");
  const timeline = view.target.querySelector<HTMLElement>(".timeline-panel");
  view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!.click();
  flushSync();

  expect(view.target.querySelector("main")?.classList.contains("compact")).toBe(true);
  expect(dock?.hidden).toBe(false);
  expect(dock?.style.position).toBe("absolute");
  expect(upperRow?.contains(dock)).toBe(true);
  expect(upperRow?.contains(timeline)).toBe(false);
  expect(dock?.querySelector<HTMLElement>("#inspector-details")?.hidden).toBe(false);
  expect(dock?.querySelector<HTMLButtonElement>("[data-testid='inspector-close']")).not.toBeNull();
  dock?.querySelector<HTMLButtonElement>("[data-testid='inspector-close']")?.click();
  await settle();
  expect(dock?.hidden).toBe(true);
  const selectedClip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!;
  expect(document.activeElement).toBe(selectedClip);
  selectedClip.click();
  flushSync();
  expect(dock?.hidden).toBe(false);
  await view.close();
});

it("restores focus to the playhead when the compact inspector's clip is offscreen", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(sampleVideoPlan()),
    save: async () => snapshot(sampleVideoPlan()),
    preview: async () => "<html></html>",
  };
  const view = render(api, undefined, undefined, undefined, 1279);
  await settle();

  view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!.click();
  flushSync();
  view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!.remove();
  view.target.querySelector<HTMLButtonElement>("[data-testid='inspector-close']")!.click();
  await settle();

  expect(document.activeElement?.id).toBe("playhead-frame");
  await view.close();
});

it("scrolls a selected offscreen timeline clip into view and restores focus after closing the inspector", async () => {
  const base = sampleVideoPlan();
  const first = base.items[0];
  if (!first || first.type !== "video") throw new Error("video fixture is missing");
  const plan = parseV2({
    ...base,
    items: [...base.items, { ...first, id: "video-far", startFrame: 9000 }],
  });
  const api: EditorPlanApi = {
    load: async () => snapshot(plan),
    save: async () => snapshot(plan),
    preview: async () => "<html></html>",
  };
  const view = render(api, undefined, undefined, undefined, 1279);
  await settle();
  const scroll = view.target.querySelector<HTMLElement>("#timeline-scroll");
  if (!scroll) throw new Error("timeline scroll container is missing");
  Object.defineProperty(scroll, "clientWidth", { configurable: true, value: 700 });
  Object.defineProperty(scroll, "scrollWidth", { configurable: true, value: 1_500 });
  let scrollLeft = scroll.scrollLeft;
  Object.defineProperty(scroll, "scrollLeft", {
    configurable: true,
    get: () => scrollLeft,
    set: (value: number) => {
      scrollLeft = value;
    },
  });
  const firstClip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']");
  if (!firstClip) throw new Error("first clip is missing");
  firstClip.focus();
  firstClip.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  await settle();
  const farClip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-far']");
  if (!farClip) throw new Error("offscreen clip was not rendered after keyboard navigation");
  farClip.click();
  flushSync();
  scroll.scrollLeft = 0;
  scroll.dispatchEvent(new Event("scroll"));
  flushSync();
  const closeInspector = view.target.querySelector<HTMLButtonElement>(
    "[data-testid='inspector-close']",
  );
  if (!closeInspector) throw new Error("inspector close control is missing");
  closeInspector.click();
  await settle();
  expect(document.activeElement?.getAttribute("data-item-id")).toBe("video-far");
  expect(scroll.scrollLeft).toBeGreaterThan(0);
  await view.close();
});

it("switches preview targets between composition, clip, and selected asset without changing edit history", async () => {
  let previewRequests = 0;
  const videoPlan = sampleVideoPlan();
  const api: EditorPlanApi = {
    load: async () => snapshot(videoPlan),
    save: async () => snapshot(videoPlan),
    preview: async () => {
      previewRequests += 1;
      return "<html></html>";
    },
  };
  const selectedEntry: AssetCatalogEntry = {
    asset: "assets/source image.webp",
    kind: "image",
    extension: ".webp",
  };
  const assetApi: EditorAssetApi = {
    ...unusedAssetImports,
    list: async () => ({
      assets: [selectedEntry],
      folders: ["assets"],
      truncated: false,
    }),
    metadata: async () => ({
      asset: selectedEntry.asset,
      kind: "image",
      extension: selectedEntry.extension,
      width: 640,
      height: 480,
    }),
  };
  const view = render(api, undefined, assetApi);
  await settle();
  expect(previewRequests).toBe(1);

  expect(view.target.querySelector("[data-testid='preview-mode']")?.textContent).toContain(
    "タイムライン合成",
  );
  const compositionLayer = view.target.querySelector<HTMLElement>(
    "[data-testid='composition-preview-layer']",
  )!;
  const compositionFrame = compositionLayer.querySelector<HTMLIFrameElement>("iframe")!;
  view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!.click();
  flushSync();
  await settle();
  expect(view.target.querySelector("[data-testid='preview-mode']")?.textContent).toContain(
    "選択クリップ単体",
  );
  expect(view.target.querySelector(".preview-panel")).not.toBeNull();
  expect(previewRequests).toBe(2);
  const previewFrame = compositionFrame.contentWindow;
  expect(view.target.querySelector("[data-testid='clip-preview-layer'] iframe")).not.toBeNull();
  expect(compositionLayer.getAttribute("aria-hidden")).toBe("true");
  expect(compositionLayer.hasAttribute("inert")).toBe(true);

  view.target
    .querySelector<HTMLButtonElement>("[data-asset-path='assets/source image.webp']")!
    .click();
  flushSync();
  await settle();
  expect(view.target.querySelector(".asset-preview")).not.toBeNull();
  expect(view.target.querySelector("[data-testid='clip-preview-layer']")).toBeNull();
  expect(compositionLayer.querySelector("iframe")).toBe(compositionFrame);
  expect(compositionLayer.getAttribute("aria-hidden")).toBe("true");
  expect(previewRequests).toBe(2);
  expect(view.target.querySelector("[data-testid='asset-image']")).not.toBeNull();
  expect(
    view.target.querySelector<HTMLButtonElement>("[data-testid='mark-source-in']")?.disabled,
  ).toBe(true);
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='source-start-frame']")?.disabled,
  ).toBe(true);
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  expect(
    view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")?.disabled,
  ).toBe(true);
  expect(view.target.querySelector<HTMLButtonElement>(".save-button")?.disabled).toBe(true);

  if (previewFrame) {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: previewFrame,
        origin: window.location.origin,
        data: { type: "video-studio-time", frame: 15 },
      }),
    );
  }
  flushSync();
  expect(view.target.querySelector(".asset-preview")).not.toBeNull();
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='playhead-slider']")?.value,
  ).toBe("0");

  view.target.querySelector<HTMLButtonElement>(".asset-preview .return-button")!.click();
  flushSync();
  await settle();
  expect(view.target.querySelector(".preview-panel")).not.toBeNull();
  expect(view.target.querySelector(".asset-preview")).toBeNull();
  expect(view.target.querySelector("[data-testid='clip-preview-layer']")).toBeNull();
  expect(compositionLayer.querySelector("iframe")).toBe(compositionFrame);
  expect(compositionLayer.getAttribute("aria-hidden")).toBeNull();
  expect(previewRequests).toBe(2);
  expect(view.target.querySelector("[data-testid='preview-mode']")?.textContent).toContain(
    "タイムライン合成",
  );
  expect(view.target.querySelector("[data-testid='asset-image']")).toBeNull();
  expect(
    view.target.querySelector<HTMLButtonElement>("[data-testid='mark-source-in']")?.disabled,
  ).toBe(false);
  expect(previewRequests).toBe(2);
  view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!.click();
  flushSync();
  await settle();
  expect(previewRequests).toBe(3);
  expect(view.target.querySelector("[data-testid='clip-preview-layer'] iframe")).not.toBeNull();
  const playhead = view.target.querySelector<HTMLInputElement>("[data-testid='playhead-slider']")!;
  playhead.value = "20";
  playhead.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  await settle();
  expect(view.target.querySelector("[data-testid='preview-mode']")?.textContent).toContain(
    "タイムライン合成",
  );
  expect(compositionLayer.querySelector("iframe")).toBe(compositionFrame);
  expect(previewRequests).toBe(3);
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  await view.close();
});

it("regenerates the hidden composition once after its plan changes", async () => {
  let previewRequests = 0;
  const api: EditorPlanApi = {
    load: async () => snapshot(sampleVideoPlan()),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async () => {
      previewRequests += 1;
      return `<html>preview ${previewRequests}</html>`;
    },
  };
  const view = render(api);
  await settle();
  expect(previewRequests).toBe(1);
  const compositionLayer = view.target.querySelector<HTMLElement>(
    "[data-testid='composition-preview-layer']",
  )!;
  const originalCompositionFrame = compositionLayer.querySelector<HTMLIFrameElement>("iframe")!;

  view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!.click();
  flushSync();
  await settle();
  expect(previewRequests).toBe(2);
  const duration = view.target.querySelector<HTMLInputElement>(
    "[data-testid='item-duration-frames']",
  )!;
  duration.value = "25";
  duration.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  expect(previewRequests).toBe(3);
  expect(compositionLayer.querySelector("iframe")).toBe(originalCompositionFrame);

  const playhead = view.target.querySelector<HTMLInputElement>("[data-testid='playhead-slider']")!;
  playhead.value = "10";
  playhead.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  await settle();
  expect(previewRequests).toBe(4);
  expect(compositionLayer.querySelector("iframe")).not.toBe(originalCompositionFrame);
  expect(compositionLayer.querySelector("iframe")?.getAttribute("srcdoc")).toContain("preview 4");
  await view.close();
});

it("keeps a composition preview response that resolves while asset preview is active", async () => {
  const pending: Array<(html: string) => void> = [];
  const videoPlan = sampleVideoPlan();
  const api: EditorPlanApi = {
    load: async () => snapshot(videoPlan),
    save: async () => snapshot(videoPlan),
    preview: async () => new Promise((resolve) => pending.push(resolve)),
  };
  const assetApi: EditorAssetApi = {
    ...unusedAssetImports,
    list: async () => ({
      assets: [{ asset: "assets/cover.png", kind: "image", extension: ".png" }],
      folders: ["assets"],
      truncated: false,
    }),
    metadata: async (asset) => ({
      asset,
      kind: "image",
      extension: ".png",
      width: 400,
      height: 300,
    }),
  };
  const view = render(api, undefined, assetApi);
  await settle();
  expect(pending).toHaveLength(1);

  view.target.querySelector<HTMLButtonElement>("[data-asset-path='assets/cover.png']")!.click();
  flushSync();
  pending[0]!("<html>stale composition</html>");
  await settle();
  expect(view.target.querySelector(".asset-preview")).not.toBeNull();
  const compositionLayer = view.target.querySelector<HTMLElement>(
    "[data-testid='composition-preview-layer']",
  )!;
  const compositionFrame = compositionLayer.querySelector<HTMLIFrameElement>("iframe")!;
  expect(compositionFrame.getAttribute("srcdoc")).toContain("stale composition");
  expect(compositionLayer.getAttribute("aria-hidden")).toBe("true");

  view.target.querySelector<HTMLButtonElement>(".asset-preview .return-button")!.click();
  flushSync();
  await settle();
  expect(pending).toHaveLength(1);
  expect(compositionLayer.querySelector("iframe")).toBe(compositionFrame);
  expect(compositionLayer.getAttribute("aria-hidden")).toBeNull();
  expect(compositionFrame.getAttribute("srcdoc")).toContain("stale composition");
  await view.close();
});

it("continues caption measurement while asset preview is active", async () => {
  const entry: AssetCatalogEntry = {
    asset: "assets/cover.png",
    kind: "image",
    extension: ".png",
  };
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async () => "<html></html>",
  };
  const assetApi: EditorAssetApi = {
    ...unusedAssetImports,
    list: async () => ({ assets: [entry], folders: ["assets"], truncated: false }),
    metadata: async () => imageMetadata(entry.asset, 640),
  };
  const view = render(api, undefined, assetApi);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "素材プレビューへ切り替える前の計測";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await settle();
  expect(document.querySelectorAll("iframe[title^='字幕計測 ']")).toHaveLength(2);

  view.target.querySelector<HTMLButtonElement>("[data-asset-path='assets/cover.png']")!.click();
  flushSync();
  await settle();
  expect(view.target.querySelector(".asset-preview")).not.toBeNull();
  expect(document.querySelectorAll("iframe[title^='字幕計測 ']")).toHaveLength(2);
  expect(view.target.querySelector("[data-testid='edit-error']")).toBeNull();

  await finishCaptionMeasurement(1);
  await settle();
  expect(view.target.querySelector(".asset-preview")).not.toBeNull();
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")?.value,
  ).toBe("素材プレビューへ切り替える前の計測");
  await view.close();
});

it("ignores stale asset metadata when a newer selection resolves first", async () => {
  const pending = new Map<string, Array<(metadata: AssetMetadata) => void>>();
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  };
  const assetApi: EditorAssetApi = {
    ...unusedAssetImports,
    list: async () => ({
      assets: [
        { asset: "assets/first.png", kind: "image", extension: ".png" },
        { asset: "assets/second.png", kind: "image", extension: ".png" },
      ],
      folders: ["assets"],
      truncated: false,
    }),
    metadata: async (asset) =>
      new Promise((resolve) => {
        pending.set(asset, [...(pending.get(asset) ?? []), resolve]);
      }),
  };
  const view = render(api, undefined, assetApi);
  await settle();

  view.target.querySelector<HTMLButtonElement>('[data-asset-path="assets/first.png"]')!.click();
  flushSync();
  view.target.querySelector<HTMLButtonElement>('[data-asset-path="assets/second.png"]')!.click();
  flushSync();
  expect(pending.get("assets/first.png")).toHaveLength(1);
  expect(pending.get("assets/second.png")).toHaveLength(1);

  pending.get("assets/second.png")![0]!(imageMetadata("assets/second.png", 800));
  await settle();
  expect(view.target.querySelector('[data-testid="asset-metadata"]')?.textContent).toContain(
    "800 × 300 px",
  );

  pending.get("assets/first.png")![0]!(imageMetadata("assets/first.png", 400));
  await settle();
  expect(view.target.querySelector('[data-testid="asset-metadata"]')?.textContent).toContain(
    "800 × 300 px",
  );
  expect(view.target.querySelector('[data-testid="asset-metadata"]')?.textContent).not.toContain(
    "400 × 300 px",
  );
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  expect(view.target.querySelector<HTMLButtonElement>(".save-button")?.disabled).toBe(true);
  await view.close();
});

it("requests fresh metadata when the same selected path is rebound by refresh", async () => {
  const pending: Array<(metadata: AssetMetadata) => void> = [];
  const entry = { asset: "assets/map.png", kind: "image" as const, extension: ".png" as const };
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  };
  let listCalls = 0;
  const assetApi: EditorAssetApi = {
    ...unusedAssetImports,
    list: async () => {
      listCalls += 1;
      return { assets: [entry], folders: ["assets"], truncated: false };
    },
    metadata: async () => new Promise((resolve) => pending.push(resolve)),
  };
  const view = render(api, undefined, assetApi);
  await settle();

  view.target.querySelector<HTMLButtonElement>('[data-asset-path="assets/map.png"]')!.click();
  flushSync();
  view.target.querySelector<HTMLButtonElement>("[data-testid='refresh-assets']")!.click();
  await settle();
  expect(listCalls).toBe(2);
  expect(pending).toHaveLength(2);

  pending[1]!(imageMetadata(entry.asset, 900));
  await settle();
  pending[0]!(imageMetadata(entry.asset, 500));
  await settle();
  expect(view.target.querySelector('[data-testid="asset-metadata"]')?.textContent).toContain(
    "900 × 300 px",
  );
  expect(view.target.querySelector('[data-testid="asset-metadata"]')?.textContent).not.toContain(
    "500 × 300 px",
  );
  await view.close();
});

it("invalidates metadata requests when refresh clears the asset selection", async () => {
  let resolveMetadata: ((metadata: AssetMetadata) => void) | undefined;
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  };
  const assetApi: EditorAssetApi = {
    ...unusedAssetImports,
    list: async (refresh) =>
      refresh
        ? { assets: [], folders: ["assets"], truncated: false }
        : {
            assets: [{ asset: "assets/map.png", kind: "image", extension: ".png" }],
            folders: ["assets"],
            truncated: false,
          },
    metadata: async () => new Promise((resolve) => (resolveMetadata = resolve)),
  };
  const view = render(api, undefined, assetApi);
  await settle();

  view.target.querySelector<HTMLButtonElement>('[data-asset-path="assets/map.png"]')!.click();
  flushSync();
  view.target.querySelector<HTMLButtonElement>("[data-testid='refresh-assets']")!.click();
  await settle();
  expect(view.target.querySelector(".asset-preview")).toBeNull();
  expect(view.target.querySelector(".preview-panel")).not.toBeNull();

  resolveMetadata!(imageMetadata("assets/map.png", 900));
  await settle();
  expect(view.target.querySelector(".asset-preview")).toBeNull();
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  await view.close();
});

it("retries failed asset metadata without disabling source playback", async () => {
  let requests = 0;
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  };
  const assetApi: EditorAssetApi = {
    ...unusedAssetImports,
    list: async () => ({
      assets: [{ asset: "assets/voice.wav", kind: "audio", extension: ".wav" }],
      folders: ["assets"],
      truncated: false,
    }),
    metadata: async (asset) => {
      requests += 1;
      if (requests === 1) throw new Error("情報サービスに接続できません");
      return { asset, kind: "audio", extension: ".wav", durationSeconds: 6.25 };
    },
  };
  const view = render(api, undefined, assetApi);
  await settle();
  view.target.querySelector<HTMLButtonElement>('[data-asset-path="assets/voice.wav"]')!.click();
  await settle();

  expect(view.target.querySelector('[data-testid="asset-audio"]')).not.toBeNull();
  expect(
    view.target.querySelector('[data-testid="asset-metadata"] [role="alert"]')?.textContent,
  ).toContain("情報サービスに接続できません");
  view.target.querySelector<HTMLButtonElement>("[data-testid='retry-asset-metadata']")!.click();
  await settle();
  expect(requests).toBe(2);
  expect(view.target.querySelector('[data-testid="asset-metadata"]')?.textContent).toContain(
    "尺 6.25 秒",
  );
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  expect(view.target.querySelector<HTMLButtonElement>(".save-button")?.disabled).toBe(true);
  await view.close();
});

it("shows the development-only persistence limit when requested", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  };
  const view = render(api, developmentNotice);
  await settle();

  expect(view.target.querySelector('[role="note"]')?.textContent).toBe(developmentNotice);
  expect(view.target.querySelector('[role="note"]')?.textContent).toContain("このタブ内だけ");
  await view.close();
});

it("shows a load failure without rendering editable fields", async () => {
  const api: EditorPlanApi = {
    load: async () => {
      throw new Error("計画を読めませんでした");
    },
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();

  expect(view.target.querySelector('[role="alert"]')?.textContent).toContain(
    "計画を読めませんでした",
  );
  expect(view.target.querySelector<HTMLInputElement>("#project-title")?.disabled).toBe(true);
  await view.close();
});

it("marks title edits dirty and returns to saved after reverting", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async () => snapshot(),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  const input = view.target.querySelector<HTMLInputElement>("#project-title");
  const save = view.target.querySelector<HTMLButtonElement>(".save-button");
  expect(input).not.toBeNull();
  expect(save?.disabled).toBe(true);

  input!.value = "更新したタイトル";
  input!.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("未保存");
  expect(save?.disabled).toBe(false);

  input!.value = "旅行動画";
  input!.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  await view.close();
});

it("commits a title draft once and supports undo and redo", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async (plan) => snapshot(plan),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();

  const input = view.target.querySelector<HTMLInputElement>("#project-title")!;
  const undo = view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!;
  const redo = view.target.querySelector<HTMLButtonElement>("button[aria-label='やり直す']")!;
  expect(undo.disabled).toBe(true);
  expect(redo.disabled).toBe(true);

  input.value = "新しいタイトル";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(undo.disabled).toBe(false);
  input.dispatchEvent(new Event("blur"));
  flushSync();
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("未保存");

  undo.click();
  flushSync();
  expect(input.value).toBe("旅行動画");
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  expect(redo.disabled).toBe(false);

  redo.click();
  flushSync();
  expect(input.value).toBe("新しいタイトル");
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("未保存");
  await view.close();
});

it("supports editor playback, seek, undo, and redo keyboard shortcuts", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async (plan) => snapshot(plan),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  const iframe = view.target.querySelector("iframe");
  if (!iframe) throw new Error("プレビューiframeが見つかりません");
  iframe.dispatchEvent(new Event("load"));
  flushSync();

  const key = (value: string, options: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", {
      key: value,
      bubbles: true,
      cancelable: true,
      ...options,
    });
    window.dispatchEvent(event);
    return event;
  };
  expect(key(" ").defaultPrevented).toBe(true);
  expect(
    view.previewMessages.filter((message) => message.type === "video-studio-play"),
  ).toHaveLength(1);
  expect(key(" ").defaultPrevented).toBe(true);
  expect(
    view.previewMessages.filter((message) => message.type === "video-studio-pause"),
  ).toHaveLength(1);

  const playhead = view.target.querySelector<HTMLInputElement>("#playhead-frame")!;
  playhead.value = "20";
  playhead.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(key("w").defaultPrevented).toBe(true);
  flushSync();
  expect(view.target.querySelector(".frame-readout")?.textContent?.trim()).toBe("00:00:00:00");

  const title = view.target.querySelector<HTMLInputElement>("#project-title")!;
  title.value = "キーボード履歴";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  title.dispatchEvent(new Event("blur"));
  flushSync();
  expect(key("z", { metaKey: true }).defaultPrevented).toBe(true);
  flushSync();
  expect(title.value).toBe("旅行動画");
  expect(key("z", { metaKey: true, shiftKey: true }).defaultPrevented).toBe(true);
  flushSync();
  expect(title.value).toBe("キーボード履歴");

  await view.close();
});

it("shows the supported editor shortcuts beside the history controls", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async (plan) => snapshot(plan),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();

  const help = view.target.querySelector<HTMLDetailsElement>(".shortcut-help")!;
  expect(help.querySelector("summary")?.getAttribute("aria-label")).toBe(
    "キーボードショートカット",
  );
  help.querySelector("summary")!.click();
  flushSync();
  expect(help.open).toBe(true);
  expect(help.textContent).toContain("Space");
  expect(help.textContent).toContain("プレビュー再生 / 停止");
  expect(help.textContent).toContain("W");
  expect(help.textContent).toContain("タイムラインの先頭へ移動");
  expect(help.textContent).toContain("Backspace");
  expect(help.textContent).toContain("選択クリップを削除");
  expect(help.textContent).toContain("選択クリップを再生ヘッド位置で分割");
  expect(help.textContent).toContain("⌘ S");
  expect(help.textContent).toContain("保存");
  expect(help.textContent).toContain("⌘ Z");
  expect(help.textContent).toContain("元に戻す");
  expect(help.textContent).toContain("⌘ ⇧ Z");
  expect(help.textContent).toContain("やり直す");

  await view.close();
});

it("deletes the selected clip with Backspace or Delete and splits it with S", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(sampleVideoPlan()),
    save: async (plan) => snapshot(plan),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  const key = (value: string) => {
    const event = new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true });
    window.dispatchEvent(event);
    return event;
  };

  view.target.querySelector<HTMLElement>("[data-item-id='video-one']")!.click();
  const playhead = view.target.querySelector<HTMLInputElement>("[data-testid='playhead-slider']")!;
  playhead.value = "15";
  playhead.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(key("s").defaultPrevented).toBe(true);
  flushSync();
  expect(view.target.querySelectorAll(".timeline-item-video")).toHaveLength(2);

  const undo = view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!;
  undo.click();
  flushSync();
  expect(key("Backspace").defaultPrevented).toBe(true);
  flushSync();
  expect(view.target.querySelectorAll(".timeline-item-video")).toHaveLength(0);

  await view.close();

  const deleteView = render(api);
  await settle();
  deleteView.target.querySelector<HTMLElement>("[data-item-id='video-one']")!.click();
  expect(key("Delete").defaultPrevented).toBe(true);
  flushSync();
  expect(deleteView.target.querySelectorAll(".timeline-item-video")).toHaveLength(0);
  await deleteView.close();
});

it("trims the empty interval at the playhead with T", async () => {
  const fixture = sampleVideoPlan();
  fixture.items.push({
    ...structuredClone(fixture.items[0]!),
    id: "video-two",
    startFrame: 60,
  });
  const api: EditorPlanApi = {
    load: async () => snapshot(fixture),
    save: async (plan) => snapshot(plan),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  const playhead = view.target.querySelector<HTMLInputElement>("[data-testid='playhead-slider']")!;
  playhead.value = "45";
  playhead.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  const event = new KeyboardEvent("keydown", { key: "t", bubbles: true, cancelable: true });
  window.dispatchEvent(event);
  flushSync();
  expect(event.defaultPrevented).toBe(true);
  expect(
    view.target.querySelector<HTMLElement>("[data-item-id='video-two']")?.dataset.startFrame,
  ).toBe("45");
  await view.close();
});

it("saves the current draft with Cmd+S, including while editing the title", async () => {
  const savedPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async (plan, revision) => {
      savedPlans.push(structuredClone(plan));
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  const title = view.target.querySelector<HTMLInputElement>("#project-title")!;
  title.value = "ショートカット保存";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();

  const event = new KeyboardEvent("keydown", {
    key: "s",
    metaKey: true,
    bubbles: true,
    cancelable: true,
  });
  title.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  await settle();
  expect(savedPlans).toHaveLength(1);
  expect(savedPlans[0]?.title).toBe("ショートカット保存");
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  await view.close();
});

it("waits for inspector duration validation before saving with Cmd+S", async () => {
  const initialPlan = sampleVideoPlan();
  const savedPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => {
      savedPlans.push(structuredClone(plan));
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='video-one']")!.click();
  await settle();
  const duration = view.target.querySelector<HTMLInputElement>(
    "[data-testid='item-duration-frames']",
  )!;
  duration.focus();
  duration.value = "20";
  duration.dispatchEvent(new Event("change", { bubbles: true }));

  const event = new KeyboardEvent("keydown", {
    key: "s",
    metaKey: true,
    bubbles: true,
    cancelable: true,
  });
  duration.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "s",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await settle();
  expect(savedPlans).toHaveLength(1);
  expect(savedPlans[0]?.items.find((item) => item.id === "video-one")?.durationFrames).toBe(20);
  await view.close();
});

it("keeps editor shortcuts working from the preview iframe and preserves its editing guards", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async (plan) => snapshot(plan),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  const activateFrame = () => {
    const iframe = view.target.querySelector("iframe")!;
    const frameWindow = iframe.contentWindow;
    if (!frameWindow) throw new Error("プレビューiframeのwindowが見つかりません");
    iframe.dispatchEvent(new Event("load"));
    flushSync();
    frameWindow.focus();
    return iframe;
  };
  const key = (value: string, options: KeyboardEventInit = {}) => {
    const frameWindow = view.target.querySelector("iframe")?.contentWindow;
    if (!frameWindow) throw new Error("プレビューiframeのwindowが見つかりません");
    const event = new KeyboardEvent("keydown", {
      key: value,
      bubbles: true,
      cancelable: true,
      ...options,
    });
    frameWindow.dispatchEvent(event);
    return event;
  };

  activateFrame();
  const title = view.target.querySelector<HTMLInputElement>("#project-title")!;
  title.value = "iframe履歴";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  title.dispatchEvent(new Event("blur"));
  flushSync();
  expect(
    view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")?.disabled,
  ).toBe(false);
  await settle();
  activateFrame();
  expect(key("z", { metaKey: true }).defaultPrevented).toBe(true);
  flushSync();
  expect(title.value).toBe("旅行動画");
  await settle();
  activateFrame();
  expect(key("z", { metaKey: true, shiftKey: true }).defaultPrevented).toBe(true);
  flushSync();
  expect(title.value).toBe("iframe履歴");

  await settle();
  activateFrame();
  expect(key(" ").defaultPrevented).toBe(true);
  expect(
    view.previewMessages.filter((message) => message.type === "video-studio-play"),
  ).toHaveLength(1);
  const playhead = view.target.querySelector<HTMLInputElement>("#playhead-frame")!;
  playhead.value = "20";
  playhead.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(key("w").defaultPrevented).toBe(true);
  flushSync();
  expect(view.target.querySelector(".frame-readout")?.textContent?.trim()).toBe("00:00:00:00");

  const iframe = activateFrame();
  const frameBody = iframe.contentDocument?.body;
  if (!frameBody) throw new Error("プレビューiframeのbodyが見つかりません");
  const input = iframe.contentDocument!.createElement("input");
  frameBody.append(input);
  const editing = new KeyboardEvent("keydown", { key: "w", bubbles: true, cancelable: true });
  input.dispatchEvent(editing);
  expect(editing.defaultPrevented).toBe(false);
  const composing = key("w", { isComposing: true });
  expect(composing.defaultPrevented).toBe(false);
  expect(view.target.querySelector(".frame-readout")?.textContent?.trim()).toBe("00:00:00:00");

  await view.close();
});

it("leaves editor shortcuts and browser defaults alone while editing text or repeating keys", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async (plan) => snapshot(plan),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  const iframe = view.target.querySelector("iframe")!;
  iframe.dispatchEvent(new Event("load"));
  flushSync();

  const title = view.target.querySelector<HTMLInputElement>("#project-title")!;
  const space = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
  title.dispatchEvent(space);
  expect(space.defaultPrevented).toBe(false);
  const seek = new KeyboardEvent("keydown", { key: "w", bubbles: true, cancelable: true });
  title.dispatchEvent(seek);
  expect(seek.defaultPrevented).toBe(false);
  const undo = new KeyboardEvent("keydown", {
    key: "z",
    metaKey: true,
    bubbles: true,
    cancelable: true,
  });
  title.dispatchEvent(undo);
  expect(undo.defaultPrevented).toBe(false);

  const repeated = new KeyboardEvent("keydown", {
    key: "w",
    repeat: true,
    bubbles: true,
    cancelable: true,
  });
  window.dispatchEvent(repeated);
  expect(repeated.defaultPrevented).toBe(false);
  expect(view.target.querySelector<HTMLInputElement>("#playhead-frame")?.value).toBe("0");
  expect(
    view.previewMessages.filter((message) => message.type === "video-studio-play"),
  ).toHaveLength(0);

  const repeatedSpace = new KeyboardEvent("keydown", {
    key: " ",
    repeat: true,
    bubbles: true,
    cancelable: true,
  });
  window.dispatchEvent(repeatedSpace);
  expect(repeatedSpace.defaultPrevented).toBe(false);
  expect(
    view.previewMessages.filter(
      (message) => message.type === "video-studio-play" || message.type === "video-studio-pause",
    ),
  ).toHaveLength(0);

  const editable = document.createElement("div");
  editable.contentEditable = "true";
  document.body.append(editable);
  const editableSeek = new KeyboardEvent("keydown", { key: "w", bubbles: true, cancelable: true });
  editable.dispatchEvent(editableSeek);
  expect(editableSeek.defaultPrevented).toBe(false);
  const editableUndo = new KeyboardEvent("keydown", {
    key: "z",
    metaKey: true,
    bubbles: true,
    cancelable: true,
  });
  editable.dispatchEvent(editableUndo);
  expect(editableUndo.defaultPrevented).toBe(false);
  editable.remove();

  await view.close();
});

it("tracks visibility changes through undo, save, preview, and reload", async () => {
  const initialPlan = sampleVideoPlan();
  const savedPlans: EditPlanV2[] = [];
  const previewPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () =>
      snapshot(savedPlans[0] ?? initialPlan, savedPlans.length ? "saved" : "initial"),
    save: async (plan, revision) => {
      savedPlans.push(structuredClone(plan));
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async (plan) => {
      previewPlans.push(JSON.parse(JSON.stringify(plan)) as EditPlanV2);
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();

  const visibility = view.target.querySelector<HTMLButtonElement>(
    "[data-track-id='video'] .visibility-toggle",
  )!;
  const save = view.target.querySelector<HTMLButtonElement>(".save-button")!;
  const undo = view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!;
  const redo = view.target.querySelector<HTMLButtonElement>("button[aria-label='やり直す']")!;
  visibility.click();
  flushSync();
  await settle();

  expect(visibility.getAttribute("aria-pressed")).toBe("false");
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("未保存");
  expect(save.disabled).toBe(false);
  expect(undo.disabled).toBe(false);
  const item = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!;
  expect(item).not.toBeNull();
  item.click();
  flushSync();
  expect(item.classList.contains("selected")).toBe(true);
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='source-end-frame']")?.disabled,
  ).toBe(false);

  undo.click();
  flushSync();
  expect(visibility.getAttribute("aria-pressed")).toBe("true");
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  expect(redo.disabled).toBe(false);
  redo.click();
  flushSync();
  await settle();
  expect(visibility.getAttribute("aria-pressed")).toBe("false");
  expect(previewPlans.at(-1)?.tracks[0]?.visible).toBe(false);

  save.click();
  await settle();
  expect(savedPlans[0]?.tracks[0]?.visible).toBe(false);
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  await view.close();

  const reloaded = render(api);
  await settle();
  expect(
    reloaded.target
      .querySelector<HTMLButtonElement>("[data-track-id='video'] .visibility-toggle")
      ?.getAttribute("aria-pressed"),
  ).toBe("false");
  expect(reloaded.target.querySelector("[data-item-id='video-one']")).not.toBeNull();
  expect(previewPlans.at(-1)?.tracks[0]?.visible).toBe(false);
  await reloaded.close();
});

it("saves audio track gain and mute through history, preview, and reload", async () => {
  const initialPlan = sampleAudioPlan();
  const savedPlans: EditPlanV2[] = [];
  const previewPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () =>
      snapshot(savedPlans[0] ?? initialPlan, savedPlans.length ? "saved" : "initial"),
    save: async (plan, revision) => {
      savedPlans.push(structuredClone(plan));
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async (plan) => {
      previewPlans.push(JSON.parse(JSON.stringify(plan)) as EditPlanV2);
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();

  const gain = view.target.querySelector<HTMLInputElement>(
    "[data-testid='audio-track-gain-music']",
  )!;
  const mute = view.target.querySelector<HTMLButtonElement>(
    "[data-track-id='music'] .mute-toggle",
  )!;
  const undo = view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!;
  const redo = view.target.querySelector<HTMLButtonElement>("button[aria-label='やり直す']")!;
  const gainValue = () =>
    view.target.querySelector<HTMLInputElement>("[data-testid='audio-track-gain-music']")!.value;
  gain.value = "2";
  gain.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  expect(view.target.querySelector("[data-testid='audio-clipping-warning']")).not.toBeNull();
  mute.click();
  flushSync();
  await settle();

  expect(view.target.querySelector("[data-testid='audio-clipping-warning']")).toBeNull();
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("未保存");
  expect(gainValue()).toBe("2");
  expect(mute.getAttribute("aria-pressed")).toBe("true");
  expect(undo.disabled).toBe(false);

  undo.click();
  flushSync();
  expect(gainValue()).toBe("2");
  expect(mute.getAttribute("aria-pressed")).toBe("false");
  expect(redo.disabled).toBe(false);

  undo.click();
  flushSync();
  expect(gainValue()).toBe("1");
  expect(mute.getAttribute("aria-pressed")).toBe("false");

  redo.click();
  flushSync();
  expect(gainValue()).toBe("2");
  expect(mute.getAttribute("aria-pressed")).toBe("false");

  redo.click();
  flushSync();
  expect(gainValue()).toBe("2");
  expect(mute.getAttribute("aria-pressed")).toBe("true");
  await settle();

  expect(previewPlans.at(-1)?.tracks.find((track) => track.id === "music")).toMatchObject({
    gain: 2,
    muted: true,
  });

  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(savedPlans[0]?.tracks.find((track) => track.id === "music")).toMatchObject({
    gain: 2,
    muted: true,
  });
  await view.close();

  const reloaded = render(api);
  await settle();
  expect(
    reloaded.target.querySelector<HTMLInputElement>("[data-testid='audio-track-gain-music']")
      ?.value,
  ).toBe("2");
  expect(
    reloaded.target
      .querySelector<HTMLButtonElement>("[data-track-id='music'] .mute-toggle")
      ?.getAttribute("aria-pressed"),
  ).toBe("true");
  expect(previewPlans.at(-1)?.tracks.find((track) => track.id === "music")).toMatchObject({
    gain: 2,
    muted: true,
  });
  await reloaded.close();
});

it("keeps simultaneous captions and constrains numeric and preview placement through undo, save, and reload", async () => {
  const initialPlan = samplePlan();
  const second = structuredClone(initialPlan.items[0]!);
  second.id = "caption-two";
  if (second.type !== "caption") throw new Error("caption fixture is invalid");
  second.settings.text = "同時表示の字幕";
  initialPlan.items.push(second);
  const savedPlans: EditPlanV2[] = [];
  const previewPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () =>
      snapshot(savedPlans[0] ?? initialPlan, savedPlans.length ? "saved" : "initial"),
    save: async (plan, revision) => {
      savedPlans.push(structuredClone(plan));
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async (plan) => {
      previewPlans.push(JSON.parse(JSON.stringify(plan)) as EditPlanV2);
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();
  expect(previewPlans.at(-1)?.items.filter((item) => item.type === "caption")).toHaveLength(2);
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  await settle();
  const aspect = view.target.querySelector<HTMLSelectElement>(
    "select[aria-label='プレビュー画角']",
  )!;
  aspect.value = "portrait";
  aspect.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  expect(view.target.textContent).toContain("縦 9:16 中心X");
  const iframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: {
        type: "video-studio-caption-metrics",
        itemId: "caption-one",
        x: 0.37,
        y: 0.9,
        width: 0.8,
        lineBreaks: [],
        boxHeight: 0.12,
      },
    }),
  );
  const width = view.target.querySelector<HTMLInputElement>("[data-testid='caption-width']")!;
  width.value = "0.4";
  width.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await settle();
  const requestId = 1;
  const currentIframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: currentIframe.contentWindow,
      data: {
        type: "video-studio-caption-placement-measured",
        requestId,
        itemId: "caption-one",
        aspect: "portrait",
        placement: { mode: "center", x: 0.37, y: 0.9, width: 0.4, lineBreaks: [] },
        boxHeight: 0.98,
      },
    }),
  );
  flushSync();
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='caption-position-x']")?.value,
  ).toBe("0.37");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='caption-position-y']")?.value,
  ).toBe("0.51");
  expect(view.target.querySelector<HTMLInputElement>("[data-testid='caption-width']")?.value).toBe(
    "0.4",
  );
  await settle();
  const activeIframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;

  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: activeIframe.contentWindow,
      data: {
        type: "video-studio-caption-placement",
        itemId: "caption-one",
        placement: {
          mode: "center",
          x: 0.98,
          y: 0.99,
          width: 0.4,
          boxHeight: 0.98,
          lineBreaks: [],
        },
      },
    }),
  );
  flushSync();
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='caption-position-x']")?.value,
  ).toBe("0.8");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='caption-position-y']")?.value,
  ).toBe("0.51");

  view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!.click();
  flushSync();
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='caption-position-y']")?.value,
  ).toBe("0.51");
  view.target.querySelector<HTMLButtonElement>("button[aria-label='やり直す']")!.click();
  flushSync();
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(savedPlans[0]?.items.find((item) => item.id === "caption-one")).toMatchObject({
    settings: {
      placement: { landscape: { mode: "legacy-v1" }, portrait: { x: 0.8, y: 0.51, width: 0.4 } },
    },
  });
  await view.close();

  const reloaded = render(api);
  await settle();
  reloaded.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const reloadedAspect = reloaded.target.querySelector<HTMLSelectElement>(
    "select[aria-label='プレビュー画角']",
  )!;
  reloadedAspect.value = "portrait";
  reloadedAspect.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  expect(
    reloaded.target.querySelector<HTMLInputElement>("[data-testid='caption-position-x']")?.value,
  ).toBe("0.8");
  expect(
    reloaded.target.querySelector<HTMLInputElement>("[data-testid='caption-position-y']")?.value,
  ).toBe("0.51");
  await reloaded.close();
});

it("saves common caption style overrides and reloads them with the render preset", async () => {
  const initialPlan = samplePlan();
  const savedPlans: EditPlanV2[] = [];
  const previewPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () =>
      snapshot(savedPlans[0] ?? initialPlan, savedPlans.length ? "saved" : "initial"),
    save: async (plan, revision) => {
      savedPlans.push(structuredClone(plan));
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async (plan) => {
      previewPlans.push(JSON.parse(JSON.stringify(plan)) as EditPlanV2);
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const fontSize = view.target.querySelector<HTMLInputElement>(
    "[data-testid='caption-font-size']",
  )!;
  fontSize.value = "88";
  fontSize.dispatchEvent(new Event("change", { bubbles: true }));
  await finishCaptionMeasurement(1);
  const font = view.target.querySelector<HTMLInputElement>("[data-testid='caption-font']")!;
  font.value = "serif";
  font.dispatchEvent(new Event("change", { bubbles: true }));
  await finishCaptionMeasurement(2);
  const color = view.target.querySelector<HTMLInputElement>("[data-testid='caption-text-color']")!;
  color.value = "#123456";
  color.dispatchEvent(new Event("change", { bubbles: true }));
  await finishCaptionMeasurement(3);
  const background = view.target.querySelector<HTMLInputElement>(
    "[data-testid='caption-background-color']",
  )!;
  background.value = "rgba(10, 20, 30, 0.75)";
  background.dispatchEvent(new Event("change", { bubbles: true }));
  await finishCaptionMeasurement(4);

  expect(previewPlans.at(-1)?.captionStyle).toEqual({
    fontSize: 88,
    font: "serif",
    textColor: "#123456",
    backgroundColor: "rgba(10, 20, 30, 0.75)",
  });
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(savedPlans[0]?.captionStyle).toEqual(previewPlans.at(-1)?.captionStyle);
  await view.close();

  const reloaded = render(api);
  await settle();
  reloaded.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  expect(
    reloaded.target.querySelector<HTMLInputElement>("[data-testid='caption-font-size']")?.value,
  ).toBe("88");
  expect(
    reloaded.target.querySelector<HTMLInputElement>("[data-testid='caption-font']")?.value,
  ).toBe("serif");
  expect(
    reloaded.target.querySelector<HTMLInputElement>("[data-testid='caption-text-color']")?.value,
  ).toBe("#123456");
  expect(
    reloaded.target.querySelector<HTMLInputElement>("[data-testid='caption-background-color']")
      ?.value,
  ).toBe("rgba(10, 20, 30, 0.75)");
  await reloaded.close();
});

it("measures caption body changes in both aspects and clamps expanded text before history", async () => {
  const initialPlan = samplePlan();
  const previewPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async (plan) => {
      previewPlans.push(JSON.parse(JSON.stringify(plan)) as EditPlanV2);
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "画面下端からはみ出す長い字幕本文";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await finishCaptionMeasurement(1, ["caption-one"], 0.4);

  const committed = previewPlans.at(-1)?.items.find((item) => item.id === "caption-one");
  expect(committed?.type).toBe("caption");
  if (committed?.type === "caption") {
    expect(committed.settings.text).toBe("画面下端からはみ出す長い字幕本文");
    expect(committed.settings.placement.landscape).toMatchObject({ mode: "center", y: 0.8 });
    expect(committed.settings.placement.portrait).toMatchObject({ mode: "center", y: 0.8 });
  }
  await view.close();
});

it("does not cache caption metrics for missing, locked, or hidden targets", async () => {
  for (const target of ["missing", "locked", "hidden"] as const) {
    const initialPlan = samplePlan();
    if (target === "locked") initialPlan.tracks[0]!.locked = true;
    if (target === "hidden") initialPlan.tracks[0]!.visible = false;
    const view = render({
      load: async () => snapshot(initialPlan),
      save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
      preview: async () => "<html></html>",
    });
    await settle();
    view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
    flushSync();
    const iframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
    iframe.dispatchEvent(new Event("load"));
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        source: iframe.contentWindow,
        data: {
          type: "video-studio-caption-metrics",
          itemId: target === "missing" ? "missing-caption" : "caption-one",
          x: 0.4,
          y: 0.6,
          width: 0.5,
          lineBreaks: [],
          boxHeight: 0.12,
        },
      }),
    );
    flushSync();
    const width = view.target.querySelector<HTMLInputElement>("[data-testid='caption-width']");
    if (width) {
      width.value = "0.6";
      width.dispatchEvent(new Event("change", { bubbles: true }));
      flushSync();
    }
    expect(
      view.previewMessages.some(
        (message) => message.type === "video-studio-measure-caption-placement",
      ),
    ).toBe(false);
    expect(
      view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")?.disabled,
    ).toBe(true);
    await view.close();
  }
});

it("ignores caption metrics from the current iframe after the plan generation changes", async () => {
  const initialPlan = samplePlan();
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  await settle();
  const iframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
  iframe.dispatchEvent(new Event("load"));

  const narration = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  narration.value = "更新後の読み上げ文";
  narration.dispatchEvent(new Event("change", { bubbles: true }));
  expect(view.target.querySelector("iframe")).toBe(iframe);
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: {
        type: "video-studio-caption-metrics",
        itemId: "caption-one",
        x: 0.4,
        y: 0.6,
        width: 0.5,
        lineBreaks: [],
        boxHeight: 0.12,
      },
    }),
  );
  flushSync();

  const width = view.target.querySelector<HTMLInputElement>("[data-testid='caption-width']")!;
  expect(width.disabled).toBe(true);
  expect(width.value).toBe("0.8");

  await settle();
  const currentIframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
  currentIframe.dispatchEvent(new Event("load"));
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: currentIframe.contentWindow,
      data: {
        type: "video-studio-caption-metrics",
        itemId: "caption-one",
        x: 0.4,
        y: 0.6,
        width: 0.5,
        lineBreaks: [],
        boxHeight: 0.12,
      },
    }),
  );
  flushSync();
  expect(width.disabled).toBe(false);
  expect(width.value).toBe("0.5");
  await view.close();
});

it("keeps narration edits made while caption body measurement is pending in history order", async () => {
  const initialPlan = samplePlan();
  const previewPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async (plan) => {
      previewPlans.push(structuredClone(plan));
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();

  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "計測中に変更した字幕本文";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  const narration = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  narration.value = "計測中に変更した読み上げ文";
  narration.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  await finishCaptionMeasurement(1, ["caption-one"], 0.4);
  const edited = previewPlans.at(-1)?.items.find((item) => item.id === "caption-one");
  expect(edited?.type === "caption" ? edited.settings.text : undefined).toBe(
    "計測中に変更した字幕本文",
  );
  expect(edited?.type === "caption" ? edited.settings.narrationText : undefined).toBe(
    "計測中に変更した読み上げ文",
  );

  view.target.querySelector<HTMLButtonElement>("[aria-label='元に戻す']")!.click();
  flushSync();
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-narration-text']")?.value,
  ).toBe("こんにちは");
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")?.value,
  ).toBe("計測中に変更した字幕本文");
  view.target.querySelector<HTMLButtonElement>("[aria-label='元に戻す']")!.click();
  flushSync();
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")?.value,
  ).toBe("こんにちは");

  view.target.querySelector<HTMLButtonElement>("[aria-label='やり直す']")!.click();
  flushSync();
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")?.value,
  ).toBe("計測中に変更した字幕本文");
  view.target.querySelector<HTMLButtonElement>("[aria-label='やり直す']")!.click();
  flushSync();
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-narration-text']")?.value,
  ).toBe("計測中に変更した読み上げ文");
  await view.close();
});

it("keeps FIFO caption edits queued after the first edit starts a new measurement", async () => {
  const initialPlan = samplePlan();
  const previewPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async (plan) => {
      previewPlans.push(structuredClone(plan));
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "最初の計測本文";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  const narration = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  narration.value = "先に適用する読み上げ文";
  narration.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  text.value = "二度目の計測本文";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  narration.value = "二度目の計測後に適用する読み上げ文";
  narration.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  await finishCaptionMeasurement(1);
  expect(previewPlans.at(-1)?.items.find((item) => item.id === "caption-one")).toMatchObject({
    settings: { text: "二度目の計測本文", narrationText: "先に適用する読み上げ文" },
  });
  await finishCaptionMeasurement(2);
  expect(previewPlans.at(-1)?.items.find((item) => item.id === "caption-one")).toMatchObject({
    settings: { text: "二度目の計測本文", narrationText: "二度目の計測後に適用する読み上げ文" },
  });
  await view.close();
});

it("rejects a queued resize when an earlier source trim makes it exceed the asset", async () => {
  const captionPlan = samplePlan();
  const initialPlan = parseV2({
    ...captionPlan,
    tracks: [
      ...captionPlan.tracks,
      { id: "video", type: "video", order: 1, visible: true, locked: false },
    ],
    items: [
      ...captionPlan.items,
      {
        id: "video-one",
        trackId: "video",
        type: "video",
        asset: "assets/station.mp4",
        sourceStartFrame: 0,
        startFrame: 0,
        durationFrames: 100,
        settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
      },
    ],
  });
  const assetApi: EditorAssetApi = {
    ...unusedAssetImports,
    list: async () => emptyAssetCatalog,
    metadata: async (asset) => ({
      asset,
      kind: "video",
      extension: ".mp4",
      durationSeconds: 100 / 30,
      width: 1920,
      height: 1080,
      hasAudio: false,
    }),
  };
  const view = render(
    {
      load: async () => snapshot(initialPlan, "queued-resize-revision"),
      save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
      preview: async () => "<html></html>",
    },
    undefined,
    assetApi,
  );
  await settle();

  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const captionText = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-text']",
  )!;
  captionText.value = "計測中も保持する字幕";
  captionText.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  view.target.querySelector<HTMLElement>("[data-item-id='video-one']")!.click();
  flushSync();

  const sourceStart = view.target.querySelector<HTMLInputElement>(
    "[data-testid='source-start-frame']",
  )!;
  sourceStart.value = "50";
  sourceStart.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  const duration = view.target.querySelector<HTMLInputElement>(
    "[data-testid='item-duration-frames']",
  )!;
  duration.value = "100";
  duration.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();

  await finishCaptionMeasurement(1);

  expect(view.target.querySelector('[data-testid="edit-error"]')?.textContent).toContain(
    "変更後の尺が素材の終端を超えています",
  );
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='source-start-frame']")?.value,
  ).toBe("50");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='item-duration-frames']")?.value,
  ).toBe("50");
  expect(
    view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")?.dataset
      .durationFrames,
  ).toBe("50");
  expect(view.target.querySelector("[data-item-id='caption-one']")?.textContent).toContain(
    "計測中も保持する字幕",
  );
  expect(
    view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")?.disabled,
  ).toBe(false);
  await view.close();
});

it("discards queued narration when caption measurement fails", async () => {
  const initialPlan = samplePlan();
  initialPlan.tracks.push({
    id: "music",
    type: "audio",
    order: 1,
    visible: true,
    locked: false,
    gain: 1,
    muted: false,
  });
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "測定失敗する字幕本文";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  const narration = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  narration.value = "測定失敗時に残してはいけない読み上げ文";
  narration.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  const gain = view.target.querySelector<HTMLInputElement>(
    "[data-testid='audio-track-gain-music']",
  )!;
  gain.value = "2";
  gain.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  expect(gain.value).toBe("2");

  await finishCaptionMeasurement(1, ["caption-one"], { landscape: 0.12, portrait: 1.2 });
  await settle();
  expect(view.target.querySelector("[data-testid='edit-error']")?.textContent).toContain(
    "キャンバスに収まりません",
  );
  expect(
    view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")?.disabled,
  ).toBe(true);
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")?.value,
  ).toBe("こんにちは");
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-narration-text']")?.value,
  ).toBe("こんにちは");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='audio-track-gain-music']")?.value,
  ).toBe("1");
  await view.close();
});

it("discards queued edits when caption measurement is rejected", async () => {
  const initialPlan = samplePlan();
  let previewCalls = 0;
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async () => {
      if (++previewCalls > 1) throw new Error("字幕計測を開始できませんでした");
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "拒否される計測";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  const narration = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  narration.value = "再生されてはいけない読み上げ文";
  narration.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await settle();

  expect(view.target.querySelector("[data-testid='edit-error']")?.textContent).toContain(
    "字幕計測を開始できませんでした",
  );
  expect(
    view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")?.disabled,
  ).toBe(true);
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")?.value,
  ).toBe("こんにちは");
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-narration-text']")?.value,
  ).toBe("こんにちは");
  await view.close();
});

it("cancels Inspector placement when caption measurement rejects and keeps committed legacy metrics", async () => {
  const initialPlan = samplePlan();
  let rejectMeasurement!: (error: Error) => void;
  const pendingMeasurement = new Promise<string>((_resolve, reject) => {
    rejectMeasurement = reject;
  });
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (nextPlan, revision) => snapshot(nextPlan, `${revision}-saved`),
    preview: async (nextPlan) => {
      const caption = nextPlan.items.find((item) => item.id === "caption-one");
      return caption?.type === "caption" && caption.settings.text === "計測失敗する本文"
        ? pendingMeasurement
        : "<html></html>";
    },
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  await settle();
  let iframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
  iframe.dispatchEvent(new Event("load"));
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: {
        type: "video-studio-caption-metrics",
        itemId: "caption-one",
        x: 0.41,
        y: 0.6,
        width: 0.75,
        lineBreaks: [],
        boxHeight: 0.12,
      },
    }),
  );
  flushSync();

  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "計測失敗する本文";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await settle();
  const xInput = view.target.querySelector<HTMLInputElement>("[data-testid='caption-position-x']")!;
  expect(xInput.disabled).toBe(false);
  xInput.value = "0.68";
  xInput.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  rejectMeasurement(new Error("字幕計測を拒否しました"));
  await settle();
  expect(view.target.querySelector("[data-testid='edit-error']")?.textContent).toContain(
    "字幕計測を拒否しました",
  );
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")?.value,
  ).toBe("こんにちは");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='caption-position-x']")?.value,
  ).toBe("0.41");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='caption-position-x']")?.disabled,
  ).toBe(false);

  iframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: {
        type: "video-studio-caption-placement-measured",
        requestId: 1,
        itemId: "caption-one",
        aspect: "landscape",
        placement: { mode: "center", x: 0.68, y: 0.6, width: 0.75, lineBreaks: [] },
        boxHeight: 0.12,
      },
    }),
  );
  flushSync();
  expect(
    view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")?.disabled,
  ).toBe(true);

  const widthInput = view.target.querySelector<HTMLInputElement>("[data-testid='caption-width']")!;
  widthInput.value = "0.6";
  widthInput.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: {
        type: "video-studio-caption-placement-measured",
        requestId: 2,
        itemId: "caption-one",
        aspect: "landscape",
        placement: { mode: "center", x: 0.41, y: 0.6, width: 0.6, lineBreaks: [] },
        boxHeight: 0.12,
      },
    }),
  );
  flushSync();
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='caption-position-x']")?.value,
  ).toBe("0.41");
  expect(view.target.querySelector<HTMLInputElement>("[data-testid='caption-width']")?.value).toBe(
    "0.6",
  );
  await view.close();
});

it("cancels pending inspector placement before save and saves the measured placement after retry", async () => {
  const initialPlan = samplePlan();
  const caption = initialPlan.items.find((item) => item.id === "caption-one");
  if (caption?.type !== "caption") throw new Error("caption fixture is invalid");
  for (const aspect of ["landscape", "portrait"] as const) {
    caption.settings.placement[aspect] = {
      mode: "center",
      x: 0.5,
      y: 0.5,
      width: 0.8,
      lineBreaks: [],
    };
  }
  const savedPlans: EditPlanV2[] = [];
  let persistedPlan = structuredClone(initialPlan);
  const api: EditorPlanApi = {
    load: async () =>
      snapshot(structuredClone(persistedPlan), savedPlans.length ? "saved" : "initial"),
    save: async (nextPlan, revision) => {
      savedPlans.push(structuredClone(nextPlan));
      persistedPlan = structuredClone(nextPlan);
      return snapshot(nextPlan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const narrationBeforePlacement = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  narrationBeforePlacement.value = "保存前に計画を変更";
  narrationBeforePlacement.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  const width = view.target.querySelector<HTMLInputElement>("[data-testid='caption-width']")!;
  width.value = "0.6";
  width.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(savedPlans).toHaveLength(0);
  expect(view.target.querySelector("[data-testid='edit-error']")?.textContent).toContain(
    "配置の計測中だったため保存を中止しました",
  );

  const retryWidth = view.target.querySelector<HTMLInputElement>("[data-testid='caption-width']")!;
  retryWidth.value = "0.7";
  retryWidth.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  const iframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: {
        type: "video-studio-caption-placement-measured",
        requestId: 2,
        itemId: "caption-one",
        aspect: "landscape",
        placement: { mode: "center", x: 0.5, y: 0.5, width: 0.7, lineBreaks: [] },
        boxHeight: 0.12,
      },
    }),
  );
  flushSync();
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(savedPlans).toHaveLength(1);
  expect(savedPlans[0]?.items.find((item) => item.id === "caption-one")).toMatchObject({
    settings: { placement: { landscape: { x: 0.5, y: 0.5, width: 0.7 } } },
  });
  await view.close();

  const reloaded = render(api);
  await settle();
  reloaded.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  expect(
    reloaded.target.querySelector<HTMLInputElement>("[data-testid='caption-width']")?.value,
  ).toBe("0.7");
  await reloaded.close();
});

it("composes inspector placement fields and ignores an older measurement response", async () => {
  const initialPlan = samplePlan();
  const caption = initialPlan.items.find((item) => item.id === "caption-one");
  if (caption?.type !== "caption") throw new Error("caption fixture is invalid");
  for (const aspect of ["landscape", "portrait"] as const) {
    caption.settings.placement[aspect] = {
      mode: "center",
      x: 0.5,
      y: 0.5,
      width: 0.8,
      lineBreaks: [],
    };
  }
  const savedPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (nextPlan, revision) => {
      savedPlans.push(structuredClone(nextPlan));
      return snapshot(nextPlan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  await settle();
  const iframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
  iframe.dispatchEvent(new Event("load"));

  const xInput = view.target.querySelector<HTMLInputElement>("[data-testid='caption-position-x']")!;
  xInput.value = "0.62";
  xInput.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  const widthInput = view.target.querySelector<HTMLInputElement>("[data-testid='caption-width']")!;
  widthInput.value = "0.7";
  widthInput.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  const sendPlacementResult = (requestId: number, x: number, width: number) => {
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        source: iframe.contentWindow,
        data: {
          type: "video-studio-caption-placement-measured",
          requestId,
          itemId: "caption-one",
          aspect: "landscape",
          placement: { mode: "center", x, y: 0.5, width, lineBreaks: [] },
          boxHeight: 0.12,
        },
      }),
    );
    flushSync();
  };
  sendPlacementResult(1, 0.91, 0.8);
  expect(
    view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")?.disabled,
  ).toBe(true);

  sendPlacementResult(2, 0.62, 0.7);
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(savedPlans[0]?.items.find((item) => item.id === "caption-one")).toMatchObject({
    settings: { placement: { landscape: { x: 0.62, y: 0.5, width: 0.7 } } },
  });
  await view.close();
});

it("visibly cancels pending inspector placement when its plan context changes", async () => {
  const initialPlan = samplePlan();
  const caption = initialPlan.items.find((item) => item.id === "caption-one");
  if (caption?.type !== "caption") throw new Error("caption fixture is invalid");
  caption.settings.placement.landscape = {
    mode: "center",
    x: 0.5,
    y: 0.5,
    width: 0.8,
    lineBreaks: [],
  };
  const savedPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (nextPlan, revision) => {
      savedPlans.push(structuredClone(nextPlan));
      return snapshot(nextPlan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const xInput = view.target.querySelector<HTMLInputElement>("[data-testid='caption-position-x']")!;
  xInput.value = "0.62";
  xInput.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  const narration = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  narration.value = "別の確定済み変更";
  narration.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  expect(view.target.querySelector("[data-testid='edit-error']")?.textContent).toContain(
    "保留中の字幕計測・配置を破棄しました",
  );
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='caption-position-x']")?.value,
  ).toBe("0.5");
  expect(view.target.querySelector<HTMLInputElement>("[data-testid='caption-width']")?.value).toBe(
    "0.8",
  );
  await settle();
  const iframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: {
        type: "video-studio-caption-placement-measured",
        requestId: 1,
        itemId: "caption-one",
        aspect: "landscape",
        placement: { mode: "center", x: 0.62, y: 0.5, width: 0.8, lineBreaks: [] },
        boxHeight: 0.12,
      },
    }),
  );
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(savedPlans[0]?.items.find((item) => item.id === "caption-one")).toMatchObject({
    settings: {
      narrationText: "別の確定済み変更",
      placement: { landscape: { x: 0.5, width: 0.8 } },
    },
  });
  await view.close();
});

it("reports and rolls back inspector placement invalidated by a successful caption measurement", async () => {
  const initialPlan = samplePlan();
  const caption = initialPlan.items.find((item) => item.id === "caption-one");
  if (caption?.type !== "caption") throw new Error("caption fixture is invalid");
  for (const aspect of ["landscape", "portrait"] as const) {
    caption.settings.placement[aspect] = {
      mode: "center",
      x: 0.5,
      y: 0.5,
      width: 0.8,
      lineBreaks: [],
    };
  }
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (nextPlan, revision) => snapshot(nextPlan, `${revision}-saved`),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();

  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "計測後に確定する字幕";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  const xInput = view.target.querySelector<HTMLInputElement>("[data-testid='caption-position-x']")!;
  xInput.value = "0.72";
  xInput.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  await finishCaptionMeasurement(1);
  await settle();
  expect(view.target.querySelector("[data-testid='edit-error']")?.textContent).toContain(
    "保留中の配置変更を破棄しました",
  );
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")?.value,
  ).toBe("計測後に確定する字幕");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='caption-position-x']")?.value,
  ).toBe("0.5");
  await view.close();
});

it("rolls back the caption editor again when the same validation error repeats", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(samplePlan()),
    save: async (nextPlan, revision) => snapshot(nextPlan, `${revision}-saved`),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const rejectFontSize = () => {
    const input = view.target.querySelector<HTMLInputElement>("[data-testid='caption-font-size']")!;
    input.value = "300";
    input.dispatchEvent(new Event("change", { bubbles: true }));
    flushSync();
  };

  rejectFontSize();
  const firstError = view.target.querySelector("[data-testid='edit-error']")?.textContent;
  expect(firstError).toBeTruthy();
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='caption-font-size']")?.value,
  ).toBe("72");
  rejectFontSize();
  expect(view.target.querySelector("[data-testid='edit-error']")?.textContent).toBe(firstError);
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='caption-font-size']")?.value,
  ).toBe("72");
  await view.close();
});

it("refreshes preview from the committed plan when a stale preview drag is rejected", async () => {
  const initialPlan = structuredClone(samplePlan());
  const caption = initialPlan.items.find((item) => item.id === "caption-one");
  if (caption?.type !== "caption") throw new Error("caption fixture is invalid");
  caption.settings.placement.landscape = {
    mode: "center",
    x: 0.5,
    y: 0.5,
    width: 0.8,
    lineBreaks: [],
  };
  const previewPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (nextPlan, revision) => snapshot(nextPlan, `${revision}-saved`),
    preview: async (nextPlan) => {
      previewPlans.push(structuredClone(nextPlan));
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const narration = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  narration.value = "新しい読み上げ文";
  narration.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await settle();
  const iframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
  iframe.dispatchEvent(new Event("load"));
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: {
        type: "video-studio-caption-placement-error",
        itemId: "caption-one",
        message: "字幕配置を拒否しました。",
      },
    }),
  );
  await settle();
  expect(view.target.querySelector("[data-testid='edit-error']")?.textContent).toContain(
    "字幕配置を拒否しました",
  );
  expect(previewPlans.at(-1)?.items.find((item) => item.id === "caption-one")).toMatchObject({
    settings: { placement: { landscape: { x: 0.5, y: 0.5, width: 0.8 } } },
  });
  await view.close();
});

it("rolls back Inspector placement on repeated identical preview rejections", async () => {
  const initialPlan = samplePlan();
  const caption = initialPlan.items.find((item) => item.id === "caption-one");
  if (caption?.type !== "caption") throw new Error("caption fixture is invalid");
  caption.settings.placement.landscape = {
    mode: "center",
    x: 0.5,
    y: 0.5,
    width: 0.8,
    lineBreaks: [],
  };
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (nextPlan, revision) => snapshot(nextPlan, `${revision}-saved`),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  await settle();

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const xInput = view.target.querySelector<HTMLInputElement>(
      "[data-testid='caption-position-x']",
    )!;
    xInput.value = "0.7";
    xInput.dispatchEvent(new Event("change", { bubbles: true }));
    flushSync();
    const iframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        source: iframe.contentWindow,
        data: {
          type: "video-studio-caption-placement-error",
          itemId: "caption-one",
          message: "字幕配置を拒否しました。",
        },
      }),
    );
    flushSync();
    expect(
      view.target.querySelector<HTMLInputElement>("[data-testid='caption-position-x']")?.value,
    ).toBe("0.5");
    expect(view.target.querySelector("[data-testid='edit-error']")?.textContent).toBe(
      "字幕配置を拒否しました。",
    );
    await settle();
  }
  expect(
    view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")?.disabled,
  ).toBe(true);
  await view.close();
});

it("restores an unset individual caption style input when undo cancels its pending measurement", async () => {
  const view = render({
    load: async () => snapshot(samplePlan()),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async () => "<html></html>",
  });
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const font = view.target.querySelector<HTMLInputElement>("[data-testid='caption-item-font']")!;
  font.value = "serif";
  font.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await finishCaptionMeasurement(1, ["caption-one"]);
  await settle();

  const committedFont = view.target.querySelector<HTMLInputElement>(
    "[data-testid='caption-item-font']",
  )!;
  committedFont.value = "";
  committedFont.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!.click();
  flushSync();
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='caption-item-font']")?.value,
  ).toBe("");
  await view.close();
});

it("discards queued caption edits on undo and saves caption text while its measurement is pending", async () => {
  const initialPlan = samplePlan();
  const savedPlans: EditPlanV2[] = [];
  let persistedPlan = structuredClone(initialPlan);
  const api: EditorPlanApi = {
    load: async () => snapshot(structuredClone(persistedPlan)),
    save: async (plan, revision) => {
      savedPlans.push(structuredClone(plan));
      persistedPlan = structuredClone(plan);
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const narration = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  narration.value = "先に履歴へ保存する読み上げ文";
  narration.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "Undoで破棄する字幕本文";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  narration.value = "Undo後に復活してはいけない読み上げ文";
  narration.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!.click();
  flushSync();
  await settle();
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-narration-text']")?.value,
  ).toBe("こんにちは");

  const narrationAfterUndo = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  narrationAfterUndo.value = "保存後に復活してはいけない読み上げ文";
  narrationAfterUndo.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  const textAfterUndo = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-text']",
  )!;
  textAfterUndo.value = "保存中の本文T1";
  textAfterUndo.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  textAfterUndo.value = "保存中の本文T2";
  textAfterUndo.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  const fontSize = view.target.querySelector<HTMLInputElement>(
    "[data-testid='caption-font-size']",
  )!;
  fontSize.value = "96";
  fontSize.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await finishCaptionMeasurement(2);
  await finishCaptionMeasurement(3);
  await finishCaptionMeasurement(4);
  await settle();
  expect(savedPlans).toHaveLength(1);
  const savedCaption = savedPlans[0]?.items.find((item) => item.id === "caption-one");
  expect(savedCaption?.type === "caption" ? savedCaption.settings.text : undefined).toBe(
    "保存中の本文T2",
  );
  expect(savedPlans[0]?.captionStyle?.fontSize).toBe(96);
  expect(savedCaption?.type === "caption" ? savedCaption.settings.narrationText : undefined).toBe(
    "保存後に復活してはいけない読み上げ文",
  );
  view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!.click();
  flushSync();
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='caption-font-size']")?.value,
  ).toBe("72");
  view.target.querySelector<HTMLButtonElement>("button[aria-label='やり直す']")!.click();
  flushSync();
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='caption-font-size']")?.value,
  ).toBe("96");
  await view.close();

  const reloaded = render(api);
  await settle();
  reloaded.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const reloadedCaption = reloaded.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-text']",
  );
  expect(reloadedCaption?.value).toBe("保存中の本文T2");
  expect(
    reloaded.target.querySelector<HTMLInputElement>("[data-testid='caption-font-size']")?.value,
  ).toBe("96");
  await reloaded.close();
});

it("reports when caption text changes while a measured placement is in flight", async () => {
  const initialPlan = samplePlan();
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  await settle();
  const iframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
  iframe.dispatchEvent(new Event("load"));
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: {
        type: "video-studio-caption-metrics",
        itemId: "caption-one",
        x: 0.5,
        y: 0.8,
        width: 0.8,
        lineBreaks: [],
        boxHeight: 0.12,
      },
    }),
  );
  flushSync();
  const width = view.target.querySelector<HTMLInputElement>("[data-testid='caption-width']")!;
  width.value = "0.6";
  width.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "配置中に本文を変更";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  expect(view.target.querySelector("[data-testid='edit-error']")?.textContent).toContain(
    "保留中の配置変更を破棄しました",
  );
  await view.close();
});

it("reports and discards a drag queued across caption measurement when its plan snapshot becomes stale", async () => {
  const initialPlan = samplePlan();
  const savedPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => {
      savedPlans.push(structuredClone(plan));
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  await settle();
  const iframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
  iframe.dispatchEvent(new Event("load"));
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: {
        type: "video-studio-caption-metrics",
        itemId: "caption-one",
        x: 0.5,
        y: 0.8,
        width: 0.8,
        lineBreaks: [],
        boxHeight: 0.12,
      },
    }),
  );
  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "測定中の新しい本文";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: {
        type: "video-studio-caption-placement",
        itemId: "caption-one",
        placement: {
          mode: "center",
          x: 0.82,
          y: 0.76,
          width: 0.8,
          lineBreaks: [],
          boxHeight: 0.12,
        },
      },
    }),
  );
  flushSync();

  await finishCaptionMeasurement(1);
  expect(view.target.querySelector("[data-testid='edit-error']")?.textContent).toContain(
    "編集計画が更新されたため、配置変更を適用できませんでした",
  );
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(savedPlans[0]?.items.find((item) => item.id === "caption-one")).toMatchObject({
    settings: { text: "測定中の新しい本文" },
  });
  const savedCaption = savedPlans[0]?.items.find((item) => item.id === "caption-one");
  expect(
    savedCaption?.type === "caption" ? savedCaption.settings.placement.landscape : undefined,
  ).not.toMatchObject({ x: 0.82, y: 0.76 });
  await view.close();
});

it("does not replay queued caption placement after the track is locked or hidden", async () => {
  for (const mode of ["lock", "hide"] as const) {
    const initialPlan = samplePlan();
    const caption = initialPlan.items.find((item) => item.id === "caption-one");
    if (caption?.type !== "caption") throw new Error("caption fixture is invalid");
    caption.settings.placement.landscape = {
      mode: "center",
      x: 0.5,
      y: 0.5,
      width: 0.8,
      lineBreaks: [],
    };
    const previewPlans: EditPlanV2[] = [];
    const api: EditorPlanApi = {
      load: async () => snapshot(initialPlan),
      save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
      preview: async (plan) => {
        previewPlans.push(structuredClone(plan));
        return "<html></html>";
      },
    };
    const view = render(api);
    await settle();
    view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
    flushSync();
    const iframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
    iframe.dispatchEvent(new Event("load"));
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        source: iframe.contentWindow,
        data: {
          type: "video-studio-caption-metrics",
          itemId: "caption-one",
          x: 0.5,
          y: 0.5,
          width: 0.8,
          lineBreaks: [],
          boxHeight: 0.12,
        },
      }),
    );
    flushSync();
    const width = view.target.querySelector<HTMLInputElement>("[data-testid='caption-width']")!;
    width.value = "0.7";
    width.dispatchEvent(new Event("change", { bubbles: true }));
    flushSync();
    const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
    text.value = "計測中に保護する本文";
    text.dispatchEvent(new Event("change", { bubbles: true }));
    flushSync();
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        source: iframe.contentWindow,
        data: {
          type: "video-studio-caption-placement",
          itemId: "caption-one",
          placement: {
            mode: "center",
            x: 0.7,
            y: 0.6,
            width: 0.7,
            lineBreaks: [],
            boxHeight: 0.12,
          },
        },
      }),
    );
    flushSync();
    const control = view.target.querySelector<HTMLButtonElement>(
      mode === "lock"
        ? "[aria-label='トラックをロック: captions']"
        : "[aria-label='トラック表示: captions']",
    );
    if (!control) throw new Error(`${mode} control not found`);
    control.click();
    flushSync();
    await settle();
    const current = previewPlans.at(-1)?.items.find((item) => item.id === "caption-one");
    expect(
      current?.type === "caption" ? current.settings.placement.landscape : undefined,
    ).toMatchObject({ x: 0.5, y: 0.5 });
    expect(view.target.querySelector("[data-testid='edit-error']")?.textContent).toContain(
      mode === "lock" ? "ロック状態が変わった" : "表示状態が変わった",
    );
    await view.close();
  }
});

it("cleans up pending caption measurement work on unmount", async () => {
  const initialPlan = samplePlan();
  const previewPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async (plan) => {
      previewPlans.push(structuredClone(plan));
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "アンマウントで破棄する本文";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  const previewCount = previewPlans.length;
  await view.close();
  await settle();
  expect(previewPlans).toHaveLength(previewCount);
  expect(document.querySelectorAll("iframe[title^='字幕計測 ']")).toHaveLength(0);
});

it("rejects caption body and narration callbacks for a locked caption track", async () => {
  const initialPlan = samplePlan();
  initialPlan.tracks[0]!.locked = true;
  const previewPlans: EditPlanV2[] = [];
  const savedPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => {
      savedPlans.push(structuredClone(plan));
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async (plan) => {
      previewPlans.push(structuredClone(plan));
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const previewCount = previewPlans.length;

  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.disabled = false;
  text.value = "ロック中の本文変更";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  const narration = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  narration.disabled = false;
  narration.value = "ロック中の読み上げ変更";
  narration.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  expect(previewPlans).toHaveLength(previewCount);
  expect(view.target.querySelector<HTMLButtonElement>("[aria-label='元に戻す']")?.disabled).toBe(
    true,
  );
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(savedPlans).toHaveLength(0);
  await view.close();
});

it("edits, saves, reloads, and histories narration independently from the caption body", async () => {
  const initialPlan = samplePlan();
  const savedPlans: EditPlanV2[] = [];
  const previewPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () =>
      snapshot(savedPlans[0] ?? initialPlan, savedPlans.length ? "saved" : "initial"),
    save: async (plan, revision) => {
      savedPlans.push(structuredClone(plan));
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async (plan) => {
      previewPlans.push(structuredClone(plan));
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const narration = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  narration.value = "別の読み上げ文";
  narration.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();

  const edited = previewPlans.at(-1)?.items.find((item) => item.id === "caption-one");
  expect(edited?.type === "caption" ? edited.settings.text : undefined).toBe("こんにちは");
  expect(edited?.type === "caption" ? edited.settings.narrationText : undefined).toBe(
    "別の読み上げ文",
  );
  view.target.querySelector<HTMLButtonElement>("[aria-label='元に戻す']")!.click();
  flushSync();
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-narration-text']")?.value,
  ).toBe("こんにちは");
  view.target.querySelector<HTMLButtonElement>("[aria-label='やり直す']")!.click();
  flushSync();
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-narration-text']")?.value,
  ).toBe("別の読み上げ文");
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(savedPlans[0]?.items.find((item) => item.type === "caption")).toMatchObject({
    settings: { text: "こんにちは", narrationText: "別の読み上げ文" },
  });
  await view.close();

  const reloaded = render(api);
  await settle();
  reloaded.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  expect(
    reloaded.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")?.value,
  ).toBe("こんにちは");
  expect(
    reloaded.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-narration-text']")
      ?.value,
  ).toBe("別の読み上げ文");
  await reloaded.close();
});

it("adds a caption at the playhead, selects it, and saves it for reload", async () => {
  let saved = samplePlan();
  const previewPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(saved),
    save: async (plan, revision) => {
      saved = parseV2(plan);
      return snapshot(saved, `${revision}-saved`);
    },
    preview: async (plan) => {
      previewPlans.push(structuredClone(plan));
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();
  const pendingRequest = view.previewMessages
    .filter((message) => message.type === "video-studio-measure-caption-plan")
    .at(-1);
  if (pendingRequest?.requestId) {
    await finishCaptionMeasurement(pendingRequest.requestId, ["caption-one"]);
    await settle();
  }
  const addButton = view.target.querySelector<HTMLButtonElement>("[data-testid='add-caption']")!;
  expect(addButton.disabled).toBe(false);
  addButton.click();
  await settle();

  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']");
  expect(text).not.toBeNull();
  expect(text?.value).toBe("字幕を入力");
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  const added = saved.items.find((item) => item.id !== "caption-one");
  expect(saved.items.find((item) => item.id === added?.id)).toMatchObject({
    type: "caption",
    startFrame: 0,
    durationFrames: 150,
  });
  await view.close();

  const reloaded = render(api);
  await settle();
  reloaded.target.querySelector<HTMLElement>(`[data-item-id='${added?.id}']`)!.click();
  flushSync();
  expect(
    reloaded.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")?.value,
  ).toBe("字幕を入力");
  await reloaded.close();
});

it("creates a caption track when the project has none", async () => {
  let saved = sampleVideoPlan();
  const api: EditorPlanApi = {
    load: async () => snapshot(saved),
    save: async (plan, revision) => {
      saved = parseV2(plan);
      return snapshot(saved, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLButtonElement>("[data-testid='add-caption']")!.click();
  await settle();
  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']");
  expect(text?.value).toBe("字幕を入力");
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  const caption = saved.items.find((item) => item.type === "caption");
  expect(
    caption?.type === "caption"
      ? saved.tracks.find((track) => track.id === caption.trackId)
      : undefined,
  ).toMatchObject({ type: "caption", visible: true, locked: false });
  await view.close();
});

it("copies speaker preset values into one caption while keeping the preset and other captions independent", async () => {
  const initialPlan = samplePlan();
  initialPlan.items.push({
    id: "caption-two",
    trackId: "captions",
    type: "caption",
    startFrame: 60,
    durationFrames: 30,
    settings: {
      text: "二つ目",
      placement: { landscape: { mode: "legacy-v1" }, portrait: { mode: "legacy-v1" } },
    },
  });
  initialPlan.speakerPresets = [
    {
      id: "speaker-one",
      displayName: "話者一",
      voice: { engine: "voicevox", speaker: "3", model: "voicevox", voiceId: "3" },
      captionStyle: { font: "Noto Sans JP", textColor: "#00ff00", backgroundColor: "#101820" },
    },
  ];
  let saved = initialPlan;
  const previewPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(saved),
    save: async (plan, revision) => {
      saved = parseV2(plan);
      return snapshot(saved, `${revision}-saved`);
    },
    preview: async (plan) => {
      previewPlans.push(structuredClone(plan));
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  await settle();
  const preset = view.target.querySelector<HTMLSelectElement>(
    "[data-testid='caption-speaker-preset']",
  )!;
  preset.value = "speaker-one";
  preset.dispatchEvent(new Event("change", { bubbles: true }));
  view.target
    .querySelector<HTMLButtonElement>("[data-testid='apply-caption-speaker-preset']")!
    .click();
  await settle();
  const request = view.previewMessages
    .filter((message) => message.type === "video-studio-measure-caption-plan")
    .at(-1);
  if (!request?.requestId) throw new Error("speaker preset caption measurement was not requested");
  await finishCaptionMeasurement(request.requestId, ["caption-one"]);
  await settle();
  expect(
    view.target.querySelector("[data-testid='caption-speaker-preset-notice']")?.textContent,
  ).toContain("「音声を生成」");
  expect(
    view.target.querySelector("[data-testid='caption-speaker-preset-notice']")?.textContent,
  ).not.toContain("再生成");
  view.target.querySelector<HTMLElement>("[data-item-id='caption-two']")!.click();
  flushSync();
  expect(view.target.querySelector("[data-testid='caption-speaker-preset-notice']")).toBeNull();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();

  const applied = saved;
  expect(applied.speakerPresets?.[0]?.voice.speaker).toBe("3");
  expect(applied.items.find((item) => item.id === "caption-one")).toMatchObject({
    settings: {
      voiceGeneration: { engine: "voicevox", speaker: "3", text: "こんにちは" },
      style: { font: "Noto Sans JP", textColor: "#00ff00", backgroundColor: "#101820" },
    },
  });
  expect(applied.items.find((item) => item.id === "caption-two")).not.toHaveProperty(
    "settings.style",
  );

  const speaker = view.target.querySelector<HTMLInputElement>("[data-testid='voice-speaker']")!;
  speaker.value = "9";
  speaker.dispatchEvent(new Event("input", { bubbles: true }));
  speaker.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  const edited = saved;
  const otherCaption = edited.items.find((item) => item.id === "caption-two");
  expect(edited.speakerPresets?.[0]?.voice.speaker).toBe("3");
  expect(edited.items.find((item) => item.id === "caption-one")).toMatchObject({
    settings: { voiceGeneration: { speaker: "9" }, style: { textColor: "#00ff00" } },
  });
  expect(
    otherCaption?.type === "caption" ? otherCaption.settings.style : undefined,
  ).toBeUndefined();
  await view.close();
});

it("saves catalog selections and keeps a preset voice ID that is absent from the current catalog", async () => {
  const initialPlan = samplePlan();
  initialPlan.speakerPresets = [
    {
      id: "speaker-old",
      displayName: "保存済み話者",
      voice: { engine: "voicevox", speaker: "旧話者", model: "voicevox", voiceId: "999" },
      captionStyle: { font: "Noto Sans JP", textColor: "#FFFFFF", backgroundColor: "#101820" },
    },
  ];
  let saved = initialPlan;
  const api: EditorPlanApi = {
    load: async () => snapshot(saved),
    save: async (plan) => {
      saved = parseV2(plan);
      return snapshot(saved, "revision-catalog-saved");
    },
    preview: async () => "<html></html>",
  };
  let generatedMetadata: unknown;
  const voiceApi: EditorVoiceApi = {
    catalog: async (engine) =>
      engine === "voicevox"
        ? [
            {
              speaker: "ずんだもん",
              model: "voicevox",
              voiceId: "3",
              label: "ずんだもん — ノーマル (3)",
            },
          ]
        : [],
    availability: async () => [{ engine: "voicevox", available: true }],
    generate: async ({ metadata }) => {
      generatedMetadata = metadata;
      throw new Error("unexpected");
    },
    adopt: async () => {
      throw new Error("unexpected");
    },
  };
  const view = render(api, undefined, undefined, voiceApi);
  await settle();
  view.target.querySelector<HTMLButtonElement>(".settings-button")!.click();
  await settle();
  const selector = view.target.querySelector<HTMLSelectElement>(
    "[data-testid='speaker-preset-voice-0']",
  )!;
  expect(selector.value).toBe("__existing__");
  expect(selector.textContent).toContain("旧話者 / voicevox / 999");
  expect(view.target.textContent).toContain("保存済みIDは現在の一覧にありません");
  selector.value = "3";
  selector.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(saved.speakerPresets?.[0]?.voice).toMatchObject({
    engine: "voicevox",
    speaker: "ずんだもん",
    model: "voicevox",
    voiceId: "3",
  });
  await view.close();
  const reloaded = render(api, undefined, undefined, voiceApi);
  await settle();
  reloaded.target.querySelector<HTMLButtonElement>(".settings-button")!.click();
  await settle();
  expect(
    reloaded.target.querySelector<HTMLSelectElement>("[data-testid='speaker-preset-voice-0']")
      ?.value,
  ).toBe("3");
  reloaded.target.querySelector<HTMLButtonElement>(".dialog header button")!.click();
  reloaded.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  await settle();
  const appliedPreset = reloaded.target.querySelector<HTMLSelectElement>(
    "[data-testid='caption-speaker-preset']",
  )!;
  appliedPreset.value = "speaker-old";
  appliedPreset.dispatchEvent(new Event("change", { bubbles: true }));
  reloaded.target
    .querySelector<HTMLButtonElement>("[data-testid='apply-caption-speaker-preset']")!
    .click();
  await settle();
  const measurement = reloaded.previewMessages
    .filter((message) => message.type === "video-studio-measure-caption-plan")
    .at(-1);
  if (!measurement?.requestId)
    throw new Error("speaker preset caption measurement was not requested");
  await finishCaptionMeasurement(measurement.requestId, ["caption-one"]);
  await settle();
  reloaded.target.querySelector<HTMLButtonElement>("[data-testid='generate-voice']")!.click();
  await settle();
  expect(generatedMetadata).toMatchObject({
    engine: "voicevox",
    speaker: "ずんだもん",
    model: "voicevox",
    voiceId: "3",
  });
  await reloaded.close();
});

it("regenerates linked audio once after a narration blur and preserves its timeline placement", async () => {
  let saved = withGeneratedVoice(planWithVoiceTrack());
  const linked = saved.items.find((item) => item.type === "audio");
  if (linked?.type !== "audio") throw new Error("generated audio fixture is missing");
  linked.startFrame = 75;
  linked.durationFrames = 48;
  saved = parseV2(saved);
  const originalAudio = structuredClone(saved.items.find((item) => item.type === "audio"));
  let generationCount = 0;
  const api: EditorPlanApi = {
    load: async () => snapshot(saved),
    save: async (plan, revision) => {
      saved = parseV2(plan);
      return snapshot(saved, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const voiceApi: EditorVoiceApi = {
    catalog: async () => [],
    availability: async () => [{ engine: "voicevox", available: true }],
    generate: async ({ metadata }) => {
      generationCount += 1;
      expect(metadata.text).toBe("更新した読み上げ文");
      const next = structuredClone(saved);
      const caption = next.items.find((item) => item.type === "caption");
      const audio = next.items.find((item) => item.type === "audio");
      if (caption?.type !== "caption" || audio?.type !== "audio")
        throw new Error("voice pair is missing");
      caption.settings.voiceGeneration = metadata;
      audio.asset = "assets/audio/voice-00000000-0000-0000-0000-000000000002.wav";
      audio.settings.voiceGeneration = metadata;
      saved = parseV2(next);
      return {
        plan: saved,
        revision: "revision-generated",
        asset: audio.asset,
      };
    },
    adopt: async () => {
      throw new Error("unexpected");
    },
  };
  const view = render(api, undefined, undefined, voiceApi);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  await settle();
  const narration = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  narration.focus();
  narration.value = "更新した読み上げ文";
  narration.blur();
  await settle();

  expect(generationCount).toBe(1);
  const caption = saved.items.find((item) => item.id === "caption-one");
  const audio = saved.items.find((item) => item.type === "audio");
  expect(caption?.type === "caption" ? caption.settings.text : undefined).toBe("こんにちは");
  expect(caption?.type === "caption" ? caption.settings.narrationText : undefined).toBe(
    "更新した読み上げ文",
  );
  expect(audio).toMatchObject({
    id: originalAudio?.id,
    asset: "assets/audio/voice-00000000-0000-0000-0000-000000000002.wav",
    startFrame: originalAudio?.startFrame,
    durationFrames: originalAudio?.durationFrames,
    sourceCaptionId: "caption-one",
    settings: { voiceGeneration: { text: "更新した読み上げ文" } },
  });

  narration.focus();
  narration.blur();
  await settle();
  expect(generationCount).toBe(1);
  await view.close();

  const reloaded = render(api, undefined, undefined, voiceApi);
  await settle();
  reloaded.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  await settle();
  expect(
    reloaded.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-narration-text']")
      ?.value,
  ).toBe("更新した読み上げ文");
  expect(
    reloaded.target.querySelector("[data-testid='generated-voice-asset']")?.textContent,
  ).toContain("voice-00000000-0000-0000-0000-000000000002.wav");
  await reloaded.close();
});

function planWithVoiceTrack(): EditPlanV2 {
  const plan = samplePlan();
  plan.tracks.push({
    id: "audio-voice",
    type: "audio",
    order: 1,
    visible: true,
    locked: false,
    gain: 1,
    muted: false,
  });
  const caption = plan.items.find((item) => item.type === "caption");
  if (caption?.type === "caption") caption.settings.narrationText = "読み上げテキスト";
  return plan;
}

function withGeneratedVoice(plan: EditPlanV2): EditPlanV2 {
  const next = structuredClone(plan);
  next.items.push({
    id: "voice-one",
    trackId: "audio-voice",
    type: "audio",
    asset: "assets/audio/voice-00000000-0000-0000-0000-000000000001.wav",
    startFrame: 0,
    durationFrames: 48,
    sourceStartFrame: 0,
    sourceCaptionId: "caption-one",
    settings: {
      gain: 1,
      voiceGeneration: {
        engine: "voicevox",
        speaker: "ずんだもん",
        model: "voicevox",
        voiceId: "3",
        text: "読み上げテキスト",
      },
    },
  });
  return parseV2(next);
}

it("disables only voice generation when an engine is unavailable and keeps the existing WAV inspector usable", async () => {
  const plan = withGeneratedVoice(planWithVoiceTrack());
  const api: EditorPlanApi = {
    load: async () => snapshot(plan),
    save: async () => snapshot(plan),
    preview: async () => "<html></html>",
  };
  const voiceApi: EditorVoiceApi = {
    catalog: async () => [],
    availability: async () => [
      { engine: "voicevox", available: false, reason: "Voiceboxを起動してください" },
    ],
    generate: async () => {
      throw new Error("unexpected");
    },
    adopt: async () => {
      throw new Error("unexpected");
    },
  };
  const view = render(api, undefined, undefined, voiceApi);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  await settle();
  expect(
    view.target.querySelector<HTMLButtonElement>("[data-testid='generate-voice']")?.disabled,
  ).toBe(true);
  expect(
    view.target.querySelector("[data-testid='voice-engine-unavailable']")?.textContent,
  ).toContain("Voiceboxを起動してください");
  view.target.querySelector<HTMLElement>("[data-item-id='voice-one']")!.click();
  await settle();
  expect(
    view.target.querySelector("[data-testid='asset-path']")?.textContent ?? view.target.textContent,
  ).toContain("assets/audio/voice-00000000-0000-0000-0000-000000000001.wav");
  expect(view.target.querySelector("[data-testid='audio-fade-in']")).not.toBeNull();
  await view.close();
});

it("saves the separate narration text before generation and synchronizes the returned plan", async () => {
  const initial = planWithVoiceTrack();
  let saved: EditPlanV2 = initial;
  let receivedText = "";
  let generationCount = 0;
  const api: EditorPlanApi = {
    load: async () => snapshot(saved),
    save: async (plan) => {
      saved = parseV2(plan);
      return snapshot(saved, "revision-saved");
    },
    preview: async () => "<html></html>",
  };
  const voiceApi: EditorVoiceApi = {
    catalog: async () => [],
    availability: async () => [{ engine: "voicevox", available: true }],
    generate: async ({ metadata }) => {
      generationCount++;
      receivedText = metadata.text;
      saved = withGeneratedVoice(saved);
      return {
        plan: saved,
        revision: "revision-generated",
        asset: "assets/audio/voice-00000000-0000-0000-0000-000000000001.wav",
      };
    },
    adopt: async () => {
      throw new Error("unexpected");
    },
  };
  const view = render(api, undefined, undefined, voiceApi);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  await settle();
  const narration = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  narration.value = "読みは「とうきょう」です";
  narration.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  view.target.querySelector<HTMLButtonElement>("[data-testid='generate-voice']")!.click();
  await settle();
  expect(saved.items.find((item) => item.type === "caption")?.settings).toMatchObject({
    text: "こんにちは",
    narrationText: "読みは「とうきょう」です",
  });
  expect(receivedText).toBe("読みは「とうきょう」です");
  expect(generationCount).toBe(1);
  expect(
    saved.items.some((item) => item.type === "audio" && item.sourceCaptionId === "caption-one"),
  ).toBe(true);
  expect(
    view.target.querySelector("[data-testid='voice-generation-message']")?.textContent,
  ).toContain("配置しました");
  await view.close();
});

it("keeps the replaced narration WAV undoable and sends its history reference", async () => {
  const oldAsset = "assets/audio/voice-00000000-0000-0000-0000-000000000002.wav";
  const nextAsset = "assets/audio/voice-00000000-0000-0000-0000-000000000003.wav";
  let saved = withGeneratedVoice(planWithVoiceTrack());
  const existing = saved.items.find((item) => item.type === "audio");
  if (!existing || existing.type !== "audio") throw new Error("existing narration is missing");
  existing.asset = oldAsset;
  saved.items.push({
    ...existing,
    id: "ordinary-audio",
    asset: "assets/audio/voice-over.wav",
    startFrame: 60,
    sourceCaptionId: undefined,
  });
  let preservedAssets: string[] = [];
  let savedAudioAsset = "";
  const api: EditorPlanApi = {
    load: async () => snapshot(saved),
    save: async (value) => {
      saved = parseV2(value);
      savedAudioAsset = saved.items.find((item) => item.type === "audio")?.asset ?? "";
      return snapshot(saved, "revision-saved");
    },
    preview: async () => "<html></html>",
  };
  const voiceApi: EditorVoiceApi = {
    catalog: async () => [],
    availability: async () => [{ engine: "voicevox", available: true }],
    generate: async ({ preserveAssets: retained }): Promise<VoicePlanSnapshot> => {
      preservedAssets = retained;
      saved = parseV2({
        ...saved,
        items: saved.items.map((item) =>
          item.type === "audio" && item.sourceCaptionId === "caption-one"
            ? { ...item, asset: nextAsset }
            : item,
        ),
      });
      return { plan: saved, revision: "revision-generated", asset: nextAsset };
    },
    adopt: async () => {
      throw new Error("unexpected");
    },
  };
  const view = render(api, undefined, undefined, voiceApi);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  await settle();
  view.target.querySelector<HTMLButtonElement>("[data-testid='generate-voice']")!.click();
  await settle();
  expect(preservedAssets).toEqual([oldAsset]);

  view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!.click();
  await settle();
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(savedAudioAsset).toBe(oldAsset);
  await view.close();
});

it("waits for pending caption measurement before saving and generating voice", async () => {
  let saved = planWithVoiceTrack();
  const caption = saved.items.find((item) => item.type === "caption");
  if (caption?.type === "caption") delete caption.settings.narrationText;
  let saveCount = 0;
  let generationCount = 0;
  let receivedText = "";
  const api: EditorPlanApi = {
    load: async () => snapshot(saved),
    save: async (value) => {
      saveCount++;
      saved = parseV2(value);
      return snapshot(saved, "revision-saved");
    },
    preview: async () => "<html></html>",
  };
  const voiceApi: EditorVoiceApi = {
    catalog: async () => [],
    availability: async () => [{ engine: "voicevox", available: true }],
    generate: async ({ metadata }) => {
      generationCount++;
      receivedText = metadata.text;
      saved = withGeneratedVoice(saved);
      return {
        plan: saved,
        revision: "revision-generated",
        asset: "assets/audio/voice-00000000-0000-0000-0000-000000000001.wav",
      };
    },
    adopt: async () => {
      throw new Error("unexpected");
    },
  };
  const view = render(api, undefined, undefined, voiceApi);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  await settle();
  const captionText = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-text']",
  )!;
  captionText.value = "計測が必要な字幕本文";
  captionText.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  const measurement = view.previewMessages
    .filter((message) => message.type === "video-studio-measure-caption-plan")
    .at(-1);
  expect(measurement?.requestId).toBeDefined();
  view.target.querySelector<HTMLButtonElement>("[data-testid='generate-voice']")!.click();
  await settle();
  expect(saveCount).toBe(0);
  expect(generationCount).toBe(0);

  await finishCaptionMeasurement(measurement!.requestId!);
  await settle();
  expect(saved.items.find((item) => item.type === "caption")?.settings.text).toBe(
    "計測が必要な字幕本文",
  );
  expect(saveCount).toBe(1);
  expect(generationCount).toBe(1);
  expect(receivedText).toBe("計測が必要な字幕本文");
  await view.close();
});

it("waits for pending placement measurement before saving and generating voice", async () => {
  let saved = planWithVoiceTrack();
  let generationCount = 0;
  const api: EditorPlanApi = {
    load: async () => snapshot(saved),
    save: async (value) => {
      saved = parseV2(value);
      return snapshot(saved, "revision-saved");
    },
    preview: async () => "<html></html>",
  };
  const voiceApi: EditorVoiceApi = {
    catalog: async () => [],
    availability: async () => [{ engine: "voicevox", available: true }],
    generate: async (): Promise<VoicePlanSnapshot> => {
      generationCount++;
      expect(saved.items.find((item) => item.type === "caption")).toMatchObject({
        settings: { placement: { landscape: { mode: "center", width: 0.6 } } },
      });
      saved = withGeneratedVoice(saved);
      return {
        plan: saved,
        revision: "revision-generated",
        asset: "assets/audio/voice-00000000-0000-0000-0000-000000000006.wav",
      };
    },
    adopt: async () => {
      throw new Error("unexpected");
    },
  };
  const view = render(api, undefined, undefined, voiceApi);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  await settle();
  const iframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: {
        type: "video-studio-caption-metrics",
        itemId: "caption-one",
        x: 0.5,
        y: 0.5,
        width: 0.8,
        lineBreaks: [],
        boxHeight: 0.12,
      },
    }),
  );
  const width = view.target.querySelector<HTMLInputElement>("[data-testid='caption-width']")!;
  width.value = "0.6";
  width.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  const measurement = view.previewMessages
    .filter((message) => message.type === "video-studio-measure-caption-placement")
    .at(-1);
  expect(measurement?.requestId).toBeDefined();
  view.target.querySelector<HTMLButtonElement>("[data-testid='generate-voice']")!.click();
  await settle();
  expect(generationCount).toBe(0);

  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: {
        type: "video-studio-caption-placement-measured",
        requestId: measurement!.requestId,
        itemId: "caption-one",
        aspect: "landscape",
        placement: { mode: "center", x: 0.5, y: 0.5, width: 0.6, lineBreaks: [] },
        boxHeight: 0.12,
      },
    }),
  );
  await settle();
  expect(generationCount).toBe(1);
  await view.close();
});

it("chooses the dedicated narration track when a project has only another audio track", async () => {
  const plan = samplePlan();
  plan.tracks.push({
    id: "audio-music",
    type: "audio",
    order: 1,
    visible: true,
    locked: false,
    gain: 1,
    muted: false,
  });
  let requestedTrack = "";
  const api: EditorPlanApi = {
    load: async () => snapshot(plan),
    save: async () => snapshot(plan),
    preview: async () => "<html></html>",
  };
  const voiceApi: EditorVoiceApi = {
    catalog: async () => [],
    availability: async () => [{ engine: "voicevox", available: true }],
    generate: async ({ trackId }): Promise<VoicePlanSnapshot> => {
      requestedTrack = trackId;
      return {
        plan: withGeneratedVoice(planWithVoiceTrack()),
        revision: "revision-generated",
        asset: "assets/audio/voice-00000000-0000-0000-0000-000000000001.wav",
      };
    },
    adopt: async () => {
      throw new Error("unexpected");
    },
  };
  const view = render(api, undefined, undefined, voiceApi);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  await settle();
  view.target.querySelector<HTMLButtonElement>("[data-testid='generate-voice']")!.click();
  await settle();
  expect(requestedTrack).toBe("audio-voice");
  await view.close();
});

it("offers provider-free WAV adoption after a post-generation revision conflict", async () => {
  const plan = withGeneratedVoice(planWithVoiceTrack());
  const existingNarration = plan.items.find((item) => item.type === "audio");
  if (!existingNarration || existingNarration.type !== "audio")
    throw new Error("existing narration is missing");
  existingNarration.id = "voice-history";
  existingNarration.asset = "assets/audio/voice-00000000-0000-0000-0000-000000000004.wav";
  let loadCount = 0;
  let generatedCount = 0;
  let adoptedCount = 0;
  let generatedMetadata: unknown;
  let adoptedMetadata: unknown;
  let saveRevision = "";
  let adoptRevision = "";
  let saved = plan;
  const api: EditorPlanApi = {
    load: async () => ({
      ...snapshot(saved, ++loadCount === 1 ? "revision-1" : "revision-external"),
      sourceSchemaVersion: 2,
    }),
    save: async (value, revision) => {
      saveRevision = revision;
      saved = parseV2(value);
      return snapshot(saved, "revision-saved");
    },
    preview: async () => "<html></html>",
  };
  const voiceApi: EditorVoiceApi = {
    catalog: async () => [],
    availability: async () => [{ engine: "voicevox", available: true }],
    generate: async ({ metadata, preserveAssets }) => {
      generatedCount++;
      generatedMetadata = metadata;
      expect(preserveAssets).toEqual([
        "assets/audio/voice-00000000-0000-0000-0000-000000000004.wav",
      ]);
      throw new EditorVoiceApiError(
        "generated",
        409,
        true,
        "assets/audio/voice-00000000-0000-0000-0000-000000000005.wav",
      );
    },
    adopt: async (input): Promise<VoicePlanSnapshot> => {
      adoptedCount++;
      adoptedMetadata = input.metadata;
      adoptRevision = input.revision;
      expect(input.metadata).toEqual(generatedMetadata);
      expect(input.preserveAssets).toEqual([
        "assets/audio/voice-00000000-0000-0000-0000-000000000004.wav",
      ]);
      expect(input.asset).toBe("assets/audio/voice-00000000-0000-0000-0000-000000000005.wav");
      saved = parseV2({
        ...saved,
        items: saved.items.map((item) =>
          item.type === "audio" && item.sourceCaptionId === input.sourceCaptionId
            ? { ...item, asset: input.asset }
            : item,
        ),
      });
      return { plan: saved, revision: "revision-adopted", asset: input.asset };
    },
  };
  const view = render(api, undefined, undefined, voiceApi);
  await settle();
  const title = view.target.querySelector<HTMLInputElement>("#project-title")!;
  title.value = "編集後のタイトル";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  title.dispatchEvent(new Event("blur", { bubbles: true }));
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  await settle();
  const generatedNarrationText = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  generatedNarrationText.value = "生成後409で採用する読み上げ本文";
  generatedNarrationText.dispatchEvent(new Event("change", { bubbles: true }));
  const captionText = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-text']",
  )!;
  captionText.value = "計測待ちの字幕本文";
  captionText.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  const measurement = view.previewMessages
    .filter((message) => message.type === "video-studio-measure-caption-plan")
    .at(-1);
  expect(measurement?.requestId).toBeDefined();
  view.target.querySelector<HTMLButtonElement>("[data-testid='generate-voice']")!.click();
  await settle();
  await finishCaptionMeasurement(measurement!.requestId!);
  await settle();
  expect(generatedCount).toBe(1);
  expect(generatedMetadata).toMatchObject({ text: "生成後409で採用する読み上げ本文" });
  expect(view.target.querySelector("[data-testid='adopt-generated-voice']")).not.toBeNull();
  expect(
    view.target.querySelector("[data-testid='voice-generation-message']")?.textContent,
  ).toContain("WAVは保持されています");
  const narration = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-narration-text']",
  )!;
  narration.value = "採用前に追加した読み";
  narration.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  const adoptionCaptionText = view.target.querySelector<HTMLTextAreaElement>(
    "[data-testid='caption-text']",
  )!;
  adoptionCaptionText.value = "採用前の計測待ち本文";
  adoptionCaptionText.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  const adoptionMeasurement = view.previewMessages
    .filter((message) => message.type === "video-studio-measure-caption-plan")
    .at(-1);
  expect(adoptionMeasurement?.requestId).toBeDefined();
  view.target.querySelector<HTMLButtonElement>("[data-testid='adopt-generated-voice']")!.click();
  await settle();
  expect(adoptedCount).toBe(0);
  await finishCaptionMeasurement(adoptionMeasurement!.requestId!);
  await settle();
  expect(adoptedCount).toBe(1);
  expect(generatedCount).toBe(1);
  expect(adoptedMetadata).toEqual(generatedMetadata);
  expect(saveRevision).toBe("revision-external");
  expect(adoptRevision).toBe("revision-saved");
  expect(saved.items.find((item) => item.type === "caption")?.settings.narrationText).toBe(
    "採用前に追加した読み",
  );
  expect(
    saved.items.some((item) => item.type === "audio" && item.sourceCaptionId === "caption-one"),
  ).toBe(true);
  view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!.click();
  await settle();
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(saved.items.find((item) => item.type === "audio")?.asset).toBe(
    "assets/audio/voice-00000000-0000-0000-0000-000000000004.wav",
  );
  await view.close();
});

it("waits for pending placement measurement before adopting a generated WAV", async () => {
  let saved = withGeneratedVoice(planWithVoiceTrack());
  let loadCount = 0;
  let adoptedCount = 0;
  const api: EditorPlanApi = {
    load: async () => snapshot(saved, ++loadCount === 1 ? "revision-1" : "revision-external"),
    save: async (value) => {
      saved = parseV2(value);
      return snapshot(saved, "revision-saved");
    },
    preview: async () => "<html></html>",
  };
  const voiceApi: EditorVoiceApi = {
    catalog: async () => [],
    availability: async () => [{ engine: "voicevox", available: true }],
    generate: async () => {
      throw new EditorVoiceApiError(
        "generated",
        409,
        true,
        "assets/audio/voice-00000000-0000-0000-0000-000000000007.wav",
      );
    },
    adopt: async (input): Promise<VoicePlanSnapshot> => {
      adoptedCount++;
      saved = parseV2({
        ...saved,
        items: saved.items.map((item) =>
          item.type === "audio" && item.sourceCaptionId === input.sourceCaptionId
            ? { ...item, asset: input.asset }
            : item,
        ),
      });
      return { plan: saved, revision: "revision-adopted", asset: input.asset };
    },
  };
  const view = render(api, undefined, undefined, voiceApi);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  await settle();
  view.target.querySelector<HTMLButtonElement>("[data-testid='generate-voice']")!.click();
  await settle();
  expect(view.target.querySelector("[data-testid='adopt-generated-voice']")).not.toBeNull();

  const iframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: {
        type: "video-studio-caption-metrics",
        itemId: "caption-one",
        x: 0.5,
        y: 0.5,
        width: 0.8,
        lineBreaks: [],
        boxHeight: 0.12,
      },
    }),
  );
  const width = view.target.querySelector<HTMLInputElement>("[data-testid='caption-width']")!;
  width.value = "0.6";
  width.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  const measurement = view.previewMessages
    .filter((message) => message.type === "video-studio-measure-caption-placement")
    .at(-1);
  expect(measurement?.requestId).toBeDefined();
  view.target.querySelector<HTMLButtonElement>("[data-testid='adopt-generated-voice']")!.click();
  await settle();
  expect(adoptedCount).toBe(0);

  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: {
        type: "video-studio-caption-placement-measured",
        requestId: measurement!.requestId,
        itemId: "caption-one",
        aspect: "landscape",
        placement: { mode: "center", x: 0.5, y: 0.5, width: 0.6, lineBreaks: [] },
        boxHeight: 0.12,
      },
    }),
  );
  await settle();
  expect(adoptedCount).toBe(1);
  expect(saved.items.find((item) => item.type === "caption")).toMatchObject({
    settings: { placement: { landscape: { mode: "center", width: 0.6 } } },
  });
  await view.close();
});

it("protects the project title while generation and adoption requests are pending", async () => {
  let saved = withGeneratedVoice(planWithVoiceTrack());
  const originalTitle = saved.title ?? "";
  let loadCount = 0;
  let generationStarted = false;
  let adoptionStarted = false;
  let rejectGeneration: ((error: Error) => void) | undefined;
  let rejectAdoption: ((error: Error) => void) | undefined;
  const api: EditorPlanApi = {
    load: async () => snapshot(saved, ++loadCount === 1 ? "revision-1" : "revision-refreshed"),
    save: async (value) => {
      saved = parseV2(value);
      return snapshot(saved, "revision-saved");
    },
    preview: async () => "<html></html>",
  };
  const voiceApi: EditorVoiceApi = {
    catalog: async () => [],
    availability: async () => [{ engine: "voicevox", available: true }],
    generate: async () => {
      generationStarted = true;
      return new Promise<VoicePlanSnapshot>((_resolve, reject) => {
        rejectGeneration = reject;
      });
    },
    adopt: async () => {
      adoptionStarted = true;
      return new Promise<VoicePlanSnapshot>((_resolve, reject) => {
        rejectAdoption = reject;
      });
    },
  };
  const view = render(api, undefined, undefined, voiceApi);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  await settle();
  const title = view.target.querySelector<HTMLInputElement>("#project-title")!;
  const status = view.target.querySelector<HTMLElement>("[role='status']")!;
  view.target.querySelector<HTMLButtonElement>("[data-testid='generate-voice']")!.click();
  await settle();
  expect(generationStarted).toBe(true);
  expect(title.disabled).toBe(true);
  title.value = "生成中に失われるタイトル";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  title.dispatchEvent(new Event("blur", { bubbles: true }));
  rejectGeneration!(
    new EditorVoiceApiError(
      "generated",
      409,
      true,
      "assets/audio/voice-00000000-0000-0000-0000-000000000008.wav",
    ),
  );
  await settle();
  expect(status.textContent).toContain("保存済み");
  title.value = originalTitle;
  title.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();

  view.target.querySelector<HTMLButtonElement>("[data-testid='adopt-generated-voice']")!.click();
  await settle();
  expect(adoptionStarted).toBe(true);
  expect(title.disabled).toBe(true);
  title.value = "採用中に失われるタイトル";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  title.dispatchEvent(new Event("blur", { bubbles: true }));
  rejectAdoption!(new EditorVoiceApiError("adoption conflict", 409, true));
  await settle();
  expect(status.textContent).toContain("保存済み");
  title.value = originalTitle;
  title.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
  await view.close();
});

it("distinguishes a pre-generation conflict from provider errors and allows retry", async () => {
  const plan = planWithVoiceTrack();
  let attempts = 0;
  const api: EditorPlanApi = {
    load: async () => snapshot(plan, "revision-1"),
    save: async () => snapshot(plan),
    preview: async () => "<html></html>",
  };
  const voiceApi: EditorVoiceApi = {
    catalog: async () => [],
    availability: async () => [{ engine: "voicevox", available: true }],
    generate: async () => {
      attempts++;
      if (attempts === 1) throw new EditorVoiceApiError("stale plan", 409, true);
      if (attempts === 2) throw new Error("Voiceboxとの通信に失敗しました");
      return {
        plan: withGeneratedVoice(plan),
        revision: "revision-retried",
        asset: "assets/audio/voice-00000000-0000-0000-0000-000000000001.wav",
      };
    },
    adopt: async () => {
      throw new Error("unexpected");
    },
  };
  const view = render(api, undefined, undefined, voiceApi);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  await settle();
  const generate = view.target.querySelector<HTMLButtonElement>("[data-testid='generate-voice']")!;
  generate.click();
  await settle();
  expect(
    view.target.querySelector("[data-testid='voice-generation-message']")?.textContent,
  ).toContain("生成前");
  expect(view.target.querySelector("[data-testid='adopt-generated-voice']")).toBeNull();
  generate.click();
  await settle();
  expect(
    view.target.querySelector("[data-testid='voice-generation-message']")?.textContent,
  ).toContain("Voiceboxとの通信に失敗しました");
  generate.click();
  await settle();
  expect(attempts).toBe(3);
  expect(
    view.target.querySelector("[data-testid='voice-generation-message']")?.textContent,
  ).toContain("配置しました");
  await view.close();
});

it("rejects common caption style changes when any affected caption track is locked", async () => {
  const initialPlan = samplePlan();
  initialPlan.tracks.push({
    id: "captions-locked",
    type: "caption",
    order: 1,
    visible: true,
    locked: true,
  });
  const lockedCaption = structuredClone(initialPlan.items[0]!);
  lockedCaption.id = "caption-locked";
  lockedCaption.trackId = "captions-locked";
  initialPlan.items.push(lockedCaption);
  const previewPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async (plan) => {
      previewPlans.push(structuredClone(plan));
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const style = view.target.querySelector<HTMLSelectElement>(
    "[data-testid='caption-common-style']",
  )!;
  expect(style.disabled).toBe(true);
  expect(
    view.target.querySelector("[data-testid='caption-style-lock-hint']")?.textContent,
  ).toContain("ロック中の字幕");
  const previewCount = previewPlans.length;

  style.disabled = false;
  style.value = "cinematic";
  style.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  expect(previewPlans).toHaveLength(previewCount);
  expect(view.target.querySelector('[role="alert"]')?.textContent).toContain("全字幕に適用");

  const fontSize = view.target.querySelector<HTMLInputElement>(
    "[data-testid='caption-font-size']",
  )!;
  fontSize.disabled = false;
  fontSize.value = "90";
  fontSize.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  expect(previewPlans).toHaveLength(previewCount);
  expect(view.target.querySelector('[role="alert"]')?.textContent).toContain("ロック中の字幕");
  await view.close();
});

it("measures hidden caption tracks for shared style changes while preserving visibility", async () => {
  const initialPlan = samplePlan();
  initialPlan.tracks[0]!.visible = false;
  const savedPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(savedPlans[0] ?? initialPlan),
    save: async (plan, revision) => {
      savedPlans.push(structuredClone(plan));
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const style = view.target.querySelector<HTMLSelectElement>(
    "[data-testid='caption-common-style']",
  )!;
  style.value = "clean";
  style.dispatchEvent(new Event("change", { bubbles: true }));
  await finishCaptionMeasurement(1);
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();

  expect(savedPlans[0]?.captionStyle?.font).toBe("Noto Sans JP");
  expect(savedPlans[0]?.tracks.find((track) => track.id === "captions")?.visible).toBe(false);
  await view.close();
});

it("waits for pending caption measurements before saving and persists the clamped placement", async () => {
  const savedPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async (plan, revision) => {
      savedPlans.push(structuredClone(plan));
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const title = view.target.querySelector<HTMLInputElement>("#project-title")!;
  title.value = "別の編集も保存する";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "計測が必要な字幕本文";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(savedPlans).toHaveLength(0);

  await finishCaptionMeasurement(1, ["caption-one"], 0.4);
  await settle();
  expect(savedPlans).toHaveLength(1);
  expect(savedPlans[0]?.title).toBe("別の編集も保存する");
  const savedCaption = savedPlans[0]?.items.find((item) => item.id === "caption-one");
  expect(savedCaption?.type === "caption" ? savedCaption.settings.text : "").toBe(
    "計測が必要な字幕本文",
  );
  expect(
    savedCaption?.type === "caption" ? savedCaption.settings.placement.landscape : undefined,
  ).toMatchObject({
    mode: "center",
    y: 0.8,
  });
  await view.close();
});

it("clears a deferred save when Undo cancels caption measurement", async () => {
  const savedPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async (plan, revision) => {
      savedPlans.push(structuredClone(plan));
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const title = view.target.querySelector<HTMLInputElement>("#project-title")!;
  title.value = "Undoで戻すタイトル";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "キャンセルされる計測";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!.click();
  flushSync();

  text.value = "保存要求のない新しい計測";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await finishCaptionMeasurement(2);
  await settle();

  expect(savedPlans).toHaveLength(0);
  await view.close();
});

it("queues title commits behind pending caption measurements", async () => {
  const savedPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async (plan, revision) => {
      savedPlans.push(structuredClone(plan));
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "タイトル変更中も残る字幕";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await settle();
  const title = view.target.querySelector<HTMLInputElement>("#project-title")!;
  title.value = "字幕計測後に履歴へ反映";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  title.dispatchEvent(new Event("blur", { bubbles: true }));
  flushSync();

  expect(document.querySelectorAll("iframe[title^='字幕計測 ']")).toHaveLength(2);
  await finishCaptionMeasurement(1);
  await settle();
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();

  expect(savedPlans[0]?.title).toBe("字幕計測後に履歴へ反映");
  expect(savedPlans[0]?.items.find((item) => item.id === "caption-one")).toMatchObject({
    settings: { text: "タイトル変更中も残る字幕" },
  });
  await view.close();
});

it("undoes a title draft queued during the first caption measurement", async () => {
  const savedPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async (plan, revision) => {
      savedPlans.push(structuredClone(plan));
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();

  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "Undo後も計測結果を反映する字幕";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  const title = view.target.querySelector<HTMLInputElement>("#project-title")!;
  title.value = "取り消すタイトル";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  title.dispatchEvent(new Event("blur"));
  flushSync();
  view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!.click();
  flushSync();

  expect(title.value).toBe("旅行動画");
  await finishCaptionMeasurement(1, ["caption-one"]);
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();

  expect(savedPlans).toHaveLength(1);
  expect(savedPlans[0]?.title).toBe("旅行動画");
  expect(savedPlans[0]?.items.find((item) => item.id === "caption-one")).toMatchObject({
    settings: { text: "Undo後も計測結果を反映する字幕" },
  });
  await view.close();
});

it("queues audio track and fade edits behind pending caption measurements", async () => {
  const initialPlan = samplePlan();
  initialPlan.tracks.push({
    id: "music",
    type: "audio",
    order: 1,
    visible: true,
    locked: false,
    gain: 1,
    muted: false,
  });
  initialPlan.items.push({
    id: "music-item",
    trackId: "music",
    type: "audio",
    asset: "assets/music.wav",
    sourceStartFrame: 0,
    startFrame: 0,
    durationFrames: 30,
    settings: { gain: 1 },
  });
  const savedPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => {
      savedPlans.push(structuredClone(plan));
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "音声編集後も保持する字幕";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await settle();
  const trackGain = view.target.querySelector<HTMLInputElement>(
    "[data-testid='audio-track-gain-music']",
  )!;
  trackGain.value = "2";
  trackGain.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  trackGain.value = "1";
  trackGain.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  view.target.querySelector<HTMLButtonElement>("[data-track-id='music'] .mute-toggle")!.click();
  flushSync();
  view.target.querySelector<HTMLElement>("[data-item-id='music-item']")!.click();
  flushSync();
  const fadeIn = view.target.querySelector<HTMLInputElement>("[data-testid='audio-fade-in']")!;
  fadeIn.value = "12";
  fadeIn.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  expect(document.querySelectorAll("iframe[title^='字幕計測 ']")).toHaveLength(2);
  await finishCaptionMeasurement(1);
  await settle();
  expect(view.target.querySelector<HTMLInputElement>("[data-testid='audio-fade-in']")?.value).toBe(
    "12",
  );
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();

  expect(savedPlans[0]?.items.find((item) => item.id === "caption-one")).toMatchObject({
    settings: { text: "音声編集後も保持する字幕" },
  });
  expect(savedPlans[0]?.items.find((item) => item.id === "music-item")).toMatchObject({
    settings: { fadeInFrames: 12 },
  });
  expect(savedPlans[0]?.tracks.find((track) => track.id === "music")).toMatchObject({
    gain: 1,
    muted: true,
  });
  await view.close();
});

it("queues asset insertion behind pending caption measurements", async () => {
  const entry: AssetCatalogEntry = {
    asset: "assets/cover.png",
    kind: "image",
    extension: ".png",
  };
  const savedPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async (plan, revision) => {
      savedPlans.push(structuredClone(plan));
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const assetApi: EditorAssetApi = {
    ...unusedAssetImports,
    list: async () => ({ assets: [entry], folders: ["assets"], truncated: false }),
    metadata: async () => imageMetadata(entry.asset, 640),
  };
  const view = render(api, undefined, assetApi);
  await settle();
  view.target.querySelector<HTMLButtonElement>('[data-asset-path="assets/cover.png"]')!.click();
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "素材追加後も保持する字幕";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await settle();
  view.target.querySelector<HTMLButtonElement>("[data-testid='add-asset-to-timeline']")!.click();
  flushSync();

  expect(document.querySelectorAll("iframe[title^='字幕計測 ']")).toHaveLength(2);
  await finishCaptionMeasurement(1);
  await settle();
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();

  expect(
    savedPlans[0]?.items.some((item) => item.type === "image" && item.asset === entry.asset),
  ).toBe(true);
  expect(savedPlans[0]?.items.find((item) => item.id === "caption-one")).toMatchObject({
    settings: { text: "素材追加後も保持する字幕" },
  });
  await view.close();
});

it("uses the post-Undo plan placement for a width edit instead of cached pre-Undo metrics", async () => {
  const initialPlan = samplePlan();
  const caption = initialPlan.items.find((item) => item.id === "caption-one");
  if (caption?.type !== "caption") throw new Error("caption fixture is invalid");
  caption.settings.placement.landscape = {
    mode: "center",
    x: 0.37,
    y: 0.55,
    width: 0.8,
    lineBreaks: [],
  };
  caption.settings.placement.portrait = {
    mode: "center",
    x: 0.37,
    y: 0.55,
    width: 0.8,
    lineBreaks: [],
  };
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  let iframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
  iframe.dispatchEvent(new Event("load"));
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: {
        type: "video-studio-caption-metrics",
        itemId: "caption-one",
        x: 0.37,
        y: 0.55,
        width: 0.8,
        lineBreaks: [],
        boxHeight: 0.12,
      },
    }),
  );
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: iframe.contentWindow,
      data: {
        type: "video-studio-caption-placement",
        itemId: "caption-one",
        placement: {
          mode: "center",
          x: 0.82,
          y: 0.76,
          width: 0.8,
          lineBreaks: [],
          boxHeight: 0.12,
        },
      },
    }),
  );
  flushSync();
  await settle();
  const stalePreviewFrame = iframe;
  view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!.click();
  flushSync();
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      source: stalePreviewFrame.contentWindow,
      data: {
        type: "video-studio-caption-metrics",
        itemId: "caption-one",
        x: 0.82,
        y: 0.76,
        width: 0.8,
        lineBreaks: [],
        boxHeight: 0.12,
      },
    }),
  );
  flushSync();
  await settle();
  iframe = view.target.querySelector<HTMLIFrameElement>("iframe")!;
  iframe.dispatchEvent(new Event("load"));
  const width = view.target.querySelector<HTMLInputElement>("[data-testid='caption-width']")!;
  width.value = "0.6";
  width.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  const request = view.previewMessages
    .filter((message) => message.type === "video-studio-measure-caption-placement")
    .at(-1);
  expect(request?.placement).toMatchObject({ x: 0.37, y: 0.55, width: 0.6 });
  await view.close();
});

it("clamps a common font-size edit from the current placement in both aspects", async () => {
  const initialPlan = samplePlan();
  const caption = initialPlan.items.find((item) => item.id === "caption-one");
  if (caption?.type !== "caption") throw new Error("caption fixture is invalid");
  caption.settings.placement.landscape = {
    mode: "center",
    x: 0.4,
    y: 0.94,
    width: 0.8,
    lineBreaks: [],
  };
  caption.settings.placement.portrait = {
    mode: "center",
    x: 0.63,
    y: 0.94,
    width: 0.7,
    lineBreaks: [],
  };
  const previewPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async (plan) => {
      previewPlans.push(JSON.parse(JSON.stringify(plan)) as EditPlanV2);
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const fontSize = view.target.querySelector<HTMLInputElement>(
    "[data-testid='caption-font-size']",
  )!;
  fontSize.value = "88";
  fontSize.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  await finishCaptionMeasurement(1, ["caption-one"], 0.4);
  await settle();

  const committed = previewPlans.at(-1)?.items.find((item) => item.id === "caption-one");
  expect(committed?.type).toBe("caption");
  if (committed?.type === "caption") {
    expect(committed.settings.placement.landscape).toMatchObject({ x: 0.4, y: 0.8, width: 0.8 });
    expect(committed.settings.placement.portrait).toMatchObject({ x: 0.63, y: 0.8, width: 0.7 });
  }
  await view.close();
});

it("applies caption presets without changing project style or background", async () => {
  const initialPlan = samplePlan();
  const previewPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async (plan) => {
      previewPlans.push(JSON.parse(JSON.stringify(plan)) as EditPlanV2);
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const style = view.target.querySelector<HTMLSelectElement>(
    "[data-testid='caption-common-style']",
  )!;
  style.value = "clean";
  style.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await finishCaptionMeasurement(1);

  expect(previewPlans.at(-1)?.style).toBe("default");
  expect(previewPlans.at(-1)?.captionStyle).toEqual({
    font: "Noto Sans JP",
    textColor: "#ffffff",
    backgroundColor: "rgba(21, 26, 32, 0.84)",
  });
  await view.close();
});

it("rolls back a common caption style when portrait geometry cannot fit", async () => {
  const initialPlan = samplePlan();
  const savedPlans: EditPlanV2[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(savedPlans[0] ?? initialPlan),
    save: async (plan, revision) => {
      savedPlans.push(JSON.parse(JSON.stringify(plan)) as EditPlanV2);
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-one']")!.click();
  flushSync();
  const style = view.target.querySelector<HTMLSelectElement>(
    "[data-testid='caption-common-style']",
  )!;
  style.value = "clean";
  style.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await finishCaptionMeasurement(1, ["caption-one"], { landscape: 0.12, portrait: 1.2 });
  await settle();

  expect(view.target.querySelector("[data-testid='edit-error']")?.textContent).toContain(
    "キャンバスに収まりません",
  );
  expect(
    view.target.querySelector<HTMLSelectElement>("[data-testid='caption-common-style']")?.value,
  ).toBe("custom");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='caption-font-size']")?.value,
  ).toBe("72");
  expect(
    view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")?.disabled,
  ).toBe(true);
  await view.close();
});

it("keeps undo history after save and compares dirty state with the saved plan", async () => {
  const savedTitles: string[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async (plan, revision) => {
      savedTitles.push(plan.title ?? "");
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  const input = view.target.querySelector<HTMLInputElement>("#project-title")!;
  const save = view.target.querySelector<HTMLButtonElement>(".save-button")!;
  const undo = view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!;

  input.value = "保存するタイトル";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  save.click();
  await settle();
  expect(savedTitles).toEqual(["保存するタイトル"]);
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  expect(undo.disabled).toBe(false);

  undo.click();
  flushSync();
  expect(input.value).toBe("旅行動画");
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("未保存");
  expect(save.disabled).toBe(false);
  await view.close();
});

it("records a media trim as one undoable edit and saves the latest plan to the API", async () => {
  let savedPlan: EditPlanV2 | undefined;
  const previewDurations: number[] = [];
  const video = sampleVideoPlan();
  const api: EditorPlanApi = {
    load: async () => snapshot(video, "video-revision"),
    save: async (plan, revision) => {
      savedPlan = plan;
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async (plan) => {
      const item = plan.items.find((candidate) => candidate.id === "video-one");
      if (item) previewDurations.push(item.durationFrames);
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();

  view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!.click();
  flushSync();
  const sourceStart = view.target.querySelector<HTMLInputElement>(
    "[data-testid='source-start-frame']",
  )!;
  const undo = view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!;
  const redo = view.target.querySelector<HTMLButtonElement>("button[aria-label='やり直す']")!;
  sourceStart.value = "10";
  sourceStart.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await settle();

  expect(undo.disabled).toBe(false);
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("未保存");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='source-start-frame']")?.value,
  ).toBe("10");

  undo.click();
  flushSync();
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='source-start-frame']")?.value,
  ).toBe("5");
  expect(redo.disabled).toBe(false);

  redo.click();
  flushSync();
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='source-start-frame']")?.value,
  ).toBe("10");
  await settle();
  expect(previewDurations.at(-1)).toBe(25);

  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(savedPlan?.items.find((item) => item.id === "video-one")).toMatchObject({
    sourceStartFrame: 10,
    durationFrames: 25,
  });
  expect(previewDurations.at(-1)).toBe(25);
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  await view.close();
});

it("adds a clip-scoped effect, selects it, and edits it through Inspector history", async () => {
  const video = sampleVideoPlan();
  video.tracks.find((track) => track.id === "video")!.order = 1;
  video.tracks.push({ id: "effects-low", type: "effect", order: 0, visible: true, locked: false });
  const api: EditorPlanApi = {
    load: async () => snapshot(video, "effect-revision"),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();

  view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!.click();
  flushSync();
  const addEffect = view.target.querySelector<HTMLButtonElement>("[data-testid='add-effect']")!;
  expect(addEffect.getAttribute("aria-label")).toBe("選択中の映像・画像クリップにエフェクトを追加");
  expect(
    view.target.querySelector("[data-testid='inspector-dock'] [data-testid='add-effect']"),
  ).toBeNull();
  addEffect.click();
  flushSync();
  const effect = view.target.querySelector<HTMLElement>(".timeline-item-effect");
  expect(effect?.getAttribute("aria-pressed")).toBe("true");
  expect(effect?.dataset.startFrame).toBe("0");
  expect(effect?.dataset.durationFrames).toBe("30");
  expect(effect?.closest<HTMLElement>("[data-track-id]")?.dataset.trackId).not.toBe("effects-low");

  const type = view.target.querySelector<HTMLInputElement>("[data-testid='effect-type']")!;
  type.value = "brightness";
  type.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  expect(view.target.querySelector<HTMLInputElement>("[data-testid='effect-type']")?.value).toBe(
    "brightness",
  );
  expect(
    view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")?.disabled,
  ).toBe(false);
  await view.close();
});

it("keeps a caption edit when effect creation is queued during measurement", async () => {
  const initialPlan = sampleVideoPlan();
  initialPlan.tracks.push({
    id: "captions",
    type: "caption",
    order: 1,
    visible: true,
    locked: false,
  });
  initialPlan.items.push({
    id: "caption-pending",
    trackId: "captions",
    type: "caption",
    startFrame: 0,
    durationFrames: 30,
    settings: {
      text: "最初の字幕",
      placement: { landscape: { mode: "legacy-v1" }, portrait: { mode: "legacy-v1" } },
    },
  });
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-pending']")!.click();
  flushSync();
  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "計測中の字幕編集";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  view.target.querySelector<HTMLElement>("[data-item-id='video-one']")!.click();
  flushSync();
  view.target.querySelector<HTMLButtonElement>("[data-testid='add-effect']")!.click();
  flushSync();
  await finishCaptionMeasurement(1, ["caption-pending"]);

  expect(view.target.querySelector(".timeline-item-effect")).not.toBeNull();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-pending']")!.click();
  flushSync();
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")?.value,
  ).toBe("計測中の字幕編集");
  await view.close();
});

it("adds a native transition at a visual cut and selects its existing controls", async () => {
  const video = sampleVideoPlan();
  video.items.push({
    id: "video-two",
    trackId: "video",
    type: "image",
    asset: "assets/next.png",
    sourceStartFrame: 0,
    startFrame: 30,
    durationFrames: 60,
    settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
  });
  const api: EditorPlanApi = {
    load: async () => snapshot(video, "transition-revision"),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();

  view.target.querySelector<HTMLButtonElement>("[data-testid='add-transition-video-one']")!.click();
  flushSync();
  const transition = view.target.querySelector<HTMLElement>(".timeline-item-transition");
  expect(transition?.getAttribute("aria-pressed")).toBe("true");
  expect(
    view.target.querySelector<HTMLSelectElement>("[data-testid='transition-type']")?.value,
  ).toBe("dip");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='transition-duration']")?.value,
  ).toBe("12");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='transition-audio-crossfade']")
      ?.checked,
  ).toBe(false);
  expect(
    view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")?.disabled,
  ).toBe(false);
  const transitionType = view.target.querySelector<HTMLSelectElement>(
    "[data-testid='transition-type']",
  )!;
  transitionType.value = "crossfade";
  transitionType.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  expect(
    view.target.querySelector<HTMLElement>("[data-item-id='video-two']")?.dataset.startFrame,
  ).toBe("18");
  const audioCrossfade = view.target.querySelector<HTMLInputElement>(
    "[data-testid='transition-audio-crossfade']",
  )!;
  expect(audioCrossfade.disabled).toBe(false);
  view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!.click();
  await settle();
  expect(
    view.target.querySelector<HTMLElement>("[data-item-id='video-two']")?.dataset.startFrame,
  ).toBe("30");
  expect(
    view.target.querySelector<HTMLSelectElement>("[data-testid='transition-type']")?.value,
  ).toBe("dip");
  await view.close();
});

it("does not treat a renderer-invalid transition interval as an existing duplicate", async () => {
  const initialPlan = sampleVideoPlan();
  initialPlan.tracks.push({
    id: "transitions",
    type: "transition",
    order: 1,
    visible: true,
    locked: false,
  });
  initialPlan.items.push(
    {
      id: "video-two",
      trackId: "video",
      type: "image",
      asset: "assets/next.png",
      sourceStartFrame: 0,
      startFrame: 30,
      durationFrames: 60,
      settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
    },
    {
      id: "short-dip",
      trackId: "transitions",
      type: "transition",
      startFrame: 18,
      durationFrames: 12,
      settings: { type: "dip", targetTrackId: "video", edgeDurationFrames: 12 },
    },
  );
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();

  view.target.querySelector<HTMLButtonElement>("[data-testid='add-transition-video-one']")!.click();
  flushSync();
  const transitions = [...view.target.querySelectorAll<HTMLElement>(".timeline-item-transition")];
  expect(transitions).toHaveLength(2);
  const selected = transitions.find((item) => item.getAttribute("aria-pressed") === "true");
  expect(selected?.dataset.durationFrames).toBe("24");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='transition-duration']")?.value,
  ).toBe("12");
  await view.close();
});

it("keeps a caption edit when transition creation is queued during measurement", async () => {
  const initialPlan = sampleVideoPlan();
  initialPlan.tracks.push({
    id: "captions",
    type: "caption",
    order: 1,
    visible: true,
    locked: false,
  });
  initialPlan.items.push(
    {
      id: "video-two",
      trackId: "video",
      type: "image",
      asset: "assets/next.png",
      sourceStartFrame: 0,
      startFrame: 30,
      durationFrames: 60,
      settings: { framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } } },
    },
    {
      id: "caption-pending",
      trackId: "captions",
      type: "caption",
      startFrame: 0,
      durationFrames: 30,
      settings: {
        text: "最初の字幕",
        placement: { landscape: { mode: "legacy-v1" }, portrait: { mode: "legacy-v1" } },
      },
    },
  );
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-pending']")!.click();
  flushSync();
  const text = view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")!;
  text.value = "計測中の字幕編集";
  text.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  view.target.querySelector<HTMLButtonElement>("[data-testid='add-transition-video-one']")!.click();
  flushSync();
  await finishCaptionMeasurement(1, ["caption-pending"]);

  expect(view.target.querySelector(".timeline-item-transition")).not.toBeNull();
  view.target.querySelector<HTMLElement>("[data-item-id='caption-pending']")!.click();
  flushSync();
  expect(
    view.target.querySelector<HTMLTextAreaElement>("[data-testid='caption-text']")?.value,
  ).toBe("計測中の字幕編集");
  await view.close();
});

it("splits a video at the playhead through preview, undo, redo, and save", async () => {
  const video = sampleVideoPlan();
  let savedPlan: EditPlanV2 | undefined;
  const previewItemCounts: number[] = [];
  const api: EditorPlanApi = {
    load: async () => snapshot(video, "split-revision"),
    save: async (plan, revision) => {
      savedPlan = plan;
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async (plan) => {
      previewItemCounts.push(plan.items.filter((item) => item.type === "video").length);
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!.click();
  const playhead = view.target.querySelector<HTMLInputElement>("[data-testid='playhead-slider']")!;
  playhead.value = "0";
  playhead.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  const split = view.target.querySelector<HTMLButtonElement>("[data-testid='split-clip']")!;
  expect(split.disabled).toBe(true);
  playhead.value = "30";
  playhead.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(split.disabled).toBe(true);
  playhead.value = "15";
  playhead.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(split.disabled).toBe(false);
  split.click();
  flushSync();
  expect(view.target.querySelectorAll(".timeline-item-video")).toHaveLength(2);

  const undo = view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!;
  const redo = view.target.querySelector<HTMLButtonElement>("button[aria-label='やり直す']")!;
  undo.click();
  flushSync();
  expect(view.target.querySelectorAll(".timeline-item-video")).toHaveLength(1);
  redo.click();
  flushSync();
  expect(view.target.querySelectorAll(".timeline-item-video")).toHaveLength(2);
  await settle();
  expect(previewItemCounts.at(-1)).toBe(2);

  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(savedPlan?.items.filter((item) => item.type === "video")).toHaveLength(2);
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  await view.close();
});

it("disables splitting during a legacy cut entrance fade", async () => {
  const legacy = migrateV1({
    schemaVersion: 1,
    id: session.projectId,
    fps: 30,
    style: "default",
    scenes: [
      {
        id: "scene-one",
        type: "video",
        asset: "assets/first.mp4",
        durationFrames: 90,
        framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
      },
      {
        id: "scene-two",
        type: "video",
        asset: "assets/second.mp4",
        durationFrames: 90,
        framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
      },
    ],
  });
  const api: EditorPlanApi = {
    load: async () => snapshot(legacy, "legacy-revision"),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  const wrapper = legacy.legacyV1!.sceneWrappers[1]!;
  view.target.querySelector<HTMLButtonElement>(`[data-item-id='${wrapper.baseItemId}']`)!.click();
  const playhead = view.target.querySelector<HTMLInputElement>("[data-testid='playhead-slider']")!;
  playhead.value = "96";
  playhead.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  const split = view.target.querySelector<HTMLButtonElement>("[data-testid='split-clip']")!;
  expect(split.disabled).toBe(true);
  playhead.value = "102";
  playhead.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(split.disabled).toBe(false);
  await view.close();
});

it("locks tracks through history and save without restarting playback", async () => {
  const initialPlan = sampleVideoPlan();
  const savedPlans: EditPlanV2[] = [];
  let previewRequests = 0;
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan, "lock-revision"),
    save: async (plan, revision) => {
      savedPlans.push(structuredClone(plan));
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async () => {
      previewRequests += 1;
      return "<html></html>";
    },
  };
  const view = render(api);
  await settle();
  expect(previewRequests).toBe(1);

  view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!.click();
  flushSync();
  await settle();
  expect(previewRequests).toBe(2);
  const iframe = view.target.querySelector("iframe")!;
  iframe.dispatchEvent(new Event("load"));
  flushSync();
  const playback = view.target.querySelector<HTMLButtonElement>(".preview-controls button")!;
  playback.click();
  flushSync();
  expect(playback.getAttribute("aria-label")).toBe("一時停止");

  const lock = view.target.querySelector<HTMLButtonElement>(
    "[data-track-id='video'] .lock-toggle",
  )!;
  lock.click();
  await settle();
  expect(lock.getAttribute("aria-pressed")).toBe("true");
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("未保存");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='source-start-frame']")?.disabled,
  ).toBe(true);
  expect(
    view.target.querySelector<HTMLButtonElement>("[data-testid='mark-source-in']")?.disabled,
  ).toBe(true);
  expect(playback.getAttribute("aria-label")).toBe("一時停止");
  expect(previewRequests).toBe(2);

  view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!.click();
  flushSync();
  expect(lock.getAttribute("aria-pressed")).toBe("false");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='source-start-frame']")?.disabled,
  ).toBe(false);
  expect(
    view.target.querySelector<HTMLButtonElement>("button[aria-label='やり直す']")?.disabled,
  ).toBe(false);

  view.target.querySelector<HTMLButtonElement>("button[aria-label='やり直す']")!.click();
  flushSync();
  expect(lock.getAttribute("aria-pressed")).toBe("true");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='source-end-frame']")?.disabled,
  ).toBe(true);

  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(savedPlans[0]?.tracks.find((track) => track.id === "video")?.locked).toBe(true);
  expect(previewRequests).toBe(2);
  lock.click();
  flushSync();
  expect(lock.getAttribute("aria-pressed")).toBe("false");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='source-start-frame']")?.disabled,
  ).toBe(false);
  lock.click();
  flushSync();
  expect(lock.getAttribute("aria-pressed")).toBe("true");
  await view.close();

  const reloadApi: EditorPlanApi = {
    load: async () => snapshot(savedPlans[0] ?? initialPlan, "reloaded"),
    save: async (plan, revision) => snapshot(plan, `${revision}-saved`),
    preview: async () => "<html></html>",
  };
  const reloaded = render(reloadApi);
  await settle();
  expect(
    reloaded.target
      .querySelector<HTMLButtonElement>("[data-track-id='video'] .lock-toggle")
      ?.getAttribute("aria-pressed"),
  ).toBe("true");
  await reloaded.close();
});

it("disables track lock changes while a save is in progress", async () => {
  let resolveSave: ((value: EditorPlanSnapshot) => void) | undefined;
  const plan = samplePlan();
  const api: EditorPlanApi = {
    load: async () => snapshot(plan),
    save: async () =>
      new Promise<EditorPlanSnapshot>((resolve) => {
        resolveSave = resolve;
      }),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLInputElement>("#project-title")!.value = "更新タイトル";
  view.target
    .querySelector<HTMLInputElement>("#project-title")!
    .dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  flushSync();
  expect(
    view.target.querySelector<HTMLButtonElement>("[data-track-id='captions'] .lock-toggle")
      ?.disabled,
  ).toBe(true);
  resolveSave?.(snapshot(plan, "saved"));
  await settle();
  await view.close();
});

it("records, undoes, redoes, and saves audio fade edits through plan history", async () => {
  let savedPlan: EditPlanV2 | undefined;
  const initialPlan = sampleAudioPlan();
  const api: EditorPlanApi = {
    load: async () => snapshot(initialPlan),
    save: async (plan, revision) => {
      savedPlan = plan;
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLButtonElement>("[data-item-id='music-item']")!.click();
  flushSync();

  const fadeIn = view.target.querySelector<HTMLInputElement>("[data-testid='audio-fade-in']")!;
  const undo = view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!;
  const redo = view.target.querySelector<HTMLButtonElement>("button[aria-label='やり直す']")!;
  fadeIn.value = "12";
  fadeIn.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  expect(undo.disabled).toBe(false);
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("未保存");
  expect(fadeIn.value).toBe("12");

  undo.click();
  flushSync();
  expect(view.target.querySelector<HTMLInputElement>("[data-testid='audio-fade-in']")?.value).toBe(
    "0",
  );
  expect(redo.disabled).toBe(false);

  redo.click();
  flushSync();
  expect(view.target.querySelector<HTMLInputElement>("[data-testid='audio-fade-in']")?.value).toBe(
    "12",
  );
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(savedPlan?.items.find((item) => item.id === "music-item")).toMatchObject({
    settings: { fadeInFrames: 12 },
  });
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  await view.close();
});

it("shows a non-mutating clipping warning that follows audio edits but ignores solo preview state", async () => {
  const initialPlan = sampleAudioPlan();
  const musicTrack = initialPlan.tracks.find((track) => track.id === "music");
  const voiceTrack = initialPlan.tracks.find((track) => track.id === "voice");
  if (!musicTrack || musicTrack.type !== "audio" || !voiceTrack || voiceTrack.type !== "audio") {
    throw new Error("音声トラックがありません");
  }
  musicTrack.locked = true;
  voiceTrack.muted = false;
  initialPlan.items.push({
    id: "voice-item",
    trackId: "voice",
    type: "audio",
    asset: "assets/voice.wav",
    sourceStartFrame: 0,
    startFrame: 0,
    durationFrames: 30,
    settings: {
      gain: 0.6,
      gainPoints: [{ frame: 0, value: 0.6, interpolation: "linear" }],
    },
  });
  const plan = parseV2(initialPlan);
  const originalPlan = structuredClone(plan);
  let saveCalls = 0;
  const api: EditorPlanApi = {
    load: async () => snapshot(plan),
    save: async (nextPlan, revision) => {
      saveCalls += 1;
      return snapshot(nextPlan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();

  expect(
    view.target.querySelector('[data-testid="audio-clipping-warning"]')?.textContent,
  ).toContain("可能性があります");
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  expect(
    view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")?.disabled,
  ).toBe(true);
  expect(view.target.querySelector<HTMLButtonElement>(".save-button")?.disabled).toBe(true);
  expect(saveCalls).toBe(0);

  const solo = view.target.querySelector<HTMLButtonElement>("button[aria-label='ソロ: music']")!;
  solo.click();
  flushSync();
  expect(solo.getAttribute("aria-pressed")).toBe("true");
  expect(view.target.querySelector('[data-testid="audio-clipping-warning"]')).not.toBeNull();

  view.target.querySelector<HTMLButtonElement>("[data-item-id='voice-item']")!.click();
  flushSync();
  const gainValue = view.target.querySelector<HTMLInputElement>(
    "[data-testid='audio-gain-point-value-0']",
  )!;
  gainValue.value = "0";
  gainValue.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  expect(view.target.querySelector('[data-testid="audio-clipping-warning"]')).toBeNull();
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("未保存");
  expect(saveCalls).toBe(0);

  view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!.click();
  flushSync();
  expect(view.target.querySelector('[data-testid="audio-clipping-warning"]')).not.toBeNull();
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  expect(plan).toEqual(originalPlan);
  expect(saveCalls).toBe(0);
  await view.close();
});

it("adds clip-local gain points at the playhead and saves them through undoable plan history", async () => {
  let savedPlan: EditPlanV2 | undefined;
  const initialPlan = sampleAudioPlan();
  const audio = initialPlan.items.find((item) => item.id === "music-item");
  if (!audio || audio.type !== "audio") throw new Error("音声アイテムがありません");
  audio.startFrame = 30;
  audio.durationFrames = 90;

  const api: EditorPlanApi = {
    load: async () => ({
      ...snapshot(initialPlan, "audio-keyframe-revision"),
      durationFrames: 120,
    }),
    save: async (plan, revision) => {
      savedPlan = plan;
      return snapshot(plan, `${revision}-saved`);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();

  view.target.querySelector<HTMLButtonElement>("[data-item-id='music-item']")!.click();
  flushSync();
  const slider = view.target.querySelector<HTMLInputElement>("[data-testid='playhead-slider']")!;
  slider.value = "60";
  slider.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();

  const add = view.target.querySelector<HTMLButtonElement>("[data-testid='add-audio-gain-point']")!;
  expect(add.disabled).toBe(false);
  add.click();
  flushSync();
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("未保存");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='audio-gain-point-frame-0']")?.value,
  ).toBe("30");
  expect(add.disabled).toBe(true);

  slider.value = "120";
  slider.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  const addAtEnd = view.target.querySelector<HTMLButtonElement>(
    "[data-testid='add-audio-gain-point']",
  )!;
  expect(addAtEnd.disabled).toBe(false);
  addAtEnd.click();
  flushSync();
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='audio-gain-point-frame-1']")?.value,
  ).toBe("90");
  expect(addAtEnd.disabled).toBe(true);

  const undo = view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")!;
  const redo = view.target.querySelector<HTMLButtonElement>("button[aria-label='やり直す']")!;
  undo.click();
  flushSync();
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='audio-gain-point-frame-0']")?.value,
  ).toBe("30");
  expect(view.target.querySelector("[data-testid='audio-gain-point-frame-1']")).toBeNull();
  expect(redo.disabled).toBe(false);

  redo.click();
  flushSync();
  await settle();
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();
  expect(savedPlan?.items.find((item) => item.id === "music-item")).toMatchObject({
    startFrame: 30,
    settings: {
      gainPoints: [
        { frame: 30, value: 1, interpolation: "linear" },
        { frame: 90, value: 1, interpolation: "linear" },
      ],
    },
  });
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");
  await view.close();
});

it("keeps a linked pair unchanged and explains how to fix fades before shortening it", async () => {
  const plan = sampleAudioPlan();
  const audio = plan.items.find((item) => item.id === "music-item");
  if (!audio || audio.type !== "audio") throw new Error("音声アイテムがありません");
  audio.asset = "assets/linked.mp4";
  audio.groupId = "linked-pair";
  audio.durationFrames = 60;
  audio.sourceVideoItemId = "linked-video";
  plan.tracks.push({ id: "video", type: "video", order: 3, visible: true, locked: false });
  plan.items.push({
    id: "linked-video",
    type: "video",
    trackId: "video",
    asset: audio.asset,
    sourceStartFrame: 0,
    startFrame: 0,
    durationFrames: 60,
    groupId: "linked-pair",
    settings: {
      framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
      sourceAudio: { hasAudio: true, gain: 1 },
    },
  });
  const linkedPlan = parseV2(plan);
  const api: EditorPlanApi = {
    load: async () => snapshot(linkedPlan),
    save: async (nextPlan, revision) => snapshot(nextPlan, `${revision}-saved`),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLButtonElement>("[data-item-id='music-item']")!.click();
  flushSync();

  const fadeIn = view.target.querySelector<HTMLInputElement>("[data-testid='audio-fade-in']")!;
  const fadeOut = view.target.querySelector<HTMLInputElement>("[data-testid='audio-fade-out']")!;
  fadeIn.value = "20";
  fadeIn.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  fadeOut.value = "20";
  fadeOut.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  view.target.querySelector<HTMLButtonElement>("[data-item-id='linked-video']")!.click();
  flushSync();
  const sourceEnd = view.target.querySelector<HTMLInputElement>(
    "[data-testid='source-end-frame']",
  )!;
  sourceEnd.value = "25";
  sourceEnd.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await settle();

  expect(view.target.querySelector('[data-testid="edit-error"]')?.textContent).toContain(
    "フェードを調整してから尺を短くしてください",
  );
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='source-end-frame']")?.value,
  ).toBe("60");
  expect(
    view.target.querySelector<HTMLButtonElement>("[data-item-id='linked-video']")?.dataset
      .durationFrames,
  ).toBe("60");
  expect(
    view.target.querySelector<HTMLButtonElement>("[data-item-id='music-item']")?.dataset
      .durationFrames,
  ).toBe("60");
  await view.close();
});

it("rejects an empty source range without recording an edit", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(sampleVideoPlan()),
    save: async () => snapshot(sampleVideoPlan()),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!.click();
  flushSync();

  const sourceStart = view.target.querySelector<HTMLInputElement>(
    "[data-testid='source-start-frame']",
  )!;
  sourceStart.value = "35";
  sourceStart.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await settle();

  expect(view.target.querySelector('[data-testid="edit-error"]')?.textContent).toContain(
    "素材終端",
  );
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='source-start-frame']")?.value,
  ).toBe("5");
  expect(
    view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")?.disabled,
  ).toBe(true);
  await view.close();
});

it("shows a server validation error when an otherwise valid trim exceeds the asset duration", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(sampleVideoPlan()),
    save: async () => {
      throw new Error("items.video-one: 素材終端が動画の長さを超えています");
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!.click();
  flushSync();
  const sourceEnd = view.target.querySelector<HTMLInputElement>(
    "[data-testid='source-end-frame']",
  )!;
  sourceEnd.value = "60";
  sourceEnd.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await settle();
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();

  expect(view.target.querySelector('[role="alert"]')?.textContent).toContain(
    "素材終端が動画の長さを超えています",
  );
  await view.close();
});

it("checks source-in and duration inputs against the actual media duration", async () => {
  const api: EditorPlanApi = {
    load: async () => snapshot(sampleVideoPlan()),
    save: async (plan) => snapshot(plan),
    preview: async () => "<html></html>",
  };
  const assetApi: EditorAssetApi = {
    ...unusedAssetImports,
    list: async () => emptyAssetCatalog,
    metadata: async (asset) => ({
      asset,
      kind: "video",
      extension: ".mp4",
      durationSeconds: 1,
      width: 1920,
      height: 1080,
      hasAudio: false,
    }),
  };
  const view = render(api, undefined, assetApi);
  await settle();
  view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!.click();
  await settle();

  const sourceStart = view.target.querySelector<HTMLInputElement>(
    "[data-testid='source-start-frame']",
  )!;
  sourceStart.value = "10";
  sourceStart.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  expect(view.target.querySelector('[data-testid="edit-error"]')?.textContent).toContain(
    "素材範囲が素材の長さを超えています",
  );
  expect(sourceStart.value).toBe("5");

  const sourceEnd = view.target.querySelector<HTMLInputElement>(
    "[data-testid='source-end-frame']",
  )!;
  sourceEnd.value = "31";
  sourceEnd.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  expect(view.target.querySelector('[data-testid="edit-error"]')?.textContent).toContain(
    "素材終端が素材の長さを超えています",
  );

  const duration = view.target.querySelector<HTMLInputElement>(
    "[data-testid='item-duration-frames']",
  )!;
  duration.value = "26";
  duration.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  expect(view.target.querySelector('[data-testid="edit-error"]')?.textContent).toContain(
    "素材の終端を超えています",
  );
  expect(
    view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")?.disabled,
  ).toBe(true);
  await view.close();
});

it("rejects source trimming when actual media duration cannot be verified", async () => {
  const view = render(
    {
      load: async () => snapshot(sampleVideoPlan()),
      save: async (plan) => snapshot(plan),
      preview: async () => "<html></html>",
    },
    undefined,
    {
      ...unusedAssetImports,
      list: async () => emptyAssetCatalog,
      metadata: async () => {
        throw new Error("素材情報のテスト用応答がありません");
      },
    },
  );
  await settle();
  view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!.click();
  await settle();
  const sourceStart = view.target.querySelector<HTMLInputElement>(
    "[data-testid='source-start-frame']",
  )!;
  sourceStart.value = "10";
  sourceStart.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();

  expect(view.target.querySelector('[data-testid="edit-error"]')?.textContent).toContain(
    "素材情報のテスト用応答がありません",
  );
  expect(sourceStart.value).toBe("5");
  expect(
    view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")?.disabled,
  ).toBe(true);
  await view.close();
});

it("snaps the dragged source-in to the playhead", async () => {
  const basePlan = sampleVideoPlan();
  const plan = parseV2({
    ...basePlan,
    items: basePlan.items.map((item) =>
      item.type === "video" && item.id === "video-one"
        ? {
            ...item,
            sourceStartFrame: 0,
            startFrame: 60,
            durationFrames: 90,
            settings: { ...item.settings, speed: 2 },
          }
        : item,
    ),
  });
  const view = render({
    load: async () => snapshot(plan),
    save: async (nextPlan) => snapshot(nextPlan),
    preview: async () => "<html></html>",
  });
  await settle();
  const playhead = view.target.querySelector<HTMLInputElement>("[data-testid='playhead-slider']")!;
  playhead.value = "120";
  playhead.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  const startHandle = view.target.querySelector<HTMLButtonElement>(
    "[data-testid='trim-start-video-one']",
  )!;
  const timeline = view.target.querySelector<HTMLElement>(".timeline-panel")!;
  startHandle.setPointerCapture = () => {};
  startHandle.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      pointerId: 26,
      clientX: 0,
      button: 0,
    }),
  );
  timeline.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      pointerId: 26,
      clientX: 179,
    }),
  );
  timeline.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      pointerId: 26,
      clientX: 179,
    }),
  );
  await settle();

  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='source-start-frame']")?.value,
  ).toBe("60");
  expect(
    view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")?.dataset
      .durationFrames,
  ).toBe("60");
  expect(
    Number(
      view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")?.dataset
        .startFrame,
    ) +
      Number(
        view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")?.dataset
          .durationFrames,
      ),
  ).toBe(120);
  await view.close();
});

it("rejects a duration extended past media length by end-edge snapping", async () => {
  const basePlan = sampleVideoPlan();
  const plan = parseV2({
    ...basePlan,
    tracks: [
      ...basePlan.tracks,
      { id: "effects", type: "effect", order: 1, visible: true, locked: false },
    ],
    items: [
      {
        ...basePlan.items[0]!,
        sourceStartFrame: 0,
        startFrame: 0,
        durationFrames: 90,
      },
      {
        id: "long-effect",
        trackId: "effects",
        type: "effect",
        startFrame: 0,
        durationFrames: 256,
        settings: { effectType: "glow", parameters: {} },
      },
    ],
  });
  const assetApi: EditorAssetApi = {
    ...unusedAssetImports,
    list: async () => emptyAssetCatalog,
    metadata: async (asset) => ({
      asset,
      kind: "video",
      extension: ".mp4",
      durationSeconds: 100 / 30,
      width: 1920,
      height: 1080,
      hasAudio: false,
    }),
  };
  const view = render(
    {
      load: async () => snapshot(plan),
      save: async (nextPlan) => snapshot(nextPlan),
      preview: async () => "<html></html>",
    },
    undefined,
    assetApi,
  );
  await settle();
  const playhead = view.target.querySelector<HTMLInputElement>("[data-testid='playhead-slider']")!;
  playhead.value = "102";
  playhead.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  const endHandle = view.target.querySelector<HTMLButtonElement>(
    "[data-testid='trim-end-video-one']",
  )!;
  const timeline = view.target.querySelector<HTMLElement>(".timeline-panel")!;
  endHandle.setPointerCapture = () => {};
  endHandle.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      pointerId: 31,
      clientX: 0,
      button: 0,
    }),
  );
  timeline.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      pointerId: 31,
      clientX: 34,
    }),
  );
  timeline.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      pointerId: 31,
      clientX: 34,
    }),
  );
  await settle();

  expect(view.target.querySelector('[data-testid="edit-error"]')?.textContent).toContain(
    "変更後の尺が素材の終端を超えています",
  );
  expect(
    view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")?.dataset
      .durationFrames,
  ).toBe("90");
  expect(
    view.target.querySelector<HTMLButtonElement>("button[aria-label='元に戻す']")?.disabled,
  ).toBe(true);
  await view.close();
});

it("saves title edits and uses the new revision for the next save", async () => {
  let current = snapshot();
  const revisions: string[] = [];
  const titles: string[] = [];
  const api: EditorPlanApi = {
    load: async () => current,
    save: async (plan, revision) => {
      revisions.push(revision);
      titles.push(plan.title ?? "");
      current = snapshot(plan, `revision-${revisions.length + 1}`);
      return current;
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  const input = view.target.querySelector<HTMLInputElement>("#project-title")!;
  const save = view.target.querySelector<HTMLButtonElement>(".save-button")!;

  input.value = "最初の変更";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  save.click();
  await settle();
  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("保存済み");

  input.value = "次の変更";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  save.click();
  await settle();

  expect(titles).toEqual(["最初の変更", "次の変更"]);
  expect(revisions).toEqual(["revision-1", "revision-2"]);
  await view.close();
});

it("stops on a revision conflict and asks the user to reload", async () => {
  const recoveryMessage =
    "保存ロックの回復マーカー .edit-plan.recovery-deadbeef の所有プロセスは終了しています。安全のため保存を停止しました。PID終了を確認して回復マーカーだけを手動で削除してから再試行してください。";
  const api: EditorPlanApi = {
    load: async () => snapshot(),
    save: async () => {
      throw new EditorPlanApiError(recoveryMessage, 409, true);
    },
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  const input = view.target.querySelector<HTMLInputElement>("#project-title")!;
  input.value = "別の変更";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();

  expect(view.target.querySelector('[role="status"]')?.textContent).toContain("競合");
  expect(view.target.querySelector('[role="alert"]')?.textContent).toContain(recoveryMessage);
  expect(view.target.querySelector('[role="alert"]')?.textContent).toContain("手動で削除");
  expect(view.target.querySelector('[role="alert"]')?.textContent).toContain(
    "最新の編集計画を取得",
  );
  expect(view.target.querySelector<HTMLButtonElement>(".reload-button")).not.toBeNull();
  expect(input.disabled).toBe(true);
  expect(
    view.target.querySelector<HTMLButtonElement>("[data-track-id='captions'] .lock-toggle")
      ?.disabled,
  ).toBe(true);
  await view.close();
});

it("adds media with the right default duration, respects the selected lane, and creates independent uses", async () => {
  let current = snapshot(samplePlan());
  const cover = { asset: "assets/cover.png", kind: "image" as const, extension: ".png" };
  const video = { asset: "assets/clip.mp4", kind: "video" as const, extension: ".mp4" };
  const guide = { asset: "assets/audio/guide.wav", kind: "audio" as const, extension: ".wav" };
  const metadataByAsset: Record<string, AssetMetadata> = {
    [cover.asset]: { ...cover, width: 400, height: 300 },
    [video.asset]: { ...video, durationSeconds: 2.5, width: 1920, height: 1080, hasAudio: true },
    [guide.asset]: { ...guide, durationSeconds: 12 },
  };
  const api: EditorPlanApi = {
    load: async () => current,
    save: async (plan) => {
      current = snapshot(plan, "revision-2");
      return current;
    },
    preview: async () => "<html></html>",
  };
  const assetApi: EditorAssetApi = {
    ...unusedAssetImports,
    list: async () => ({
      assets: [cover, video, guide],
      folders: ["assets", "assets/audio"],
      truncated: false,
    }),
    metadata: async (asset) => metadataByAsset[asset]!,
  };
  const view = render(api, undefined, assetApi);
  await settle();

  const chooseAsset = async (asset: string) => {
    let button = view.target.querySelector<HTMLButtonElement>(`[data-asset-path='${asset}']`);
    if (!button) {
      const search = view.target.querySelector<HTMLInputElement>("[data-testid='asset-search']")!;
      search.value = asset.split("/").at(-1)!;
      search.dispatchEvent(new Event("input", { bubbles: true }));
      flushSync();
      button = view.target.querySelector<HTMLButtonElement>(`[data-asset-path='${asset}']`);
    }
    if (!button) throw new Error(`asset is not visible: ${asset}`);
    button.click();
    await settle();
    const addButton = view.target.querySelector<HTMLButtonElement>(
      "[data-testid='add-asset-to-timeline']",
    );
    if (!addButton || addButton.disabled) throw new Error("asset add button is not ready");
    addButton.click();
    await settle();
  };

  await chooseAsset(cover.asset);
  const playhead = view.target.querySelector<HTMLInputElement>("[data-testid='playhead-slider']")!;
  playhead.value = "150";
  playhead.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  const placementSelect = view.target.querySelector<HTMLSelectElement>(
    "[data-testid='placement-track']",
  )!;
  const selectedLaneId = placementSelect.options[1]?.value;
  if (!selectedLaneId) throw new Error("video lane was not offered for placement");
  placementSelect.value = selectedLaneId;
  placementSelect.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  await chooseAsset(cover.asset);
  playhead.value = "0";
  playhead.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  await chooseAsset(video.asset);
  await chooseAsset(video.asset);
  await chooseAsset(guide.asset);

  view.target.querySelector<HTMLButtonElement>(".save-button")!.click();
  await settle();

  const images = current.plan.items.filter(
    (item) => item.type === "image" && item.asset === cover.asset,
  );
  expect(images).toHaveLength(2);
  expect(new Set(images.map((item) => item.id)).size).toBe(2);
  expect(images.map((item) => item.durationFrames)).toEqual([150, 150]);
  expect(images[1]?.startFrame).toBe(150);
  expect(images[1]?.trackId).toBe(selectedLaneId);

  const placedVideoItems = current.plan.items.filter(
    (item) => (item.type === "video" || item.type === "audio") && item.asset === video.asset,
  );
  expect(placedVideoItems).toHaveLength(4);
  expect(placedVideoItems.every((item) => item.durationFrames === 75)).toBe(true);
  expect(new Set(placedVideoItems.map((item) => item.id)).size).toBe(4);
  expect(placedVideoItems.filter((item) => item.type === "video")).toHaveLength(2);
  expect(placedVideoItems.filter((item) => item.type === "audio")).toHaveLength(2);
  const placedAudio = current.plan.items.find(
    (item) => item.type === "audio" && item.asset === guide.asset,
  );
  expect(placedAudio?.durationFrames).toBe(360);
  expect(Math.max(...current.plan.items.map((item) => item.startFrame + item.durationFrames))).toBe(
    360,
  );

  const selectedItemId =
    view.target.querySelector<HTMLElement>(".timeline-item.selected")?.dataset.itemId;
  const selectedAudio = current.plan.items.find((item) => item.id === selectedItemId);
  const durationInput = view.target.querySelector<HTMLInputElement>(
    "[data-testid='item-duration-frames']",
  );
  const selectedAudioDelete = view.target.querySelector<HTMLButtonElement>(
    "[data-testid='delete-selected-item']",
  );
  if (!selectedAudioDelete || !selectedAudio || !durationInput)
    throw new Error("selected audio controls are missing");
  durationInput.value = "120";
  durationInput.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  expect(
    view.target.querySelector<HTMLElement>(`[data-item-id='${selectedAudio.id}']`)?.dataset
      .durationFrames,
  ).toBe("120");
  selectedAudioDelete.click();
  flushSync();
  expect(view.target.querySelector(`[data-item-id='${selectedAudio.id}']`)).toBeNull();
  await view.close();
});

it("disables clip editing and deletion when its track is locked", async () => {
  const lockedPlan = sampleVideoPlan();
  lockedPlan.tracks.find((track) => track.id === "video")!.locked = true;
  const assetApi: EditorAssetApi = {
    ...unusedAssetImports,
    list: async () => emptyAssetCatalog,
    metadata: async (asset) => ({
      asset,
      kind: "video",
      extension: ".mp4",
      durationSeconds: 4,
      width: 1920,
      height: 1080,
      hasAudio: false,
    }),
  };
  const view = render(
    {
      load: async () => snapshot(lockedPlan),
      save: async (plan) => snapshot(plan),
      preview: async () => "<html></html>",
    },
    undefined,
    assetApi,
  );
  await settle();
  view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!.click();
  await settle();

  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='item-duration-frames']")?.disabled,
  ).toBe(true);
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='source-start-frame']")?.disabled,
  ).toBe(true);
  expect(
    view.target.querySelector<HTMLButtonElement>("[data-testid='delete-selected-item']")?.disabled,
  ).toBe(true);
  expect(
    view.target.querySelector<HTMLButtonElement>("[data-testid='trim-start-video-one']")?.disabled,
  ).toBe(true);
  expect(
    view.target.querySelector<HTMLButtonElement>("[data-testid='trim-end-video-one']")?.disabled,
  ).toBe(true);
  await view.close();
});

it("moves an overlapping video into a newly inserted video lane", async () => {
  const basePlan = sampleVideoPlan();
  const overlapPlan = parseV2({
    ...basePlan,
    items: [
      ...basePlan.items,
      {
        id: "video-two",
        trackId: "video",
        type: "video",
        asset: "assets/second.mp4",
        sourceStartFrame: 0,
        startFrame: 60,
        durationFrames: 30,
        settings: {
          framing: {
            landscape: { x: 0.5, y: 0.5 },
            portrait: { x: 0.5, y: 0.5 },
          },
        },
      },
    ],
  });
  const api: EditorPlanApi = {
    load: async () => snapshot(overlapPlan),
    save: async (plan) => snapshot(plan),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  const originalElementFromPoint = document.elementFromPoint;
  const clip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!;
  const lane = view.target.querySelector<HTMLElement>("[data-track-id='video']")!;
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel")!;
  document.elementFromPoint = () => lane;
  clip.setPointerCapture = () => {};
  clip.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      pointerId: 21,
      clientX: 0,
      clientY: 20,
      button: 0,
    }),
  );
  panel.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      pointerId: 21,
      clientX: 640,
      clientY: 20,
    }),
  );
  panel.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      pointerId: 21,
      clientX: 640,
      clientY: 20,
    }),
  );
  await settle();

  const movedClip = view.target.querySelector<HTMLElement>("[data-item-id='video-one']");
  expect(view.target.querySelectorAll("[data-testid='track-lane']")).toHaveLength(2);
  expect(movedClip?.closest<HTMLElement>("[data-testid='track-lane']")?.dataset.trackId).not.toBe(
    "video",
  );
  expect(
    view.target.querySelector<HTMLElement>("[data-item-id='video-two']")?.dataset.startFrame,
  ).toBe("60");
  document.elementFromPoint = originalElementFromPoint;
  await view.close();
});

it("keeps linked video and playhead unchanged when a conflicting move is rejected", async () => {
  const basePlan = sampleVideoPlan();
  basePlan.tracks.push({ id: "effects", type: "effect", order: 1, visible: true, locked: false });
  const video = basePlan.items[0];
  if (!video || video.type !== "video") throw new Error("video fixture is missing");
  video.groupId = "video-effect-group";
  basePlan.items.push({
    id: "effect-member",
    trackId: "effects",
    type: "effect",
    startFrame: video.startFrame,
    durationFrames: video.durationFrames,
    groupId: "video-effect-group",
    settings: { effectType: "glow", parameters: {} },
  });
  basePlan.items.push({
    ...structuredClone(video),
    id: "video-obstacle",
    startFrame: 60,
    groupId: undefined,
  });
  const overlapPlan = parseV2(basePlan);
  const api: EditorPlanApi = {
    load: async () => snapshot(overlapPlan),
    save: async (plan) => snapshot(plan),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  const originalElementFromPoint = document.elementFromPoint;
  const clip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!;
  const lane = view.target.querySelector<HTMLElement>("[data-track-id='video']")!;
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel")!;
  document.elementFromPoint = () => lane;
  panel.setPointerCapture = () => {};
  clip.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      pointerId: 22,
      clientX: 0,
      clientY: 20,
      button: 0,
    }),
  );
  panel.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      pointerId: 22,
      clientX: 640,
      clientY: 20,
    }),
  );
  panel.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      pointerId: 22,
      clientX: 640,
      clientY: 20,
    }),
  );
  await settle();

  expect(
    view.target.querySelector<HTMLElement>("[data-item-id='video-one']")?.dataset.startFrame,
  ).toBe("0");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='playhead-slider']")?.value,
  ).toBe("0");
  expect(view.target.querySelector('[role="alert"]')?.textContent).toContain(
    "同じ映像トラック上の他の映像と重なる位置",
  );
  document.elementFromPoint = originalElementFromPoint;
  await view.close();
});

it("moves the active selection off an item when that item is toggled out", async () => {
  const videoPlan = sampleVideoPlan();
  const firstVideo = videoPlan.items[0];
  if (!firstVideo || firstVideo.type !== "video") throw new Error("video fixture is missing");
  videoPlan.items.push({
    ...structuredClone(firstVideo),
    id: "video-two",
    startFrame: 30,
  });
  const api: EditorPlanApi = {
    load: async () => snapshot(videoPlan),
    save: async () => snapshot(videoPlan),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel");
  if (!panel) throw new Error("timeline panel is missing");
  panel.setPointerCapture = () => {};
  const clickClip = (itemId: string, metaKey = false) => {
    const clip = view.target.querySelector<HTMLButtonElement>(`[data-item-id='${itemId}']`);
    if (!clip) throw new Error(`timeline item is missing: ${itemId}`);
    clip.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        pointerId: 43,
        clientX: 0,
        button: 0,
        metaKey,
      }),
    );
    panel.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        pointerId: 43,
        clientX: 0,
        button: 0,
        metaKey,
      }),
    );
    panel.dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey }));
    flushSync();
  };
  clickClip("video-one");
  clickClip("video-two", true);
  expect(
    [...view.target.querySelectorAll<HTMLElement>(".timeline-item.selected")].map(
      (clip) => clip.dataset.itemId,
    ),
  ).toEqual(["video-one", "video-two"]);

  clickClip("video-two", true);
  expect(
    [...view.target.querySelectorAll<HTMLElement>(".timeline-item.selected")].map(
      (clip) => clip.dataset.itemId,
    ),
  ).toEqual(["video-one"]);
  await view.close();
});

it("removes deleted clips from the multi-selection before linking", async () => {
  const videoPlan = sampleVideoPlan();
  const firstVideo = videoPlan.items[0];
  if (!firstVideo || firstVideo.type !== "video") throw new Error("video fixture is missing");
  videoPlan.items.push({ ...structuredClone(firstVideo), id: "video-two", startFrame: 30 });
  const api: EditorPlanApi = {
    load: async () => snapshot(videoPlan),
    save: async () => snapshot(videoPlan),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel");
  if (!panel) throw new Error("timeline panel is missing");
  panel.setPointerCapture = () => {};
  const clickClip = (itemId: string, metaKey = false) => {
    const clip = view.target.querySelector<HTMLButtonElement>(`[data-item-id='${itemId}']`);
    if (!clip) throw new Error(`timeline item is missing: ${itemId}`);
    clip.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        pointerId: 44,
        clientX: 0,
        button: 0,
        metaKey,
      }),
    );
    panel.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        pointerId: 44,
        clientX: 0,
        button: 0,
        metaKey,
      }),
    );
    flushSync();
  };
  clickClip("video-one");
  clickClip("video-two", true);
  view.target.querySelector<HTMLButtonElement>("[data-testid='delete-selected-item']")!.click();
  flushSync();
  expect(view.target.querySelector("[data-item-id='video-two']")).toBeNull();
  expect(view.target.querySelector<HTMLButtonElement>(".link-controls button")?.disabled).toBe(
    true,
  );
  await view.close();
});

it("makes a remaining selected group item active after deleting the active selection", async () => {
  const videoPlan = sampleVideoPlan();
  videoPlan.tracks.push({
    id: "audio",
    type: "audio",
    order: 1,
    visible: true,
    locked: false,
    gain: 1,
    muted: false,
  });
  const linkedVideo = videoPlan.items[0];
  if (!linkedVideo || linkedVideo.type !== "video") throw new Error("video fixture is missing");
  linkedVideo.groupId = "video-audio-link";
  videoPlan.items.push({
    id: "linked-audio",
    trackId: "audio",
    type: "audio",
    asset: linkedVideo.asset,
    sourceStartFrame: linkedVideo.sourceStartFrame,
    startFrame: linkedVideo.startFrame,
    durationFrames: linkedVideo.durationFrames,
    groupId: "video-audio-link",
    settings: { gain: 1 },
  });
  videoPlan.items.push({ ...structuredClone(linkedVideo), id: "video-active", startFrame: 60 });
  const api: EditorPlanApi = {
    load: async () => snapshot(videoPlan),
    save: async () => snapshot(videoPlan),
    preview: async () => "<html></html>",
  };
  const view = render(api);
  await settle();
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel");
  if (!panel) throw new Error("timeline panel is missing");
  panel.setPointerCapture = () => {};
  const clickClip = (itemId: string, metaKey = false) => {
    const clip = view.target.querySelector<HTMLButtonElement>(`[data-item-id='${itemId}']`);
    if (!clip) throw new Error(`timeline item is missing: ${itemId}`);
    clip.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        pointerId: 45,
        clientX: 0,
        button: 0,
        metaKey,
      }),
    );
    panel.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        pointerId: 45,
        clientX: 0,
        button: 0,
        metaKey,
      }),
    );
    flushSync();
  };
  clickClip("video-one");
  clickClip("linked-audio", true);
  clickClip("video-active", true);
  view.target.querySelector<HTMLButtonElement>("[data-testid='delete-selected-item']")!.click();
  await settle();

  expect(view.target.querySelector("[data-item-id='video-active']")).toBeNull();
  expect(view.target.querySelector<HTMLElement>(".inspector .item-id")?.textContent).toBe(
    "linked-audio",
  );
  expect(
    view.target.querySelector<HTMLButtonElement>("[data-testid='delete-selected-item']")?.disabled,
  ).toBe(false);
  const unlinkButton = [
    ...view.target.querySelectorAll<HTMLButtonElement>(".link-controls button"),
  ].find((button) => button.textContent?.includes("解除"));
  expect(unlinkButton?.disabled).toBe(false);
  await view.close();
});

it("seeks to the committed snapped start frame after moving a clip", async () => {
  const basePlan = sampleVideoPlan();
  const plan = parseV2({
    ...basePlan,
    items: [
      {
        ...basePlan.items[0]!,
        sourceStartFrame: 0,
        startFrame: 60,
        durationFrames: 90,
      },
      {
        id: "video-two",
        trackId: "video",
        type: "video",
        asset: "assets/second.mp4",
        sourceStartFrame: 0,
        startFrame: 300,
        durationFrames: 30,
        settings: {
          framing: {
            landscape: { x: 0.5, y: 0.5 },
            portrait: { x: 0.5, y: 0.5 },
          },
        },
      },
    ],
  });
  const view = render({
    load: async () => snapshot(plan),
    save: async (nextPlan) => snapshot(nextPlan),
    preview: async () => "<html></html>",
  });
  await settle();

  const originalElementFromPoint = document.elementFromPoint;
  const clip = view.target.querySelector<HTMLButtonElement>("[data-item-id='video-one']")!;
  const lane = view.target.querySelector<HTMLElement>("[data-track-id='video']")!;
  const panel = view.target.querySelector<HTMLElement>(".timeline-panel")!;
  const dragDistance = (239 * Number.parseFloat(clip.style.width)) / 90;
  document.elementFromPoint = () => lane;
  clip.setPointerCapture = () => {};
  clip.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      pointerId: 31,
      clientX: 0,
      clientY: 20,
      button: 0,
    }),
  );
  panel.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      pointerId: 31,
      clientX: dragDistance,
      clientY: 20,
    }),
  );
  panel.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      pointerId: 31,
      clientX: dragDistance,
      clientY: 20,
    }),
  );
  await settle();

  expect(
    view.target.querySelector<HTMLElement>("[data-item-id='video-one']")?.dataset.startFrame,
  ).toBe("300");
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='playhead-slider']")?.value,
  ).toBe("300");
  document.elementFromPoint = originalElementFromPoint;
  await view.close();
});
