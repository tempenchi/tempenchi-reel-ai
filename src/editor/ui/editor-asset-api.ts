import {
  classifyAssetExtension,
  isSafeAssetPath,
  type AssetCatalog,
  type AssetCatalogEntry,
  type AssetMetadata,
} from "../shared/asset-types";
import type { EditorSession } from "./editor-plan-api";

export interface EditorAssetApi {
  list(refresh?: boolean): Promise<AssetCatalog>;
  metadata(asset: string): Promise<AssetMetadata>;
  prepareImport(
    folder: string,
    files: AssetImportManifestFile[],
  ): Promise<{ ticket: string; files: AssetImportFileResult[] }>;
  uploadImportFile(ticket: string, fileId: string, file: File): Promise<AssetImportFileResult>;
}

export interface AssetImportManifestFile {
  id: string;
  name: string;
  size: number;
}

export interface AssetImportFileResult extends AssetImportManifestFile {
  status: "pending" | "inFlight" | "succeeded" | "failed";
  asset?: string;
  code?: string;
  message?: string;
}

export class EditorAssetApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly details: Record<string, number | string> = {},
  ) {
    super(message);
    this.name = "EditorAssetApiError";
  }
}

type FetchFunction = typeof fetch;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readEntry(value: unknown): AssetCatalogEntry | undefined {
  if (!isRecord(value) || typeof value.asset !== "string") return undefined;
  if (!isSafeAssetPath(value.asset)) return undefined;
  const extension = `.${value.asset.split("/").at(-1)?.split(".").at(-1)?.toLowerCase() ?? ""}`;
  const kind = classifyAssetExtension(extension);
  if (!kind || value.kind !== kind || value.extension !== extension) return undefined;
  return { asset: value.asset, kind, extension };
}

function readCatalog(value: unknown): AssetCatalog | undefined {
  if (
    !isRecord(value) ||
    !Array.isArray(value.assets) ||
    !Array.isArray(value.folders) ||
    typeof value.truncated !== "boolean"
  ) {
    return undefined;
  }
  const assets = value.assets.map(readEntry);
  const folders = value.folders.filter(
    (folder): folder is string => typeof folder === "string" && isSafeAssetPath(folder, true),
  );
  if (
    assets.some((asset) => asset === undefined) ||
    folders.length !== value.folders.length ||
    !folders.includes("assets")
  ) {
    return undefined;
  }
  const uniqueAssetPaths = new Set(assets.map((asset) => asset!.asset));
  const uniqueFolderPaths = new Set(folders);
  if (uniqueAssetPaths.size !== assets.length || uniqueFolderPaths.size !== folders.length) {
    return undefined;
  }
  return { assets: assets as AssetCatalogEntry[], folders, truncated: value.truncated };
}

function positiveFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function readMetadata(value: unknown, requestedAsset: string): AssetMetadata | undefined {
  const entry = readEntry(value);
  if (!entry || entry.asset !== requestedAsset || !isRecord(value)) return undefined;
  if (entry.kind === "video") {
    if (
      !positiveFiniteNumber(value.durationSeconds) ||
      !positiveInteger(value.width) ||
      !positiveInteger(value.height) ||
      typeof value.hasAudio !== "boolean"
    ) {
      return undefined;
    }
    return {
      ...entry,
      kind: "video",
      durationSeconds: value.durationSeconds,
      width: value.width,
      height: value.height,
      hasAudio: value.hasAudio,
    };
  }
  if (entry.kind === "audio") {
    if (!positiveFiniteNumber(value.durationSeconds)) return undefined;
    return { ...entry, kind: "audio", durationSeconds: value.durationSeconds };
  }
  if (!positiveInteger(value.width) || !positiveInteger(value.height)) return undefined;
  return { ...entry, kind: "image", width: value.width, height: value.height };
}

async function readResponse(response: Response): Promise<AssetCatalog> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new EditorAssetApiError(
      "素材一覧サーバーから正しい応答を受け取れませんでした",
      response.status,
    );
  }

  if (!response.ok) {
    throw readApiError(
      body,
      response.status,
      `素材一覧を取得できませんでした（HTTP ${response.status}）`,
    );
  }

  const catalog = readCatalog(body);
  if (!catalog)
    throw new EditorAssetApiError("素材一覧サーバーの応答形式が不正です", response.status);
  return catalog;
}

function readApiError(body: unknown, status: number, fallback: string): EditorAssetApiError {
  if (!isRecord(body)) return new EditorAssetApiError(fallback, status);
  const { error, code, ...rawDetails } = body;
  const details = Object.fromEntries(
    Object.entries(rawDetails).filter(
      ([, value]) => typeof value === "number" || typeof value === "string",
    ),
  ) as Record<string, number | string>;
  return new EditorAssetApiError(
    typeof error === "string" ? error : fallback,
    status,
    typeof code === "string" ? code : undefined,
    details,
  );
}

function readImportFileResult(value: unknown): AssetImportFileResult | undefined {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    typeof value.size !== "number" ||
    !Number.isSafeInteger(value.size) ||
    value.size < 0 ||
    !["pending", "inFlight", "succeeded", "failed"].includes(String(value.status))
  ) {
    return undefined;
  }
  if (
    value.asset !== undefined &&
    (typeof value.asset !== "string" || !isSafeAssetPath(value.asset))
  ) {
    return undefined;
  }
  if (value.code !== undefined && typeof value.code !== "string") return undefined;
  if (value.message !== undefined && typeof value.message !== "string") return undefined;
  return {
    id: value.id,
    name: value.name,
    size: value.size,
    status: value.status as AssetImportFileResult["status"],
    ...(typeof value.asset === "string" ? { asset: value.asset } : {}),
    ...(typeof value.code === "string" ? { code: value.code } : {}),
    ...(typeof value.message === "string" ? { message: value.message } : {}),
  };
}

export function createEditorAssetApi(
  session: EditorSession,
  fetcher: FetchFunction = fetch,
): EditorAssetApi {
  if (session.origin !== window.location.origin) {
    throw new Error("編集セッションの接続先が現在の画面と一致しません");
  }

  const endpoint = new URL("/api/editor/assets", session.origin);
  return {
    async list(refresh = false) {
      const url = new URL(endpoint);
      if (refresh) url.searchParams.set("refresh", "1");
      const response = await fetcher(url.href, {
        mode: "same-origin",
        credentials: "same-origin",
        headers: { "X-Editor-Token": session.token },
      });
      return readResponse(response);
    },
    async metadata(asset: string) {
      const endpoint = new URL("/api/editor/assets/metadata", session.origin);
      endpoint.searchParams.set("asset", asset);
      const response = await fetcher(endpoint.href, {
        mode: "same-origin",
        credentials: "same-origin",
        headers: { "X-Editor-Token": session.token },
      });
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new EditorAssetApiError(
          "素材情報サーバーから正しい応答を受け取れませんでした",
          response.status,
        );
      }
      if (!response.ok) {
        throw readApiError(
          body,
          response.status,
          `素材情報を取得できませんでした（HTTP ${response.status}）`,
        );
      }
      const metadata = readMetadata(body, asset);
      if (!metadata) {
        throw new EditorAssetApiError("素材情報サーバーの応答形式が不正です", response.status);
      }
      return metadata;
    },
    async prepareImport(folder: string, files: AssetImportManifestFile[]) {
      const response = await fetcher(new URL("/api/editor/assets/import", session.origin), {
        method: "POST",
        mode: "same-origin",
        credentials: "same-origin",
        headers: {
          "X-Editor-Token": session.token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ folder, files }),
      });
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new EditorAssetApiError(
          "素材取り込みサーバーから正しい応答を受け取れませんでした",
          response.status,
        );
      }
      if (!response.ok) {
        throw readApiError(
          body,
          response.status,
          `素材の取り込みを開始できませんでした（HTTP ${response.status}）`,
        );
      }
      if (
        !isRecord(body) ||
        typeof body.ticket !== "string" ||
        !/^[a-f0-9-]+$/.test(body.ticket) ||
        !Array.isArray(body.files)
      ) {
        throw new EditorAssetApiError("素材取り込みサーバーの応答形式が不正です", response.status);
      }
      const results = body.files.map(readImportFileResult);
      if (
        results.length !== files.length ||
        results.some(
          (result, index) =>
            !result ||
            result.id !== files[index]?.id ||
            result.name !== files[index]?.name ||
            result.size !== files[index]?.size,
        )
      ) {
        throw new EditorAssetApiError("素材取り込みサーバーの応答形式が不正です", response.status);
      }
      return { ticket: body.ticket, files: results as AssetImportFileResult[] };
    },
    async uploadImportFile(ticket: string, fileId: string, file: File) {
      const response = await fetcher(
        new URL(
          `/api/editor/assets/import/${encodeURIComponent(ticket)}/${encodeURIComponent(fileId)}`,
          session.origin,
        ),
        {
          method: "PUT",
          mode: "same-origin",
          credentials: "same-origin",
          headers: {
            "X-Editor-Token": session.token,
            "Content-Type": "application/octet-stream",
          },
          body: file,
        },
      );
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new EditorAssetApiError(
          "素材アップロードサーバーから正しい応答を受け取れませんでした",
          response.status,
        );
      }
      if (!response.ok) {
        throw readApiError(
          body,
          response.status,
          `素材をアップロードできませんでした（HTTP ${response.status}）`,
        );
      }
      const result = isRecord(body) ? readImportFileResult(body.file) : undefined;
      if (
        !result ||
        result.id !== fileId ||
        result.name !== file.name ||
        result.size !== file.size ||
        (result.status === "succeeded" && !result.asset)
      ) {
        throw new EditorAssetApiError(
          "素材アップロードサーバーの応答形式が不正です",
          response.status,
        );
      }
      return result;
    },
  };
}
