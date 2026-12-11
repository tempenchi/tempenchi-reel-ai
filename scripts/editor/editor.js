import { getTimeline } from "/timeline.mjs";

const elements = Object.fromEntries([
  "app", "project-title", "save-state", "undo-button", "redo-button", "save-button", "sequence-duration", "fps-pill",
  "timeline-scroll", "timeline-content", "timeline-ruler", "timeline-track", "playhead", "preview-stage", "preview-frame",
  "preview-empty", "aspect-select", "play-button", "time-display", "seek-range", "end-display", "preview-status",
  "inspector-empty", "inspector-fields", "move-up", "move-down", "error-banner", "status-message",
  "add-clip-button", "add-clip-dialog", "close-add-clip-dialog", "cancel-add-clip-dialog", "add-clip-asset", "add-clip-duration",
  "add-clip-duration-hint", "add-clip-target", "add-clip-message", "refresh-video-assets", "confirm-add-clip",
].map((id) => [id.replaceAll("-", "_"), document.getElementById(id)]));
const FRAME_BOUNDARY_EPSILON = 1e-6;

const state = {
  plan: null,
  revision: null,
  savedSnapshot: "",
  selectedId: null,
  undo: [],
  redo: [],
  frame: 0,
  durationFrames: 1,
  pixelsPerFrame: 1,
  previewVersion: 0,
  previewTimer: 0,
  trim: null,
  trimGeneration: 0,
  playing: false,
  aspect: "landscape",
  validationError: "",
  videoAssets: null,
  videoAssetsTruncated: false,
  videoAssetsPromise: null,
  addClipPending: false,
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function snapshot() {
  return JSON.stringify(state.plan);
}

function formatTime(frame, fps = state.plan?.fps ?? 30) {
  const wholeSeconds = Math.floor(frame / fps);
  const hours = Math.floor(wholeSeconds / 3600);
  const minutes = Math.floor((wholeSeconds % 3600) / 60);
  const seconds = wholeSeconds % 60;
  const frames = frame % fps;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}:${String(frames).padStart(2, "0")}`;
}

function setStatus(message, kind = "") {
  elements.status_message.textContent = message;
  elements.save_state.className = `save-state ${kind}`.trim();
}

function showError(message, conflict = false) {
  elements.error_banner.replaceChildren();
  const text = document.createElement("span");
  text.textContent = message;
  elements.error_banner.append(text);
  if (conflict) {
    const reload = document.createElement("button");
    reload.className = "small-button";
    reload.type = "button";
    reload.textContent = "最新の計画を読み直す";
    reload.addEventListener("click", () => window.location.reload());
    elements.error_banner.append(document.createTextNode(" "), reload);
  }
  elements.error_banner.hidden = false;
}

function clearError() {
  elements.error_banner.hidden = true;
  elements.error_banner.replaceChildren();
}

function setDirtyState() {
  const dirty = snapshot() !== state.savedSnapshot;
  elements.save_button.disabled = !dirty || Boolean(state.validationError);
  setStatus(dirty ? "未保存の変更があります" : "すべて保存済み", dirty ? "dirty" : "saved");
  elements.save_state.textContent = dirty ? "未保存" : "保存済み";
}

function textElement(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setFrame(frame) {
  state.frame = Math.max(0, Math.min(state.durationFrames, Math.round(frame)));
  elements.seek_range.value = String(state.frame);
  elements.time_display.textContent = formatTime(state.frame);
  const x = 12 + state.frame * state.pixelsPerFrame;
  elements.playhead.style.left = `${x}px`;
  if (elements.preview_frame.contentWindow) {
    elements.preview_frame.contentWindow.postMessage({ type: "video-studio-seek", frame: state.frame }, "*");
  }
}

function renderTimeline() {
  const timeline = getTimeline(state.plan);
  state.durationFrames = timeline.durationFrames;
  const seconds = timeline.durationFrames / state.plan.fps;
  state.pixelsPerFrame = Math.max(0.08, Math.min(1.5, 900 / Math.max(1, timeline.durationFrames)));
  const width = Math.max(720, Math.ceil(timeline.durationFrames * state.pixelsPerFrame) + 24);
  const rulerStepSeconds = Math.max(1, Math.ceil(seconds / 8));
  const stepMagnitude = 10 ** Math.floor(Math.log10(rulerStepSeconds));
  const normalized = rulerStepSeconds / stepMagnitude;
  const niceStepSeconds = (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10) * stepMagnitude;
  const rulerStepFrames = niceStepSeconds * state.plan.fps;
  const tickPercent = (rulerStepFrames * state.pixelsPerFrame / width) * 100;
  elements.timeline_content.style.width = `${width}px`;
  elements.timeline_ruler.style.setProperty("--tick", `${tickPercent}%`);
  elements.timeline_track.style.width = `${width - 24}px`;
  elements.timeline_track.style.setProperty("--tick", `${tickPercent}%`);
  elements.timeline_ruler.replaceChildren();
  for (let frame = 0; frame <= timeline.durationFrames; frame += rulerStepFrames) {
    const label = textElement("span", "ruler-label", formatTime(frame).slice(0, 8));
    label.style.left = `${12 + frame * state.pixelsPerFrame}px`;
    elements.timeline_ruler.append(label);
  }
  elements.timeline_track.replaceChildren();
  for (const [index, scene] of timeline.scenes.entries()) {
    const block = textElement("button", `scene-block${scene.id === state.selectedId ? " selected" : ""}${scene.type === "image" ? " is-image" : ""}`);
    block.type = "button";
    block.style.left = `${scene.startFrame * state.pixelsPerFrame}px`;
    block.style.width = `${scene.durationFrames * state.pixelsPerFrame}px`;
    block.title = `${scene.id} · ${formatTime(scene.startFrame)}–${formatTime(scene.endFrame)}`;
    const number = textElement("span", "scene-number", `${String(index + 1).padStart(2, "0")} / ${scene.type === "image" ? "STILL" : "VIDEO"}`);
    const name = textElement("span", "scene-name", scene.id);
    const length = textElement("span", "scene-length", `${(scene.durationFrames / state.plan.fps).toFixed(2)}s`);
    block.append(number, name, length);
    block.addEventListener("click", () => {
      state.selectedId = scene.id;
      renderAll();
      setFrame(scene.startFrame);
    });
    elements.timeline_track.append(block);
    const transition = scene.transitionOut ?? { type: "cut", durationFrames: 0 };
    if (transition.type === "crossfade" && transition.durationFrames > 0) {
      const mark = textElement("span", "transition-mark");
      mark.style.left = `${(scene.endFrame - transition.durationFrames) * state.pixelsPerFrame}px`;
      mark.style.width = `${transition.durationFrames * state.pixelsPerFrame}px`;
      elements.timeline_track.append(mark);
    }
  }
  elements.playhead.style.left = `${12 + state.frame * state.pixelsPerFrame}px`;
  elements.seek_range.max = String(timeline.durationFrames);
  elements.end_display.textContent = formatTime(timeline.durationFrames);
  elements.sequence_duration.textContent = `${(timeline.durationFrames / state.plan.fps).toFixed(2)} sec`;
  elements.fps_pill.textContent = `${state.plan.fps} fps`;
  elements.timeline_content.style.minWidth = `${width}px`;
}

function inputField(labelText, type, value, onChange, options = {}) {
  const wrapper = textElement("label", `field${options.wide ? " wide" : ""}`);
  const label = textElement("span", "", labelText);
  const input = document.createElement(type === "select" ? "select" : type === "textarea" ? "textarea" : "input");
  if (type !== "select" && type !== "textarea") input.type = type;
  if (type === "select") {
    for (const [optionValue, optionText] of options.choices) {
      const option = document.createElement("option");
      option.value = optionValue;
      option.textContent = optionText;
      input.append(option);
    }
  }
  input.value = String(value ?? "");
  if (options.min !== undefined) input.min = String(options.min);
  if (options.max !== undefined) input.max = String(options.max);
  if (options.step !== undefined) input.step = String(options.step);
  input.addEventListener("change", () => onChange(input.value));
  wrapper.append(label, input);
  if (options.hint) wrapper.append(textElement("span", "field-hint", options.hint));
  return wrapper;
}

function applyEdit(change, label) {
  closeTrim();
  const before = clone(state.plan);
  change(state.plan);
  if (JSON.stringify(before) === JSON.stringify(state.plan)) return;
  state.undo.push(before);
  if (state.undo.length > 100) state.undo.shift();
  state.redo = [];
  clearError();
  renderAll();
  setStatus(`${label} · 未保存`, "dirty");
  schedulePreview();
}

async function loadVideoAssets(refresh = false) {
  if (!state.videoAssetsPromise) {
    state.videoAssetsPromise = (async () => {
      const url = refresh ? "/api/assets?refresh=1" : "/api/assets";
      const response = await fetch(url, {
        cache: "no-store",
        headers: { "X-Editor-Token": window.EDITOR_TOKEN },
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "動画素材を読み込めません");
      if (!Array.isArray(result.assets)) throw new Error("動画素材の一覧形式が不正です");
      state.videoAssets = result.assets.filter((asset) =>
        typeof asset.asset === "string"
        && Number.isFinite(asset.durationSeconds)
        && asset.durationSeconds > 0,
      ).map((asset) => ({
        ...asset,
        maxDurationFrames: Math.floor(asset.durationSeconds * state.plan.fps + 1e-7),
      })).filter((asset) => Number.isSafeInteger(asset.maxDurationFrames) && asset.maxDurationFrames > 0);
      state.videoAssetsTruncated = result.truncated === true;
      return { assets: state.videoAssets, truncated: state.videoAssetsTruncated };
    })();
  }
  const request = state.videoAssetsPromise;
  try {
    return await request;
  } catch (error) {
    throw error;
  } finally {
    if (state.videoAssetsPromise === request) state.videoAssetsPromise = null;
  }
}

function selectedVideoAsset() {
  return state.videoAssets?.find((asset) => asset.asset === elements.add_clip_asset.value);
}

function validateAddClipDuration() {
  const asset = selectedVideoAsset();
  const durationFrames = Number(elements.add_clip_duration.value);
  const valid = asset && Number.isSafeInteger(durationFrames) && durationFrames >= 1 && durationFrames <= asset.maxDurationFrames;
  elements.add_clip_duration.setCustomValidity(valid ? "" : asset ? `1〜${asset.maxDurationFrames} framesで指定してください。` : "動画素材を選択してください。");
  elements.confirm_add_clip.disabled = !valid;
  return Boolean(valid);
}

function setAddClipMessage(message, isError = false) {
  elements.add_clip_message.textContent = message;
  elements.add_clip_message.classList.toggle("error", isError);
}

function updateAddClipDuration() {
  const asset = selectedVideoAsset();
  elements.add_clip_duration.disabled = !asset;
  elements.confirm_add_clip.disabled = !asset;
  if (!asset) {
    elements.add_clip_duration.value = "";
    elements.add_clip_duration.removeAttribute("max");
    elements.add_clip_duration_hint.textContent = "素材を選ぶと使用可能な最大尺を表示します。";
    return;
  }
  elements.add_clip_duration.max = String(asset.maxDurationFrames);
  elements.add_clip_duration.value = String(asset.maxDurationFrames);
  elements.add_clip_duration_hint.textContent = `素材尺 ${(asset.durationSeconds).toFixed(2)} 秒 · 最大 ${asset.maxDurationFrames} frames`;
  validateAddClipDuration();
}

function setAddClipPending(pending) {
  state.addClipPending = pending;
  elements.add_clip_button.disabled = pending || !state.plan;
  elements.add_clip_asset.disabled = pending || !state.videoAssets?.length;
  elements.add_clip_duration.disabled = pending || !selectedVideoAsset();
  elements.refresh_video_assets.disabled = pending;
  elements.confirm_add_clip.textContent = pending ? "検証中…" : "クリップを追加";
  if (pending) elements.confirm_add_clip.disabled = true;
  else validateAddClipDuration();
}

async function openAddClipDialog() {
  if (!state.plan || state.addClipPending) return;
  elements.add_clip_dialog.showModal();
  elements.add_clip_asset.disabled = true;
  elements.add_clip_duration.disabled = true;
  elements.refresh_video_assets.disabled = true;
  elements.confirm_add_clip.disabled = true;
  setAddClipMessage("素材一覧を読み込んでいます…");
  const selectedIndex = state.plan.scenes.findIndex((scene) => scene.id === state.selectedId);
  elements.add_clip_target.textContent = selectedIndex >= 0
    ? `「${state.plan.scenes[selectedIndex].id}」の後ろに追加します。`
    : "タイムラインの末尾に追加します。";

  try {
    const result = await loadVideoAssets();
    if (!elements.add_clip_dialog.open) return;
    renderVideoAssets(result);
  } catch (error) {
    if (elements.add_clip_dialog.open) setAddClipMessage(error.message, true);
  } finally {
    if (elements.add_clip_dialog.open) elements.refresh_video_assets.disabled = false;
  }
}

function renderVideoAssets(result) {
  const previousAsset = elements.add_clip_asset.value;
  const previousDuration = Number(elements.add_clip_duration.value);
  const assets = result.assets;
  elements.add_clip_asset.replaceChildren();
  for (const asset of assets) {
    const option = document.createElement("option");
    option.value = asset.asset;
    option.textContent = `${asset.asset} · ${asset.durationSeconds.toFixed(2)} 秒`;
    elements.add_clip_asset.append(option);
  }
  if (assets.length === 0) {
    elements.add_clip_asset.disabled = true;
    elements.add_clip_duration.disabled = true;
    elements.confirm_add_clip.disabled = true;
    setAddClipMessage(result.truncated
      ? "安全上限まで走査しましたが、追加できる動画素材が見つかりませんでした。"
      : "assets/ 内に追加できる動画素材がありません。素材を追加してから一覧を更新してください。");
    return;
  }
  const selection = assets.find((asset) => asset.asset === previousAsset) ?? assets[0];
  elements.add_clip_asset.value = selection.asset;
  elements.add_clip_asset.disabled = false;
  setAddClipMessage(result.truncated
    ? "一覧は安全上限で一部省略されています。必要な素材が見つからない場合は素材一覧を更新してください。"
    : "シーン尺は素材内に収まるフレーム数で指定してください。初期値は素材全体です。");
  updateAddClipDuration();
  if (selection.asset === previousAsset && Number.isSafeInteger(previousDuration) && previousDuration <= selection.maxDurationFrames) {
    elements.add_clip_duration.value = String(previousDuration);
    validateAddClipDuration();
  }
}

async function refreshVideoAssets() {
  if (state.addClipPending) return;
  elements.refresh_video_assets.disabled = true;
  setAddClipMessage("assets/ を再走査しています…");
  try {
    const result = await loadVideoAssets(true);
    if (elements.add_clip_dialog.open) renderVideoAssets(result);
  } catch (error) {
    if (elements.add_clip_dialog.open) setAddClipMessage(error.message, true);
  } finally {
    if (elements.add_clip_dialog.open) elements.refresh_video_assets.disabled = false;
  }
}

async function addVideoClip() {
  if (state.addClipPending) return;
  const asset = selectedVideoAsset();
  if (!asset || !validateAddClipDuration()) {
    elements.add_clip_duration.reportValidity();
    return;
  }
  const durationFrames = Number(elements.add_clip_duration.value);
  const sceneIds = new Set(state.plan.scenes.map((scene) => scene.id));
  let suffix = 1;
  while (sceneIds.has(`clip-${suffix}`)) suffix += 1;
  const newScene = {
    id: `clip-${suffix}`,
    type: "video",
    asset: asset.asset,
    sourceStartFrame: 0,
    durationFrames,
    transitionOut: { type: "cut", durationFrames: 0 },
    framing: { landscape: { x: 0.5, y: 0.5 }, portrait: { x: 0.5, y: 0.5 } },
    hasAudio: false,
  };
  const selectedId = state.selectedId;
  const originalSnapshot = snapshot();
  const candidatePlan = clone(state.plan);
  const freezeImplicitMusicDuration = candidatePlan.audio?.music
    && candidatePlan.audio.music.durationFrames === undefined;
  if (freezeImplicitMusicDuration) {
    candidatePlan.audio.music.durationFrames = getTimeline(state.plan).durationFrames;
  }
  const selectedIndex = candidatePlan.scenes.findIndex((scene) => scene.id === selectedId);
  const insertIndex = selectedIndex >= 0 ? selectedIndex + 1 : candidatePlan.scenes.length;
  candidatePlan.scenes.splice(insertIndex, 0, newScene);
  candidatePlan.scenes.at(-1).transitionOut = { type: "cut", durationFrames: 0 };

  setAddClipPending(true);
  setAddClipMessage("追加前に編集計画を検証しています…");
  try {
    const response = await fetch("/api/validate-plan", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Editor-Token": window.EDITOR_TOKEN },
      body: JSON.stringify({ plan: candidatePlan }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? "追加する編集計画を検証できませんでした");
    if (!elements.add_clip_dialog.open) return;
    if (snapshot() !== originalSnapshot) throw new Error("編集計画が変わったため追加を中止しました。最新の計画を読み直してください。");

    state.selectedId = newScene.id;
    applyEdit((plan) => {
      plan.scenes = candidatePlan.scenes;
      if (freezeImplicitMusicDuration) {
        plan.audio.music.durationFrames = candidatePlan.audio.music.durationFrames;
      }
    }, "動画クリップを追加");
    const added = getTimeline(state.plan).scenes.find((scene) => scene.id === newScene.id);
    if (added) setFrame(added.startFrame);
    elements.add_clip_dialog.close();
  } catch (error) {
    if (elements.add_clip_dialog.open) setAddClipMessage(`追加前の検証に失敗しました: ${error.message}`, true);
  } finally {
    setAddClipPending(false);
  }
}

function setSceneValue(change, label) {
  const sceneId = state.selectedId;
  applyEdit((plan) => change(plan.scenes.find((scene) => scene.id === sceneId)), label);
}

function editorAssetUrl(asset) {
  return `/${asset.split("/").map((segment) => encodeURIComponent(segment)).join("/")}`;
}

function closeTrim() {
  const trim = state.trim;
  if (!trim) return;
  state.trim = null;
  state.trimGeneration += 1;
  trim.video.pause();
  trim.video.removeAttribute("src");
  trim.video.load();
  trim.panel.remove();
}

function trimIsCurrent(trim) {
  return state.trim === trim
    && trim.generation === state.trimGeneration
    && state.selectedId === trim.sceneId
    && state.plan?.scenes.some((scene) => scene.id === trim.sceneId);
}

function sourceFrameAtTime(seconds, fps) {
  const framePosition = seconds * fps;
  // Ignore tiny floating-point drift at exact boundaries without rounding up times inside a frame.
  return Math.max(0, Math.floor(framePosition + FRAME_BOUNDARY_EPSILON));
}

function sourceEndFrameExclusive(seconds, fps) {
  return Math.max(0, Math.ceil(seconds * fps - FRAME_BOUNDARY_EPSILON));
}

function currentTrimSourceFrame(trim) {
  const lastFrame = Math.max(0, trim.maxOutFrame - 1);
  return Math.min(lastFrame, sourceFrameAtTime(trim.video.currentTime, state.plan.fps));
}

function trimRangeError(scene, inFrame, outFrame, maxOutFrame) {
  if (!Number.isInteger(inFrame) || !Number.isInteger(outFrame) || inFrame < 0 || outFrame <= inFrame) {
    return "開始点と終了点を確認してください。終了点は開始点より後に指定します。";
  }
  if (outFrame > maxOutFrame) return "終了点が素材の最後を超えています。素材内で指定してください。";
  const durationFrames = outFrame - inFrame;
  const caption = (scene.captions ?? []).find((item) => item.startFrame + item.durationFrames > durationFrames);
  if (caption) return `字幕「${caption.text}」が新しいシーン尺の範囲外になるため適用できません。字幕の位置または終了点を調整してください。`;
  const layer = (scene.layers ?? []).find((item) => (item.startFrame ?? 0) + item.durationFrames > durationFrames);
  if (layer) return `レイヤー「${layer.id}」が新しいシーン尺の範囲外になるため適用できません。レイヤーの位置または終了点を調整してください。`;
  if (scene.zoom && scene.zoom.durationFrames > durationFrames) {
    return "ズーム尺が新しいシーン尺を超えるため適用できません。先にズーム尺を短くしてください。";
  }
  const transition = scene.transitionOut ?? { type: "cut", durationFrames: 0 };
  if (transition.type !== "cut" && transition.durationFrames >= durationFrames) {
    return "切り替え尺が新しいシーン尺以上になるため適用できません。先に切り替え尺を短くしてください。";
  }
  const sceneIndex = state.plan.scenes.findIndex((item) => item.id === scene.id);
  const incoming = sceneIndex > 0 ? state.plan.scenes[sceneIndex - 1].transitionOut : null;
  if (incoming?.type === "crossfade" && incoming.durationFrames >= durationFrames) {
    return "前のシーンとのクロスフェード尺が新しいシーン尺以上になるため適用できません。先にクロスフェードを短くしてください。";
  }
  const candidate = clone(state.plan);
  const candidateScene = candidate.scenes.find((item) => item.id === scene.id);
  candidateScene.sourceStartFrame = inFrame;
  candidateScene.durationFrames = durationFrames;
  const totalFrames = getTimeline(candidate).durationFrames;
  const audio = candidate.audio ?? {};
  const exceedsTimeline = (track, defaultDuration) => track
    && (track.startFrame ?? 0) + (track.durationFrames ?? defaultDuration) > totalFrames;
  if (exceedsTimeline(audio.music, totalFrames)) return "素材範囲の変更で作品尺が短くなり、BGMが作品尺を超えるため適用できません。先にBGMの範囲を調整してください。";
  if (exceedsTimeline(audio.voice, totalFrames)) return "素材範囲の変更で作品尺が短くなり、ナレーションが作品尺を超えるため適用できません。先にナレーションの範囲を調整してください。";
  if ((audio.sfx ?? []).some((track) => exceedsTimeline(track, 0))) return "素材範囲の変更で作品尺が短くなり、効果音が作品尺を超えるため適用できません。先に効果音の範囲を調整してください。";
  return "";
}

function updateTrimUi(trim) {
  if (!trimIsCurrent(trim)) return;
  const fps = state.plan.fps;
  const currentFrame = trim.metadataLoaded ? currentTrimSourceFrame(trim) : null;
  trim.inValue.textContent = `${trim.inFrame} f · ${formatTime(trim.inFrame, fps)}`;
  trim.outValue.textContent = `${trim.outFrame} f · ${formatTime(trim.outFrame, fps)}`;
  trim.positionValue.textContent = trim.metadataLoaded
    ? `${currentFrame} f · ${formatTime(currentFrame, fps)}`
    : "—";

  let message = "";
  if (trim.mediaError) message = "素材を動画プレビューで開けませんでした。対応形式と素材ファイルを確認してください。";
  else if (!trim.metadataLoaded) message = "素材の動画情報を読み込んでいます…";
  else if (trim.pendingSeek || trim.video.seeking) message = "シーク完了を待っています…";
  else message = trimRangeError(trim.scene, trim.inFrame, trim.outFrame, trim.maxOutFrame);
  trim.message.textContent = message || "この範囲をプレビューと編集計画に適用できます。";
  trim.message.classList.toggle("is-error", Boolean(message));

  const canUseVideo = trim.metadataLoaded && !trim.mediaError && !trim.pendingSeek && !trim.video.seeking;
  trim.stepBack.disabled = !canUseVideo;
  trim.stepForward.disabled = !canUseVideo;
  trim.markIn.disabled = !canUseVideo;
  trim.markOut.disabled = !canUseVideo;
  trim.apply.disabled = !canUseVideo || Boolean(trimRangeError(trim.scene, trim.inFrame, trim.outFrame, trim.maxOutFrame));
}

function seekTrimVideo(trim, frame) {
  if (!trimIsCurrent(trim) || !trim.metadataLoaded || trim.mediaError) return;
  const lastFrame = Math.max(0, trim.maxOutFrame - 1);
  const targetFrame = Math.max(0, Math.min(lastFrame, Math.round(frame)));
  const targetTime = targetFrame / state.plan.fps;
  if (currentTrimSourceFrame(trim) === targetFrame && !trim.pendingSeek && !trim.video.seeking) {
    trim.pendingSeek = false;
    updateTrimUi(trim);
    return;
  }
  trim.pendingSeek = true;
  updateTrimUi(trim);
  try {
    trim.video.currentTime = targetTime;
  } catch {
    trim.pendingSeek = false;
    trim.message.textContent = "この位置へシークできませんでした。別の位置を選んでください。";
    trim.message.classList.add("is-error");
    updateTrimUi(trim);
  }
}

function openTrim(scene) {
  closeTrim();
  const generation = ++state.trimGeneration;
  const panel = textElement("div", "source-trim");
  const video = document.createElement("video");
  video.className = "source-trim-video";
  video.controls = true;
  video.preload = "metadata";
  video.playsInline = true;
  video.setAttribute("aria-label", `${scene.id} の素材プレビュー`);

  const positionRow = textElement("div", "source-trim-position");
  positionRow.append(textElement("span", "", "再生位置"));
  const positionValue = textElement("output", "", "—");
  positionRow.append(positionValue);

  const stepControls = textElement("div", "source-trim-step-controls");
  const stepBack = textElement("button", "small-button", "−1 フレーム");
  stepBack.type = "button";
  const stepForward = textElement("button", "small-button", "+1 フレーム");
  stepForward.type = "button";
  stepControls.append(stepBack, stepForward);

  const endpoints = textElement("div", "source-trim-endpoints");
  const inCard = textElement("div", "source-trim-endpoint");
  const inValue = textElement("output", "", "—");
  const markIn = textElement("button", "small-button", "この位置を開始点にする");
  markIn.type = "button";
  inCard.append(textElement("span", "section-label", "IN · 含む"), inValue, markIn);
  const outCard = textElement("div", "source-trim-endpoint");
  const outValue = textElement("output", "", "—");
  const markOut = textElement("button", "small-button", "このフレームの次を終了点にする");
  markOut.type = "button";
  outCard.append(textElement("span", "section-label", "OUT · 含まない"), outValue, markOut);
  endpoints.append(inCard, outCard);

  const message = textElement("p", "source-trim-message", "素材の動画情報を読み込んでいます…");
  message.setAttribute("aria-live", "polite");
  const apply = textElement("button", "button primary source-trim-apply", "範囲を適用");
  apply.type = "button";
  panel.append(video, positionRow, stepControls, endpoints, message, apply);

  const trim = {
    sceneId: scene.id,
    scene,
    generation,
    panel,
    video,
    inFrame: scene.sourceStartFrame ?? 0,
    outFrame: (scene.sourceStartFrame ?? 0) + scene.durationFrames,
    maxOutFrame: 0,
    metadataLoaded: false,
    mediaError: false,
    pendingSeek: false,
    positionValue,
    inValue,
    outValue,
    message,
    stepBack,
    stepForward,
    markIn,
    markOut,
    apply,
  };
  state.trim = trim;

  stepBack.addEventListener("click", () => {
    video.pause();
    seekTrimVideo(trim, currentTrimSourceFrame(trim) - 1);
  });
  stepForward.addEventListener("click", () => {
    video.pause();
    seekTrimVideo(trim, currentTrimSourceFrame(trim) + 1);
  });
  markIn.addEventListener("click", () => {
    if (!trimIsCurrent(trim) || trim.pendingSeek || video.seeking) return;
    const frame = currentTrimSourceFrame(trim);
    if (frame >= trim.outFrame) {
      trim.message.textContent = "開始点は終了点より前にしてください。";
      trim.message.classList.add("is-error");
      return;
    }
    trim.inFrame = frame;
    updateTrimUi(trim);
  });
  markOut.addEventListener("click", () => {
    if (!trimIsCurrent(trim) || trim.pendingSeek || video.seeking) return;
    const currentFrame = currentTrimSourceFrame(trim);
    trim.outFrame = Math.min(trim.maxOutFrame, currentFrame + 1);
    updateTrimUi(trim);
  });
  apply.addEventListener("click", () => {
    if (!trimIsCurrent(trim) || !trim.metadataLoaded || trim.pendingSeek || video.seeking || trim.mediaError) return;
    const currentScene = state.plan.scenes.find((item) => item.id === trim.sceneId);
    const error = currentScene && trimRangeError(currentScene, trim.inFrame, trim.outFrame, trim.maxOutFrame);
    if (!currentScene || error) {
      trim.message.textContent = error || "対象のクリップが見つかりません。";
      trim.message.classList.add("is-error");
      updateTrimUi(trim);
      return;
    }
    const inFrame = trim.inFrame;
    const durationFrames = trim.outFrame - trim.inFrame;
    closeTrim();
    applyEdit((plan) => {
      const target = plan.scenes.find((item) => item.id === trim.sceneId);
      target.sourceStartFrame = inFrame;
      target.durationFrames = durationFrames;
    }, "素材範囲を変更");
  });

  video.addEventListener("loadedmetadata", () => {
    if (!trimIsCurrent(trim)) return;
    if (!Number.isFinite(video.duration) || video.duration <= 0) {
      trim.mediaError = true;
      updateTrimUi(trim);
      return;
    }
    trim.metadataLoaded = true;
    trim.maxOutFrame = sourceEndFrameExclusive(video.duration, state.plan.fps);
    seekTrimVideo(trim, trim.inFrame < trim.maxOutFrame ? trim.inFrame : 0);
    updateTrimUi(trim);
  });
  video.addEventListener("seeking", () => {
    if (!trimIsCurrent(trim)) return;
    trim.pendingSeek = true;
    updateTrimUi(trim);
  });
  video.addEventListener("seeked", () => {
    if (!trimIsCurrent(trim) || video.seeking) return;
    trim.pendingSeek = false;
    updateTrimUi(trim);
  });
  video.addEventListener("timeupdate", () => updateTrimUi(trim));
  video.addEventListener("error", () => {
    if (!trimIsCurrent(trim)) return;
    trim.mediaError = true;
    trim.pendingSeek = false;
    updateTrimUi(trim);
  });
  video.src = editorAssetUrl(scene.asset);
  updateTrimUi(trim);
}

function renderInspector() {
  const sceneIndex = state.plan.scenes.findIndex((scene) => scene.id === state.selectedId);
  const scene = state.plan.scenes[sceneIndex];
  if (state.trim && (!scene || scene.id !== state.trim.sceneId)) closeTrim();
  elements.inspector_empty.hidden = Boolean(scene);
  elements.inspector_fields.hidden = !scene;
  elements.inspector_fields.replaceChildren();
  elements.move_up.disabled = !scene || sceneIndex <= 0;
  elements.move_down.disabled = !scene || sceneIndex >= state.plan.scenes.length - 1;
  if (!scene) return;

  const start = getTimeline(state.plan).scenes[sceneIndex].startFrame;
  const summary = textElement("div", "clip-summary");
  summary.append(textElement("strong", "", scene.id), textElement("span", "", `${scene.type.toUpperCase()} · ${formatTime(start)}`));
  elements.inspector_fields.append(summary);

  const fields = textElement("div", "field-grid");
  const durationSeconds = scene.durationFrames / state.plan.fps;
  if (scene.type === "video") {
    fields.append(inputField("素材の開始位置 · frames", "number", scene.sourceStartFrame ?? 0, (value) => {
      const frames = Math.max(0, Math.round(Number(value)));
      setSceneValue((target) => { target.sourceStartFrame = frames; }, "素材inを変更");
    }, { min: 0, step: 1, hint: `約 ${((scene.sourceStartFrame ?? 0) / state.plan.fps).toFixed(2)} 秒` }));
  }
  fields.append(inputField("シーン尺 · frames", "number", scene.durationFrames, (value) => {
    const frames = Math.max(1, Math.round(Number(value)));
    setSceneValue((target) => { target.durationFrames = frames; }, "シーン尺を変更");
  }, { min: 1, step: 1, hint: `${durationSeconds.toFixed(2)} 秒` }));
  fields.append(inputField("シーン尺 · seconds", "number", durationSeconds.toFixed(3), (value) => {
    const frames = Math.max(1, Math.round(Number(value) * state.plan.fps));
    setSceneValue((target) => { target.durationFrames = frames; }, "シーン尺を変更");
  }, { min: 1 / state.plan.fps, step: (1 / state.plan.fps).toFixed(4), hint: `1フレーム = ${(1 / state.plan.fps).toFixed(4)} 秒` }));
  fields.append(inputField("切り替え", "select", scene.transitionOut?.type ?? "cut", (value) => {
    setSceneValue((target) => {
      const durationFrames = value === "cut" ? 0 : Math.min(target.transitionOut?.durationFrames ?? 12, target.durationFrames - 1);
      target.transitionOut = { type: value, durationFrames: value === "cut" ? 0 : Math.max(1, durationFrames) };
    }, "切り替えを変更");
  }, { choices: sceneIndex === state.plan.scenes.length - 1 ? [["cut", "カット"]] : [["cut", "カット"], ["crossfade", "クロスフェード"], ["dip", "dip"]] }));
  const transitionDuration = scene.transitionOut?.durationFrames ?? 0;
  const transitionInput = inputField("切り替え尺 · frames", "number", transitionDuration, (value) => {
    const frames = Math.max(0, Math.round(Number(value)));
    setSceneValue((target) => { target.transitionOut.durationFrames = frames; }, "切り替え尺を変更");
  }, { min: scene.transitionOut?.type === "cut" ? 0 : 1, max: Math.max(1, scene.durationFrames - 1), step: 1 });
  const transitionSelect = transitionInput.querySelector("input");
  if (transitionSelect) transitionSelect.disabled = (scene.transitionOut?.type ?? "cut") === "cut" || sceneIndex === state.plan.scenes.length - 1;
  fields.append(transitionInput);
  elements.inspector_fields.append(fields);
  if (scene.type === "video") {
    const trimHeader = textElement("div", "section-head");
    trimHeader.append(textElement("span", "section-label", "素材の範囲"));
    const trimToggle = textElement("button", "small-button", state.trim?.sceneId === scene.id ? "トリムを閉じる" : "映像で開始・終了点を指定");
    trimToggle.type = "button";
    trimToggle.addEventListener("click", () => {
      if (state.trim?.sceneId === scene.id) closeTrim();
      else openTrim(scene);
      renderInspector();
    });
    trimHeader.append(trimToggle);
    elements.inspector_fields.append(trimHeader);
    if (state.trim?.sceneId === scene.id) elements.inspector_fields.append(state.trim.panel);
  }

  const zoomSection = textElement("div", "section-head");
  zoomSection.append(textElement("span", "section-label", "CAMERA ZOOM"));
  const zoomToggle = document.createElement("input");
  zoomToggle.type = "checkbox";
  zoomToggle.checked = Boolean(scene.zoom);
  zoomToggle.setAttribute("aria-label", "ズームを有効にする");
  zoomToggle.addEventListener("change", () => setSceneValue((target) => {
    if (zoomToggle.checked) target.zoom = { from: 1, to: 1.06, durationFrames: Math.min(30, target.durationFrames) };
    else delete target.zoom;
  }, "ズームを変更"));
  zoomSection.append(zoomToggle);
  elements.inspector_fields.append(zoomSection);
  if (scene.zoom) {
    const zoomGrid = textElement("div", "field-grid");
    zoomGrid.append(inputField("開始倍率", "number", scene.zoom.from, (value) => setSceneValue((target) => { target.zoom.from = Number(value); }, "ズームを変更"), { min: 1, max: 2, step: 0.01 }));
    zoomGrid.append(inputField("終了倍率", "number", scene.zoom.to, (value) => setSceneValue((target) => { target.zoom.to = Number(value); }, "ズームを変更"), { min: 1, max: 2, step: 0.01 }));
    zoomGrid.append(inputField("ズーム尺 · frames", "number", scene.zoom.durationFrames, (value) => setSceneValue((target) => { target.zoom.durationFrames = Math.round(Number(value)); }, "ズームを変更"), { min: 1, max: scene.durationFrames, step: 1 }));
    elements.inspector_fields.append(zoomGrid);
  }

  const speakers = Object.entries(state.plan.captionSpeakers ?? {});
  const speakerHeader = textElement("div", "section-head");
  speakerHeader.append(textElement("span", "section-label", `CAPTION SPEAKERS · ${speakers.length}`));
  const addSpeaker = textElement("button", "small-button", "+ 話者");
  addSpeaker.type = "button";
  addSpeaker.addEventListener("click", () => applyEdit((plan) => {
    plan.captionSpeakers ??= {};
    let suffix = 1;
    while (Object.hasOwn(plan.captionSpeakers, `speaker-${suffix}`)) suffix += 1;
    plan.captionSpeakers[`speaker-${suffix}`] = { label: `話者${suffix}`, color: "#65C7F7" };
  }, "字幕話者を追加"));
  speakerHeader.append(addSpeaker);
  elements.inspector_fields.append(speakerHeader);
  elements.inspector_fields.append(textElement("p", "speaker-help", "文字色とのコントラストが高い、不透明な暗色・明色の背景から自動選択します。"));
  for (const [speakerId, speaker] of speakers) {
    const row = textElement("div", "speaker-row");
    row.append(textElement("code", "speaker-id", speakerId));
    const labelInput = document.createElement("input");
    labelInput.type = "text";
    labelInput.value = speaker.label;
    labelInput.setAttribute("aria-label", `${speakerId}の表示名`);
    labelInput.addEventListener("change", () => applyEdit((plan) => {
      plan.captionSpeakers[speakerId].label = labelInput.value;
    }, "字幕話者名を変更"));
    const colorInput = document.createElement("input");
    colorInput.type = "color";
    colorInput.value = speaker.color;
    colorInput.title = "字幕色 · #RRGGBB";
    colorInput.setAttribute("aria-label", `${speakerId}の字幕色`);
    colorInput.addEventListener("change", () => applyEdit((plan) => {
      plan.captionSpeakers[speakerId].color = colorInput.value.toUpperCase();
    }, "字幕話者色を変更"));
    const removeSpeaker = textElement("button", "caption-delete", "×");
    removeSpeaker.type = "button";
    removeSpeaker.title = "話者を削除し、割り当て済み字幕を既定色に戻す";
    removeSpeaker.setAttribute("aria-label", `${speakerId}を削除`);
    removeSpeaker.addEventListener("click", () => applyEdit((plan) => {
      delete plan.captionSpeakers[speakerId];
      if (Object.keys(plan.captionSpeakers).length === 0) delete plan.captionSpeakers;
      for (const item of plan.scenes) {
        for (const caption of item.captions ?? []) {
          if (caption.speaker === speakerId) delete caption.speaker;
        }
      }
    }, "字幕話者を削除"));
    row.append(labelInput, colorInput, removeSpeaker);
    elements.inspector_fields.append(row);
  }

  const captionHeader = textElement("div", "section-head");
  captionHeader.append(textElement("span", "section-label", `CAPTIONS · ${(scene.captions ?? []).length}`));
  const addCaption = textElement("button", "small-button", "+ 字幕を追加");
  addCaption.type = "button";
  addCaption.addEventListener("click", () => applyEdit((plan) => {
    const target = plan.scenes.find((item) => item.id === state.selectedId);
    target.captions ??= [];
    target.captions.push({ text: "新しい字幕", startFrame: 0, durationFrames: Math.min(90, target.durationFrames) });
  }, "字幕を追加"));
  captionHeader.append(addCaption);
  elements.inspector_fields.append(captionHeader);
  for (const [captionIndex, caption] of (scene.captions ?? []).entries()) {
    const row = textElement("div", "caption-row");
    const captionText = document.createElement("input");
    captionText.type = "text";
    captionText.value = caption.text;
    captionText.setAttribute("aria-label", `字幕${captionIndex + 1}の文`);
    captionText.addEventListener("change", () => setSceneValue((target) => { target.captions[captionIndex].text = captionText.value; }, "字幕を変更"));
    const captionSpeaker = document.createElement("select");
    captionSpeaker.setAttribute("aria-label", `字幕${captionIndex + 1}の話者`);
    const defaultSpeaker = document.createElement("option");
    defaultSpeaker.value = "";
    defaultSpeaker.textContent = "既定色";
    captionSpeaker.append(defaultSpeaker);
    for (const [speakerId, speaker] of speakers) {
      const option = document.createElement("option");
      option.value = speakerId;
      option.textContent = speaker.label;
      captionSpeaker.append(option);
    }
    captionSpeaker.value = caption.speaker ?? "";
    captionSpeaker.addEventListener("change", () => setSceneValue((target) => {
      if (captionSpeaker.value) target.captions[captionIndex].speaker = captionSpeaker.value;
      else delete target.captions[captionIndex].speaker;
    }, "字幕話者を変更"));
    const captionStart = document.createElement("input");
    captionStart.type = "number";
    captionStart.min = "0";
    captionStart.step = "1";
    captionStart.value = String(caption.startFrame);
    captionStart.title = "シーン内の表示開始フレーム";
    captionStart.setAttribute("aria-label", `字幕${captionIndex + 1}の開始フレーム`);
    captionStart.addEventListener("change", () => setSceneValue((target) => { target.captions[captionIndex].startFrame = Math.max(0, Math.round(Number(captionStart.value))); }, "字幕位置を変更"));
    const captionDuration = document.createElement("input");
    captionDuration.type = "number";
    captionDuration.min = "1";
    captionDuration.step = "1";
    captionDuration.value = String(caption.durationFrames);
    captionDuration.title = "字幕の表示フレーム数";
    captionDuration.setAttribute("aria-label", `字幕${captionIndex + 1}の表示尺`);
    captionDuration.addEventListener("change", () => setSceneValue((target) => { target.captions[captionIndex].durationFrames = Math.max(1, Math.round(Number(captionDuration.value))); }, "字幕尺を変更"));
    const remove = textElement("button", "caption-delete", "×");
    remove.type = "button";
    remove.title = "字幕を削除";
    remove.addEventListener("click", () => setSceneValue((target) => { target.captions.splice(captionIndex, 1); }, "字幕を削除"));
    row.append(captionText, captionSpeaker, captionStart, captionDuration, remove);
    elements.inspector_fields.append(row);
  }
  elements.inspector_fields.append(textElement("p", "help-copy", "字幕の開始・尺とlayerの表示範囲はシーン内フレームです。短縮により範囲外になる項目はエラーに表示されます。"));
}

function renderAll() {
  if (!state.plan) return;
  const timeline = getTimeline(state.plan);
  state.durationFrames = timeline.durationFrames;
  elements.project_title.textContent = state.plan.title ?? state.plan.id;
  elements.aspect_select.value = state.aspect;
  elements.preview_stage.className = `preview-stage ${state.aspect}`;
  elements.add_clip_button.disabled = state.addClipPending;
  renderTimeline();
  renderInspector();
  elements.undo_button.disabled = state.undo.length === 0;
  elements.redo_button.disabled = state.redo.length === 0;
  elements.play_button.disabled = !elements.preview_frame.contentWindow;
  elements.seek_range.disabled = !elements.preview_frame.contentWindow;
  setDirtyState();
}

async function requestPreview() {
  if (!state.plan) return;
  const version = ++state.previewVersion;
  elements.preview_status.textContent = "プレビューを更新しています…";
  try {
    const response = await fetch("/api/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Editor-Token": window.EDITOR_TOKEN },
      body: JSON.stringify({ plan: state.plan, aspect: state.aspect }),
    });
    const html = await response.text();
    if (version !== state.previewVersion) return;
    if (!response.ok) throw new Error(JSON.parse(html).error ?? "プレビューを生成できません");
    elements.preview_frame.srcdoc = html;
    elements.preview_frame.hidden = false;
    elements.preview_empty.hidden = true;
    elements.preview_status.textContent = "未保存の変更を含むプレビューです。書き出し前に確認してください。";
    state.validationError = "";
    clearError();
    setDirtyState();
  } catch (error) {
    if (version !== state.previewVersion) return;
    state.validationError = error.message;
    elements.preview_status.textContent = "現在の変更をプレビューできません。入力範囲を確認してください。";
    showError(error.message);
    setDirtyState();
  }
}

function schedulePreview() {
  window.clearTimeout(state.previewTimer);
  state.previewTimer = window.setTimeout(requestPreview, 180);
}

async function save() {
  clearError();
  const submittedPlan = clone(state.plan);
  const submittedSnapshot = JSON.stringify(submittedPlan);
  elements.save_button.disabled = true;
  elements.save_state.textContent = "保存中…";
  setStatus("編集計画を検証して保存しています…", "dirty");
  try {
    const response = await fetch("/api/plan", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Editor-Token": window.EDITOR_TOKEN },
      body: JSON.stringify({ plan: submittedPlan, revision: state.revision }),
    });
    const result = await response.json();
    if (response.status === 409) {
      showError(result.error, true);
      setStatus("他の編集で更新されています", "dirty");
      elements.save_state.textContent = "競合あり";
      return;
    }
    if (!response.ok) throw new Error(result.error ?? "保存できませんでした");
    state.revision = result.revision;
    state.savedSnapshot = submittedSnapshot;
    state.validationError = "";
    setDirtyState();
  } catch (error) {
    showError(error.message);
    setStatus("保存に失敗しました", "dirty");
    elements.save_state.textContent = "保存失敗";
    elements.save_button.disabled = false;
  }
}

async function loadPlan() {
  const response = await fetch("/api/plan", { cache: "no-store" });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? "編集計画を読み込めません");
  state.plan = result.plan;
  state.revision = result.revision;
  state.savedSnapshot = snapshot();
  state.selectedId = state.plan.scenes[0]?.id ?? null;
  elements.app.setAttribute("aria-busy", "false");
  renderAll();
  await requestPreview();
  setFrame(0);
}

function undo() {
  if (state.undo.length === 0) return;
  closeTrim();
  state.redo.push(clone(state.plan));
  state.plan = state.undo.pop();
  if (!state.plan.scenes.some((scene) => scene.id === state.selectedId)) state.selectedId = state.plan.scenes[0]?.id;
  renderAll();
  schedulePreview();
  setStatus("変更を元に戻しました · 未保存", "dirty");
}

function redo() {
  if (state.redo.length === 0) return;
  closeTrim();
  state.undo.push(clone(state.plan));
  state.plan = state.redo.pop();
  renderAll();
  schedulePreview();
  setStatus("変更をやり直しました · 未保存", "dirty");
}

function moveScene(direction) {
  const index = state.plan.scenes.findIndex((scene) => scene.id === state.selectedId);
  const nextIndex = index + direction;
  if (index < 0 || nextIndex < 0 || nextIndex >= state.plan.scenes.length) return;
  applyEdit((plan) => {
    [plan.scenes[index], plan.scenes[nextIndex]] = [plan.scenes[nextIndex], plan.scenes[index]];
    const last = plan.scenes.at(-1);
    last.transitionOut = { type: "cut", durationFrames: 0 };
  }, "シーン順を変更");
}

elements.undo_button.addEventListener("click", undo);
elements.redo_button.addEventListener("click", redo);
elements.save_button.addEventListener("click", save);
elements.add_clip_button.addEventListener("click", openAddClipDialog);
elements.close_add_clip_dialog.addEventListener("click", () => elements.add_clip_dialog.close());
elements.cancel_add_clip_dialog.addEventListener("click", () => elements.add_clip_dialog.close());
elements.add_clip_asset.addEventListener("change", updateAddClipDuration);
elements.add_clip_duration.addEventListener("input", validateAddClipDuration);
elements.refresh_video_assets.addEventListener("click", refreshVideoAssets);
elements.confirm_add_clip.addEventListener("click", addVideoClip);
elements.move_up.addEventListener("click", () => moveScene(-1));
elements.move_down.addEventListener("click", () => moveScene(1));
elements.seek_range.addEventListener("input", () => setFrame(Number(elements.seek_range.value)));
elements.play_button.addEventListener("click", () => {
  state.playing = !state.playing;
  elements.play_button.textContent = state.playing ? "Ⅱ" : "▶";
  elements.play_button.setAttribute("aria-label", state.playing ? "一時停止" : "再生");
  elements.preview_frame.contentWindow?.postMessage({ type: state.playing ? "video-studio-play" : "video-studio-pause" }, "*");
});
elements.aspect_select.addEventListener("change", () => {
  state.aspect = elements.aspect_select.value;
  elements.preview_stage.className = `preview-stage ${state.aspect}`;
  schedulePreview();
});
elements.preview_frame.addEventListener("load", () => {
  state.playing = false;
  elements.play_button.textContent = "▶";
  elements.play_button.disabled = false;
  elements.seek_range.disabled = false;
  elements.preview_frame.contentWindow?.postMessage({ type: "video-studio-seek", frame: state.frame }, "*");
});
window.addEventListener("message", (event) => {
  if (event.source !== elements.preview_frame.contentWindow || !event.data || typeof event.data !== "object") return;
  if (event.data.type === "video-studio-time") {
    state.frame = Math.max(0, Math.min(state.durationFrames, event.data.frame));
    elements.seek_range.value = String(state.frame);
    elements.time_display.textContent = formatTime(state.frame);
    elements.playhead.style.left = `${12 + state.frame * state.pixelsPerFrame}px`;
    if (state.frame >= state.durationFrames) {
      state.playing = false;
      elements.play_button.textContent = "▶";
    }
  }
  if (event.data.type === "video-studio-paused") {
    state.playing = false;
    elements.play_button.textContent = "▶";
  }
  if (event.data.type === "video-studio-audio-error" && typeof event.data.message === "string") {
    state.playing = false;
    elements.play_button.textContent = "▶";
    showError(event.data.message);
  }
});

loadPlan().catch((error) => {
  elements.app.setAttribute("aria-busy", "false");
  elements.preview_empty.textContent = "編集計画を読み込めませんでした。";
  showError(error.message);
  setStatus("読み込みに失敗しました");
});
