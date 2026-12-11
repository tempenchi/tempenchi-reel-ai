import crypto from "node:crypto";
import { createWriteStream } from "node:fs";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { cacheRoot as defaultCacheRoot, ensurePrivateDirectory } from "./paths.mjs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { resolveSafeAssetFile } from "../dist/editor-server/server/asset-path.js";

const defaultTimeoutMs = 120_000;
const maxOutputBytes = 128 * 1024 * 1024;
const staleLockMs = 10 * 60 * 1000;
const cleanupAfterMs = 30 * 24 * 60 * 60 * 1000;
const probeScript = fileURLToPath(new URL("./editor-safe-probe.py", import.meta.url));
const lastCacheCleanup = new Map();

function fingerprintOf(file) {
  return {
    device: file.device,
    inode: file.inode,
    size: String(file.size),
    mtimeNs: file.mtimeNs,
    ctimeNs: file.ctimeNs,
  };
}

function keyOf(asset, fingerprint) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([asset, fingerprint]))
    .digest("hex");
}

async function ensureCacheDirectory(cacheRoot) {
  ensurePrivateDirectory(cacheRoot);
  await fs.mkdir(cacheRoot, { recursive: true });
  let directory = await fs.realpath(cacheRoot);
  for (const part of ["editor-video-proxies"]) {
    const next = path.join(directory, part);
    try {
      await fs.mkdir(next);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    const stat = await fs.lstat(next);
    if (stat.isSymbolicLink() || !stat.isDirectory() || (await fs.realpath(next)) !== next) {
      throw new Error("動画proxy cacheは通常のディレクトリである必要があります。");
    }
    directory = next;
  }
  const now = Date.now();
  if (now - (lastCacheCleanup.get(directory) ?? 0) > 60 * 60 * 1000) {
    lastCacheCleanup.set(directory, now);
    const entries = await fs.readdir(directory, { withFileTypes: true });
    await Promise.all(
      entries.map(async (entry) => {
        if (!/^[a-f0-9]{64}(?:\.[a-z0-9.-]+)?$/.test(entry.name)) return;
        const file = path.join(directory, entry.name);
        const stat = await fs.lstat(file);
        if (stat.isSymbolicLink() || !stat.isFile()) return;
        const age = now - stat.mtimeMs;
        if (
          (entry.name.endsWith(".mp4") && age > cleanupAfterMs) ||
          (entry.name.endsWith(".tmp.mp4") && age > cleanupAfterMs) ||
          (entry.name.endsWith(".lock") && age > staleLockMs)
        ) {
          await fs.rm(file, { force: true });
        }
      }),
    );
  }
  return directory;
}

async function spawnChecked(command, args, { timeoutMs, outputFile, maxBytes, signal } = {}) {
  const child = spawn(command, args, {
    stdio: ["ignore", outputFile ? "pipe" : "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-2000);
  });
  const closed = new Promise((resolve) => {
    child.on("close", (code) => resolve(code));
    child.on("error", () => resolve(null));
  });
  const output = outputFile
    ? pipeline(
        child.stdout,
        new Transform({
          transform(chunk, _encoding, callback) {
            this.bytes = (this.bytes ?? 0) + chunk.length;
            callback(
              this.bytes > maxBytes ? new Error("動画proxyがサイズ上限を超えました。") : null,
              chunk,
            );
          },
        }),
        outputFile,
      )
    : Promise.resolve();
  let timer;
  let abortListener;
  let forceKillTimer;
  const interrupted = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("動画proxy生成がタイムアウトしました。")), timeoutMs);
    if (signal) {
      abortListener = () => reject(new Error("動画proxy生成がキャンセルされました。"));
      if (signal.aborted) abortListener();
      else signal.addEventListener("abort", abortListener, { once: true });
    }
  });
  try {
    const [code] = await Promise.race([Promise.all([closed, output]), interrupted]);
    if (code !== 0) throw new Error(stderr.trim() || "動画proxy生成に失敗しました。");
  } catch (error) {
    child.kill("SIGTERM");
    forceKillTimer = setTimeout(() => child.kill("SIGKILL"), 1500);
    await closed;
    await output.catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
    clearTimeout(forceKillTimer);
    if (signal && abortListener) signal.removeEventListener("abort", abortListener);
  }
}

async function runProxy(dataRoot, asset, fingerprint, outputFile, timeoutMs, signal) {
  const stream = createWriteStream(outputFile, { flags: "wx", mode: 0o600 });
  try {
    await spawnChecked(
      "python3",
      [
        probeScript,
        "--mode",
        "proxy",
        "--root",
        dataRoot,
        "--asset",
        asset,
        "--expected",
        JSON.stringify(fingerprint),
      ],
      { timeoutMs, outputFile: stream, maxBytes: maxOutputBytes, signal },
    );
  } catch (error) {
    stream.destroy();
    await fs.rm(outputFile, { force: true });
    throw error;
  }
}

async function probeProxy(file, expectedStat, timeoutMs = 10_000) {
  const handle = await fs.open(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("動画proxy cacheが通常ファイルではありません。");
    if (expectedStat && (stat.dev !== expectedStat.dev || stat.ino !== expectedStat.ino)) {
      throw new Error("動画proxy cacheが検証中に変更されました。");
    }
    await new Promise((resolve, reject) => {
      const child = spawn(
        "ffprobe",
        [
          "-v",
          "error",
          "-protocol_whitelist",
          "fd",
          "-f",
          "mp4",
          "-fd",
          "3",
          "-show_entries",
          "format=format_name,duration:stream=codec_type,codec_name,width,height",
          "-of",
          "json",
          "fd:",
        ],
        { stdio: ["ignore", "pipe", "ignore", handle.fd] },
      );
      let output = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        output += chunk;
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        try {
          const metadata = JSON.parse(output);
          const video = metadata.streams?.find((stream) => stream.codec_type === "video");
          if (
            code !== 0 ||
            !video ||
            video.codec_name !== "h264" ||
            !Number.isFinite(Number(metadata.format?.duration))
          ) {
            reject(new Error("動画proxyの検証に失敗しました。"));
          } else resolve(metadata);
        } catch (error) {
          reject(error);
        }
      });
    });
  } finally {
    await handle.close();
  }
}

export function createVideoProxyService({
  dataRoot,
  cacheRoot = defaultCacheRoot,
  resolve = resolveSafeAssetFile,
  generate = runProxy,
  probe = probeProxy,
  queueLimit = 4,
  timeoutMs = defaultTimeoutMs,
} = {}) {
  if (!dataRoot) throw new TypeError("dataRoot is required");
  const states = new Map();
  const assetGenerations = new Map();
  const queue = [];
  let running;
  let activeCompletion;
  let stopped = false;

  async function lockFor(cacheDirectory, key) {
    const lockPath = path.join(cacheDirectory, `${key}.lock`);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await fs.open(lockPath, "wx", 0o600);
        await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
        return { lockPath, handle };
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        try {
          const stat = await fs.lstat(lockPath);
          if (!stat.isFile() || stat.isSymbolicLink())
            throw new Error("動画proxy lockが安全ではありません。");
          if (Date.now() - stat.mtimeMs > staleLockMs) {
            await fs.rm(lockPath, { force: true });
            continue;
          }
        } catch (readError) {
          if (readError?.code !== "ENOENT") throw readError;
        }
        return undefined;
      }
    }
    return undefined;
  }

  async function enqueue(entry, generation, priority = false) {
    if (stopped || assetGenerations.get(entry.asset) !== generation) return;
    if (running?.key === entry.key) return;
    const queuedIndex = queue.findIndex((candidate) => candidate.key === entry.key);
    if (queuedIndex !== -1) {
      if (priority && queuedIndex !== 0) queue.unshift(queue.splice(queuedIndex, 1)[0]);
      return;
    }
    if (queue.length >= queueLimit) {
      entry.state = "failed";
      entry.error = "動画proxy生成queueが満杯です。時間をおいて再試行してください。";
      return;
    }
    entry.state = "pending";
    entry.error = undefined;
    if (priority) queue.unshift(entry);
    else queue.push(entry);
    void pump();
  }

  async function pump() {
    if (running || stopped || queue.length === 0) return;
    const entry = queue.shift();
    running = entry;
    entry.state = "processing";
    entry.controller = new AbortController();
    let finish;
    activeCompletion = new Promise((resolve) => {
      finish = resolve;
    });
    const temp = path.join(
      entry.cacheDirectory,
      `${entry.key}.${process.pid}.${crypto.randomUUID()}.tmp.mp4`,
    );
    let lock;
    try {
      lock = await lockFor(entry.cacheDirectory, entry.key);
      if (!lock)
        throw new Error("別の動画proxy生成を待っています。プレビューを再試行してください。");
      await entry.generate(
        entry.dataRoot,
        entry.asset,
        entry.fingerprint,
        temp,
        timeoutMs,
        entry.controller.signal,
      );
      if (stopped || entry.state === "cancelled") return;
      const metadata = await entry.probe(temp);
      if (stopped || entry.state === "cancelled") return;
      const stat = await fs.lstat(temp);
      if (
        stat.isSymbolicLink() ||
        !stat.isFile() ||
        stat.size === 0 ||
        stat.size > maxOutputBytes
      ) {
        throw new Error("生成された動画proxyのサイズが不正です。");
      }
      await fs.rename(temp, entry.output);
      entry.outputStat = await fs.lstat(entry.output);
      entry.metadata = metadata;
      entry.state = "ready";
    } catch (error) {
      if (entry.state !== "cancelled") {
        entry.state = "failed";
        entry.error = error instanceof Error ? error.message : String(error);
      }
    } finally {
      await fs.rm(temp, { force: true }).catch(() => {});
      if (lock) {
        await lock.handle.close().catch(() => {});
        await fs.rm(lock.lockPath, { force: true }).catch(() => {});
      }
      running = undefined;
      finish();
      activeCompletion = undefined;
      void pump();
    }
  }

  async function status(asset, { retry = false, priority = false } = {}) {
    if (stopped) return { state: "cancelled", error: "動画proxy serviceを終了しました。" };
    const generation = (assetGenerations.get(asset) ?? 0) + Number(retry);
    assetGenerations.set(asset, generation);
    const cancelled = () => ({ state: "cancelled" });
    const source = await resolve(dataRoot, asset);
    if (assetGenerations.get(asset) !== generation) return cancelled();
    if (source.kind !== "video") {
      const error = new Error("動画素材のみproxyに対応しています。");
      error.statusCode = 415;
      throw error;
    }
    const fingerprint = fingerprintOf(source);
    const key = keyOf(asset, fingerprint);
    const cacheDirectory = await ensureCacheDirectory(cacheRoot);
    if (assetGenerations.get(asset) !== generation) return cancelled();
    const output = path.join(cacheDirectory, `${key}.mp4`);
    let entry = states.get(key);
    if (!entry) {
      entry = {
        asset,
        key,
        fingerprint,
        output,
        cacheDirectory,
        dataRoot,
        state: "new",
        generate,
        probe,
      };
      states.set(key, entry);
    }
    if (priority && entry.state === "pending") await enqueue(entry, generation, true);
    if (entry.checking) {
      await entry.checking;
      if (assetGenerations.get(asset) !== generation) return cancelled();
      if (priority && entry.state === "pending") await enqueue(entry, generation, true);
      if (retry && ["failed", "cancelled"].includes(entry.state))
        await enqueue(entry, generation, priority);
    } else if (entry.state === "new" || (retry && ["failed", "cancelled"].includes(entry.state))) {
      entry.checking = (async () => {
        try {
          const handle = await fs.open(
            output,
            fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
          );
          try {
            const stat = await handle.stat();
            if (assetGenerations.get(asset) !== generation) return;
            if (!stat.isFile() || stat.size === 0 || stat.size > maxOutputBytes) {
              await enqueue(entry, generation, priority);
              return;
            }
            const metadata = await probe(output, stat);
            if (assetGenerations.get(asset) !== generation) return;
            entry.outputStat = stat;
            entry.metadata = metadata;
            entry.state = "ready";
          } finally {
            await handle.close();
          }
        } catch {
          await enqueue(entry, generation, priority);
        }
      })();
      try {
        await entry.checking;
      } finally {
        entry.checking = undefined;
      }
    }
    if (assetGenerations.get(asset) !== generation) return cancelled();
    return {
      state: entry.state,
      error: entry.error,
      url:
        entry.state === "ready" ? `/api/video-proxy?asset=${encodeURIComponent(asset)}` : undefined,
    };
  }

  async function getFile(asset) {
    const source = await resolve(dataRoot, asset);
    if (source.kind !== "video") return undefined;
    const key = keyOf(asset, fingerprintOf(source));
    const entry = states.get(key);
    if (entry?.state !== "ready") return undefined;
    let handle;
    try {
      handle = await fs.open(
        entry.output,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
      const stat = await handle.stat();
      if (
        stat.isSymbolicLink() ||
        !stat.isFile() ||
        stat.size === 0 ||
        stat.size > maxOutputBytes ||
        !entry.outputStat ||
        stat.dev !== entry.outputStat.dev ||
        stat.ino !== entry.outputStat.ino ||
        stat.size !== entry.outputStat.size ||
        stat.mtimeMs !== entry.outputStat.mtimeMs ||
        stat.ctimeMs !== entry.outputStat.ctimeMs
      ) {
        entry.state = "failed";
        entry.error = "動画proxy cacheが破損しています。再試行してください。";
        await handle.close();
        handle = undefined;
        return undefined;
      }
      const file = { handle, stat, path: entry.output };
      handle = undefined;
      return file;
    } catch (error) {
      await handle?.close().catch(() => {});
      if (error?.code === "ENOENT") {
        entry.state = "failed";
        entry.error = "動画proxy cacheが見つかりません。再試行してください。";
        return undefined;
      }
      throw error;
    }
  }

  async function cancel(asset) {
    assetGenerations.set(asset, (assetGenerations.get(asset) ?? 0) + 1);
    for (const entry of states.values()) {
      if (entry.asset === asset) entry.state = "cancelled";
    }
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      if (queue[index].asset !== asset) continue;
      queue[index].state = "cancelled";
      queue.splice(index, 1);
    }
    if (running?.asset === asset) {
      running.state = "cancelled";
      running.controller?.abort();
      await activeCompletion;
    }
  }

  async function close() {
    stopped = true;
    for (const entry of queue) entry.state = "cancelled";
    queue.length = 0;
    if (running) {
      running.state = "cancelled";
      running.controller?.abort();
      await activeCompletion;
    }
  }

  return { status, getFile, cancel, close };
}
