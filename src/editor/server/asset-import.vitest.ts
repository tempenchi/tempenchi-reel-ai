import { watch as watchFile } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  cleanupAssetImports,
  createAssetImport,
  getAssetImportLimits,
  uploadAssetImportFile,
} from "./asset-import.js";

const binding = { origin: "http://127.0.0.1:4173", host: "127.0.0.1:4173", token: "a".repeat(48) };

afterEach(async () => {
  await cleanupAssetImports();
  vi.useRealTimers();
});

it("preflights the whole manifest and reports exact file-count, individual, and total limits", async () => {
  const limits = getAssetImportLimits();
  await expect(
    createAssetImport(
      "/tmp/repo",
      {
        folder: "assets",
        files: Array.from({ length: limits.maxFiles + 1 }, (_, index) => ({
          id: String(index),
          name: `${index}.png`,
          size: 0,
        })),
      },
      binding,
    ),
  ).rejects.toMatchObject({ code: "FILE_COUNT_LIMIT", details: { actual: 101, limit: 100 } });
  await expect(
    createAssetImport(
      "/tmp/repo",
      {
        folder: "assets",
        files: [{ id: "large", name: "large.png", size: limits.maxFileBytes + 1 }],
      },
      binding,
    ),
  ).rejects.toMatchObject({
    code: "FILE_SIZE_LIMIT",
    details: { actual: limits.maxFileBytes + 1, limit: limits.maxFileBytes },
  });
  await expect(
    createAssetImport(
      "/tmp/repo",
      {
        folder: "assets",
        files: [0, 1, 2, 3, 4].map((index) => ({
          id: String(index),
          name: `${index}.png`,
          size: limits.maxFileBytes,
        })),
      },
      binding,
    ),
  ).rejects.toMatchObject({ code: "TOTAL_SIZE_LIMIT", details: { limit: limits.maxTotalBytes } });
});

it("rejects unsafe folders and gives unsupported formats a per-file result", async () => {
  await expect(
    createAssetImport(
      "/tmp/repo",
      { folder: "assets/../outside", files: [{ id: "a", name: "a.png", size: 0 }] },
      binding,
    ),
  ).rejects.toMatchObject({ code: "INVALID_FOLDER", statusCode: 400 });

  const result = await createAssetImport(
    "/tmp/repo",
    {
      folder: "assets",
      files: [
        { id: "ok", name: "scene.MP4", size: 7 },
        { id: "bad", name: "movie.avi", size: 3 },
        { id: "path", name: "../secret.png", size: 1 },
        { id: "fragment", name: "photo#1.png", size: 1 },
        { id: "query", name: "scan?1.png", size: 1 },
        { id: "encoded", name: "scan%201.png", size: 1 },
      ],
    },
    binding,
  );
  expect(result.files.map(({ id, status, code }) => [id, status, code])).toEqual([
    ["ok", "pending", undefined],
    ["bad", "failed", "UNSUPPORTED_FORMAT"],
    ["path", "failed", "INVALID_FILENAME"],
    ["fragment", "failed", "INVALID_FILENAME"],
    ["query", "failed", "INVALID_FILENAME"],
    ["encoded", "failed", "INVALID_FILENAME"],
  ]);
});

it("binds a ticket to its origin, host, and session token", async () => {
  const result = await createAssetImport(
    "/tmp/repo",
    { folder: "assets", files: [{ id: "a", name: "a.png", size: 0 }] },
    binding,
  );
  const request = new PassThrough();
  request.end();
  await expect(
    uploadAssetImportFile(result.ticket, "a", request, "0", { ...binding, token: "b".repeat(48) }),
  ).rejects.toMatchObject({ statusCode: 403, code: "IMPORT_SESSION_MISMATCH" });
});

it("locks an in-flight file slot and returns the stored success for a retry", async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-import-test-"));
  const folder = path.join(dataRoot, "assets", "incoming");
  await fs.mkdir(folder, { recursive: true });
  try {
    const result = await createAssetImport(
      dataRoot,
      { folder: "assets/incoming", files: [{ id: "a", name: "clip.png", size: 4 }] },
      binding,
    );
    const originalRequest = new PassThrough();
    const activeUpload = uploadAssetImportFile(result.ticket, "a", originalRequest, "4", binding);
    const competingRequest = new PassThrough();
    competingRequest.end("data");
    await expect(
      uploadAssetImportFile(result.ticket, "a", competingRequest, "4", binding),
    ).rejects.toMatchObject({ statusCode: 409, code: "IMPORT_FILE_IN_FLIGHT" });

    originalRequest.end("data");
    const first = await activeUpload;
    expect(first).toMatchObject({ status: "succeeded", asset: "assets/incoming/clip.png" });
    const replayRequest = new PassThrough();
    replayRequest.end("data");
    await expect(
      uploadAssetImportFile(result.ticket, "a", replayRequest, "4", binding),
    ).resolves.toMatchObject({ status: "succeeded", asset: first.asset });
    expect(await fs.readdir(folder)).toEqual(["clip.png"]);
  } finally {
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
});

it("imports filenames that begin with a hyphen", async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-import-test-"));
  const folder = path.join(dataRoot, "assets", "incoming");
  await fs.mkdir(folder, { recursive: true });
  try {
    const result = await createAssetImport(
      dataRoot,
      { folder: "assets/incoming", files: [{ id: "a", name: "-clip.png", size: 1 }] },
      binding,
    );
    const request = new PassThrough();
    request.end("x");
    await expect(
      uploadAssetImportFile(result.ticket, "a", request, "1", binding),
    ).resolves.toMatchObject({ status: "succeeded", asset: "assets/incoming/-clip.png" });
    expect(await fs.readFile(path.join(folder, "-clip.png"), "utf8")).toBe("x");
  } finally {
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
});

it("removes partial payloads and allows only failed files to be retried", async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-import-test-"));
  const folder = path.join(dataRoot, "assets", "incoming");
  await fs.mkdir(folder, { recursive: true });
  try {
    const result = await createAssetImport(
      dataRoot,
      { folder: "assets/incoming", files: [{ id: "a", name: "clip.png", size: 4 }] },
      binding,
    );
    const partial = new PassThrough();
    partial.end("bad");
    const failed = await uploadAssetImportFile(result.ticket, "a", partial, "4", binding);
    expect(failed).toMatchObject({ status: "failed", code: "FILE_SIZE_MISMATCH" });
    expect(await fs.readdir(folder)).toEqual([]);

    const retry = new PassThrough();
    retry.end("good");
    const succeeded = await uploadAssetImportFile(result.ticket, "a", retry, "4", binding);
    expect(succeeded).toMatchObject({ status: "succeeded", asset: "assets/incoming/clip.png" });

    const repeat = new PassThrough();
    repeat.end("evil");
    await expect(
      uploadAssetImportFile(result.ticket, "a", repeat, "4", binding),
    ).resolves.toMatchObject({ status: "succeeded", asset: succeeded.asset });
    expect(await fs.readFile(path.join(folder, "clip.png"), "utf8")).toBe("good");
    expect(await fs.readdir(folder)).toEqual(["clip.png"]);
  } finally {
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
});

it("settles an upload when the helper exits before the request body and drains later bytes", async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-import-test-"));
  const assets = path.join(dataRoot, "assets");
  const outside = path.join(dataRoot, "outside");
  await fs.mkdir(assets);
  await fs.mkdir(outside);
  await fs.symlink(outside, path.join(assets, "linked"), "dir");
  try {
    const result = await createAssetImport(
      dataRoot,
      { folder: "assets/linked", files: [{ id: "a", name: "clip.png", size: 1 }] },
      binding,
    );
    const request = new PassThrough();
    const requestEnded = new Promise<void>((resolve) => request.once("end", resolve));
    const upload = uploadAssetImportFile(result.ticket, "a", request, "1", binding);
    let timeout: NodeJS.Timeout | undefined;
    const resultBeforeBody = await Promise.race([
      upload,
      new Promise<undefined>((resolve) => {
        timeout = setTimeout(() => resolve(undefined), 1_000);
      }),
    ]);
    if (timeout) clearTimeout(timeout);
    request.end("x");
    let drainTimeout: NodeJS.Timeout | undefined;
    const requestDrained = await Promise.race([
      requestEnded.then(() => true),
      new Promise<boolean>((resolve) => {
        drainTimeout = setTimeout(() => resolve(false), 1_000);
      }),
    ]);
    if (drainTimeout) clearTimeout(drainTimeout);
    await expect(upload).resolves.toMatchObject({ status: "failed", code: "UNSAFE_DESTINATION" });
    expect(resultBeforeBody).toMatchObject({ status: "failed", code: "UNSAFE_DESTINATION" });
    expect(requestDrained).toBe(true);
  } finally {
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
});

it("drains the request when the helper closes during a backpressured write", async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-import-test-"));
  const folder = path.join(dataRoot, "assets", "incoming");
  const bin = path.join(dataRoot, "bin");
  const readyFile = path.join(dataRoot, "helper-ready");
  const releaseFile = path.join(dataRoot, "helper-release");
  const originalPath = process.env.PATH;
  const originalReadyFile = process.env.ASSET_IMPORT_READY;
  const originalReleaseFile = process.env.ASSET_IMPORT_RELEASE;
  const chunkSize = 1024 * 1024;
  const size = chunkSize * 2;
  const request = new PassThrough();
  const requestEnded = new Promise<void>((resolve) => request.once("end", resolve));
  let upload: ReturnType<typeof uploadAssetImportFile> | undefined;
  await fs.mkdir(folder, { recursive: true });
  await fs.mkdir(bin);
  await fs.writeFile(
    path.join(bin, "python3"),
    '#!/bin/sh\ndd bs=1 count=1 of=/dev/null 2>/dev/null\ntouch "$ASSET_IMPORT_READY"\nwhile [ ! -e "$ASSET_IMPORT_RELEASE" ]; do sleep 0.01; done\nexit 1\n',
  );
  await fs.chmod(path.join(bin, "python3"), 0o755);
  try {
    const result = await createAssetImport(
      dataRoot,
      { folder: "assets/incoming", files: [{ id: "a", name: "clip.png", size }] },
      binding,
    );
    process.env.PATH = `${bin}${path.delimiter}${originalPath ?? "/usr/bin:/bin"}`;
    process.env.ASSET_IMPORT_READY = readyFile;
    process.env.ASSET_IMPORT_RELEASE = releaseFile;
    const helperReady = new Promise<void>((resolve, reject) => {
      let settled = false;
      const watcher = watchFile(dataRoot, { persistent: false }, (_eventType, filename) => {
        if (filename && filename.toString() !== path.basename(readyFile)) return;
        void fs.access(readyFile).then(
          () => finish(),
          () => undefined,
        );
      });
      const timeout = setTimeout(
        () => finish(new Error("asset helper did not become ready")),
        3_000,
      );
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        watcher.close();
        if (error) reject(error);
        else resolve();
      };
      watcher.once("error", (error) => finish(error));
    });
    upload = uploadAssetImportFile(result.ticket, "a", request, String(size), binding);
    request.write(Buffer.alloc(chunkSize));
    await helperReady;
    request.end(Buffer.alloc(chunkSize));
    await fs.writeFile(releaseFile, "");

    await expect(upload).resolves.toMatchObject({ status: "failed" });
    let drainTimeout: NodeJS.Timeout | undefined;
    const requestDrained = await Promise.race([
      requestEnded.then(() => true),
      new Promise<boolean>((resolve) => {
        drainTimeout = setTimeout(() => resolve(false), 1_000);
      }),
    ]);
    if (drainTimeout) clearTimeout(drainTimeout);
    expect(requestDrained).toBe(true);
    expect(request.listenerCount("readable")).toBe(0);
    expect(request.listenerCount("data")).toBe(0);
  } finally {
    await fs.writeFile(releaseFile, "").catch(() => undefined);
    if (!request.writableEnded) request.end();
    await upload?.catch(() => undefined);
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalReadyFile === undefined) delete process.env.ASSET_IMPORT_READY;
    else process.env.ASSET_IMPORT_READY = originalReadyFile;
    if (originalReleaseFile === undefined) delete process.env.ASSET_IMPORT_RELEASE;
    else process.env.ASSET_IMPORT_RELEASE = originalReleaseFile;
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
});

it("reports an unavailable helper when it cannot start before the request body arrives", async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-import-test-"));
  const folder = path.join(dataRoot, "assets", "incoming");
  await fs.mkdir(folder, { recursive: true });
  const originalPath = process.env.PATH;
  try {
    const result = await createAssetImport(
      dataRoot,
      { folder: "assets/incoming", files: [{ id: "a", name: "clip.png", size: 1 }] },
      binding,
    );
    const request = new PassThrough();
    const requestEnded = new Promise<void>((resolve) => request.once("end", resolve));
    process.env.PATH = path.join(dataRoot, "missing-bin");
    const upload = uploadAssetImportFile(result.ticket, "a", request, "1", binding);
    let timeout: NodeJS.Timeout | undefined;
    const resultBeforeBody = await Promise.race([
      upload,
      new Promise<undefined>((resolve) => {
        timeout = setTimeout(() => resolve(undefined), 1_000);
      }),
    ]);
    if (timeout) clearTimeout(timeout);
    request.end("x");
    await expect(upload).resolves.toMatchObject({ status: "failed", code: "IMPORT_UNAVAILABLE" });
    expect(resultBeforeBody).toMatchObject({ status: "failed", code: "IMPORT_UNAVAILABLE" });
    await expect(requestEnded).resolves.toBeUndefined();
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
});

it("does not publish an upload whose ticket expires while bytes are in flight", async () => {
  vi.useFakeTimers();
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-import-test-"));
  const folder = path.join(dataRoot, "assets", "incoming");
  await fs.mkdir(folder, { recursive: true });
  try {
    const result = await createAssetImport(
      dataRoot,
      { folder: "assets/incoming", files: [{ id: "a", name: "late.png", size: 4 }] },
      binding,
    );
    const request = new PassThrough();
    const upload = uploadAssetImportFile(result.ticket, "a", request, "4", binding);
    await vi.advanceTimersByTimeAsync(getAssetImportLimits().ticketTtlMs);
    await expect(upload).resolves.toMatchObject({
      id: "a",
      status: "failed",
      code: "IMPORT_SESSION_EXPIRED",
    });
    expect(await fs.readdir(folder)).toEqual([]);
  } finally {
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
});
