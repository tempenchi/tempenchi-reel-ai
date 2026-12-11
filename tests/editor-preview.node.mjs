import assert from "node:assert/strict";
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import http from "node:http";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { once } from "node:events";
import test from "node:test";
import { chromium } from "@playwright/test";
import { migrateV1 } from "../dist/editor-server/shared/edit-plan-v2.js";
import { startEditor } from "../scripts/editor-server.mjs";
import { createPreviewFrameCache } from "../scripts/editor-preview-frame-cache.mjs";
import { previewRuntime } from "../scripts/editor-preview-runtime.mjs";
import { dataRoot } from "../scripts/paths.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function findFreePort() {
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("一時ポートを取得できませんでした");
  await new Promise((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

async function readPlan(projectId) {
  return JSON.parse(
    await fs.readFile(path.join(dataRoot, "projects", projectId, "edit-plan.json"), "utf8"),
  );
}

function previewRequest(origin, token, plan, aspect, headers = {}) {
  return fetch(`${origin}/api/preview`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
      "X-Editor-Token": token,
      ...headers,
    },
    body: JSON.stringify({ plan, aspect }),
  });
}

function previewFrameRequest(origin, token, plan, aspect, frame) {
  return fetch(`${origin}/api/preview-frame`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({ plan, aspect, frame }),
  });
}

function executePreviewRuntime({ resumeError, playError, fadeAudio = false, automation, videoStart = 0, videoDuration = 5, videoReadyState = 1, videoPlaybackRate = 1, audioPlaybackRate = 1, preservePitch = true, imageCount = 0, videoProxy = false, duplicateVideo = false, proxyReplies = [] } = {}) {
  const messages = [];
  const fetchCalls = [];
  const listeners = new Map();
  const contexts = [];
  const parent = { postMessage: (data) => messages.push(data) };

  class MockMediaElement {
    constructor(dataset = {}) {
      this.dataset = dataset;
      this.style = {};
      this._currentTime = 0;
      this.currentTimeWrites = [];
      Object.defineProperty(this, "currentTime", {
        get: () => this._currentTime,
        set: (value) => { this._currentTime = value; this.currentTimeWrites.push(value); },
      });
      this.readyState = 1;
      this.seeking = false;
      this.attributes = new Set();
      this.attributeValues = new Map();
      this.listeners = new Map();
      this.volume = 0;
      this.playbackRate = 1;
      this.preservesPitch = true;
      this.muted = false;
      this.playCalls = 0;
      this.pauseCalls = 0;
    }

    play() {
      this.playCalls += 1;
      return playError ? Promise.reject(playError) : Promise.resolve();
    }

    pause() {
      this.pauseCalls += 1;
    }

    hasAttribute(name) { return this.attributes.has(name); }
    getAttribute(name) { return this.attributeValues.get(name) ?? null; }
    setAttribute(name, value = "") { this.attributes.add(name); this.attributeValues.set(name, String(value)); }
    removeAttribute(name) { this.attributes.delete(name); }
    load() {}
    addEventListener(name, listener) { this.listeners.set(name, listener); }
    removeEventListener(name, listener) { if (this.listeners.get(name) === listener) this.listeners.delete(name); }
    emit(name) { this.listeners.get(name)?.(); }
  }
  class MockAudioElement extends MockMediaElement {}
  class MockVideoElement extends MockMediaElement {}

  class MockAudioContext {
    constructor() {
      this.state = "suspended";
      this.destination = {};
      this.resumeCalls = 0;
      this.closeCalls = 0;
      this.sources = [];
      this.gains = [];
      contexts.push(this);
    }

    async resume() {
      this.resumeCalls += 1;
      if (resumeError) throw resumeError;
      this.state = "running";
    }

    createMediaElementSource(element) {
      const source = {
        element,
        connections: [],
        disconnectCalls: 0,
        connect(node) { this.connections.push(node); },
        disconnect() { this.disconnectCalls += 1; },
      };
      this.sources.push(source);
      return source;
    }

    createGain() {
      const gain = {
        gain: { value: 0 },
        connections: [],
        disconnectCalls: 0,
        connect(node) { this.connections.push(node); },
        disconnect() { this.disconnectCalls += 1; },
      };
      this.gains.push(gain);
      return gain;
    }

    async close() {
      this.closeCalls += 1;
      this.state = "closed";
    }
  }

  const audio = new MockAudioElement({
    start: "0",
    duration: "5",
    mediaStart: "0.25",
    playbackRate: String(audioPlaybackRate),
    preservePitch: String(preservePitch),
    volume: "4.2",
    trackId: "music",
    previewSrc: "audio.mp3",
    ...(fadeAudio ? { fadeIn: "1", fadeOut: "1" } : {}),
    ...(automation ? { automation: JSON.stringify(automation) } : {}),
  });
  const secondaryAudio = new MockAudioElement({
    start: "0",
    duration: "5",
    mediaStart: "0",
    volume: "0.5",
    trackId: "voice",
    previewSrc: "voice.mp3",
  });
  const video = new MockVideoElement({
    start: String(videoStart),
    duration: String(videoDuration),
    mediaStart: "1",
    playbackRate: String(videoPlaybackRate),
    volume: "0.75",
    hasAudio: "true",
    previewSrc: "video.mp4",
    ...(videoProxy ? { proxyAsset: "assets/video.mp4", proxySrc: "/api/video-proxy/status?asset=assets%2Fvideo.mp4" } : {}),
  });
  video.readyState = videoReadyState;
  const secondaryVideo = duplicateVideo ? new MockVideoElement({ ...video.dataset }) : undefined;
  if (secondaryVideo) secondaryVideo.readyState = videoReadyState;
  const images = Array.from({ length: imageCount }, (_, index) => {
    const attributes = new Set();
    const imageListeners = new Map();
    return {
      tagName: "IMG",
      dataset: { start: String(index), duration: "1", previewSrc: `image-${index}.svg` },
      style: {},
      hasAttribute: (name) => attributes.has(name),
      setAttribute: (name) => attributes.add(name),
      removeAttribute: (name) => attributes.delete(name),
      addEventListener: (name, listener) => imageListeners.set(name, listener),
      emit: (name) => imageListeners.get(name)?.(),
    };
  });
  const root = {
    dataset: {
      compositionId: "preview-test",
      fps: "30",
      duration: "5",
      width: "1920",
      height: "1080",
    },
    style: {},
  };
  const window = {
    parent,
    __timelines: { "preview-test": { pause() {}, time() {} } },
    innerWidth: 960,
    innerHeight: 540,
    AudioContext: MockAudioContext,
    addEventListener(type, listener) { listeners.set(type, listener); },
  };
  const requestFrames = new Map();
  const documentListeners = new Map();
  let nextFrame = 1;
  const document = {
    getElementById: () => root,
    querySelectorAll: () => [audio, secondaryAudio, video, ...(secondaryVideo ? [secondaryVideo] : []), ...images],
    querySelector: () => ({ content: "editor-token" }),
    addEventListener(type, listener) { documentListeners.set(type, listener); },
    fonts: { ready: Promise.resolve() },
  };
  const script = previewRuntime.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  if (!script) throw new Error("プレビューruntimeのscriptが見つかりません");
  runInNewContext(script, {
    window,
    document,
    HTMLMediaElement: MockMediaElement,
    HTMLAudioElement: MockAudioElement,
    HTMLVideoElement: MockVideoElement,
    requestAnimationFrame(callback) {
      const id = nextFrame++;
      requestFrames.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id) { requestFrames.delete(id); },
    fetch: async (url) => {
      fetchCalls.push(String(url));
      const reply = proxyReplies.shift() ?? { state: "pending" };
      return { ok: true, json: async () => reply };
    },
    setTimeout,
    clearTimeout,
    console: { error() {} },
  });

  return {
    audio, secondaryAudio, video, secondaryVideo, images, contexts, listeners, messages, parent, window, requestFrames, fetchCalls,
    emitDocumentEvent(type) { documentListeners.get(type)?.(); },
    flushAnimationFrame() {
      const [id, callback] = requestFrames.entries().next().value ?? [];
      if (callback) {
        requestFrames.delete(id);
        callback(0);
      }
    },
  };
}

test("preview runtime assigns image sources only to images active at the playhead", () => {
  const runtime = executePreviewRuntime({ imageCount: 74 });
  assert.equal(runtime.images.filter((image) => image.hasAttribute("src")).length, 1);
  assert.equal(runtime.images[0].hasAttribute("src"), true);

  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-seek", frame: 30 },
  });
  assert.equal(runtime.images.filter((image) => image.hasAttribute("src")).length, 1);
  assert.equal(runtime.images[0].style.visibility, "hidden");
  assert.equal(runtime.images[0].hasAttribute("src"), false);
  assert.equal(runtime.images[1].style.visibility, "visible");
  assert.equal(runtime.images[73].hasAttribute("src"), false);
  runtime.images[1].emit("error");
  assert.equal(runtime.messages.at(-1).type, "video-studio-image-error");
  assert.match(runtime.messages.at(-1).message, /HEIC\/PNG/);
});

test("preview runtime loads and seeks only active media, and applies the latest pending seek", () => {
  const runtime = executePreviewRuntime({ videoStart: 2, videoDuration: 1, videoReadyState: 0 });
  assert.deepEqual(runtime.video.currentTimeWrites, []);
  assert.equal(runtime.video.hasAttribute("src"), false);

  for (const frame of [60, 75]) {
    runtime.listeners.get("message")?.({
      source: runtime.parent,
      data: { type: "video-studio-seek", frame },
    });
  }
  assert.equal(runtime.video.hasAttribute("src"), true);
  assert.deepEqual(runtime.video.currentTimeWrites, []);

  runtime.video.readyState = 1;
  runtime.video.emit("loadedmetadata");
  assert.deepEqual(runtime.video.currentTimeWrites, [1.5]);

  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-seek", frame: 90 },
  });
  assert.deepEqual(runtime.video.currentTimeWrites, [1.5]);
});

test("preview runtime applies clip speed and the requested audio pitch mode", () => {
  for (const preservePitch of [true, false]) {
    const runtime = executePreviewRuntime({ videoPlaybackRate: 2, audioPlaybackRate: 0.5, preservePitch });
    runtime.listeners.get("message")?.({
      source: runtime.parent,
      data: { type: "video-studio-seek", frame: 15 },
    });
    assert.equal(runtime.video.playbackRate, 2);
    assert.equal(runtime.audio.playbackRate, 0.5);
    assert.equal(runtime.video.currentTime, 2);
    assert.equal(runtime.audio.currentTime, 0.5);
    assert.equal(runtime.audio.preservesPitch, preservePitch);
  }
});

test("capture waits for videos active at the rounded integer-frame boundary", async () => {
  const runtime = executePreviewRuntime({ videoStart: "0.066667", videoDuration: 1, videoReadyState: 1 });
  let settled = false;
  const capture = runtime.window.__videoStudioCaptureFrame(2).then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runtime.video.hasAttribute("src"), true);
  assert.equal(runtime.video.listeners.has("loadeddata"), true);
  assert.equal(settled, false);

  runtime.video.readyState = 2;
  runtime.video.emit("loadeddata");
  await new Promise((resolve) => setImmediate(resolve));
  runtime.flushAnimationFrame();
  await new Promise((resolve) => setImmediate(resolve));
  runtime.flushAnimationFrame();
  await capture;
  assert.equal(settled, true);
});

test("capture waits for a video seek already in progress", async () => {
  const runtime = executePreviewRuntime({ videoReadyState: 2 });
  runtime.video.currentTime = 2;
  runtime.video.seeking = true;
  let settled = false;
  const capture = runtime.window.__videoStudioCaptureFrame(30).then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runtime.video.listeners.has("seeked"), true);
  assert.equal(settled, false);

  runtime.video.seeking = false;
  runtime.video.emit("seeked");
  await new Promise((resolve) => setImmediate(resolve));
  runtime.flushAnimationFrame();
  await new Promise((resolve) => setImmediate(resolve));
  runtime.flushAnimationFrame();
  await capture;
  assert.equal(settled, true);
});

test("capture seeks to the speed-adjusted source frame", async () => {
  const runtime = executePreviewRuntime({ videoPlaybackRate: 2, videoReadyState: 2 });
  const capture = runtime.window.__videoStudioCaptureFrame(30);
  await new Promise((resolve) => setImmediate(resolve));
  runtime.video.emit("seeked");
  runtime.flushAnimationFrame();
  await new Promise((resolve) => setImmediate(resolve));
  runtime.flushAnimationFrame();
  await capture;
  assert.equal(runtime.video.currentTime, 3);
});

test("preview runtime switches to proxy at the latest seek and restores seek after source fallback", async () => {
  const runtime = executePreviewRuntime({
    videoStart: 2,
    videoDuration: 3,
    videoReadyState: 0,
    videoProxy: true,
    proxyReplies: [{ state: "ready", url: "/api/video-proxy?asset=assets%2Fvideo.mp4" }],
  });
  for (const frame of [60, 75, 81]) {
    runtime.listeners.get("message")?.({ source: runtime.parent, data: { type: "video-studio-seek", frame } });
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runtime.video.getAttribute("src"), "/api/video-proxy?asset=assets%2Fvideo.mp4");
  runtime.listeners.get("message")?.({ source: runtime.parent, data: { type: "video-studio-seek", frame: 90 } });
  runtime.video.readyState = 1;
  runtime.video.emit("loadedmetadata");
  assert.deepEqual(runtime.video.currentTimeWrites, [2]);
  runtime.video.dataset.proxyState = "ready";
  runtime.video.emit("error");
  assert.equal(runtime.video.getAttribute("src"), "video.mp4");
  assert.deepEqual(runtime.video.currentTimeWrites, [2, 2]);
  assert.equal(runtime.messages.at(-1).state, "failed");

  const failed = executePreviewRuntime({ videoProxy: true, proxyReplies: [{ state: "failed", error: "encode failed" }] });
  failed.listeners.get("message")?.({ source: failed.parent, data: { type: "video-studio-seek", frame: 1 } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(failed.video.getAttribute("src"), "video.mp4");
  assert.equal(failed.messages.at(-1).state, "failed");

  const cancelled = executePreviewRuntime({ videoProxy: true, proxyReplies: [{ state: "pending" }] });
  cancelled.listeners.get("message")?.({ source: cancelled.parent, data: { type: "video-studio-seek", frame: 1 } });
  await new Promise((resolve) => setImmediate(resolve));
  cancelled.listeners.get("message")?.({ source: cancelled.parent, data: { type: "video-studio-proxy-cancel", asset: "assets/video.mp4" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cancelled.video.getAttribute("src"), "video.mp4");
  assert.equal(cancelled.messages.at(-1).state, "cancelled");
});

test("preview runtime requests one generation retry for clips sharing an asset", async () => {
  const runtime = executePreviewRuntime({
    videoProxy: true,
    duplicateVideo: true,
    proxyReplies: [
      { state: "failed" },
      { state: "failed" },
      { state: "failed" },
      { state: "failed" },
    ],
  });
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-seek", frame: 1 },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runtime.fetchCalls.length, 2);

  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-proxy-retry", asset: "assets/video.mp4" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runtime.fetchCalls.length, 4);
  assert.equal(runtime.fetchCalls.filter((url) => url.includes("retry=1")).length, 1);
});

test("preview runtime waits for editor idle before sequentially pre-generating a proxy", async () => {
  const runtime = executePreviewRuntime({
    videoStart: 4,
    videoProxy: true,
    proxyReplies: [{ state: "ready", url: "/api/video-proxy?asset=assets%2Fvideo.mp4" }],
  });
  await new Promise((resolve) => setTimeout(resolve, 850));
  runtime.listeners.get("message")?.({ source: runtime.parent, data: { type: "video-studio-play" } });
  await new Promise((resolve) => setTimeout(resolve, 400));
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-editor-activity" },
  });
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.equal(runtime.fetchCalls.length, 0);
  runtime.listeners.get("message")?.({ source: runtime.parent, data: { type: "video-studio-pause" } });
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.equal(runtime.fetchCalls.length, 1);
  assert.equal(runtime.fetchCalls[0].includes("priority=interactive"), false);
});

test("preview runtime promotes a pending background request when its clip becomes active", async () => {
  const runtime = executePreviewRuntime({
    videoStart: 4,
    videoProxy: true,
    proxyReplies: [
      { state: "pending" },
      { state: "ready", url: "/api/video-proxy?asset=assets%2Fvideo.mp4" },
    ],
  });
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.equal(runtime.fetchCalls.length, 1);
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-seek", frame: 120 },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runtime.fetchCalls.length, 2);
  assert.equal(runtime.fetchCalls[1].includes("priority=interactive"), true);
});

test("preview runtime keeps proxy pre-generation suspended after the hidden preview is paused", async () => {
  const runtime = executePreviewRuntime({
    videoStart: 4,
    videoProxy: true,
    proxyReplies: [{ state: "ready", url: "/api/video-proxy?asset=assets%2Fvideo.mp4" }],
  });
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-proxy-suspend" },
  });
  runtime.listeners.get("message")?.({ source: runtime.parent, data: { type: "video-studio-pause" } });
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.equal(runtime.fetchCalls.length, 0);
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-editor-activity" },
  });
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.equal(runtime.fetchCalls.length, 1);
});

test("preview runtime stays idle while timeline pointer movement continues", async () => {
  const runtime = executePreviewRuntime({
    videoStart: 4,
    videoProxy: true,
    proxyReplies: [{ state: "ready", url: "/api/video-proxy?asset=assets%2Fvideo.mp4" }],
  });
  for (let movement = 0; movement < 3; movement += 1) {
    await new Promise((resolve) => setTimeout(resolve, 850));
    runtime.emitDocumentEvent("pointermove");
  }
  assert.equal(runtime.fetchCalls.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.equal(runtime.fetchCalls.length, 1);
});

test("preview runtime applies per-element AudioContext gains, resumes on play, and releases nodes", async () => {
  const runtime = executePreviewRuntime();
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-play" },
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(runtime.contexts.length, 1);
  const [audioContext] = runtime.contexts;
  assert.equal(audioContext.resumeCalls, 1);
  assert.deepEqual(audioContext.gains.map((node) => node.gain.value), [4.2, 0.5, 0.75]);
  assert.deepEqual(audioContext.sources.map((node) => node.element), [runtime.audio, runtime.secondaryAudio, runtime.video]);
  assert.equal(runtime.audio.volume, 1);
  assert.equal(runtime.video.volume, 1);
  assert.equal(runtime.video.muted, false);
  assert.equal(runtime.audio.playCalls, 1);
  assert.equal(runtime.video.playCalls, 1);

  runtime.listeners.get("message")?.({
    source: {},
    data: { type: "video-studio-solo", trackIds: ["voice"] },
  });
  assert.deepEqual(audioContext.gains.map((node) => node.gain.value), [4.2, 0.5, 0.75]);
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-solo", trackIds: ["voice"] },
  });
  assert.deepEqual(audioContext.gains.map((node) => node.gain.value), [0, 0.5, 0]);
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-solo", trackIds: ["music"] },
  });
  assert.deepEqual(audioContext.gains.map((node) => node.gain.value), [4.2, 0, 0]);
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-solo", trackIds: [] },
  });
  assert.deepEqual(audioContext.gains.map((node) => node.gain.value), [4.2, 0.5, 0.75]);

  runtime.listeners.get("pagehide")?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(audioContext.sources.every((node) => node.disconnectCalls === 1), true);
  assert.equal(audioContext.gains.every((node) => node.disconnectCalls === 1), true);
  assert.equal(audioContext.closeCalls, 1);
  assert.equal(audioContext.state, "closed");
});

test("preview runtime applies clip-local edge fades with base gain and solo during seek", async () => {
  const runtime = executePreviewRuntime({ fadeAudio: true });
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-play" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const [audioContext] = runtime.contexts;
  assert.equal(audioContext.gains[0].gain.value, 0);

  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-seek", frame: 15 },
  });
  assert.equal(audioContext.gains[0].gain.value, 2.1);
  assert.equal(runtime.audio.currentTime, 0.75);

  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-seek", frame: 30 },
  });
  assert.equal(audioContext.gains[0].gain.value, 4.2);

  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-seek", frame: 135 },
  });
  assert.equal(audioContext.gains[0].gain.value, 2.1);
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-solo", trackIds: ["voice"] },
  });
  assert.equal(audioContext.gains[0].gain.value, 0);
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-solo", trackIds: [] },
  });
  assert.equal(audioContext.gains[0].gain.value, 2.1);

  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-seek", frame: 150 },
  });
  assert.equal(audioContext.gains[0].gain.value, 0);
  runtime.listeners.get("pagehide")?.();
});

test("preview runtime applies keyframe curves during seek, playback ticks, solo updates, and new graph creation", async () => {
  const runtime = executePreviewRuntime({
    fadeAudio: true,
    automation: {
      version: 1,
      lanes: [
        {
          target: "volume",
          points: [
            { t: 0, v: 1, curve: 0.5 },
            { t: 1, v: 0.5 },
            { t: 2, v: 0.25 },
          ],
        },
      ],
    },
  });

  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-seek", frame: 15 },
  });
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-play" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const [audioContext] = runtime.contexts;
  expectGainNear(audioContext.gains[0].gain.value, 1.8375);
  assert.equal(runtime.audio.currentTime, 0.75);

  const firstTickId = Math.max(...runtime.requestFrames.keys());
  runtime.requestFrames.get(firstTickId)?.(1_000);
  const secondTickId = Math.max(...runtime.requestFrames.keys());
  runtime.requestFrames.get(secondTickId)?.(1_250);
  expectGainNear(audioContext.gains[0].gain.value, 4.2 * 0.71875 * 0.75);

  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-seek", frame: 30 },
  });
  assert.equal(audioContext.gains[0].gain.value, 2.1);

  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-solo", trackIds: ["voice"] },
  });
  assert.equal(audioContext.gains[0].gain.value, 0);
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-solo", trackIds: [] },
  });
  assert.equal(audioContext.gains[0].gain.value, 2.1);

  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-seek", frame: 60 },
  });
  assert.equal(audioContext.gains[0].gain.value, 1.05);
  runtime.listeners.get("pagehide")?.();
});

function assertGainOverflowReported(runtime) {
  assert.ok(
    runtime.messages.some(
      (message) =>
        message.type === "video-studio-audio-error" &&
        message.stage === "gain" &&
        /実効音量/.test(message.message),
    ),
  );
}

function volumeAutomation(value = 2) {
  return { version: 1, lanes: [{ target: "volume", points: [{ t: 0, v: value }] }] };
}

test("preview runtime silences and pauses existing audio when effective gain overflows during seek and solo updates", async () => {
  const runtime = executePreviewRuntime({ automation: volumeAutomation() });
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-play" },
  });
  await new Promise((resolve) => setImmediate(resolve));

  const [audioContext] = runtime.contexts;
  assert.equal(audioContext.gains[0].gain.value, 8.4);
  runtime.audio.dataset.volume = String(Number.MAX_VALUE);
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-seek", frame: 15 },
  });

  assert.equal(audioContext.gains[0].gain.value, 0);
  assert.ok(runtime.audio.pauseCalls >= 2, "invalid gain did not pause the playing clip");
  assert.equal(runtime.audio.playCalls, 1, "invalid gain allowed playback to resume");
  assertGainOverflowReported(runtime);

  runtime.audio.dataset.volume = "4.2";
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-seek", frame: 15 },
  });
  assert.equal(audioContext.gains[0].gain.value, 8.4);
  runtime.audio.dataset.volume = String(Number.MAX_VALUE);
  const playCallsBeforeSolo = runtime.audio.playCalls;
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-solo", trackIds: [] },
  });
  assert.equal(audioContext.gains[0].gain.value, 0);
  assert.equal(runtime.audio.playCalls, playCallsBeforeSolo);
  assertGainOverflowReported(runtime);
  runtime.listeners.get("pagehide")?.();
});

test("preview runtime does not create or play a clip whose initial effective gain overflows", async () => {
  const runtime = executePreviewRuntime({ automation: volumeAutomation() });
  runtime.audio.dataset.volume = String(Number.MAX_VALUE);
  runtime.listeners.get("message")?.({
    source: runtime.parent,
    data: { type: "video-studio-play" },
  });
  await new Promise((resolve) => setImmediate(resolve));

  const [audioContext] = runtime.contexts;
  assert.equal(
    audioContext.sources.some((node) => node.element === runtime.audio),
    false,
  );
  assert.equal(runtime.audio.playCalls, 0);
  assert.ok(runtime.audio.pauseCalls >= 2);
  assertGainOverflowReported(runtime);
  runtime.listeners.get("pagehide")?.();
});

function expectGainNear(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `gain ${actual} differed from ${expected}`);
}

test("preview runtime reports AudioContext resume and media playback failures", async () => {
  const resumeFailure = executePreviewRuntime({ resumeError: new Error("resume denied") });
  resumeFailure.listeners.get("message")?.({
    source: resumeFailure.parent,
    data: { type: "video-studio-play" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(resumeFailure.audio.playCalls, 0);
  assert.ok(resumeFailure.messages.some((message) => message.type === "video-studio-audio-error" && message.stage === "audio-resume"));

  const playFailure = executePreviewRuntime({ playError: new Error("decode failed") });
  playFailure.listeners.get("message")?.({
    source: playFailure.parent,
    data: { type: "video-studio-play" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(playFailure.messages.some((message) => message.type === "video-studio-audio-error" && message.stage === "media-play"));
  assert.equal(playFailure.messages.some((message) => message.type === "video-studio-paused"), false);
  playFailure.listeners.get("message")?.({
    source: playFailure.parent,
    data: { type: "video-studio-seek", frame: 30 },
  });
  assert.equal(playFailure.audio.currentTime, 1.25);

  const abortError = new Error("The play() request was interrupted");
  abortError.name = "AbortError";
  const cancelled = executePreviewRuntime({ playError: abortError });
  cancelled.listeners.get("message")?.({
    source: cancelled.parent,
    data: { type: "video-studio-play" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cancelled.messages.some((message) => message.type === "video-studio-audio-error"), false);
});

test("preview API accepts v1 and migrated v2, validates renders, and reports migration errors", async () => {
  const projectId = "fixture-travel";
  const port = await findFreePort();
  const server = startEditor(projectId, port);
  await once(server, "listening");
  const origin = `http://127.0.0.1:${port}`;
  const temporaryAssets = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-preview-assets-"));
  const symlinkAssetName = `preview-${crypto.randomUUID()}.svg`;
  const symlinkAssetPath = path.join(dataRoot, "assets", "samples", symlinkAssetName);
  const previewImageName = `preview-${crypto.randomUUID()}.png`;
  const previewImagePath = path.join(dataRoot, "assets", "samples", previewImageName);
  await fs.copyFile(path.join(dataRoot, "assets", "samples", "generated-image.png"), previewImagePath);

  try {
    const page = await fetch(`${origin}/`);
    assert.equal(page.status, 200);
    const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
    assert.ok(token, "editor session token is present in the page");

    const v1Plan = await readPlan(projectId);
    const v2Plan = migrateV1(v1Plan);
    for (const [aspect, width, height] of [
      ["landscape", 1920, 1080],
      ["portrait", 1080, 1920],
    ]) {
      for (const plan of [v1Plan, v2Plan]) {
        const response = await previewRequest(origin, token, plan, aspect);
        const html = await response.text();
        assert.equal(response.status, 200);
        assert.match(response.headers.get("content-type"), /text\/html; charset=utf-8/);
        assert.match(html, new RegExp(`data-composition-id="${projectId}-${aspect}"`));
        assert.match(html, new RegExp(`data-width="${width}" data-height="${height}"`));
        assert.match(html, /createMediaElementSource/);
        assert.match(html, /video-studio-audio-error/);
        assert.doesNotMatch(html, /<(?:img|video|audio)\b[^>]*\ssrc=/);
        assert.match(html, new RegExp(`<meta name="editor-token" content="${token}"`));
        assert.match(html, /data-proxy-src="\/api\/video-proxy\/status\?asset=assets%2Fsamples%2F/);
        assert.match(html, /data-proxy-asset="assets%2Fsamples%2F/);
      }
    }

    const manyImagesPlan = structuredClone(v2Plan);
    manyImagesPlan.tracks.push({
      id: "preview-many-images",
      type: "video",
      order: Math.max(...manyImagesPlan.tracks.map((track) => track.order)) + 1,
      visible: true,
      locked: false,
    });
    manyImagesPlan.items.push(...Array.from({ length: 74 }, (_, index) => ({
      id: `preview-image-${index}`,
      type: "image",
      trackId: "preview-many-images",
      asset: "assets/samples/generated-image.svg",
      startFrame: index * 30,
      durationFrames: 30,
      sourceStartFrame: 0,
      settings: {
        framing: {
          landscape: { x: 0.5, y: 0.5 },
          portrait: { x: 0.5, y: 0.5 },
        },
        fit: "contain",
        opacity: 1,
      },
    })));
    manyImagesPlan.items.push({
      ...manyImagesPlan.items.at(-1),
      id: "preview-cached-image",
      asset: `assets/samples/${previewImageName}`,
    });
    const manyImagesResponse = await previewRequest(origin, token, manyImagesPlan, "landscape");
    const manyImagesHtml = await manyImagesResponse.text();
    assert.equal(manyImagesResponse.status, 200);
    assert.equal((manyImagesHtml.match(/id="native-preview-image-\d+"/g) ?? []).length, 74);
    assert.equal((manyImagesHtml.match(/id="native-preview-image-\d+"[^>]*data-preview-src=/g) ?? []).length, 74);
    assert.match(manyImagesHtml, /data-preview-src="\/api\/preview-image\?asset=assets%2Fsamples%2Fpreview-/);
    const cachedImageResponse = await fetch(
      `${origin}/api/preview-image?asset=${encodeURIComponent(`assets/samples/${previewImageName}`)}`,
    );
    assert.equal(cachedImageResponse.status, 200);
    assert.match(cachedImageResponse.headers.get("content-type"), /image\/png/);
    const unsupportedPreviewResponse = await fetch(
      `${origin}/api/preview-image?asset=${encodeURIComponent("assets/samples/generated-image.svg")}`,
    );
    assert.equal(unsupportedPreviewResponse.status, 415);

    const previewOverCap = structuredClone(v2Plan);
    previewOverCap.tracks.push({
      id: "preview-over-cap-track",
      type: "audio",
      order: Math.max(...previewOverCap.tracks.map((track) => track.order)) + 1,
      visible: true,
      locked: false,
      gain: 2.1,
      muted: false,
    });
    previewOverCap.items.push({
      id: "preview-over-cap-clip",
      type: "audio",
      trackId: "preview-over-cap-track",
      asset: "assets/samples/generated-silence.wav",
      startFrame: 0,
      durationFrames: 30,
      sourceStartFrame: 0,
      settings: { gain: 2 },
    });
    const overCapPreviewResponse = await previewRequest(origin, token, previewOverCap, "landscape");
    const overCapPreviewHtml = await overCapPreviewResponse.text();
    assert.equal(overCapPreviewResponse.status, 200);
    assert.match(overCapPreviewHtml, /id="audio-preview-over-cap-clip"[^>]+data-volume="4\.2"/);
    assert.match(overCapPreviewHtml, /id="audio-preview-over-cap-clip"[^>]+data-track-id="preview-over-cap-track"/);

    const mixedPlan = structuredClone(v2Plan);
    for (const track of mixedPlan.tracks) track.order = track.order * 10 + 10;
    const maxLegacyOrder = Math.max(...mixedPlan.tracks.map((track) => track.order));
    mixedPlan.tracks.push(
      { id: "preview-native-back", type: "video", order: 0, visible: true, locked: false },
      { id: "preview-native-front", type: "video", order: maxLegacyOrder + 10, visible: true, locked: false },
    );
    const framing = {
      landscape: { x: 0.5, y: 0.5 },
      portrait: { x: 0.5, y: 0.5 },
    };
    mixedPlan.items.push(
      {
        id: "preview-native-image",
        type: "image",
        trackId: "preview-native-back",
        asset: "assets/samples/generated-image.svg",
        startFrame: 30,
        durationFrames: 45,
        sourceStartFrame: 0,
        settings: { framing, fit: "contain", opacity: 0.75 },
      },
      {
        id: "preview-native-video",
        type: "video",
        trackId: "preview-native-front",
        asset: "assets/samples/generated-video.mp4",
        startFrame: 90,
        durationFrames: 30,
        sourceStartFrame: 12,
        settings: { framing, sourceAudio: { hasAudio: true, gain: 1 } },
      },
    );
    for (const aspect of ["landscape", "portrait"]) {
      const response = await previewRequest(origin, token, mixedPlan, aspect);
      const html = await response.text();
      assert.equal(response.status, 200);
      assert.match(html, /id="native-preview-native-image"/);
      assert.match(
        html,
        /id="native-preview-native-video"[^>]*data-volume="0"[^>]*\smuted\s+playsinline/,
      );
      assert.match(html, /id="native-preview-native-video"[^>]*data-preview-src="assets\/samples\/generated-video\.mp4"[^>]*data-proxy-src=/);
      assert.match(html, /id="legacy-composition"/);
      assert.match(html, /data-duration="19\.4"/);
      assert.match(html, /#root \{[^}]*background: #000/);
    }

    const missingLegacy = structuredClone(v2Plan);
    delete missingLegacy.legacyV1;
    const missingLegacyResponse = await previewRequest(origin, token, missingLegacy, "landscape");
    const missingLegacyHtml = await missingLegacyResponse.text();
    const firstTransition = missingLegacy.items.find((item) => item.type === "transition");
    assert.ok(firstTransition && firstTransition.type === "transition");
    const wrapperIndex = v2Plan.legacyV1.sceneWrappers.findIndex(
      (wrapper) => wrapper.transitionOutItemId === firstTransition.id,
    );
    assert.notEqual(wrapperIndex, -1);
    const fromItemId = v2Plan.legacyV1.sceneWrappers[wrapperIndex]?.baseItemId;
    const toItemId = v2Plan.legacyV1.sceneWrappers[wrapperIndex + 1]?.baseItemId;
    assert.ok(fromItemId && toItemId);
    assert.equal(missingLegacyResponse.status, 200);
    assert.match(missingLegacyHtml, /class="clip native-media"/);
    assert.ok(
      missingLegacyHtml.includes(
        `tl.to(${JSON.stringify(`[data-transition-item-id="${fromItemId}"]`)}`,
      ),
    );
    assert.ok(
      missingLegacyHtml.includes(
        `tl.fromTo(${JSON.stringify(`[data-transition-item-id="${toItemId}"]`)}`,
      ),
    );

    const positionedCaption = structuredClone(v2Plan);
    const caption = positionedCaption.items.find((item) => item.type === "caption");
    assert.ok(caption);
    caption.settings.placement.landscape = {
      mode: "center",
      x: 0.5,
      y: 0.8,
      width: 0.6,
      lineBreaks: [],
    };
    const captionResponse = await previewRequest(
      origin,
      token,
      positionedCaption,
      "landscape",
    );
    const captionPreview = await captionResponse.text();
    assert.equal(captionResponse.status, 200);
    assert.match(captionPreview, new RegExp(`data-caption-item-id="${caption.id}"`));
    assert.match(captionPreview, /left:50%;top:80%;right:auto;bottom:auto;width:60%/);

    const missingAsset = structuredClone(v2Plan);
    const baseItem = missingAsset.items.find((item) => item.type === "image");
    assert.ok(baseItem);
    baseItem.asset = "assets/samples/preview-file-that-does-not-exist.svg";
    const missingAssetResponse = await previewRequest(origin, token, missingAsset, "landscape");
    const missingAssetError = await missingAssetResponse.json();
    assert.equal(missingAssetResponse.status, 400);
    assert.match(missingAssetError.error, /素材がありません/);

    const symlinkTarget = path.join(temporaryAssets, "outside.svg");
    await fs.writeFile(symlinkTarget, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    await fs.symlink(symlinkTarget, symlinkAssetPath);
    const symlinkPlan = structuredClone(v2Plan);
    const symlinkBaseItem = symlinkPlan.items.find((item) => item.type === "image");
    assert.ok(symlinkBaseItem);
    symlinkBaseItem.asset = `assets/samples/${symlinkAssetName}`;
    const symlinkResponse = await previewRequest(origin, token, symlinkPlan, "landscape");
    const symlinkError = await symlinkResponse.json();
    assert.equal(symlinkResponse.status, 400);
    assert.match(symlinkError.error, /素材パスが許可範囲外/);

    const invalidAspectResponse = await previewRequest(origin, token, v1Plan, "square");
    assert.equal(invalidAspectResponse.status, 400);
    assert.match((await invalidAspectResponse.json()).error, /aspect/);

    const invalidOriginResponse = await previewRequest(origin, token, v1Plan, "landscape", {
      Origin: "http://localhost",
    });
    assert.equal(invalidOriginResponse.status, 403);
    assert.match((await invalidOriginResponse.json()).error, /同一オリジン/);

    const invalidTokenResponse = await previewRequest(origin, token, v1Plan, "landscape", {
      "X-Editor-Token": "invalid",
    });
    assert.equal(invalidTokenResponse.status, 403);
    assert.match((await invalidTokenResponse.json()).error, /編集セッション/);
  } finally {
    await fs.rm(symlinkAssetPath, { force: true });
    await fs.rm(previewImagePath, { force: true });
    await fs.rm(temporaryAssets, { recursive: true, force: true });
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("preview frame API reuses unaffected frame dependencies across plan revisions", async () => {
  const projectId = "fixture-travel";
  const port = await findFreePort();
  let captures = 0;
  const cache = createPreviewFrameCache({ capture: async () => { captures += 1; return Buffer.from("png"); } });
  const server = startEditor(projectId, port, undefined, undefined, undefined, cache);
  await once(server, "listening");
  const origin = `http://127.0.0.1:${port}`;
  try {
    const page = await fetch(`${origin}/`);
    const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
    assert.ok(token);
    const plan = migrateV1(await readPlan(projectId));
    const frame = plan.items.find((item) => item.type === "transition")?.startFrame;
    assert.ok(Number.isSafeInteger(frame));
    const first = await previewFrameRequest(origin, token, plan, "landscape", frame);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("X-Preview-Frame-Cache"), "miss");
    assert.equal((await first.arrayBuffer()).byteLength, 3);

    const unrelatedRevision = structuredClone(plan);
    const distantItem = unrelatedRevision.items.find((item) =>
      (item.type === "image" || item.type === "video") && item.startFrame > frame + item.durationFrames,
    );
    assert.ok(distantItem);
    distantItem.sourceStartFrame += 1;
    const reused = await previewFrameRequest(origin, token, unrelatedRevision, "landscape", frame);
    assert.equal(reused.status, 200);
    assert.equal(reused.headers.get("X-Preview-Frame-Cache"), "hit");

    const changedDependency = structuredClone(plan);
    const activeVisual = changedDependency.items.find((item) =>
      (item.type === "image" || item.type === "video") && item.startFrame <= frame && frame < item.startFrame + item.durationFrames,
    );
    assert.ok(activeVisual);
    activeVisual.settings.zoom.to = 1.1;
    const regenerated = await previewFrameRequest(origin, token, changedDependency, "landscape", frame);
    assert.equal(regenerated.status, 200);
    assert.equal(regenerated.headers.get("X-Preview-Frame-Cache"), "miss");

    const animatedCaptionPlan = structuredClone(plan);
    delete animatedCaptionPlan.legacyV1;
    const caption = structuredClone(animatedCaptionPlan.items.find((item) => item.type === "caption"));
    assert.ok(caption);
    caption.id = "preview-frame-long-caption";
    caption.startFrame = frame;
    caption.durationFrames = 1;
    caption.settings.animationDurationFrames = 10;
    animatedCaptionPlan.items.push(caption);
    const animatedCaptionFrame = frame + 5;
    const captionFirst = await previewFrameRequest(origin, token, animatedCaptionPlan, "landscape", animatedCaptionFrame);
    assert.equal(captionFirst.status, 200, await captionFirst.clone().text());
    assert.equal(captionFirst.headers.get("X-Preview-Frame-Cache"), "miss");
    const editedCaptionPlan = structuredClone(animatedCaptionPlan);
    editedCaptionPlan.items.at(-1).settings.text = "edited while animation remains visible";
    const captionChanged = await previewFrameRequest(origin, token, editedCaptionPlan, "landscape", animatedCaptionFrame);
    assert.equal(captionChanged.status, 200);
    assert.equal(captionChanged.headers.get("X-Preview-Frame-Cache"), "miss");

    const downstreamFrame = plan.items.find((item) => item.type === "video" && item.startFrame > frame)?.startFrame + 3;
    assert.ok(Number.isSafeInteger(downstreamFrame));
    const downstream = await previewFrameRequest(origin, token, plan, "landscape", downstreamFrame);
    assert.equal(downstream.status, 200);
    assert.equal(downstream.headers.get("X-Preview-Frame-Cache"), "miss");
    const changedProjection = structuredClone(plan);
    const earlierWrapper = changedProjection.legacyV1.sceneWrappers[0];
    delete earlierWrapper.transitionOutItemId;
    const shifted = await previewFrameRequest(origin, token, changedProjection, "landscape", downstreamFrame);
    assert.equal(shifted.status, 200);
    assert.equal(shifted.headers.get("X-Preview-Frame-Cache"), "miss");

    const compositePlan = migrateV1(await readPlan("fixture-composite"));
    compositePlan.id = plan.id;
    const compositeFrame = compositePlan.items.find((item) => item.type === "transition")?.startFrame;
    assert.ok(Number.isSafeInteger(compositeFrame));
    const composite = await previewFrameRequest(origin, token, compositePlan, "landscape", compositeFrame);
    assert.equal(composite.status, 200, await composite.clone().text());
    assert.equal(composite.headers.get("X-Preview-Frame-Cache"), "miss");
    const changedMembership = structuredClone(compositePlan);
    const activeWrapper = changedMembership.legacyV1.sceneWrappers[0];
    assert.ok(activeWrapper.layerItemIds[0] && activeWrapper.sourceLayerIds[0]);
    activeWrapper.sourceLayerIds[0] = `${activeWrapper.sourceLayerIds[0]}-alternate`;
    const remapped = await previewFrameRequest(origin, token, changedMembership, "landscape", compositeFrame);
    assert.equal(remapped.status, 200, await remapped.clone().text());
    assert.equal(remapped.headers.get("X-Preview-Frame-Cache"), "miss");
    assert.equal(captures, 8);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("Chromium preview frame cache returns identical pixels on miss and hit", {
  skip: existsSync(chromium.executablePath()) ? false : "Chromium is not installed in this test runner",
}, async () => {
  const projectId = "fixture-travel";
  const port = await findFreePort();
  const server = startEditor(projectId, port);
  await once(server, "listening");
  const origin = `http://127.0.0.1:${port}`;
  try {
    const page = await fetch(`${origin}/`);
    const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
    assert.ok(token);
    const plan = migrateV1(await readPlan(projectId));
    const frame = plan.items.find((item) => item.type === "transition")?.startFrame;
    assert.ok(Number.isSafeInteger(frame));
    const miss = await previewFrameRequest(origin, token, plan, "landscape", frame);
    assert.equal(miss.status, 200, await miss.clone().text());
    assert.equal(miss.headers.get("X-Preview-Frame-Cache"), "miss");
    const missedPixels = Buffer.from(await miss.arrayBuffer());
    assert.equal(missedPixels.toString("ascii", 1, 4), "PNG");
    const hit = await previewFrameRequest(origin, token, plan, "landscape", frame);
    assert.equal(hit.headers.get("X-Preview-Frame-Cache"), "hit");
    assert.deepEqual(Buffer.from(await hit.arrayBuffer()), missedPixels);
  } finally {
    server.close();
    await once(server, "close");
  }
});

test("video proxy routes enforce session checks, forward retry/cancel, serve ranges, and close the service", async (t) => {
  const projectId = "fixture-travel";
  const port = await findFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-proxy-routes-"));
  const proxyPath = path.join(temporaryDirectory, "proxy.mp4");
  const proxyBytes = Buffer.from("0123456789abcdefghij");
  await fs.writeFile(proxyPath, proxyBytes);
  const statusCalls = [];
  const cancelCalls = [];
  const fileCalls = [];
  let unavailable = false;
  let closeCalls = 0;
  const videoProxyService = {
    async status(asset, options) {
      statusCalls.push({ asset, ...options });
      return { state: "pending" };
    },
    async cancel(asset) {
      cancelCalls.push(asset);
    },
    async getFile(asset) {
      fileCalls.push(asset);
      if (unavailable) return undefined;
      const handle = await fs.open(proxyPath, "r");
      return { handle, stat: await handle.stat() };
    },
    close() {
      closeCalls += 1;
    },
  };
  const server = startEditor(projectId, port, undefined, videoProxyService);
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  });
  await once(server, "listening");
  const page = await fetch(`${origin}/`);
  const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
  assert.ok(token);

  const asset = "assets/samples/generated-video.mp4";
  const statusUrl = `${origin}/api/video-proxy/status?asset=${encodeURIComponent(asset)}`;
  assert.equal((await fetch(statusUrl)).status, 403);
  assert.equal((await fetch(statusUrl, { headers: { "X-Editor-Token": "invalid" } })).status, 403);
  const firstStatus = await fetch(statusUrl, { headers: { "X-Editor-Token": token } });
  assert.equal(firstStatus.status, 200);
  assert.deepEqual(await firstStatus.json(), { state: "pending" });
  const retryStatus = await fetch(`${statusUrl}&retry=1`, { headers: { "X-Editor-Token": token } });
  assert.equal(retryStatus.status, 200);
  assert.deepEqual(statusCalls, [
    { asset, retry: false, priority: false },
    { asset, retry: true, priority: false },
  ]);
  assert.equal((await fetch(`${statusUrl}&unexpected=1`, { headers: { "X-Editor-Token": token } })).status, 400);

  const cancelUrl = `${origin}/api/video-proxy/cancel`;
  const cancelBody = JSON.stringify({ asset });
  assert.equal((await fetch(cancelUrl, { method: "POST", headers: { Origin: "http://localhost", "X-Editor-Token": token }, body: cancelBody })).status, 403);
  assert.equal((await fetch(cancelUrl, { method: "POST", headers: { Origin: origin, "X-Editor-Token": "invalid" }, body: cancelBody })).status, 403);
  const cancelled = await fetch(cancelUrl, {
    method: "POST",
    headers: { Origin: origin, "X-Editor-Token": token, "Content-Type": "application/json" },
    body: cancelBody,
  });
  assert.equal(cancelled.status, 200);
  assert.deepEqual(await cancelled.json(), { state: "cancelled" });
  assert.deepEqual(cancelCalls, [asset]);

  const fileUrl = `${origin}/api/video-proxy?asset=${encodeURIComponent(asset)}`;
  const fullFile = await fetch(fileUrl);
  assert.equal(fullFile.status, 200);
  assert.deepEqual(Buffer.from(await fullFile.arrayBuffer()), proxyBytes);
  const rangeFile = await fetch(fileUrl, { headers: { Range: "bytes=3-5" } });
  assert.equal(rangeFile.status, 206);
  assert.equal(rangeFile.headers.get("content-range"), `bytes 3-5/${proxyBytes.length}`);
  assert.deepEqual(Buffer.from(await rangeFile.arrayBuffer()), proxyBytes.subarray(3, 6));
  const suffixFile = await fetch(fileUrl, { headers: { Range: "bytes=-4" } });
  assert.equal(suffixFile.status, 206);
  assert.deepEqual(Buffer.from(await suffixFile.arrayBuffer()), proxyBytes.subarray(-4));
  assert.equal((await fetch(fileUrl, { headers: { Range: "bytes=bad" } })).status, 416);
  unavailable = true;
  assert.equal((await fetch(fileUrl)).status, 503);
  assert.equal(fileCalls.length, 5);

  const plan = await readPlan(projectId);
  const originalPlan = JSON.stringify(plan);
  const preview = await previewRequest(origin, token, plan, "landscape");
  const previewHtml = await preview.text();
  assert.equal(preview.status, 200);
  assert.match(previewHtml, new RegExp(`<meta name="editor-token" content="${token}"`));
  assert.match(previewHtml, /data-preview-src="[^"]*generated-video\.mp4"/);
  assert.match(previewHtml, /data-proxy-src="\/api\/video-proxy\/status\?asset=assets%2Fsamples%2F/);
  assert.equal(JSON.stringify(await readPlan(projectId)), originalPlan);

  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  assert.equal(closeCalls, 1);
});

test("video proxy route closes its FileHandle after response and pending-request disconnects", async (t) => {
  const projectId = "fixture-travel";
  const port = await findFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-proxy-disconnect-"));
  const proxyPath = path.join(temporaryDirectory, "proxy.mp4");
  await fs.writeFile(proxyPath, Buffer.alloc(32 * 1024 * 1024));

  let pendingStartedResolve;
  const pendingStarted = new Promise((resolve) => {
    pendingStartedResolve = resolve;
  });
  let releasePendingResolve;
  const pendingGate = new Promise((resolve) => {
    releasePendingResolve = resolve;
  });
  let pendingFile;
  const openedFiles = [];
  const videoProxyService = {
    async getFile(asset) {
      if (asset === "assets/pending.mp4") {
        pendingStartedResolve();
        await pendingGate;
      }
      const handle = await fs.open(proxyPath, "r");
      const file = { handle, stat: await handle.stat() };
      const close = handle.close.bind(handle);
      let resolveClosed;
      file.closed = new Promise((resolve) => {
        resolveClosed = resolve;
      });
      handle.close = async () => {
        try {
          return await close();
        } finally {
          resolveClosed();
        }
      };
      openedFiles.push(file);
      if (asset === "assets/pending.mp4") pendingFile = file;
      return file;
    },
    async close() {},
  };
  const server = startEditor(projectId, port, undefined, videoProxyService);
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  });
  await once(server, "listening");

  const midResponse = http.get(`${origin}/api/video-proxy?asset=assets%2Fmid-response.mp4`);
  midResponse.on("error", () => {});
  midResponse.on("response", (response) => response.once("data", () => response.destroy()));
  while (openedFiles.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  await openedFiles[0].closed;

  const pendingResponse = http.get(`${origin}/api/video-proxy?asset=assets%2Fpending.mp4`);
  pendingResponse.on("error", () => {});
  await pendingStarted;
  pendingResponse.destroy();
  releasePendingResolve();
  while (!pendingFile) await new Promise((resolve) => setTimeout(resolve, 5));
  await pendingFile.closed;
  assert.equal(openedFiles.length, 2);
});

test("timeline thumbnail route validates the editor token and extraction parameters", async (t) => {
  const projectId = "fixture-travel";
  const port = await findFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-thumbnail-route-"));
  const thumbnailPath = path.join(temporaryDirectory, "thumbnail.jpg");
  const thumbnailBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  await fs.writeFile(thumbnailPath, thumbnailBytes);
  const requests = [];
  let closeCalls = 0;
  const thumbnailService = {
    async get(...request) {
      requests.push(request);
      return thumbnailPath;
    },
    async close() { closeCalls += 1; },
  };
  const videoProxyService = { async close() {} };
  const server = startEditor(projectId, port, undefined, videoProxyService, thumbnailService);
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  });
  await once(server, "listening");
  const page = await fetch(`${origin}/`);
  const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
  assert.ok(token);
  const query = "asset=assets%2Fsamples%2Fsample.mp4&frame=45&fps=30";
  assert.equal((await fetch(`${origin}/api/timeline-thumbnail?${query}`)).status, 403);
  const headers = { "X-Editor-Token": token };
  assert.equal((await fetch(`${origin}/api/timeline-thumbnail?asset=assets%2Fsample.mp4&fps=30`, { headers })).status, 400);
  assert.equal((await fetch(`${origin}/api/timeline-thumbnail?${query}&frame=60`, { headers })).status, 400);
  const response = await fetch(`${origin}/api/timeline-thumbnail?${query}`, { headers });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /image\/jpeg/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), thumbnailBytes);
  assert.deepEqual(requests, [["assets/samples/sample.mp4", 45, 30]]);
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  assert.equal(closeCalls, 1);
});
