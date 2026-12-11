import fs from "node:fs/promises";
import { spawn } from "node:child_process";

const probeVersion = "ffprobe-format-duration-streams-v1";
const maxEntries = 2048;
const maxConcurrent = 6;
const timeoutMs = 10_000;
const maxOutputBytes = 64 * 1024;

function identity(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function runFfprobe(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "ffprobe",
      ["-v", "error", "-show_entries", "format=duration:stream=codec_type", "-of", "json", file],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    const timeout = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    const collect = (target, chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        child.kill("SIGKILL");
        return;
      }
      if (target === "stdout") stdout += chunk.toString("utf8");
      else stderr += chunk.toString("utf8");
    };
    child.stdout.on("data", (chunk) => collect("stdout", chunk));
    child.stderr.on("data", (chunk) => collect("stderr", chunk));
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      if (outputBytes > maxOutputBytes) return reject(new Error("ffprobe output limit exceeded"));
      if (signal || code !== 0)
        return reject(new Error(stderr.trim() || `ffprobe exited with ${code ?? signal}`));
      resolve(stdout);
    });
  });
}

export function createMediaProbeCache({
  probe = runFfprobe,
  stat = fs.stat,
  realpath = fs.realpath,
  maxEntries: limit = maxEntries,
  maxConcurrent: concurrency = maxConcurrent,
} = {}) {
  const cache = new Map();
  const inFlight = new Map();
  let active = 0;
  const queue = [];

  function schedule(task) {
    return new Promise((resolve, reject) => {
      queue.push({ task, resolve, reject });
      const pump = () => {
        while (active < concurrency && queue.length) {
          const entry = queue.shift();
          active += 1;
          Promise.resolve()
            .then(entry.task)
            .then(entry.resolve, entry.reject)
            .finally(() => {
              active -= 1;
              pump();
            });
        }
      };
      pump();
    });
  }

  async function get(file) {
    const canonical = await realpath(file);
    const before = await stat(canonical, { bigint: true });
    if (!before.isFile()) throw new Error("asset is not a regular file");
    const key = `${probeVersion}:${canonical}:${identity(before)}`;
    if (cache.has(key)) {
      const value = cache.get(key);
      cache.delete(key);
      cache.set(key, value);
      return value;
    }
    if (inFlight.has(key)) return inFlight.get(key);

    const pending = schedule(async () => {
      const value = await probe(canonical);
      const afterPath = await realpath(file);
      const after = await stat(afterPath, { bigint: true });
      if (afterPath !== canonical || identity(after) !== identity(before) || !after.isFile())
        throw new Error("asset changed while probing");
      cache.set(key, value);
      if (cache.size > limit) cache.delete(cache.keys().next().value);
      return value;
    }).finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
    return pending;
  }

  return {
    get,
    clear() {
      cache.clear();
    },
  };
}

export const mediaProbeCache = createMediaProbeCache();
