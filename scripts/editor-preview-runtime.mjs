import { audioAutomationGain } from "../dist/editor-server/shared/audio-automation.js";

export const previewRuntime = `
<style>
  html, body { width: 100% !important; height: 100% !important; margin: 0 !important; overflow: hidden !important; }
  body { position: relative; }
  #root { position: absolute; transform-origin: top left; }
</style>
<script>
(() => {
  const root = document.getElementById("root");
  const timelineId = root.dataset.compositionId;
  const timeline = window.__timelines[timelineId];
  const fps = Number(root.dataset.fps);
  const duration = Number(root.dataset.duration);
  const audioAutomationGain = ${audioAutomationGain.toString()};
  const clips = [...document.querySelectorAll("[data-start][data-duration]")];
  for (const image of clips.filter((clip) => clip.tagName === "IMG")) {
    if (typeof image.addEventListener !== "function") continue;
    image.addEventListener("error", () => {
      window.parent.postMessage({
        type: "video-studio-image-error",
        message: "画像プレビューを読み込めません。素材ファイルと同名HEIC/PNGの対応を確認して、プレビューを再試行してください。",
      }, "*");
    }, { once: true });
  }
  let playing = false;
  let raf = 0;
  let lastNow = 0;
  let time = 0;
  let playGeneration = 0;
  let released = false;
  const media = clips.filter((clip) => clip instanceof HTMLMediaElement);
  for (const clip of media) {
    clip.addEventListener("error", () => {
      if (clip.dataset.proxyState !== "ready" || !clip.hasAttribute("src")) return;
      proxyRequests.delete(clip);
      clip.dataset.proxyState = "failed";
      fallbackToPreviewSource(clip);
      window.parent.postMessage({
        type: "video-studio-proxy-state",
        asset: decodeURIComponent(clip.dataset.proxyAsset),
        state: "failed",
        message: "動画proxyを読み込めません。元素材へ切り替えました。",
      }, "*");
    });
  }
  const pendingMetadata = new WeakSet();
  const pendingForcedSeek = new WeakSet();
  const proxyRequests = new WeakMap();
  const proxyIdleDelayMs = 1200;
  let proxyIdleTimer;
  let proxyIdleEnabled = false;
  let proxyQueueRunning = false;
  let proxySuspended = false;
  function fallbackToPreviewSource(clip) {
    const source = clip.dataset.previewSrc;
    if (!source) return;
    clip.dataset.proxyUrl = "";
    clip.setAttribute("src", source);
    clip.load();
    syncMedia(time, true);
  }
  const audioMedia = media.filter((clip) =>
    clip instanceof HTMLAudioElement ||
    (clip instanceof HTMLVideoElement && clip.dataset.hasAudio === "true"),
  );
  const audioGraphs = new Map();
  const automationPoints = new WeakMap();
  const audioGroups = new Map(
    [...document.querySelectorAll("hf-audio-group[id]")].map((group) => [group.id, group]),
  );
  let soloTrackIds = new Set();
  const reportedAudioErrors = new Set();
  const AudioContextType = window.AudioContext ?? window.webkitAudioContext;
  let audioContext;
  let audioContextError;
  if (audioMedia.length && AudioContextType) {
    try {
      audioContext = new AudioContextType();
    } catch (error) {
      audioContextError = error;
    }
  }

  function fit() {
    const width = Number(root.dataset.width);
    const height = Number(root.dataset.height);
    const scale = Math.max(0.01, Math.min(window.innerWidth / width, window.innerHeight / height));
    root.style.transform = "scale(" + scale + ")";
    root.style.left = (window.innerWidth - width * scale) / 2 + "px";
    root.style.top = (window.innerHeight - height * scale) / 2 + "px";
  }

  function reportAudioError(stage, error) {
    const detail = error instanceof Error ? error.message : String(error);
    const key = stage + ":" + detail;
    if (reportedAudioErrors.has(key)) return;
    reportedAudioErrors.add(key);
    const message = "音声プレビューに失敗しました: " + detail;
    console.error(message, error);
    window.parent.postMessage({ type: "video-studio-audio-error", stage, message }, "*");
  }

  function isPlaybackCancelled(error) {
    const name = error && error.name;
    const detail = error instanceof Error ? error.message : String(error);
    return name === "AbortError" || /abort/i.test(detail);
  }

  function reportPlaybackFailure(error) {
    if (isPlaybackCancelled(error)) return;
    reportAudioError("media-play", error);
  }

  function readGain(clip) {
    const volume = Number(clip.dataset.volume);
    if (!Number.isFinite(volume) || volume < 0) {
      reportAudioError("gain", new Error("音量データが不正です"));
      return undefined;
    }
    return volume;
  }

  function readAutomationPoints(clip) {
    const rawAutomation = clip.dataset.automation;
    if (!rawAutomation) return [];
    if (automationPoints.has(clip)) return automationPoints.get(clip);
    try {
      const automation = JSON.parse(rawAutomation);
      if (automation?.version !== 1 || !Array.isArray(automation.lanes)) {
        throw new Error("音量ポイント形式が不正です");
      }
      const lane = automation.lanes.find((candidate) => candidate?.target === "volume");
      if (!lane || !Array.isArray(lane.points)) throw new Error("音量ポイントがありません");
      const points = lane.points.map((point) => {
        const frame = Number(point?.t) * fps;
        const value = Number(point?.v);
        const curve = point?.curve === undefined ? undefined : Number(point.curve);
        if (!Number.isFinite(frame) || !Number.isFinite(value) || value < 0 || (curve !== undefined && (!Number.isFinite(curve) || curve < -1 || curve > 1))) {
          throw new Error("音量ポイントデータが不正です");
        }
        return {
          frame,
          value,
          interpolation: curve === undefined ? "linear" : "curve",
          ...(curve === undefined ? {} : { curve }),
        };
      });
      automationPoints.set(clip, points);
      return points;
    } catch (error) {
      reportAudioError("automation", error);
      automationPoints.set(clip, null);
      return null;
    }
  }

  function silenceInvalidGain(clip) {
    const graph = audioGraphs.get(clip);
    if (graph) graph.gain.gain.value = 0;
    clip.pause();
  }

  function effectiveGain(clip, timelineTime = time) {
    const volume = readGain(clip);
    if (volume === undefined) {
      silenceInvalidGain(clip);
      return undefined;
    }
    const trackId = clip.dataset.trackId;
    // V1音声要素はdata-track-idを持たないため、ソロ判定の対象外として扱う
    if (soloTrackIds.size > 0 && (!trackId || !soloTrackIds.has(trackId))) return 0;
    const start = Number(clip.dataset.start ?? 0);
    const duration = Number(clip.dataset.duration ?? 0);
    const fadeIn = Number(clip.dataset.fadeIn ?? 0);
    const fadeOut = Number(clip.dataset.fadeOut ?? 0);
    if (![start, duration, fadeIn, fadeOut].every(Number.isFinite) || duration < 0 || fadeIn < 0 || fadeOut < 0) {
      reportAudioError("gain", new Error("フェードデータが不正です"));
      silenceInvalidGain(clip);
      return undefined;
    }
    const localTime = Math.max(0, timelineTime - start);
    const fadeInGain = fadeIn > 0 ? Math.min(1, localTime / fadeIn) : 1;
    const fadeOutGain = fadeOut > 0 ? Math.min(1, Math.max(0, duration - localTime) / fadeOut) : 1;
    const points = readAutomationPoints(clip);
    if (points === null) {
      silenceInvalidGain(clip);
      return undefined;
    }
    const automationGain = audioAutomationGain(points, localTime * fps);
    const audioGroup = audioGroups.get(clip.dataset.audioGroup);
    const groupPoints = audioGroup ? readAutomationPoints(audioGroup) : [];
    if (groupPoints === null) {
      silenceInvalidGain(clip);
      return undefined;
    }
    const transitionGain = audioAutomationGain(groupPoints, timelineTime * fps);
    const totalGain = volume * automationGain * transitionGain * fadeInGain * fadeOutGain;
    if (!Number.isFinite(totalGain)) {
      reportAudioError("gain", new Error("実効音量が有限値ではありません"));
      silenceInvalidGain(clip);
      return undefined;
    }
    return totalGain;
  }

  function ensureAudioGraph(clip) {
    if (!audioContext) {
      reportAudioError("audio-context", audioContextError ?? new Error("AudioContextを利用できません"));
      return false;
    }
    const volume = effectiveGain(clip);
    if (volume === undefined) return false;
    let graph = audioGraphs.get(clip);
    if (!graph) {
      try {
        const source = audioContext.createMediaElementSource(clip);
        const gain = audioContext.createGain();
        source.connect(gain);
        gain.connect(audioContext.destination);
        graph = { source, gain };
        audioGraphs.set(clip, graph);
      } catch (error) {
        reportAudioError("audio-graph", error);
        return false;
      }
    }
    graph.gain.gain.value = volume;
    clip.volume = 1;
    clip.muted = false;
    return true;
  }

  function syncMedia(currentTime, forceSeek = false) {
    const currentFrame = Math.round(currentTime * fps);
    for (const clip of clips) {
      const startFrame = Math.round(Number(clip.dataset.start) * fps);
      const durationFrames = Math.round(Number(clip.dataset.duration) * fps);
      const active = currentFrame >= startFrame && currentFrame < startFrame + durationFrames;
      clip.style.visibility = active ? "visible" : "hidden";
      if (clip.tagName === "IMG") {
        if (!active && clip.hasAttribute("src")) clip.removeAttribute("src");
        if (active && clip.dataset.previewSrc && !clip.hasAttribute("src")) {
          clip.setAttribute("src", clip.dataset.previewSrc);
        }
        continue;
      }
      if (!(clip instanceof HTMLMediaElement)) continue;
      if (!active) {
        clip.pause();
        if (clip.dataset.previewSrc && clip.hasAttribute("src")) {
          clip.removeAttribute("src");
          clip.load();
        }
        const graph = audioGraphs.get(clip);
        if (graph) graph.gain.gain.value = 0;
        continue;
      }
      const previewSource = clip.dataset.previewSrc;
      if (clip.dataset.proxySrc) {
        const source = clip.dataset.proxyState === "ready" ? clip.dataset.proxyUrl :
          (clip.dataset.proxyState === "failed" || clip.dataset.proxyState === "cancelled" ? previewSource : undefined);
        if (source && clip.getAttribute("src") !== source) {
          clip.setAttribute("src", source);
          clip.load();
        }
        if (clip.dataset.proxyState !== "ready" && clip.dataset.proxyState !== "failed" && clip.dataset.proxyState !== "cancelled") {
          const request = proxyRequests.get(clip);
          if (!request) requestVideoProxy(clip, false);
          else if (request.priority === "background") requestVideoProxy(clip, false, "interactive");
        }
      } else if (previewSource && !clip.hasAttribute("src")) {
        clip.setAttribute("src", previewSource);
      }
      const mediaStart = Number(clip.dataset.mediaStart ?? 0);
      const offsetFrames = Math.max(0, Math.min(currentFrame - startFrame, durationFrames));
      const playbackRate = Number(clip.dataset.playbackRate ?? 1);
      const nextTime = mediaStart + (offsetFrames * playbackRate) / fps;
      clip.playbackRate = playbackRate;
      if ("preservesPitch" in clip) clip.preservesPitch = clip.dataset.preservePitch !== "false";
      if (clip.readyState < 1) {
        if (forceSeek) pendingForcedSeek.add(clip);
        if (!pendingMetadata.has(clip) && typeof clip.addEventListener === "function") {
          pendingMetadata.add(clip);
          clip.addEventListener("loadedmetadata", () => {
            pendingMetadata.delete(clip);
            const forcePendingSeek = pendingForcedSeek.delete(clip);
            syncMedia(time, forcePendingSeek);
          }, { once: true });
        }
      } else if ((forceSeek || !Number.isFinite(clip.currentTime) || Math.abs(clip.currentTime - nextTime) > 0.08) && Number.isFinite(nextTime)) {
        try { clip.currentTime = nextTime; } catch { /* Metadata may not be ready yet. */ }
      }
      const audible = audioMedia.includes(clip);
      if (audible) {
        clip.volume = 1;
        clip.muted = false;
        const graph = audioGraphs.get(clip);
        if (graph) {
          const volume = effectiveGain(clip);
          if (volume !== undefined) graph.gain.gain.value = volume;
        }
      } else if (clip instanceof HTMLVideoElement) {
        clip.muted = true;
        clip.volume = 0;
      }
      if (playing && active) {
        if (audible && !ensureAudioGraph(clip)) continue;
        try {
          const result = clip.play();
          if (result && typeof result.catch === "function") {
            result.catch((error) => reportPlaybackFailure(error));
          }
        } catch (error) {
          reportPlaybackFailure(error);
        }
      } else {
        clip.pause();
      }
    }
  }

  async function requestVideoProxy(clip, retry, priority = "interactive") {
    const generation = Number(clip.dataset.proxyGeneration ?? 0) + 1;
    clip.dataset.proxyGeneration = String(generation);
    const request = { generation, priority };
    proxyRequests.set(clip, request);
    clip.dataset.proxyState = "pending";
    const asset = decodeURIComponent(clip.dataset.proxyAsset);
    try {
      const retryQuery = retry ? "&retry=1" : "";
      const priorityQuery = priority === "interactive" ? "&priority=interactive" : "";
      const token = document.querySelector('meta[name="editor-token"]')?.content ?? "";
      const response = await fetch(clip.dataset.proxySrc + retryQuery + priorityQuery, {
        cache: "no-store",
        headers: { "X-Editor-Token": token },
      });
      if (!response.ok) throw new Error("動画proxyの状態を取得できませんでした。");
      const result = await response.json();
      if (proxyRequests.get(clip) !== request) return;
      clip.dataset.proxyState = result.state;
      window.parent.postMessage({
        type: "video-studio-proxy-state",
        asset,
        state: result.state,
        message: result.error ?? "",
      }, "*");
      if (result.state === "ready" && typeof result.url === "string") {
        clip.dataset.proxyUrl = result.url;
        if (time < Number(clip.dataset.start) || time >= Number(clip.dataset.start) + Number(clip.dataset.duration)) return;
        clip.addEventListener("loadedmetadata", () => {
          if (proxyRequests.get(clip) !== request) return;
          syncMedia(time, true);
        }, { once: true });
        clip.setAttribute("src", result.url);
        clip.load();
      } else if (result.state === "failed" || result.state === "cancelled") {
        if (time >= Number(clip.dataset.start) && time < Number(clip.dataset.start) + Number(clip.dataset.duration) && clip.dataset.previewSrc && clip.getAttribute("src") !== clip.dataset.previewSrc) {
          fallbackToPreviewSource(clip);
        }
      } else if (result.state === "pending" || result.state === "processing") {
        setTimeout(() => {
          if (proxyRequests.get(clip) === request) {
            proxyRequests.delete(clip);
            requestVideoProxy(clip, false, priority);
          }
        }, 750);
      }
    } catch (error) {
      if (proxyRequests.get(clip) !== request) return;
      clip.dataset.proxyState = "failed";
      if (time >= Number(clip.dataset.start) && time < Number(clip.dataset.start) + Number(clip.dataset.duration) && clip.dataset.previewSrc && clip.getAttribute("src") !== clip.dataset.previewSrc) {
        fallbackToPreviewSource(clip);
      }
      window.parent.postMessage({
        type: "video-studio-proxy-state",
        asset,
        state: "failed",
        message: error instanceof Error ? error.message : String(error),
      }, "*");
    }
  }

  function scheduleProxyPreGeneration() {
    if (proxyQueueRunning || !proxyIdleEnabled || playing || released) return;
    proxyQueueRunning = true;
    void (async () => {
      const uniqueClips = [...new Map(media
        .filter((clip) => clip.dataset.proxySrc && clip.dataset.proxyAsset)
        .map((clip) => [decodeURIComponent(clip.dataset.proxyAsset), clip])).values()];
      for (const clip of uniqueClips) {
        if (!proxyIdleEnabled || playing || released) break;
        if (["ready", "failed", "cancelled"].includes(clip.dataset.proxyState)) continue;
        if (clip.dataset.proxyState !== "pending" && clip.dataset.proxyState !== "processing") {
          void requestVideoProxy(clip, false, "background");
        }
        while (proxyIdleEnabled && !playing && !released && !["ready", "failed", "cancelled"].includes(clip.dataset.proxyState)) {
          await new Promise((resolve) => setTimeout(resolve, 750));
        }
      }
    })().finally(() => {
      proxyQueueRunning = false;
    });
  }

  function markProxyActivity() {
    if (proxySuspended) return;
    proxyIdleEnabled = false;
    clearTimeout(proxyIdleTimer);
    proxyIdleTimer = setTimeout(() => {
      if (playing || released) return;
      proxyIdleEnabled = true;
      scheduleProxyPreGeneration();
    }, proxyIdleDelayMs);
  }

  document.addEventListener("pointerdown", markProxyActivity, true);
  document.addEventListener("pointermove", markProxyActivity, true);

  function seek(seconds, notifyParent = true) {
    if (notifyParent) markProxyActivity();
    time = Math.max(0, Math.min(duration, seconds));
    timeline.pause();
    timeline.time(time, false);
    syncMedia(time, true);
    if (notifyParent) reportTime();
  }

  function reportTime() {
    window.parent.postMessage({ type: "video-studio-time", frame: Math.round(time * fps), durationFrames: Math.round(duration * fps) }, "*");
  }

  function tick(now) {
    if (!playing) return;
    if (lastNow) {
      time = Math.min(duration, time + (now - lastNow) / 1000);
      timeline.time(time, false);
      syncMedia(time);
      reportTime();
    }
    lastNow = now;
    if (time >= duration) {
      pause();
      return;
    }
    raf = requestAnimationFrame(tick);
  }

  async function resumeAudioContext() {
    if (!audioMedia.length) return true;
    if (!audioContext) {
      reportAudioError("audio-context", audioContextError ?? new Error("AudioContextを利用できません"));
      return false;
    }
    if (audioContext.state === "running") return true;
    try {
      await audioContext.resume();
      return true;
    } catch (error) {
      reportAudioError("audio-resume", error);
      return false;
    }
  }

  function play() {
    proxyIdleEnabled = false;
    clearTimeout(proxyIdleTimer);
    if (time >= duration) seek(0);
    const generation = ++playGeneration;
    void resumeAudioContext().then((ready) => {
      if (!ready || released || generation !== playGeneration) return;
      playing = true;
      lastNow = 0;
      syncMedia(time);
      raf = requestAnimationFrame(tick);
    }).catch((error) => reportAudioError("audio-resume", error));
  }

  function pause() {
    ++playGeneration;
    playing = false;
    lastNow = 0;
    cancelAnimationFrame(raf);
    syncMedia(time);
    markProxyActivity();
    window.parent.postMessage({ type: "video-studio-paused" }, "*");
  }

  function releaseAudio() {
    if (released) return;
    released = true;
    ++playGeneration;
    playing = false;
    cancelAnimationFrame(raf);
    for (const clip of media) clip.pause();
    for (const { source, gain } of audioGraphs.values()) {
      try { source.disconnect(); } catch (error) { reportAudioError("audio-cleanup", error); }
      try { gain.disconnect(); } catch (error) { reportAudioError("audio-cleanup", error); }
    }
    audioGraphs.clear();
    if (audioContext && audioContext.state !== "closed") {
      void audioContext.close().catch((error) => reportAudioError("audio-cleanup", error));
    }
  }

  function updateSoloTracks(trackIds) {
    if (!Array.isArray(trackIds) || !trackIds.every((trackId) => typeof trackId === "string")) return;
    soloTrackIds = new Set(trackIds);
    for (const [clip, graph] of audioGraphs) {
      const volume = effectiveGain(clip);
      if (volume !== undefined) graph.gain.gain.value = volume;
    }
  }

  window.addEventListener("resize", fit);
  window.addEventListener("pagehide", releaseAudio);
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || !event.data || typeof event.data !== "object") return;
    if (event.data.type === "video-studio-proxy-retry" && typeof event.data.asset === "string") {
      let retry = true;
      for (const clip of media) {
        if (decodeURIComponent(clip.dataset.proxyAsset) !== event.data.asset) continue;
        proxyRequests.delete(clip);
        requestVideoProxy(clip, retry, "interactive");
        retry = false;
      }
      return;
    }
    if (event.data.type === "video-studio-proxy-cancel" && typeof event.data.asset === "string") {
      const token = document.querySelector('meta[name="editor-token"]')?.content ?? "";
      void fetch("/api/video-proxy/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Editor-Token": token },
        body: JSON.stringify({ asset: event.data.asset }),
      }).then(() => {
        for (const clip of media) {
          if (decodeURIComponent(clip.dataset.proxyAsset) !== event.data.asset) continue;
          proxyRequests.delete(clip);
          clip.dataset.proxyState = "cancelled";
          if (time >= Number(clip.dataset.start) && time < Number(clip.dataset.start) + Number(clip.dataset.duration)) {
            fallbackToPreviewSource(clip);
          }
        }
        window.parent.postMessage({ type: "video-studio-proxy-state", asset: event.data.asset, state: "cancelled", message: "" }, "*");
      }).catch(() => {});
      return;
    }
    if (event.data.type === "video-studio-seek") seek(Number(event.data.frame) / fps);
    if (event.data.type === "video-studio-play") play();
    if (event.data.type === "video-studio-pause") pause();
    if (event.data.type === "video-studio-editor-activity") {
      proxySuspended = false;
      markProxyActivity();
    }
    if (event.data.type === "video-studio-proxy-suspend") {
      proxySuspended = true;
      proxyIdleEnabled = false;
      clearTimeout(proxyIdleTimer);
    }
    if (event.data.type === "video-studio-solo") updateSoloTracks(event.data.trackIds);
  });
  fit();
  seek(0, false);
  markProxyActivity();
  window.__videoStudioCaptureFrame = async (frame) => {
    if (!Number.isSafeInteger(frame) || frame < 0) throw new Error("invalid capture frame");
    const waitForMediaEvent = (clip, eventName, ready = () => false) => new Promise((resolve, reject) => {
      const cleanup = () => {
        clip.removeEventListener(eventName, onReady);
        clip.removeEventListener("error", onError);
      };
      const onReady = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(new Error("preview media failed to load")); };
      if (clip.error) return onError();
      clip.addEventListener(eventName, onReady, { once: true });
      clip.addEventListener("error", onError, { once: true });
      if (ready()) onReady();
    });
    const targetTime = Math.min(duration, frame / fps);
    const targetFrame = Math.round(targetTime * fps);
    seek(targetTime, false);
    await Promise.all([
      document.fonts.ready,
      ...clips.filter((clip) => clip.tagName === "IMG" && clip.getAttribute("src"))
        .map((image) => image.decode().catch(() => {})),
      ...media.filter((clip) => {
        if (!(clip instanceof HTMLVideoElement)) return false;
        const startFrame = Math.round(Number(clip.dataset.start) * fps);
        const durationFrames = Math.round(Number(clip.dataset.duration) * fps);
        return targetFrame >= startFrame && targetFrame < startFrame + durationFrames;
      })
        .map(async (clip) => {
          if (clip.readyState < 1) await waitForMediaEvent(clip, "loadedmetadata");
          const startFrame = Math.round(Number(clip.dataset.start) * fps);
          const durationFrames = Math.round(Number(clip.dataset.duration) * fps);
          const offsetFrames = Math.max(0, Math.min(targetFrame - startFrame, durationFrames));
          const nextTime = Number(clip.dataset.mediaStart ?? 0) +
            (offsetFrames * Number(clip.dataset.playbackRate ?? 1)) / fps;
          if (clip.seeking) await waitForMediaEvent(clip, "seeked", () => !clip.seeking);
          if (Math.abs(clip.currentTime - nextTime) > 0.001) {
            const seeked = waitForMediaEvent(clip, "seeked");
            clip.currentTime = nextTime;
            await seeked;
          }
          if (clip.readyState < 2) await waitForMediaEvent(clip, "loadeddata");
        }),
    ]);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  };
})();
</script>`;
