import crypto from "node:crypto";
import { chromium } from "@playwright/test";

const maxBytes = 64 * 1024 * 1024;
const maxQueuedCaptures = 4;
const captureDeadlineMs = 15_000;

export function createPreviewFrameCache({
  capture,
  byteLimit = maxBytes,
  queueLimit = maxQueuedCaptures,
} = {}) {
  const entries = new Map();
  const pending = new Map();
  const queue = [];
  let bytes = 0;
  let active = 0;
  let closed = false;
  let browser;
  let browserLaunch;
  let browserClose;
  const running = new Set();

  function closeBrowser() {
    browserClose ??= (async () => {
      let activeBrowser = browser;
      if (!activeBrowser && browserLaunch) {
        try {
          activeBrowser = await browserLaunch;
        } catch {
          // A failed launch has no browser process to close.
        }
      }
      await activeBrowser?.close();
      browser = undefined;
    })();
    return browserClose;
  }

  async function captureInChromium(html, frame, dimensions, origin) {
    if (closed) throw new Error("preview frame cache is closed");
    browserLaunch ??= chromium.launch({ headless: true });
    browser = await browserLaunch;
    if (closed) {
      await closeBrowser();
      throw new Error("preview frame cache is closed");
    }
    const page = await browser.newPage({ viewport: dimensions, deviceScaleFactor: 1 });
    let timer;
    let capture;
    try {
      page.setDefaultNavigationTimeout(captureDeadlineMs);
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      capture = (async () => {
        await page.setContent(html, { waitUntil: "load" });
        await page.evaluate(async ({ frame: targetFrame }) => {
          await window.__videoStudioCaptureFrame(targetFrame);
        }, { frame });
        return page.screenshot({ type: "png", scale: "css" });
      })();
      return await Promise.race([
        capture,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("preview frame capture timed out")), captureDeadlineMs);
        }),
      ]);
    } catch (error) {
      if (timer && capture && error instanceof Error && error.message === "preview frame capture timed out") {
        await page.close().catch(() => {});
        await capture.catch(() => {});
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (!page.isClosed()) await page.close();
    }
  }

  function schedule() {
    while (!closed && active < 1 && queue.length) {
      const task = queue.shift();
      active += 1;
      const captureTask = (async () => {
        try {
          const image = await (capture ?? captureInChromium)(
            task.html,
            task.frame,
            task.dimensions,
            task.origin,
          );
          if (closed) throw new Error("preview frame cache is closed");
          if (!Buffer.isBuffer(image)) throw new TypeError("capture must return a Buffer");
          while (bytes + image.byteLength > byteLimit && entries.size) {
            const [oldestKey, oldest] = entries.entries().next().value;
            entries.delete(oldestKey);
            bytes -= oldest.byteLength;
          }
          if (image.byteLength <= byteLimit) {
            entries.set(task.key, image);
            bytes += image.byteLength;
          }
          task.resolve(image);
        } catch (error) {
          task.reject(error);
        } finally {
          pending.delete(task.key);
          active -= 1;
          schedule();
        }
      })();
      running.add(captureTask);
      void captureTask.finally(() => running.delete(captureTask));
    }
  }

  return {
    async get(key, html, frame, dimensions, origin) {
      if (closed) throw new Error("preview frame cache is closed");
      const cached = entries.get(key);
      if (cached) {
        entries.delete(key);
        entries.set(key, cached);
        return { image: cached, hit: true };
      }
      if (pending.has(key)) return { image: await pending.get(key), hit: false };
      if (queue.length >= queueLimit) throw new Error("preview frame capture queue is full");
      let resolve;
      let reject;
      const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
      });
      pending.set(key, promise);
      queue.push({ key, html, frame, dimensions, origin, resolve, reject });
      schedule();
      return { image: await promise, hit: false };
    },
    getStats() {
      return { entries: entries.size, bytes, pending: pending.size, queued: queue.length };
    },
    delete(key) {
      const image = entries.get(key);
      if (image) bytes -= image.byteLength;
      entries.delete(key);
    },
    async close() {
      closed = true;
      for (const task of queue.splice(0)) task.reject(new Error("preview frame cache is closed"));
      entries.clear();
      pending.clear();
      bytes = 0;
      await closeBrowser();
      await Promise.allSettled(running);
    },
  };
}

export function previewFrameKey(dependencies) {
  return crypto.createHash("sha256").update(JSON.stringify(dependencies)).digest("hex");
}
