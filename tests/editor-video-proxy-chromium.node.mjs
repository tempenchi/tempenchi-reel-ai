import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "@playwright/test";
import { createVideoProxyService } from "../scripts/editor-video-proxy.mjs";

test("10-bit HEVC is converted to browser-decodable video with seekable synchronized audio", async (t) => {
  const encoders = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" });
  if (encoders.status !== 0 || !/libx265/.test(encoders.stdout))
    return t.skip("libx265 is unavailable");
  try {
    await fsp.access(chromium.executablePath());
  } catch {
    return t.skip("Playwright Chromium is unavailable");
  }

  const root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "video-studio-proxy-chromium-")));
  const assets = path.join(root, "assets");
  await fsp.mkdir(assets);
  const source = path.join(assets, "hevc-10bit.mp4");
  const fixture = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=96x64:rate=24:duration=1",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=1",
      "-c:v",
      "libx265",
      "-pix_fmt",
      "yuv420p10le",
      "-x265-params",
      "pools=1:frame-threads=1:log-level=error",
      "-c:a",
      "aac",
      "-shortest",
      "-y",
      source,
    ],
    { encoding: "utf8", timeout: 20_000 },
  );
  assert.equal(fixture.status, 0, fixture.stderr || "HEVC fixture generation timed out");

  const service = createVideoProxyService({ dataRoot: root, cacheRoot: root });
  let server;
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    await service.close();
    await fsp.rm(root, { recursive: true, force: true });
  });

  let status;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    status = await service.status("assets/hevc-10bit.mp4");
    if (status.state === "ready" || status.state === "failed") break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(status?.state, "ready", status?.error ?? JSON.stringify(status));
  const proxy = await service.getFile("assets/hevc-10bit.mp4");
  assert.ok(proxy);
  await proxy.handle.close();
  const timeoutAsset = path.join(assets, "timeout.mp4");
  await fsp.copyFile(source, timeoutAsset);
  const timeoutService = createVideoProxyService({ dataRoot: root,
    cacheRoot: root, timeoutMs: 1 });
  t.after(() => timeoutService.close());
  let timeoutStatus;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    timeoutStatus = await timeoutService.status("assets/timeout.mp4");
    if (timeoutStatus.state === "failed") break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(timeoutStatus?.state, "failed");
  assert.match(timeoutStatus.error, /タイムアウト/);
  const cacheEntries = await fsp.readdir(path.join(root, "editor-video-proxies"));
  assert.equal(
    cacheEntries.some((name) => name.endsWith(".lock") || name.endsWith(".tmp.mp4")),
    false,
  );

  server = createServer(async (request, response) => {
    if (request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(
        '<video id="video" src="/proxy" muted autoplay></video><audio id="audio" src="/proxy"></audio>',
      );
      return;
    }
    const stat = await fsp.stat(proxy.path);
    const range = request.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
    const start = range?.[1] ? Number(range[1]) : 0;
    const end = Math.min(range?.[2] ? Number(range[2]) : stat.size - 1, stat.size - 1);
    response.writeHead(range ? 206 : 200, {
      "Content-Type": "video/mp4",
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${stat.size}` } : {}),
    });
    fs.createReadStream(proxy.path, { start, end }).pipe(response);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("test server address is unavailable");

  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${address.port}/`);
  const result = await page.evaluate(async () => {
    const video = document.querySelector("#video");
    const audio = document.querySelector("#audio");
    if (video.readyState < 2) {
      await new Promise((resolve, reject) => {
        video.addEventListener("loadeddata", () => resolve(), { once: true });
        video.addEventListener(
          "error",
          () => reject(new Error("proxy frame could not be decoded")),
          { once: true },
        );
        setTimeout(() => reject(new Error("proxy frame timed out")), 10_000);
      });
    }
    if (audio.readyState < 1) {
      await new Promise((resolve, reject) => {
        audio.addEventListener("loadedmetadata", () => resolve(), { once: true });
        audio.addEventListener(
          "error",
          () => reject(new Error("proxy audio could not be decoded")),
          { once: true },
        );
        setTimeout(() => reject(new Error("proxy audio timed out")), 10_000);
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("canvas context is unavailable");
    context.drawImage(video, 0, 0);
    const firstFrame = [...context.getImageData(0, 0, canvas.width, canvas.height).data].some(
      (value) => value > 20,
    );
    const seek = (media) =>
      new Promise((resolve) => {
        media.addEventListener("seeked", () => resolve(), { once: true });
        media.currentTime = 0.5;
      });
    await Promise.all([seek(video), seek(audio)]);
    return {
      firstFrame,
      videoReadyState: video.readyState,
      videoDuration: video.duration,
      audioDuration: audio.duration,
      videoTime: video.currentTime,
      audioTime: audio.currentTime,
    };
  });
  assert.equal(result.firstFrame, true);
  assert.ok(result.videoReadyState >= 2);
  assert.ok(Math.abs(result.videoDuration - result.audioDuration) < 0.02);
  assert.ok(Math.abs(result.videoTime - 0.5) < 0.04);
  assert.ok(Math.abs(result.audioTime - result.videoTime) < 0.04);
});
