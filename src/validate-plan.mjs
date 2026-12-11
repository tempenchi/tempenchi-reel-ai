import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getTimeline } from "./timeline.mjs";
import { mediaProbeCache } from "./media-probe-cache.mjs";

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const idPattern = /^[a-z0-9][a-z0-9_-]*$/;
const allowedAssetRoots = ["assets"];
const v2VideoExtensions = new Set([".mp4", ".mov", ".webm", ".m4v", ".mkv"]);
const v2AudioExtensions = new Set([".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg"]);

function fail(message) {
  throw new Error(message);
}

function isInteger(value) {
  return Number.isInteger(value) && Number.isFinite(value);
}

function isRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertOnlyKeys(value, allowedKeys, label) {
  const unsupported = Object.keys(value).find((key) => !allowedKeys.includes(key));
  if (unsupported) fail(`${label}に未対応の項目があります: ${unsupported}`);
}

function validateLayout(layout, label, required) {
  if (layout === undefined && !required) return;
  if (!layout || typeof layout !== "object" || Array.isArray(layout)) fail(`${label}はlandscape/portraitの矩形を指定してください`);
  assertOnlyKeys(layout, ["landscape", "portrait"], label);
  for (const aspect of ["landscape", "portrait"]) {
    const rect = layout[aspect];
    if (!rect || typeof rect !== "object" || Array.isArray(rect)) fail(`${label}.${aspect}が必要です`);
    assertOnlyKeys(rect, ["x", "y", "width", "height"], `${label}.${aspect}`);
    const { x, y, width, height } = rect;
    if (![x, y, width, height].every((value) => typeof value === "number" && Number.isFinite(value))) {
      fail(`${label}.${aspect}のx/y/width/heightは有限の数値にしてください`);
    }
    if (x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1 || y + height > 1) {
      fail(`${label}.${aspect}の矩形は画面内に収まる正のサイズにしてください`);
    }
  }
}

function validateFraming(framing, label) {
  if (framing === undefined) return;
  if (!framing || typeof framing !== "object" || Array.isArray(framing)) fail(`${label}はlandscape/portraitの焦点位置を指定してください`);
  assertOnlyKeys(framing, ["landscape", "portrait"], label);
  for (const aspect of ["landscape", "portrait"]) {
    const focus = framing[aspect] ?? { x: 0.5, y: 0.5 };
    if (!focus || typeof focus !== "object" || Array.isArray(focus)) fail(`${label}.${aspect}の焦点位置が不正です`);
    assertOnlyKeys(focus, ["x", "y"], `${label}.${aspect}`);
    if (![focus.x, focus.y].every((value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1)) {
      fail(`${label}.${aspect}のx/yは0〜1の有限の数値にしてください`);
    }
  }
}

function validateFit(fit, label) {
  if (fit !== undefined && !new Set(["cover", "contain"]).has(fit)) fail(`${label}はcoverまたはcontainにしてください`);
}

function validateSourceSpan(media, label) {
  const sourceSpanFrames = media.sourceSpanFrames;
  if (sourceSpanFrames === undefined) return;
  if (typeof sourceSpanFrames !== "number" || !Number.isFinite(sourceSpanFrames) || sourceSpanFrames <= 0) {
    fail(`${label}.sourceSpanFramesは0より大きい有限数にしてください`);
  }
  const consumedFrames = media.durationFrames * (media.speed ?? 1);
  if (
    sourceSpanFrames < consumedFrames - 1.000001 ||
    sourceSpanFrames > consumedFrames + (media.speed ?? 1) / 2 + 1.000001
  ) {
    fail(`${label}.sourceSpanFramesはdurationFramesとspeedに対して丸め誤差の範囲外です`);
  }
}

function validateMediaType(type, asset, label) {
  if (!new Set(["video", "image"]).has(type)) fail(`${label}.typeはvideoまたはimageにしてください`);
  if (typeof asset !== "string" || asset.length === 0) fail(`${label}.assetに素材パスが必要です`);
  const extension = path.extname(asset).toLowerCase();
  if (type === "image" && !new Set([".png", ".jpg", ".jpeg", ".webp", ".svg", ".gif"]).has(extension)) fail(`画像形式に対応していません: ${asset}`);
  if (type === "video" && !new Set([".mp4", ".mov", ".webm", ".m4v", ".mkv"]).has(extension)) fail(`動画形式に対応していません: ${asset}`);
}

async function validateVideoTrim(media, file, fps, label, probeCache = mediaProbeCache) {
  const sourceStartFrame = media.sourceStartFrame ?? 0;
  if (!isInteger(sourceStartFrame) || sourceStartFrame < 0) fail(`${label}.sourceStartFrameは0以上の整数にしてください`);
  const speed = media.speed ?? 1;
  if (typeof speed !== "number" || !Number.isFinite(speed) || speed < 0.25 || speed > 10) fail(`${label}.speedは0.25〜10にしてください`);
  const sourceDuration = await probeDuration(file, media.asset, probeCache);
  if ((sourceStartFrame + media.durationFrames * speed) / fps > sourceDuration + 1 / fps) {
    fail(`${label}のトリム範囲が素材尺を超えています: ${media.asset}`);
  }
}

function resolveAsset(dataRoot, asset) {
  if (typeof asset !== "string" || asset.length === 0 || /[\\\0%?#]/.test(asset)) {
    fail(`素材パスは assets/ から始まる相対パスにしてください: ${asset}`);
  }
  if (path.posix.isAbsolute(asset) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(asset)) {
    fail(`絶対パスやURLは使用できません: ${asset}`);
  }

  const parts = asset.split("/");
  const rootName = parts[0];
  if (!allowedAssetRoots.includes(rootName) || parts.some((part) => part === "" || part === "." || part === "..")) {
    fail(`許可外の素材パスです: ${asset}`);
  }

  const root = path.resolve(dataRoot, rootName);
  const absolute = path.resolve(dataRoot, asset);
  const relative = path.relative(root, absolute);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) fail(`素材パスが許可範囲外です: ${asset}`);
  if (!fs.existsSync(root)) fail(`素材がありません: ${asset}`);

  const realRepoRoot = fs.realpathSync(dataRoot);
  const realRoot = fs.realpathSync(root);
  const expectedRoot = path.join(realRepoRoot, rootName);
  if (fs.lstatSync(root).isSymbolicLink() || realRoot !== expectedRoot || !fs.statSync(realRoot).isDirectory()) {
    fail(`素材ルートが許可範囲外か通常のディレクトリではありません: ${asset}`);
  }
  if (!fs.existsSync(absolute)) fail(`素材がありません: ${asset}`);
  const realFile = fs.realpathSync(absolute);
  const realRelative = path.relative(realRoot, realFile);
  if (realRelative === ".." || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative) || !fs.statSync(realFile).isFile()) {
    fail(`素材パスが許可範囲外か通常ファイルではありません: ${asset}`);
  }
  return absolute;
}

async function probeDuration(file, asset, cache = mediaProbeCache) {
  let metadata;
  try {
    metadata = await cache.get(file);
  } catch (error) {
    fail(`ffprobeで素材を読めません: ${asset}${error instanceof Error && error.message ? ` (${error.message})` : ""}`);
  }
  let parsed = metadata;
  if (typeof metadata === "string") {
    try { parsed = JSON.parse(metadata); } catch { parsed = undefined; }
  }
  const duration = Number(parsed?.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) fail(`素材の尺を取得できません: ${asset}`);
  return duration;
}

async function probeV2Media(file, asset, cache) {
  let metadata;
  try {
    metadata = await cache.get(file);
  } catch (error) {
    fail(`ffprobeで素材を読めません: ${asset}${error instanceof Error && error.message ? ` (${error.message})` : ""}`);
  }
  if (typeof metadata === "string") {
    try {
      metadata = JSON.parse(metadata);
    } catch {
      fail(`ffprobeの素材情報を読み取れません: ${asset}`);
    }
  }
  if (!metadata || typeof metadata !== "object" || !metadata.format || !Array.isArray(metadata.streams)) {
    fail(`ffprobeの素材情報が不正です: ${asset}`);
  }
  const duration = Number(metadata.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) fail(`素材の尺を取得できません: ${asset}`);
  const media = {
    duration,
    streamTypes: new Set(metadata.streams.map((stream) => stream.codec_type)),
  };
  return media;
}

function validateV2SourceTrim(item, media, fps, label) {
  if (!isInteger(item.sourceStartFrame) || item.sourceStartFrame < 0) {
    fail(`${label}.sourceStartFrameは0以上の整数にしてください`);
  }
  if (!isInteger(item.durationFrames) || item.durationFrames <= 0) {
    fail(`${label}.durationFramesは正の整数にしてください`);
  }
  const sourceEndFrame = item.sourceStartFrame + item.durationFrames * (item.settings?.speed ?? 1);
  if (!Number.isFinite(sourceEndFrame) || sourceEndFrame > Number.MAX_SAFE_INTEGER || sourceEndFrame / fps > media.duration + 1 / fps) {
    fail(`${label}のトリム範囲が素材尺を超えています: ${item.asset}`);
  }
}

/** Validate media files and return the resolved style for a structurally parsed v2 plan. */
export async function validatePlanV2Assets(plan, dataRoot, { probeCache = mediaProbeCache } = {}) {
  const styles = JSON.parse(fs.readFileSync(path.join(sourceRoot, "src/styles/presets.json"), "utf8"));
  if (typeof plan.style !== "string" || !Object.hasOwn(styles, plan.style)) {
    fail(`未定義のスタイルです: ${plan.style}`);
  }

  const checks = await Promise.allSettled(plan.items.map(async (item, index) => {
    const label = `items[${index}] (${item.id})`;
    if (item.type === "image") {
      resolveAsset(dataRoot, item.asset);
      validateMediaType(item.type, item.asset, label);
      if (item.sourceStartFrame !== 0) fail(`${label}: 静止画のsourceStartFrameは0にしてください`);
      return;
    }

    if (item.type === "video") {
      const file = resolveAsset(dataRoot, item.asset);
      validateMediaType(item.type, item.asset, label);
      const media = await probeV2Media(file, item.asset, probeCache);
      if (!media.streamTypes.has("video")) fail(`動画ストリームがありません: ${item.asset}`);
      validateV2SourceTrim(item, media, plan.fps, label);
      return;
    }

    if (item.type === "audio") {
      const file = resolveAsset(dataRoot, item.asset);
      const extension = path.extname(item.asset).toLowerCase();
      if (!v2AudioExtensions.has(extension) && !v2VideoExtensions.has(extension)) {
        fail(`音声形式に対応していません: ${item.asset}`);
      }
      const media = await probeV2Media(file, item.asset, probeCache);
      if (!media.streamTypes.has("audio")) fail(`音声ストリームがありません: ${item.asset}`);
      validateV2SourceTrim(item, media, plan.fps, label);
    }
  }));
  const failed = checks.find((check) => check.status === "rejected");
  if (failed) throw failed.reason;
  return styles[plan.style];
}

async function validateAudioTrack(track, dataRoot, fps, totalFrames, label, probeCache = mediaProbeCache) {
  if (!track) return;
  const file = resolveAsset(dataRoot, track.asset);
  if (!isInteger(track.startFrame ?? 0) || (track.startFrame ?? 0) < 0) fail(`${label}.startFrame は0以上の整数にしてください`);
  if (track.durationFrames !== undefined && (!isInteger(track.durationFrames) || track.durationFrames <= 0)) {
    fail(`${label}.durationFrames は正の整数にしてください`);
  }
  const durationFrames = track.durationFrames ?? (label === "audio.music" ? totalFrames : undefined);
  if (durationFrames === undefined) fail(`${label}.durationFrames が必要です`);
  validateSourceSpan({ ...track, durationFrames }, label);
  const sourceStartFrame = track.sourceStartFrame ?? 0;
  const speed = track.speed ?? 1;
  if (typeof speed !== "number" || !Number.isFinite(speed) || speed < 0.25 || speed > 10) fail(`${label}.speedは0.25〜10にしてください`);
  if (track.preservePitch !== undefined && typeof track.preservePitch !== "boolean") fail(`${label}.preservePitchはbooleanにしてください`);
  const startFrame = track.startFrame ?? 0;
  if (!isInteger(sourceStartFrame) || sourceStartFrame < 0) fail(`${label}.sourceStartFrame は0以上の整数にしてください`);
  if (startFrame + durationFrames > totalFrames) fail(`${label}が作品尺を超えています`);
  const volume = track.volume ?? 1;
  if (typeof volume !== "number" || !Number.isFinite(volume) || volume < 0 || volume > 1) fail(`${label}.volume は有限の数値で0〜1にしてください`);
  const sourceDuration = await probeDuration(file, track.asset, probeCache);
  const sourceEndSeconds = (sourceStartFrame + durationFrames * speed) / fps;
  if (sourceEndSeconds > sourceDuration + 1 / fps) fail(`${label}のトリム範囲が素材尺を超えています: ${track.asset}`);
  return { ...track, durationFrames, volume };
}

export async function validatePlan(plan, dataRoot, { probeCache = mediaProbeCache } = {}) {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) fail("編集計画はJSONオブジェクトにしてください");
  if (plan.schemaVersion !== 1) fail("schemaVersion は1を指定してください");
  if (!idPattern.test(plan.id ?? "")) fail("id は小文字英数字、_、-のみで始めてください");
  if (!Number.isInteger(plan.fps) || ![24, 25, 30, 50, 60].includes(plan.fps)) fail("fps は24/25/30/50/60のいずれかにしてください");
  if (!Array.isArray(plan.scenes) || plan.scenes.length === 0) fail("scenes に1つ以上のシーンが必要です");

  const styles = JSON.parse(fs.readFileSync(path.join(sourceRoot, "src/styles/presets.json"), "utf8"));
  if (!Object.hasOwn(styles, plan.style)) fail(`未定義のスタイルです: ${plan.style}`);
  const captionSpeakers = plan.captionSpeakers;
  if (captionSpeakers !== undefined) {
    if (!isRecord(captionSpeakers)) fail("captionSpeakersはIDごとのオブジェクトにしてください");
    for (const [speakerId, speaker] of Object.entries(captionSpeakers)) {
      const label = `captionSpeakers.${speakerId}`;
      if (!idPattern.test(speakerId)) fail(`${label}のIDは小文字英数字、_、-のみで指定してください`);
      if (!isRecord(speaker)) fail(`${label}はlabel/colorを持つオブジェクトにしてください`);
      assertOnlyKeys(speaker, ["label", "color"], label);
      if (typeof speaker.label !== "string" || speaker.label.trim() === "") fail(`${label}.labelは空でない文字列にしてください`);
      if (typeof speaker.color !== "string" || !/^#[\da-f]{6}$/i.test(speaker.color)) fail(`${label}.colorは#RRGGBB形式にしてください`);
    }
  }

  const legacyAssets = [
    ...plan.scenes.flatMap((scene) => (Array.isArray(scene?.layers)
      ? scene.layers.filter((layer) => layer?.type === "video" && v2VideoExtensions.has(path.extname(layer.asset ?? "").toLowerCase())).map((layer) => layer.asset)
      : [])),
    ...(plan.audio?.music ? [plan.audio.music.asset] : []),
    ...(plan.audio?.voice ? [plan.audio.voice.asset] : []),
    ...(Array.isArray(plan.audio?.sfx) ? plan.audio.sfx.map((track) => track.asset) : []),
    ...plan.scenes.filter((scene) => scene?.type === "video" && v2VideoExtensions.has(path.extname(scene.asset ?? "").toLowerCase())).map((scene) => scene.asset),
  ];
  const warmed = await Promise.allSettled(legacyAssets.map(async (asset) => probeDuration(resolveAsset(dataRoot, asset), asset, probeCache)));
  const failedProbe = warmed.find((result) => result.status === "rejected");
  if (failedProbe) throw failedProbe.reason;
  const ids = new Set();

  for (const [index, scene] of plan.scenes.entries()) {
    if (!idPattern.test(scene.id ?? "") || ids.has(scene.id)) fail(`scenes[${index}].id が不正か重複しています`);
    ids.add(scene.id);
    if (scene.opacity !== undefined) fail(`scenes[${index}].opacityは未対応です。透過はlayersのopacityで指定してください`);
    if (!new Set(["video", "image"]).has(scene.type)) fail(`scenes[${index}].type はvideoまたはimageにしてください`);
    if (scene.type === "image" && scene.speed !== undefined && scene.speed !== 1) fail(`scenes[${index}].speedはvideoだけに設定できます`);
    if (scene.hasAudio !== undefined && typeof scene.hasAudio !== "boolean") fail(`scenes[${index}].hasAudioはbooleanにしてください`);
    if (scene.preservePitch !== undefined && typeof scene.preservePitch !== "boolean") fail(`scenes[${index}].preservePitchはbooleanにしてください`);
    if (scene.volume !== undefined && (typeof scene.volume !== "number" || !Number.isFinite(scene.volume) || scene.volume < 0 || scene.volume > 1)) {
      fail(`scenes[${index}].volume は有限の数値で0〜1にしてください`);
    }
    if (!isInteger(scene.durationFrames) || scene.durationFrames <= 0) fail(`scenes[${index}].durationFrames は正の整数にしてください`);
    validateSourceSpan(scene, `scenes[${index}]`);
    const transition = scene.transitionOut ?? { type: "cut", durationFrames: 0 };
    if (!new Set(["cut", "crossfade", "dip"]).has(transition.type)) fail(`未対応の切替です: ${transition.type}`);
    if (!isInteger(transition.durationFrames ?? 0) || (transition.durationFrames ?? 0) < 0) fail(`scenes[${index}].transitionOut.durationFrames は0以上の整数にしてください`);
    if (transition.type === "cut" && (transition.durationFrames ?? 0) !== 0) fail("cutのdurationFramesは0にしてください");
    if (transition.type !== "cut" && transition.durationFrames <= 0) fail(`${transition.type}には正のdurationFramesが必要です`);
    if (transition.type !== "cut" && transition.durationFrames >= scene.durationFrames) fail(`${transition.type}はシーン全体より短くしてください`);
    if (transition.type === "crossfade" && transition.durationFrames >= scene.durationFrames) fail("crossfadeはシーン全体より短くしてください");
    if (index === plan.scenes.length - 1 && transition.type !== "cut") fail("最後のシーンのtransitionOutはcutにしてください");
    if (!scene.framing || typeof scene.framing !== "object" || Array.isArray(scene.framing)) fail(`scenes[${index}].framing が必要です`);
    validateFraming(scene.framing, `scenes[${index}].framing`);
    validateLayout(scene.layout, `scenes[${index}].layout`, false);
    validateFit(scene.fit, `scenes[${index}].fit`);
    if (scene.layers !== undefined && !Array.isArray(scene.layers)) fail(`scenes[${index}].layersは配列にしてください`);
    const layerIds = new Set();
    for (const [layerIndex, layer] of (scene.layers ?? []).entries()) {
      const label = `scenes[${index}].layers[${layerIndex}]`;
      if (!layer || typeof layer !== "object" || Array.isArray(layer)) fail(`${label}はオブジェクトにしてください`);
      assertOnlyKeys(layer, ["id", "type", "asset", "startFrame", "durationFrames", "sourceStartFrame", "speed", "sourceSpanFrames", "layout", "fit", "framing", "opacity"], label);
      if (!idPattern.test(layer.id ?? "") || layerIds.has(layer.id)) fail(`${label}.idが不正か重複しています`);
      layerIds.add(layer.id);
      if (!isInteger(layer.startFrame ?? 0) || (layer.startFrame ?? 0) < 0) fail(`${label}.startFrameは0以上の整数にしてください`);
      if (!isInteger(layer.durationFrames) || layer.durationFrames <= 0 || (layer.startFrame ?? 0) + layer.durationFrames > scene.durationFrames) {
        fail(`${label}.durationFramesはシーン内に収まる正の整数にしてください`);
      }
      validateSourceSpan(layer, label);
      validateLayout(layer.layout, `${label}.layout`, true);
      validateFit(layer.fit, `${label}.fit`);
      validateFraming(layer.framing, `${label}.framing`);
      if (layer.type === "image" && layer.speed !== undefined && layer.speed !== 1) fail(`${label}.speedはvideoだけに設定できます`);
      if (layer.opacity !== undefined && (typeof layer.opacity !== "number" || !Number.isFinite(layer.opacity) || layer.opacity < 0 || layer.opacity > 1)) {
        fail(`${label}.opacityは0〜1の有限の数値にしてください`);
      }
      const layerFile = resolveAsset(dataRoot, layer.asset);
      validateMediaType(layer.type, layer.asset, label);
      if (layer.type === "video") await validateVideoTrim(layer, layerFile, plan.fps, label, probeCache);
      else if (layer.sourceStartFrame !== undefined && layer.sourceStartFrame !== 0) fail(`${label}: 静止画のsourceStartFrameは省略するか0にしてください`);
    }
    if (scene.zoom) {
      if (![scene.zoom.from, scene.zoom.to].every((v) => typeof v === "number" && v >= 1 && v <= 2)) fail(`scenes[${index}].zoomの倍率は1〜2にしてください`);
      if (!isInteger(scene.zoom.durationFrames) || scene.zoom.durationFrames <= 0 || scene.zoom.durationFrames > scene.durationFrames) fail(`scenes[${index}].zoom.durationFramesが不正です`);
    }
    if (scene.captions !== undefined && !Array.isArray(scene.captions)) fail(`scenes[${index}].captionsは配列にしてください`);
    for (const [captionIndex, caption] of (scene.captions ?? []).entries()) {
      if (!isRecord(caption)) fail(`scenes[${index}].captions[${captionIndex}]はオブジェクトにしてください`);
      if (typeof caption.text !== "string" || caption.text.trim() === "") fail(`scenes[${index}].captions[${captionIndex}].textが必要です`);
      if (!isInteger(caption.startFrame) || caption.startFrame < 0 || !isInteger(caption.durationFrames) || caption.durationFrames <= 0 || caption.startFrame + caption.durationFrames > scene.durationFrames) {
        fail(`scenes[${index}].captions[${captionIndex}]のフレーム範囲がシーン外です`);
      }
      if (Object.hasOwn(caption, "speaker")) {
        if (typeof caption.speaker !== "string" || caption.speaker.trim() === "") fail(`scenes[${index}].captions[${captionIndex}].speakerは空でないIDにしてください`);
        if (!captionSpeakers || !Object.hasOwn(captionSpeakers, caption.speaker)) fail(`scenes[${index}].captions[${captionIndex}].speakerがcaptionSpeakersにありません: ${caption.speaker}`);
      }
    }
  }

  const timeline = getTimeline(plan);
  const audio = plan.audio ?? {};
  const music = await validateAudioTrack(audio.music, dataRoot, plan.fps, timeline.durationFrames, "audio.music", probeCache);
  const voice = await validateAudioTrack(audio.voice, dataRoot, plan.fps, timeline.durationFrames, "audio.voice", probeCache);
  if (voice && voice.durationFrames + (voice.startFrame ?? 0) > timeline.durationFrames) fail("audio.voiceが作品尺を超えています");
  const sfx = await Promise.all((audio.sfx ?? []).map(async (track, index) => {
    const resolved = await validateAudioTrack(track, dataRoot, plan.fps, timeline.durationFrames, `audio.sfx[${index}]`, probeCache);
    if (resolved.startFrame + resolved.durationFrames > timeline.durationFrames) fail(`audio.sfx[${index}]が作品尺を超えています`);
    return resolved;
  }));

  for (const track of [music, voice, ...sfx].filter(Boolean)) {
    if (![".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg"].includes(path.extname(track.asset).toLowerCase())) fail(`音声形式に対応していません: ${track.asset}`);
  }

  for (const scene of plan.scenes) {
    const mediaFile = resolveAsset(dataRoot, scene.asset);
    validateMediaType(scene.type, scene.asset, scene.id);
    if (scene.type === "video") await validateVideoTrim(scene, mediaFile, plan.fps, scene.id, probeCache);
    else if (scene.sourceStartFrame !== undefined && scene.sourceStartFrame !== 0) fail(`${scene.id}: 静止画のsourceStartFrameは省略するか0にしてください`);
  }

  return { timeline, styles: styles[plan.style], audio: { music, voice, sfx } };
}

export { resolveAsset };
