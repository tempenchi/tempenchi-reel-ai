import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vite-plus/test";
import type { AssetKind } from "../shared/asset-types.js";
import { secondsToFrames } from "../shared/asset-types.js";
import { resolveSafeAssetFile, type ResolvedAssetFile } from "./asset-path.js";
import {
  assetMetadataInternals,
  AssetMetadataError,
  createAssetMetadataService,
  parseAssetProbeOutput,
} from "./asset-metadata.js";

function resolved(asset: string, overrides: Partial<ResolvedAssetFile> = {}): ResolvedAssetFile {
  const extension = `.${asset.split(".").at(-1)?.toLowerCase() ?? ""}`;
  const kind: AssetKind = extension === ".wav" ? "audio" : extension === ".png" ? "image" : "video";
  return {
    asset,
    kind,
    extension,
    file: `/repo/${asset}`,
    realPath: `/repo/${asset}`,
    device: "1",
    inode: "1",
    size: 10,
    mtimeMs: 1,
    ctimeMs: 1,
    mtimeNs: "1000000",
    ctimeNs: "1000000",
    ...overrides,
  };
}

function probeOutput(asset: ResolvedAssetFile): string {
  if (asset.kind === "video") {
    return JSON.stringify({
      format: { duration: 12.5 },
      streams: [{ codec_type: "video", width: 1920, height: 1080 }, { codec_type: "audio" }],
    });
  }
  if (asset.kind === "audio") {
    return JSON.stringify({ format: { duration: 12.5 }, streams: [{ codec_type: "audio" }] });
  }
  return JSON.stringify({ streams: [{ codec_type: "video", width: 1200, height: 800 }] });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function withRepository(run: (dataRoot: string) => Promise<void>): Promise<void> {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-metadata-"));
  try {
    await run(dataRoot);
  } finally {
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
}

it("parses required video, audio, and image metadata and rejects missing fields", () => {
  const video = resolved("assets/clip.mp4");
  expect(
    parseAssetProbeOutput(
      video,
      JSON.stringify({
        format: { duration: "12.5" },
        streams: [
          { codec_type: "video", width: 1920, height: 1080, duration: "10" },
          { codec_type: "audio", duration: "11" },
        ],
      }),
    ),
  ).toEqual({
    asset: video.asset,
    kind: "video",
    extension: ".mp4",
    durationSeconds: 10,
    width: 1920,
    height: 1080,
    hasAudio: true,
  });

  const silentVideo = JSON.stringify({
    streams: [{ codec_type: "video", width: "640", height: "360", duration: "1.25" }],
  });
  expect(parseAssetProbeOutput(video, silentVideo)).toMatchObject({
    durationSeconds: 1.25,
    hasAudio: false,
  });
  expect(
    parseAssetProbeOutput(
      video,
      JSON.stringify({
        format: { duration: "12.5" },
        streams: [{ codec_type: "video", width: 1920, height: 1080 }],
      }),
    ),
  ).toMatchObject({ durationSeconds: 12.5 });
  expect(() =>
    parseAssetProbeOutput(video, JSON.stringify({ format: { duration: 1 }, streams: [] })),
  ).toThrow(/解像度/);
  expect(() =>
    parseAssetProbeOutput(
      video,
      JSON.stringify({
        format: { duration: 0 },
        streams: [{ codec_type: "video", width: 1, height: 1 }],
      }),
    ),
  ).toThrow(/尺/);

  const audio = resolved("assets/narration.wav");
  expect(
    parseAssetProbeOutput(
      audio,
      JSON.stringify({
        format: { duration: "3.75" },
        streams: [{ codec_type: "audio", duration: "4.5" }],
      }),
    ),
  ).toEqual({
    asset: audio.asset,
    kind: "audio",
    extension: ".wav",
    durationSeconds: 4.5,
  });
  expect(
    parseAssetProbeOutput(
      audio,
      JSON.stringify({ format: { duration: "3.75" }, streams: [{ codec_type: "audio" }] }),
    ),
  ).toMatchObject({ durationSeconds: 3.75 });
  expect(() =>
    parseAssetProbeOutput(audio, JSON.stringify({ streams: [{ codec_type: "audio" }] })),
  ).toThrow(/音声の尺/);
  expect(() =>
    parseAssetProbeOutput(audio, JSON.stringify({ format: { duration: 3.75 }, streams: [] })),
  ).toThrow(/音声ストリーム/);
  const image = resolved("assets/cover.png");
  expect(
    parseAssetProbeOutput(
      image,
      JSON.stringify({ streams: [{ codec_type: "video", width: 800, height: 600 }] }),
    ),
  ).toEqual({
    asset: image.asset,
    kind: "image",
    extension: ".png",
    width: 800,
    height: 600,
  });
  expect(() => parseAssetProbeOutput(image, JSON.stringify({ streams: [] }))).toThrow(
    /画像の解像度/,
  );
  expect(() => parseAssetProbeOutput(image, "not-json")).toThrow(AssetMetadataError);
});

it("converts media duration to full-length frames using a shared floor rule", () => {
  expect(secondsToFrames(1.5, 30)).toBe(45);
  expect(secondsToFrames(1, 24)).toBe(24);
  expect(() => secondsToFrames(0, 30)).toThrow(RangeError);
  expect(() => secondsToFrames(2, 0)).toThrow(RangeError);
  expect(() => secondsToFrames(Number.MAX_VALUE, 30)).toThrow(RangeError);
});

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  kill(): boolean {
    setImmediate(() => this.emit("close", null));
    return true;
  }
}

interface SpawnObservation {
  command?: string;
  args?: string[];
  stdio?: unknown[];
  detached?: boolean;
}

function fakeSpawn(
  behavior: (child: FakeChild) => void,
  observation?: SpawnObservation,
): typeof import("node:child_process").spawn {
  return ((command: string, args: string[], options: { stdio?: unknown[]; detached?: boolean }) => {
    if (observation) {
      observation.command = command;
      observation.args = args;
      observation.stdio = options.stdio;
      observation.detached = options.detached;
    }
    const child = new FakeChild();
    setImmediate(() => behavior(child));
    return child as unknown as ChildProcess;
  }) as typeof import("node:child_process").spawn;
}

it("enforces helper timeout and stdout output cap, then releases process timers", async () => {
  const inputAsset = resolved("assets/input.mp4");
  const observation: SpawnObservation = {};
  const timeoutSpawn = fakeSpawn((child) => {
    child.on("error", () => {});
  }, observation);
  await expect(
    assetMetadataInternals.runPythonAssetHelper(
      "/repo",
      inputAsset.asset,
      inputAsset,
      "probe",
      2,
      100,
      timeoutSpawn,
    ),
  ).rejects.toMatchObject({ statusCode: 504 });
  expect(observation.command).toBe("python3");
  expect(observation.args).toContain("--mode");
  expect(observation.args).toContain("probe");
  expect(observation.args).toContain(inputAsset.asset);
  expect(observation.detached).toBe(true);
  expect(observation.stdio?.[1]).toBe("pipe");

  const largeOutputSpawn = fakeSpawn((child) => {
    child.stdout.emit("data", Buffer.from("12345"));
  });
  await expect(
    assetMetadataInternals.runPythonAssetHelper(
      "/repo",
      inputAsset.asset,
      inputAsset,
      "probe",
      100,
      4,
      largeOutputSpawn,
    ),
  ).rejects.toMatchObject({ statusCode: 413 });
});

it("coalesces identical probes and refreshes metadata when file stat changes", async () => {
  let current = resolved("assets/clip.mp4");
  let probeCount = 0;
  const gate = deferred<string>();
  const probeStarted = deferred<void>();
  const service = createAssetMetadataService({
    resolve: async () => current,
    probe: async (_file) => {
      probeCount += 1;
      probeStarted.resolve(undefined);
      if (probeCount === 1) return gate.promise;
      return probeOutput(current);
    },
  });

  const first = service.get("/repo", current.asset);
  const second = service.get("/repo", current.asset);
  await probeStarted.promise;
  expect(probeCount).toBe(1);
  gate.resolve(probeOutput(current));
  await expect(Promise.all([first, second])).resolves.toHaveLength(2);

  current = resolved(current.asset, { ctimeMs: 2, ctimeNs: "2000000" });
  await service.get("/repo", current.asset);
  expect(probeCount).toBe(2);
});

it("verifies the pinned asset before returning cached metadata", async () => {
  const asset = resolved("assets/clip.mp4");
  const modes: string[] = [];
  const service = createAssetMetadataService({
    resolve: async () => asset,
    probe: async (_root, _asset, _resolved, mode) => {
      modes.push(mode);
      return mode === "verify" ? "" : probeOutput(asset);
    },
  });

  await service.get("/repo", asset.asset);
  await service.get("/repo", asset.asset);
  expect(modes).toEqual(["probe", "verify"]);
});

it("does not cache probe results if the asset changes during probing", async () => {
  let current = resolved("assets/clip.mp4");
  let resolveCount = 0;
  let probeCount = 0;
  const service = createAssetMetadataService({
    resolve: async () => {
      resolveCount += 1;
      if (resolveCount === 2) {
        current = resolved(current.asset, {
          ctimeMs: current.ctimeMs + 1,
          ctimeNs: String(Number(current.ctimeNs) + 1),
        });
      }
      return current;
    },
    probe: async () => {
      probeCount += 1;
      return probeOutput(current);
    },
  });

  await expect(service.get("/repo", current.asset)).rejects.toMatchObject({ statusCode: 409 });
  await service.get("/repo", current.asset);
  expect(probeCount).toBe(2);
});

it("bounds queued probes and releases queue slots after probe failure", async () => {
  const gates = new Map<string, ReturnType<typeof deferred<string>>>();
  let activeCount = 0;
  let maxActive = 0;
  const service = createAssetMetadataService({
    maxConcurrent: 1,
    maxQueued: 1,
    resolve: async (_root, asset) => resolved(asset),
    probe: async (_root, asset) => {
      activeCount += 1;
      maxActive = Math.max(maxActive, activeCount);
      const gate = gates.get(asset)!;
      try {
        return await gate.promise;
      } finally {
        activeCount -= 1;
      }
    },
  });
  const first = resolved("assets/first.mp4");
  const second = resolved("assets/second.mp4");
  const third = resolved("assets/third.mp4");
  const firstGate = deferred<string>();
  const secondGate = deferred<string>();
  gates.set(first.asset, firstGate);
  gates.set(second.asset, secondGate);

  const firstRequest = service.get("/repo", first.asset);
  await Promise.resolve();
  const secondRequest = service.get("/repo", second.asset);
  await Promise.resolve();
  await expect(service.get("/repo", third.asset)).rejects.toMatchObject({ statusCode: 503 });
  firstGate.reject(new Error("probe failed"));
  await expect(firstRequest).rejects.toThrow("probe failed");
  await Promise.resolve();
  secondGate.resolve(probeOutput(second));
  await expect(secondRequest).resolves.toMatchObject({ asset: second.asset });
  expect(maxActive).toBe(1);
  expect(activeCount).toBe(0);
});

it("rejects a queued symlink replacement before helper probing", async () => {
  await withRepository(async (dataRoot) => {
    const assetsRoot = path.join(dataRoot, "assets");
    const queuedAssetPath = path.join(assetsRoot, "queued.mp4");
    const outsideFile = path.join(dataRoot, "outside.mp4");
    await fs.mkdir(assetsRoot);
    await fs.writeFile(path.join(assetsRoot, "first.mp4"), "first asset");
    await fs.writeFile(queuedAssetPath, "queued safe asset");
    await fs.writeFile(outsideFile, "outside secret");

    const firstStarted = deferred<void>();
    const queuedAssetResolved = deferred<void>();
    const firstProbeGate = deferred<string>();
    let helperInvocationCount = 0;
    const service = createAssetMetadataService({
      maxConcurrent: 1,
      maxQueued: 1,
      resolve: async (root, asset) => {
        const result = await resolveSafeAssetFile(root, asset);
        if (asset === "assets/queued.mp4") queuedAssetResolved.resolve(undefined);
        return result;
      },
      probe: async (root, asset, resolvedAsset, mode) => {
        if (asset === "assets/first.mp4") {
          firstStarted.resolve(undefined);
          return firstProbeGate.promise;
        }
        helperInvocationCount += 1;
        return assetMetadataInternals.runPythonAssetHelper(root, asset, resolvedAsset, mode);
      },
    });

    const firstRequest = service.get(dataRoot, "assets/first.mp4");
    await firstStarted.promise;
    const queuedRequest = service.get(dataRoot, "assets/queued.mp4");
    await queuedAssetResolved.promise;

    const displacedFile = path.join(assetsRoot, "queued-original.mp4");
    await fs.rename(queuedAssetPath, displacedFile);
    await fs.symlink(outsideFile, queuedAssetPath);
    firstProbeGate.resolve(
      JSON.stringify({
        format: { duration: 2 },
        streams: [{ codec_type: "video", width: 640, height: 360 }],
      }),
    );

    await expect(firstRequest).resolves.toMatchObject({ asset: "assets/first.mp4" });
    await expect(queuedRequest).rejects.toMatchObject({ statusCode: 400 });
    expect(helperInvocationCount).toBe(1);
    expect(await fs.readFile(outsideFile, "utf8")).toBe("outside secret");
  });
});
