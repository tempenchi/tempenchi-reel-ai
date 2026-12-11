import { flushSync, mount, unmount } from "svelte";
import { expect, it } from "vite-plus/test";
import type { AssetCatalog, AssetCatalogEntry } from "../shared/asset-types";
import {
  EditorAssetApiError,
  type AssetImportFileResult,
  type EditorAssetApi,
} from "./editor-asset-api";
import AssetBrowser from "./AssetBrowser.svelte";

type AssetListApi = Pick<EditorAssetApi, "list"> &
  Partial<Pick<EditorAssetApi, "prepareImport" | "uploadImportFile">>;

function sampleCatalog(): AssetCatalog {
  return {
    assets: [
      { asset: "assets/overview.mp4", kind: "video", extension: ".mp4" },
      { asset: "assets/travel/station.mp4", kind: "video", extension: ".mp4" },
      { asset: "assets/travel/map.webp", kind: "image", extension: ".webp" },
      { asset: "assets/music/guide.wav", kind: "audio", extension: ".wav" },
    ],
    folders: ["assets", "assets/music", "assets/travel"],
    truncated: false,
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 3; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

function render(
  api: AssetListApi,
  selectedAssetPath?: string,
  onSelect: (entry?: AssetCatalogEntry) => void = () => {},
  viewportWidth = 1280,
) {
  const previousWidth = window.innerWidth;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: viewportWidth });
  const target = document.createElement("div");
  document.body.append(target);
  const fullApi = {
    ...api,
    prepareImport:
      api.prepareImport ??
      (async () => {
        throw new Error("import not configured");
      }),
    uploadImportFile:
      api.uploadImportFile ??
      (async () => {
        throw new Error("upload not configured");
      }),
  };
  const app = mount(AssetBrowser, {
    target,
    props: {
      api: fullApi,
      selectedAssetPath,
      onSelect,
      layoutMode: viewportWidth < 1280 ? "compact" : "wide",
    },
  });
  flushSync();
  return {
    target,
    async dispose() {
      unmount(app);
      target.remove();
      Object.defineProperty(window, "innerWidth", { configurable: true, value: previousWidth });
      window.dispatchEvent(new Event("resize"));
    },
  };
}

function dispatchFiles(view: { target: HTMLElement }, files: File[]): void {
  const input = view.target.querySelector<HTMLInputElement>("[data-testid='asset-file-input']")!;
  Object.defineProperty(input, "files", { configurable: true, value: files });
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function importResult(
  id: string,
  name: string,
  size: number,
  status: AssetImportFileResult["status"],
): AssetImportFileResult {
  return { id, name, size, status };
}

it("shows folders and current-directory media, then navigates into a folder", async () => {
  const api: AssetListApi = { list: async () => sampleCatalog() };
  const view = render(api);
  await settle();

  expect(view.target.querySelector('[data-folder-path="assets/travel"]')).not.toBeNull();
  expect(view.target.querySelector('[data-asset-path="assets/overview.mp4"]')).not.toBeNull();
  expect(view.target.querySelector('[data-asset-path="assets/travel/station.mp4"]')).toBeNull();

  view.target.querySelector<HTMLButtonElement>('[data-folder-path="assets/travel"]')!.click();
  flushSync();
  expect(view.target.querySelector('[data-asset-path="assets/travel/station.mp4"]')).not.toBeNull();
  expect(view.target.querySelector('[data-asset-path="assets/overview.mp4"]')).toBeNull();
  await view.dispose();
});

it("filters by media type and searches matching filenames across all folders", async () => {
  const api: AssetListApi = { list: async () => sampleCatalog() };
  const view = render(api);
  await settle();

  const typeFilter = view.target.querySelector<HTMLSelectElement>(
    "[data-testid='asset-kind-filter']",
  )!;
  typeFilter.value = "video";
  typeFilter.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  expect(view.target.querySelectorAll("[data-asset-path]")).toHaveLength(1);

  typeFilter.value = "all";
  typeFilter.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  const search = view.target.querySelector<HTMLInputElement>("[data-testid='asset-search']")!;
  search.value = "guide";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(view.target.querySelectorAll("[data-asset-path]")).toHaveLength(1);

  expect(view.target.querySelector('[data-asset-path="assets/music/guide.wav"]')).not.toBeNull();
  expect(view.target.textContent).toContain("assets/music/guide.wav");
  await view.dispose();
});

it("refreshes and rebinds the selected path to the returned entry", async () => {
  const selected = sampleCatalog().assets[0]!;
  const rebound = { ...selected };
  const refreshed: string[] = [];
  const api: AssetListApi = {
    list: async (refresh) => {
      refreshed.push(String(refresh));
      return sampleCatalog();
    },
  };
  const selections: Array<AssetCatalogEntry | undefined> = [];
  const view = render(api, selected.asset, (entry) => selections.push(entry));
  await settle();
  view.target.querySelector<HTMLButtonElement>("[data-testid='refresh-assets']")!.click();
  await settle();

  expect(refreshed).toEqual(["false", "true"]);
  expect(selections.at(-1)).toEqual(rebound);
  expect(view.target.querySelector('[data-testid="selected-asset-path"]')?.textContent).toBe(
    selected.asset,
  );
  await view.dispose();
});

it("clears the selection if refresh no longer returns the selected asset", async () => {
  const api: AssetListApi = {
    list: async (refresh) =>
      refresh ? { assets: [], folders: ["assets"], truncated: false } : sampleCatalog(),
  };
  const selections: Array<AssetCatalogEntry | undefined> = [];
  const view = render(api, "assets/overview.mp4", (entry) => selections.push(entry));
  await settle();
  view.target.querySelector<HTMLButtonElement>("[data-testid='refresh-assets']")!.click();
  await settle();

  expect(selections.at(-1)).toBeUndefined();
  expect(view.target.querySelector('[data-testid="selected-asset-path"]')).toBeNull();
  await view.dispose();
});

it("displays incomplete catalog warnings and loading errors", async () => {
  const truncatedApi: AssetListApi = {
    list: async () => ({ ...sampleCatalog(), truncated: true }),
  };
  const truncatedView = render(truncatedApi);
  await settle();
  expect(
    truncatedView.target.querySelector('[data-testid="asset-catalog-truncated"]'),
  ).not.toBeNull();
  await truncatedView.dispose();

  const failedView = render({ list: async () => Promise.reject(new Error("一覧の取得に失敗")) });
  await settle();
  expect(failedView.target.querySelector('[role="alert"]')?.textContent).toContain(
    "一覧の取得に失敗",
  );
  await failedView.dispose();
});

it("collapses the browser contents below the target viewport", async () => {
  const previousWidth = window.innerWidth;
  const view = render({ list: async () => sampleCatalog() }, undefined, () => {}, 1279);
  await settle();
  const toggle = view.target.querySelector<HTMLButtonElement>(
    "[data-testid='asset-browser-toggle']",
  )!;
  const content = view.target.querySelector<HTMLElement>("#asset-browser-content")!;
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(content.hidden).toBe(true);
  toggle.click();
  flushSync();
  expect(content.hidden).toBe(false);
  await view.dispose();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: previousWidth });
});

it("keeps successful files and retries only a failed upload before refreshing and selecting it", async () => {
  const files = [new File(["a"], "first.png"), new File(["b"], "second.png")];
  const uploads: Array<{ ticket: string; id: string; name: string }> = [];
  const selected: Array<AssetCatalogEntry | undefined> = [];
  const api: AssetListApi = {
    list: async () => ({
      assets: [
        { asset: "assets/first.png", kind: "image", extension: ".png" },
        { asset: "assets/second.png", kind: "image", extension: ".png" },
      ],
      folders: ["assets"],
      truncated: false,
    }),
    prepareImport: async (folder, manifest) => ({
      ticket: "ticket-1",
      files: manifest.map((file) => importResult(file.id, file.name, file.size, "pending")),
    }),
    uploadImportFile: async (ticket, id, file) => {
      uploads.push({ ticket, id, name: file.name });
      if (
        file.name === "second.png" &&
        uploads.filter((upload) => upload.name === file.name).length === 1
      ) {
        throw new Error("接続が切れました");
      }
      return {
        ...importResult(id, file.name, file.size, "succeeded"),
        asset: `assets/${file.name}`,
      };
    },
  };
  const view = render(api, undefined, (entry) => selected.push(entry));
  await settle();
  dispatchFiles(view, files);
  await settle();

  let rows = [...view.target.querySelectorAll<HTMLElement>("[data-testid='asset-import-result']")];
  expect(rows.map((row) => row.dataset.status)).toEqual(["succeeded", "failed"]);
  expect(rows[1]?.textContent).toContain("接続が切れました");
  expect(view.target.querySelector('[data-testid="selected-asset-path"]')?.textContent).toBe(
    "assets/first.png",
  );

  view.target.querySelector<HTMLButtonElement>("[data-testid='retry-failed-imports']")!.click();
  await settle();
  rows = [...view.target.querySelectorAll<HTMLElement>("[data-testid='asset-import-result']")];
  expect(rows.map((row) => row.dataset.status)).toEqual(["succeeded", "succeeded"]);
  expect(uploads.map(({ ticket, name }) => [ticket, name])).toEqual([
    ["ticket-1", "first.png"],
    ["ticket-1", "second.png"],
    ["ticket-1", "second.png"],
  ]);
  expect(uploads[1]?.id).toBe(uploads[2]?.id);
  expect(selected.at(-1)?.asset).toBe("assets/second.png");
  await view.dispose();
});

it("selects a retried earlier file when a later file succeeded in the first attempt", async () => {
  const files = [new File(["a"], "first.png"), new File(["b"], "later.png")];
  const selected: Array<AssetCatalogEntry | undefined> = [];
  const attempts = new Map<string, number>();
  const api: AssetListApi = {
    list: async () => ({
      assets: [
        { asset: "assets/first.png", kind: "image", extension: ".png" },
        { asset: "assets/later.png", kind: "image", extension: ".png" },
      ],
      folders: ["assets"],
      truncated: false,
    }),
    prepareImport: async (_folder, manifest) => ({
      ticket: "ticket-order",
      files: manifest.map((file) => importResult(file.id, file.name, file.size, "pending")),
    }),
    uploadImportFile: async (ticket, id, file) => {
      const attempt = (attempts.get(file.name) ?? 0) + 1;
      attempts.set(file.name, attempt);
      if (file.name === "first.png" && attempt === 1) throw new Error("一時的な転送失敗");
      return {
        ...importResult(id, file.name, file.size, "succeeded"),
        asset: `assets/${file.name}`,
      };
    },
  };
  const view = render(api, undefined, (entry) => selected.push(entry));
  await settle();

  dispatchFiles(view, files);
  await settle();
  expect(selected.at(-1)?.asset).toBe("assets/later.png");

  view.target.querySelector<HTMLButtonElement>("[data-testid='retry-failed-imports']")!.click();
  await settle();

  expect(attempts.get("first.png")).toBe(2);
  expect(attempts.get("later.png")).toBe(1);
  expect(selected.at(-1)?.asset).toBe("assets/first.png");
  await view.dispose();
});

it("rejects an over-limit selection before any file upload and shows why", async () => {
  const files = Array.from({ length: 101 }, (_, index) => new File(["x"], `file-${index}.png`));
  let uploads = 0;
  const api: AssetListApi = {
    list: async () => sampleCatalog(),
    prepareImport: async () => {
      throw new EditorAssetApiError(
        "1回に取り込めるファイルは100件までです。",
        413,
        "FILE_COUNT_LIMIT",
        {
          actual: 101,
          limit: 100,
        },
      );
    },
    uploadImportFile: async () => {
      uploads += 1;
      return importResult("unused", "unused.png", 1, "succeeded");
    },
  };
  const view = render(api);
  await settle();
  dispatchFiles(view, files);
  await settle();

  expect(uploads).toBe(0);
  expect(view.target.querySelector('[data-testid="asset-import-error"]')?.textContent).toContain(
    "101件",
  );
  expect(view.target.querySelector('[data-testid="asset-import-error"]')?.textContent).toContain(
    "コピーを開始していません",
  );
  await view.dispose();
});

it("keeps a copied file successful when the catalog refresh fails, then selects it after refresh", async () => {
  let calls = 0;
  const selected: Array<AssetCatalogEntry | undefined> = [];
  const api: AssetListApi = {
    list: async (refresh) => {
      if (refresh && calls++ === 0) throw new Error("一覧更新に失敗");
      return {
        assets: [{ asset: "assets/new.png", kind: "image", extension: ".png" }],
        folders: ["assets"],
        truncated: false,
      };
    },
    prepareImport: async (_folder, manifest) => ({
      ticket: "ticket-2",
      files: manifest.map((file) => importResult(file.id, file.name, file.size, "pending")),
    }),
    uploadImportFile: async (_ticket, id, file) => ({
      ...importResult(id, file.name, file.size, "succeeded"),
      asset: "assets/new.png",
    }),
  };
  const view = render(api, undefined, (entry) => selected.push(entry));
  await settle();
  dispatchFiles(view, [new File(["x"], "new.png")]);
  await settle();

  const row = view.target.querySelector<HTMLElement>("[data-testid='asset-import-result']");
  expect(row?.dataset.status).toBe("succeeded");
  expect(view.target.querySelector('[role="alert"]')?.textContent).toContain("一覧更新に失敗");
  view.target.querySelector<HTMLButtonElement>("[data-testid='refresh-assets']")!.click();
  await settle();
  expect(selected.at(-1)?.asset).toBe("assets/new.png");
  expect(row?.dataset.status).toBe("succeeded");
  await view.dispose();
});

it("ignores a second file selection while preflight is pending", async () => {
  let resolvePrepare:
    | ((result: { ticket: string; files: AssetImportFileResult[] }) => void)
    | undefined;
  let preparedManifest: Array<{ id: string; name: string; size: number }> = [];
  const uploads: Array<{ ticket: string; id: string; name: string }> = [];
  const api: AssetListApi = {
    list: async () => ({
      assets: [{ asset: "assets/first.png", kind: "image", extension: ".png" }],
      folders: ["assets"],
      truncated: false,
    }),
    prepareImport: async (_folder, manifest) => {
      preparedManifest = manifest;
      return new Promise((resolve) => {
        resolvePrepare = resolve;
      });
    },
    uploadImportFile: async (ticket, id, file) => {
      uploads.push({ ticket, id, name: file.name });
      return {
        ...importResult(id, file.name, file.size, "succeeded"),
        asset: `assets/${file.name}`,
      };
    },
  };
  const view = render(api);
  await settle();

  dispatchFiles(view, [new File(["first"], "first.png")]);
  await settle();
  expect(view.target.querySelector<HTMLButtonElement>("[data-testid='add-assets']")?.disabled).toBe(
    true,
  );
  expect(
    view.target.querySelector<HTMLInputElement>("[data-testid='asset-file-input']")?.disabled,
  ).toBe(true);

  dispatchFiles(view, [new File(["second"], "second.png")]);
  await settle();
  expect(view.target.querySelectorAll("[data-testid='asset-import-result']")).toHaveLength(1);
  expect(view.target.textContent).toContain("first.png");
  expect(view.target.textContent).not.toContain("second.png");

  resolvePrepare?.({
    ticket: "ticket-first",
    files: preparedManifest.map((file) => importResult(file.id, file.name, file.size, "pending")),
  });
  await settle();
  expect(uploads).toEqual([
    { ticket: "ticket-first", id: preparedManifest[0]?.id, name: "first.png" },
  ]);
  expect(
    view.target.querySelector<HTMLElement>("[data-testid='asset-import-result']")?.dataset.status,
  ).toBe("succeeded");
  await view.dispose();
});
