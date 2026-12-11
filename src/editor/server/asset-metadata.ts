import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AssetMetadata } from "../shared/asset-types.js";
import { resolveSafeAssetFile, type ResolvedAssetFile } from "./asset-path.js";

export class AssetMetadataError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "AssetMetadataError";
  }
}

export interface MediaProbeData {
  format?: { duration?: unknown };
  streams?: MediaProbeStream[];
}

interface MediaProbeStream {
  codec_type?: unknown;
  width?: unknown;
  height?: unknown;
  duration?: unknown;
}

export type ProbeMode = "probe" | "verify";
export type ProbeFunction = (
  dataRoot: string,
  asset: string,
  resolved: ResolvedAssetFile,
  mode: ProbeMode,
) => Promise<string>;

interface AssetMetadataServiceOptions {
  probe?: ProbeFunction;
  maxConcurrent?: number;
  maxQueued?: number;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  now?: () => number;
  resolve?: typeof resolveSafeAssetFile;
}

const defaultProbeTimeoutMs = 5_000;
const maxProbeOutputBytes = 64 * 1024;

function positiveFiniteNumber(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

function durationFromProbe(data: MediaProbeData, stream?: MediaProbeStream): number | undefined {
  return positiveFiniteNumber(stream?.duration) ?? positiveFiniteNumber(data.format?.duration);
}

export function parseAssetProbeOutput(
  asset: Pick<ResolvedAssetFile, "asset" | "kind" | "extension">,
  output: string,
): AssetMetadata {
  let data: MediaProbeData;
  try {
    const parsed: unknown = JSON.parse(output);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("invalid ffprobe data");
    }
    data = parsed as MediaProbeData;
  } catch {
    throw new AssetMetadataError("素材情報を解析できませんでした。", 422);
  }
  const streams = Array.isArray(data.streams)
    ? data.streams.filter(
        (stream): stream is MediaProbeStream => !!stream && typeof stream === "object",
      )
    : [];
  if (asset.kind === "video") {
    const videoStream = streams.find((stream) => stream.codec_type === "video");
    const durationSeconds = durationFromProbe(data, videoStream);
    const width = positiveInteger(videoStream?.width);
    const height = positiveInteger(videoStream?.height);
    if (durationSeconds === undefined || width === undefined || height === undefined) {
      throw new AssetMetadataError("動画の尺または解像度を取得できませんでした。", 422);
    }
    return {
      asset: asset.asset,
      kind: "video",
      extension: asset.extension,
      durationSeconds,
      width,
      height,
      hasAudio: streams.some((stream) => stream.codec_type === "audio"),
    };
  }
  if (asset.kind === "audio") {
    const audioStream = streams.find((stream) => stream.codec_type === "audio");
    if (!audioStream) throw new AssetMetadataError("音声ストリームが見つかりません。", 422);
    const durationSeconds = durationFromProbe(data, audioStream);
    if (durationSeconds === undefined) {
      throw new AssetMetadataError("音声の尺を取得できませんでした。", 422);
    }
    return { asset: asset.asset, kind: "audio", extension: asset.extension, durationSeconds };
  }
  const imageStream = streams.find((stream) => stream.codec_type === "video");
  const width = positiveInteger(imageStream?.width);
  const height = positiveInteger(imageStream?.height);
  if (width === undefined || height === undefined) {
    throw new AssetMetadataError("画像の解像度を取得できませんでした。", 422);
  }
  return { asset: asset.asset, kind: "image", extension: asset.extension, width, height };
}

type SpawnFunction = typeof spawn;

const safeProbeHelperPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../scripts/editor-safe-probe.py",
);

function helperFailure(code: number | null): AssetMetadataError {
  switch (code) {
    case 2:
      return new AssetMetadataError("素材パスまたは素材形式が不正です。", 400);
    case 3:
      return new AssetMetadataError("素材が見つかりません。", 404);
    case 4:
      return new AssetMetadataError("シンボリックリンクなど安全でない素材パスです。", 400);
    case 5:
      return new AssetMetadataError(
        "素材ファイルが確認中に変更されました。もう一度お試しください。",
        409,
      );
    case 6:
      return new AssetMetadataError("安全な素材アクセス機能を利用できません。", 503);
    case 7:
      return new AssetMetadataError("素材情報を取得できませんでした。", 422);
    default:
      return new AssetMetadataError("素材情報ヘルパーを実行できませんでした。", 503);
  }
}

function killHelperProcessGroup(child: ChildProcess): void {
  if (child.pid && process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // Fall back to killing the direct child if group termination is unavailable.
    }
  }
  child.kill("SIGKILL");
}

function runPythonAssetHelper(
  dataRoot: string,
  asset: string,
  expected: ResolvedAssetFile,
  mode: ProbeMode,
  timeoutMs = defaultProbeTimeoutMs,
  outputLimit = maxProbeOutputBytes,
  spawnProcess: SpawnFunction = spawn,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnProcess(
        "python3",
        [
          safeProbeHelperPath,
          "--mode",
          mode,
          "--root",
          dataRoot,
          "--asset",
          asset,
          "--expected",
          JSON.stringify({
            device: expected.device,
            inode: expected.inode,
            size: String(expected.size),
            mtimeNs: expected.mtimeNs,
            ctimeNs: expected.ctimeNs,
          }),
        ],
        {
          stdio: ["ignore", "pipe", "ignore"],
          detached: process.platform !== "win32",
        },
      );
    } catch {
      reject(new AssetMetadataError("素材情報ヘルパーを起動できませんでした。", 503));
      return;
    }

    let output = "";
    let outputBytes = 0;
    let timedOut = false;
    let outputTooLarge = false;
    let settled = false;
    const timer = setTimeout(
      () => {
        timedOut = true;
        killHelperProcessGroup(child);
      },
      Math.max(1, timeoutMs),
    );

    const finish = (error?: AssetMetadataError, value?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value ?? output);
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      outputBytes += Buffer.byteLength(text);
      if (outputBytes > outputLimit) {
        outputTooLarge = true;
        killHelperProcessGroup(child);
        return;
      }
      output += text;
    });
    child.on("error", () =>
      finish(new AssetMetadataError("素材情報ヘルパーを実行できませんでした。", 503)),
    );
    child.on("close", (code) => {
      if (timedOut) {
        finish(new AssetMetadataError("素材情報の取得がタイムアウトしました。", 504));
      } else if (outputTooLarge) {
        finish(new AssetMetadataError("素材情報が上限を超えています。", 413));
      } else if (code !== 0) {
        finish(helperFailure(code));
      } else if (mode === "verify" && outputBytes !== 0) {
        finish(new AssetMetadataError("素材検証ヘルパーの応答が不正です。", 503));
      } else {
        finish(undefined, output);
      }
    });
  });
}

async function probeAsset(
  dataRoot: string,
  asset: string,
  resolved: ResolvedAssetFile,
  mode: ProbeMode,
): Promise<string> {
  return runPythonAssetHelper(dataRoot, asset, resolved, mode);
}

interface CachedMetadata {
  expiresAt: number;
  value: AssetMetadata;
}

interface QueueJob {
  run: () => void;
}

function fingerprint(asset: ResolvedAssetFile): string {
  return `${asset.asset}\0${asset.realPath}\0${asset.device}\0${asset.inode}\0${asset.size}\0${asset.mtimeMs}\0${asset.ctimeMs}\0${asset.mtimeNs}\0${asset.ctimeNs}`;
}

function sameFileVersion(left: ResolvedAssetFile, right: ResolvedAssetFile): boolean {
  return (
    left.realPath === right.realPath &&
    left.device === right.device &&
    left.inode === right.inode &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

export function createAssetMetadataService(options: AssetMetadataServiceOptions = {}) {
  const maxConcurrent = Math.max(1, Math.trunc(options.maxConcurrent ?? 2));
  const maxQueued = Math.max(0, Math.trunc(options.maxQueued ?? 8));
  const cacheTtlMs = Math.max(0, options.cacheTtlMs ?? 30_000);
  const maxCacheEntries = Math.max(1, Math.trunc(options.maxCacheEntries ?? 64));
  const now = options.now ?? Date.now;
  const resolve = options.resolve ?? resolveSafeAssetFile;
  const probe = options.probe ?? probeAsset;
  const cache = new Map<string, CachedMetadata>();
  const inFlight = new Map<string, Promise<AssetMetadata>>();
  const queue: QueueJob[] = [];
  let active = 0;

  function schedule<T>(work: () => Promise<T>): Promise<T> {
    if (active >= maxConcurrent && queue.length >= maxQueued) {
      return Promise.reject(
        new AssetMetadataError(
          "素材情報の取得が混み合っています。時間をおいて再試行してください。",
          503,
        ),
      );
    }
    return new Promise((resolveJob, rejectJob) => {
      const run = () => {
        active += 1;
        void work()
          .then(resolveJob, rejectJob)
          .finally(() => {
            active -= 1;
            queue.shift()?.run();
          });
      };
      if (active < maxConcurrent) run();
      else queue.push({ run });
    });
  }

  function store(key: string, value: AssetMetadata): void {
    cache.delete(key);
    cache.set(key, { expiresAt: now() + cacheTtlMs, value });
    while (cache.size > maxCacheEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  function trackInFlight(key: string, request: Promise<AssetMetadata>): Promise<AssetMetadata> {
    inFlight.set(key, request);
    void request
      .finally(() => {
        if (inFlight.get(key) === request) inFlight.delete(key);
      })
      .catch(() => {});
    return request;
  }

  async function get(dataRoot: string, assetPath: string): Promise<AssetMetadata> {
    const resolved = await resolve(dataRoot, assetPath);
    const key = fingerprint(resolved);
    const existing = inFlight.get(key);
    if (existing) return existing;

    const cached = cache.get(key);
    if (cached && now() < cached.expiresAt) {
      cache.delete(key);
      cache.set(key, cached);
      return trackInFlight(
        key,
        schedule(async () => {
          await probe(dataRoot, assetPath, resolved, "verify");
          return cached.value;
        }),
      );
    }
    if (cached) cache.delete(key);

    return trackInFlight(
      key,
      schedule(async () => {
        const output = await probe(dataRoot, assetPath, resolved, "probe");
        const after = await resolve(dataRoot, assetPath);
        if (!sameFileVersion(resolved, after)) {
          throw new AssetMetadataError(
            "素材ファイルが取得中に変更されました。もう一度お試しください。",
            409,
          );
        }
        const result = parseAssetProbeOutput(resolved, output);
        store(key, result);
        return result;
      }),
    );
  }

  return { get };
}

const defaultService = createAssetMetadataService();

export function getAssetMetadata(dataRoot: string, asset: string): Promise<AssetMetadata> {
  return defaultService.get(dataRoot, asset);
}

export const assetMetadataInternals = {
  runPythonAssetHelper,
  safeProbeHelperPath,
  defaultProbeTimeoutMs,
  maxProbeOutputBytes,
};
