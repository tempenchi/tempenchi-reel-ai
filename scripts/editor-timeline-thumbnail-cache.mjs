import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { cacheRoot as defaultCacheRoot, ensurePrivateDirectory } from "./paths.mjs";
import { fileURLToPath } from "node:url";
import { resolveSafeAssetFile } from "../dist/editor-server/server/asset-path.js";

const version = 1;
const width = 120;
const queueLimit = 4;
const probeScript = fileURLToPath(new URL("./editor-safe-probe.py", import.meta.url));

export function createTimelineThumbnailService({
  dataRoot,
  cacheRoot = defaultCacheRoot,
  resolve = resolveSafeAssetFile,
  generate,
} = {}) {
  if (!dataRoot) throw new TypeError("dataRoot is required");
  const queue = [];
  const pending = new Map();
  const failures = new Map();
  let active = 0;
  let stopped = false;

  async function ensureCache() {
    ensurePrivateDirectory(cacheRoot);
    await fs.mkdir(cacheRoot, { recursive: true });
    let directory = await fs.realpath(cacheRoot);
    for (const part of ["editor-timeline-thumbnails"]) {
      const next = path.join(directory, part);
      try {
        await fs.mkdir(next);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      const stat = await fs.lstat(next);
      if (stat.isSymbolicLink() || !stat.isDirectory() || (await fs.realpath(next)) !== next)
        throw new Error("thumbnail cache folder is unsafe");
      directory = next;
    }
    return directory;
  }

  function runFfmpeg(asset, fingerprint, frame, output) {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(
        "python3",
        [
          probeScript,
          "--mode",
          "thumbnail",
          "--root",
          dataRoot,
          "--asset",
          asset,
          "--expected",
          JSON.stringify(fingerprint),
          "--frame",
          String(frame),
          "--output",
          output,
        ],
        { stdio: "ignore" },
      );
      const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
      child.once("error", reject);
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolvePromise();
        else reject(new Error("thumbnail generation failed"));
      });
    });
  }

  async function pump() {
    while (!stopped && active < 2 && queue.length) {
      const task = queue.shift();
      active += 1;
      void (async () => {
        const temporary = `${task.output}.${process.pid}.${crypto.randomUUID()}.tmp.jpg`;
        try {
          if (generate) await generate(task.asset, task.frame, temporary, task.fingerprint);
          else await runFfmpeg(task.asset, task.fingerprint, task.frame, temporary);
          await fs.rename(temporary, task.output);
          task.resolve(task.output);
        } catch (error) {
          failures.set(task.key, error);
          await fs.rm(temporary, { force: true });
          task.reject(error);
        } finally {
          pending.delete(task.key);
          active -= 1;
          void pump();
        }
      })();
    }
  }

  return {
    async get(asset, frame, fps) {
      if (stopped) throw new Error("thumbnail service is stopped");
      if (!Number.isSafeInteger(frame) || frame < 0 || !Number.isFinite(fps) || fps <= 0)
        throw new Error("invalid thumbnail frame");
      const source = await resolve(dataRoot, asset);
      if (stopped) throw new Error("thumbnail service is stopped");
      if (source.kind !== "video" && source.kind !== "image")
        throw Object.assign(new Error("video or image assets are required"), { statusCode: 415 });
      const extractionSeconds = frame / fps;
      if (!Number.isFinite(extractionSeconds)) throw new Error("invalid thumbnail frame");
      const fingerprint = {
        device: source.device,
        inode: source.inode,
        size: String(source.size),
        mtimeNs: source.mtimeNs,
        ctimeNs: source.ctimeNs,
      };
      const identity = JSON.stringify([asset, fingerprint, frame, fps, width, "jpg", version]);
      const key = crypto.createHash("sha256").update(identity).digest("hex");
      const directory = await ensureCache();
      if (stopped) throw new Error("thumbnail service is stopped");
      const output = path.join(directory, `${key}.jpg`);
      try {
        if ((await fs.stat(output)).isFile()) return output;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (failures.has(key)) throw failures.get(key);
      if (pending.has(key)) return pending.get(key).promise;
      if (queue.length >= queueLimit)
        throw Object.assign(new Error("thumbnail generation queue is full"), { statusCode: 429 });
      const task = { key, asset, fingerprint, frame: extractionSeconds, output };
      task.promise = new Promise((resolvePromise, reject) => {
        task.resolve = resolvePromise;
        task.reject = reject;
      });
      pending.set(key, task);
      queue.push(task);
      void pump();
      return task.promise;
    },
    async close() {
      stopped = true;
      for (const task of queue.splice(0)) {
        pending.delete(task.key);
        task.reject(new Error("thumbnail service is stopped"));
      }
      await Promise.allSettled([...pending.values()].map((task) => task.promise));
    },
  };
}
