export type AssetKind = "video" | "image" | "audio";

export interface AssetCatalogEntry {
  asset: string;
  kind: AssetKind;
  extension: string;
}

export interface AssetCatalog {
  assets: AssetCatalogEntry[];
  folders: string[];
  truncated: boolean;
}

export type AssetMetadata =
  | (AssetCatalogEntry & {
      kind: "video";
      durationSeconds: number;
      width: number;
      height: number;
      hasAudio: boolean;
    })
  | (AssetCatalogEntry & {
      kind: "audio";
      durationSeconds: number;
    })
  | (AssetCatalogEntry & {
      kind: "image";
      width: number;
      height: number;
    });

export const assetExtensions: Readonly<Record<AssetKind, ReadonlySet<string>>> = {
  video: new Set([".mp4", ".mov", ".webm", ".m4v", ".mkv"]),
  image: new Set([".png", ".jpg", ".jpeg", ".webp", ".svg", ".gif"]),
  audio: new Set([".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg"]),
};

export function classifyAssetExtension(extension: string): AssetKind | undefined {
  const normalized = extension.toLowerCase();
  return (Object.keys(assetExtensions) as AssetKind[]).find((kind) =>
    assetExtensions[kind].has(normalized),
  );
}

export function isSafeAssetPath(value: string, allowRoot = false): boolean {
  if (
    !value ||
    /[\\\0%?#]/.test(value) ||
    value.startsWith("/") ||
    /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(value)
  ) {
    return false;
  }
  const parts = value.split("/");
  if (parts[0] !== "assets") return false;
  if (allowRoot && parts.length === 1) return true;
  return parts.length >= 2 && parts.every((part) => part !== "" && part !== "." && part !== "..");
}

export function secondsToFrames(seconds: number, fps: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new RangeError("素材尺は0より大きい有限値で指定してください。");
  }
  if (!Number.isSafeInteger(fps) || fps <= 0) {
    throw new RangeError("FPSは1以上の整数で指定してください。");
  }
  const frames = Math.floor(seconds * fps + 1e-7);
  if (!Number.isSafeInteger(frames) || frames < 1) {
    throw new RangeError("素材尺を安全な整数フレームに変換できません。");
  }
  return frames;
}
