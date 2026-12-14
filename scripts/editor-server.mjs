import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { renderPlanHtml } from "../src/render-html.mjs";
import { previewRuntime } from "./editor-preview-runtime.mjs";
import { getPreviewImage } from "./editor-preview-image-cache.mjs";
import { createVideoProxyService } from "./editor-video-proxy.mjs";
import { createTimelineThumbnailService } from "./editor-timeline-thumbnail-cache.mjs";
import { createPreviewFrameCache, previewFrameKey } from "./editor-preview-frame-cache.mjs";
import {
  resolveAsset,
  validatePlan,
  validatePlanV2Assets,
} from "../src/validate-plan.mjs";
import { getAssetCatalog } from "../dist/editor-server/server/asset-catalog.js";
import { getAssetMetadata } from "../dist/editor-server/server/asset-metadata.js";
import { resolveSafeAssetFile } from "../dist/editor-server/server/asset-path.js";
import { audioAutomationGain } from "../dist/editor-server/shared/audio-automation.js";
import {
  generateVoiceAsset,
  getVoiceCatalog,
  getVoiceAssetDurationFrames,
  getVoiceEngineAvailability,
  removeGeneratedVoiceAsset,
  VoiceProviderError,
} from "../dist/editor-server/server/voice-generation.js";
import {
  AssetImportError,
  cleanupAssetImports,
  createAssetImport,
  uploadAssetImportFile,
} from "../dist/editor-server/server/asset-import.js";
import {
  legacyWrappersByTimelinePosition,
  migrateV1,
  parseVoiceGenerationMetadata,
  parseV2,
  transitionOverlapFrames,
} from "../dist/editor-server/shared/edit-plan-v2.js";
import { V1ProjectionError } from "../dist/editor-server/shared/project-v2-to-v1.js";
import { cacheRoot, prepareRenderPlan, dataRoot, sourceRoot } from "./project-utils.mjs";
import {
  cancelRenderJob,
  getActiveRenderJob,
  getRenderJob,
  preflightRenderJob,
  startRenderJob,
} from "./render-job.mjs";
import {
  PlanWriteLockedError,
  safePlanLocation,
  samePlanLocation,
  withPlanWriteLock,
} from "./plan-storage.mjs";

const editorRoot = path.join(sourceRoot, "scripts", "editor");
const maxBodyBytes = 1024 * 1024;
let activeVoiceGenerations = 0;

function withVoiceGenerationSlot(operation) {
  if (activeVoiceGenerations >= 1) {
    const error = new Error(
      "音声生成が実行中です。完了後にもう一度お試しください。",
    );
    error.statusCode = 429;
    throw error;
  }
  activeVoiceGenerations += 1;
  return Promise.resolve()
    .then(operation)
    .finally(() => {
      activeVoiceGenerations -= 1;
    });
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(value));
}

export function editorTokenMatches(expected, supplied) {
  if (typeof supplied !== "string") return false;
  const expectedBytes = Buffer.from(expected, "utf8");
  const suppliedBytes = Buffer.from(supplied, "utf8");
  return (
    expectedBytes.length === suppliedBytes.length &&
    crypto.timingSafeEqual(expectedBytes, suppliedBytes)
  );
}

function fitAudioSettingsToDuration(settings, durationFrames) {
  settings.fadeInFrames = Math.min(settings.fadeInFrames ?? 0, durationFrames);
  settings.fadeOutFrames = Math.min(
    settings.fadeOutFrames ?? 0,
    durationFrames - settings.fadeInFrames,
  );
  if (settings.gainPoints) {
    const oldPoints = settings.gainPoints;
    const endpoint = oldPoints.find((point) => point.frame === durationFrames);
    const activePoint = [...oldPoints]
      .reverse()
      .find((point) => point.frame < durationFrames);
    settings.gainPoints = oldPoints.filter(
      (point) => point.frame < durationFrames,
    );
    if (endpoint) {
      settings.gainPoints.push(endpoint);
    } else if (
      oldPoints.length > 0 &&
      oldPoints.at(-1).frame > durationFrames
    ) {
      settings.gainPoints.push({
        frame: durationFrames,
        value: audioAutomationGain(oldPoints, durationFrames),
        interpolation: activePoint?.interpolation ?? "linear",
        ...(activePoint?.curve === undefined
          ? {}
          : { curve: activePoint.curve }),
      });
    }
  }
}

function revisionOf(contents) {
  return crypto.createHash("sha256").update(contents).digest("hex");
}

async function readPlan(projectId) {
  const { file } = safePlanLocation(projectId);
  const contents = fs.readFileSync(file, "utf8");
  const plan = JSON.parse(contents);
  if (plan.id !== projectId)
    throw new Error(
      `作品フォルダ名と編集計画idが一致しません: ${projectId} != ${plan.id}`,
    );
  const checked = await validatePlan(plan, dataRoot);
  return { file, contents, plan, checked, revision: revisionOf(contents) };
}

async function readEditorPlan(projectId) {
  const { file } = safePlanLocation(projectId);
  const contents = fs.readFileSync(file, "utf8");
  const sourcePlan = JSON.parse(contents);
  if (sourcePlan.id !== projectId) {
    throw new Error(
      `作品フォルダ名と編集計画idが一致しません: ${projectId} != ${sourcePlan.id}`,
    );
  }

  let plan;
  let sourceSchemaVersion;
  if (sourcePlan.schemaVersion === 1) {
    await validatePlan(sourcePlan, dataRoot);
    plan = migrateV1(sourcePlan);
    sourceSchemaVersion = 1;
  } else if (sourcePlan.schemaVersion === 2) {
    plan = parseV2(sourcePlan);
    sourceSchemaVersion = 2;
  } else {
    throw new Error("schemaVersion 1または2の編集計画が必要です");
  }

  const durationFrames = plan.items.reduce(
    (duration, item) =>
      Math.max(duration, item.startFrame + item.durationFrames),
    0,
  );
  return {
    file,
    plan,
    revision: revisionOf(contents),
    sourceSchemaVersion,
    durationFrames,
  };
}

function isGeneratedVoiceAssetReferenced(asset) {
  let projects;
  try {
    projects = fs.readdirSync(path.join(dataRoot, "projects"), {
      withFileTypes: true,
    });
  } catch {
    return true;
  }
  for (const project of projects) {
    if (project.isSymbolicLink()) return true;
    if (!project.isDirectory()) continue;
    try {
      const { file } = safePlanLocation(project.name);
      const sourcePlan = JSON.parse(fs.readFileSync(file, "utf8"));
      const plan =
        sourcePlan.schemaVersion === 1
          ? parseV2(migrateV1(sourcePlan))
          : parseV2(sourcePlan);
      if (plan.items.some((item) => item.asset === asset)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

async function removeSupersededGeneratedVoiceAsset(
  asset,
  voiceService,
  preserveAssets = [],
) {
  if (!/^assets\/audio\/voice-[0-9a-f-]+\.wav$/.test(asset ?? "")) return;
  if (preserveAssets.includes(asset)) return;
  if (isGeneratedVoiceAssetReferenced(asset)) return;
  try {
    await (voiceService.removeGeneratedVoiceAsset ?? removeGeneratedVoiceAsset)(
      asset,
    );
  } catch {
    // A failed cleanup must not make a successfully saved voice item fail.
  }
}

function readPreservedVoiceAssets(value) {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.some(
      (asset) =>
        typeof asset !== "string" ||
        !/^assets\/audio\/voice-[0-9a-f-]+\.wav$/.test(asset),
    )
  )
    throw new Error("Undo履歴で保持する生成WAVの一覧が不正です");
  return value;
}

function readRequestBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBodyBytes) {
        request.removeAllListeners("data");
        request.resume();
        reject(new Error("リクエスト本文は1MB以下にしてください"));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (size > maxBodyBytes) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("JSON形式のリクエストが必要です"));
      }
    });
    request.on("error", reject);
  });
}

function mimeType(file) {
  const ext = path.extname(file).toLowerCase();
  return (
    {
      ".aac": "audio/aac",
      ".flac": "audio/flac",
      ".gif": "image/gif",
      ".jpeg": "image/jpeg",
      ".jpg": "image/jpeg",
      ".m4a": "audio/mp4",
      ".m4v": "video/mp4",
      ".mkv": "video/x-matroska",
      ".mov": "video/quicktime",
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".mjs": "text/javascript; charset=utf-8",
      ".html": "text/html; charset=utf-8",
      ".mp3": "audio/mpeg",
      ".mp4": "video/mp4",
      ".ogg": "audio/ogg",
      ".png": "image/png",
      ".svg": "image/svg+xml",
      ".wav": "audio/wav",
      ".webm": "video/webm",
      ".webp": "image/webp",
    }[ext] ?? "application/octet-stream"
  );
}

function serveFile(response, file, request, options = {}) {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    response.writeHead(404);
    response.end("Not found");
    return;
  }
  const stats = fs.statSync(file);
  const range = request?.headers.range;
  const match =
    typeof range === "string" ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
  if (range && !match) {
    response.writeHead(416, {
      "Content-Range": `bytes */${stats.size}`,
      "Accept-Ranges": "bytes",
    });
    response.end();
    return;
  }
  let start = 0;
  let end = stats.size - 1;
  if (match) {
    if (match[1] === "") {
      const suffixLength = Number(match[2]);
      if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
        response.writeHead(416, {
          "Content-Range": `bytes */${stats.size}`,
          "Accept-Ranges": "bytes",
        });
        response.end();
        return;
      }
      start = Math.max(0, stats.size - suffixLength);
    } else {
      start = Number(match[1]);
      if (match[2] !== "") end = Number(match[2]);
    }
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start >= stats.size ||
      end < start
    ) {
      response.writeHead(416, {
        "Content-Range": `bytes */${stats.size}`,
        "Accept-Ranges": "bytes",
      });
      response.end();
      return;
    }
    end = Math.min(end, stats.size - 1);
  }
  const headers = {
    "Content-Type": options.contentType ?? mimeType(file),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes",
    "Content-Length": String(end - start + 1),
    ...options.headers,
  };
  if (match) headers["Content-Range"] = `bytes ${start}-${end}/${stats.size}`;
  response.writeHead(match ? 206 : 200, headers);
  fs.createReadStream(file, match ? { start, end } : undefined).pipe(response);
}

function inlineScriptJson(value) {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (character) =>
      ({
        "<": "\\u003c",
        ">": "\\u003e",
        "&": "\\u0026",
        "\u2028": "\\u2028",
        "\u2029": "\\u2029",
      })[character],
  );
}

function sendNextEditorPage(response, file, session) {
  const html = fs.readFileSync(file, "utf8");
  if (!html.includes("</head>")) {
    sendEditorNotFound(response, "新しい編集画面のHTML形式が不正です");
    return;
  }
  const bootstrap = `<script>window.EDITOR_SESSION = Object.freeze(${inlineScriptJson(session)});</script>`;
  response.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  response.end(html.replace("</head>", `${bootstrap}\n</head>`));
}

function serveNextEditorFile(response, pathname, request, session) {
  const outputDir = path.join(sourceRoot, "dist", "editor");
  let relativePath =
    pathname === "/editor-next" || pathname === "/editor-next/"
      ? "index.html"
      : pathname.slice("/editor-next/".length);
  try {
    relativePath = decodeURIComponent(relativePath);
  } catch {
    sendEditorNotFound(response, "新しい編集画面のURLが不正です");
    return;
  }
  if (relativePath.includes("\\") || relativePath.includes("\0")) {
    sendEditorNotFound(response, "新しい編集画面のURLが不正です");
    return;
  }

  let realRoot;
  try {
    realRoot = fs.realpathSync(outputDir);
  } catch {
    sendEditorNotFound(
      response,
      "新しい編集画面はまだビルドされていません。pnpm run build:editor を実行してください。",
    );
    return;
  }

  const candidate = path.resolve(realRoot, relativePath);
  const candidateRelative = path.relative(realRoot, candidate);
  if (
    candidateRelative.startsWith("..") ||
    path.isAbsolute(candidateRelative)
  ) {
    sendEditorNotFound(response, "ファイルが見つかりません");
    return;
  }

  let realFile;
  try {
    realFile = fs.realpathSync(candidate);
  } catch {
    sendEditorNotFound(response, "ファイルが見つかりません");
    return;
  }
  const realFileRelative = path.relative(realRoot, realFile);
  if (
    realFileRelative.startsWith("..") ||
    path.isAbsolute(realFileRelative) ||
    !fs.statSync(realFile).isFile()
  ) {
    sendEditorNotFound(response, "ファイルが見つかりません");
    return;
  }

  if (relativePath === "index.html") {
    sendNextEditorPage(response, realFile, session);
    return;
  }
  serveFile(response, realFile, request, {
    headers: { "Referrer-Policy": "no-referrer" },
  });
}

function sendEditorNotFound(response, message) {
  response.writeHead(404, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  response.end(message);
}

function previewDocument(renderPlan, aspect, origin, token) {
  const html = renderPlanHtml(renderPlan, aspect).replace(
    /<(img|video|audio)(\b[^>]*?)\s+src=("[^"]*")/g,
    (_match, tag, attributes, source) => `<${tag}${attributes} data-preview-src=${source}`,
  ).replace(
    /<img(\b[^>]*?)\s+data-preview-src="([^"]*)"/g,
    (_match, attributes, source) => {
      const asset = decodeURIComponent(source);
      if (!/\.(png|jpe?g|webp)$/i.test(asset))
        return `<img${attributes} data-preview-src="${source}"`;
      return `<img${attributes} data-preview-src="/api/preview-image?asset=${encodeURIComponent(asset)}"`;
    },
  ).replace(
    /<(video|audio)(\b[^>]*?)\s+data-preview-src="([^"]*)"/g,
    (_match, tag, attributes, source) => {
      const asset = decodeURIComponent(source);
      if (!/\.(mp4|mov|webm|m4v|mkv)$/i.test(asset))
        return `<${tag}${attributes} data-preview-src="${source}"`;
      return `<${tag}${attributes} data-preview-src="${source}" data-proxy-asset="${encodeURIComponent(asset)}" data-proxy-src="/api/video-proxy/status?asset=${encodeURIComponent(asset)}"`;
    },
  );
  const base = `<base href="${origin}/" />`;
  return html
    .replace("<head>", `<head>\n${base}<meta name="editor-token" content="${token}" />`)
    .replace("</body>", `${previewRuntime}\n</body>`);
}

async function previewFrameDependencies(plan, frame, aspect) {
  const tracks = new Map(plan.tracks.map((track) => [track.id, { ...track, renderOrder: track.order }]));
  const active = plan.items.filter((item) => {
    const track = tracks.get(item.trackId);
    const durationFrames = item.type === "caption"
      ? Math.max(item.durationFrames, item.settings.animationDurationFrames ?? 0)
      : item.durationFrames;
    return track?.visible !== false && item.startFrame <= frame && frame < item.startFrame + durationFrames;
  });
  const visuals = active.filter((item) => item.type === "video" || item.type === "image");
  if (!active.some((item) => item.type === "effect" || item.type === "transition") && visuals.length < 2) return undefined;
  const included = new Map(active.filter((item) => item.type !== "audio").map((item) => [item.id, item]));
  const items = [...included.values()].sort((left, right) =>
    (tracks.get(left.trackId)?.renderOrder ?? -1) - (tracks.get(right.trackId)?.renderOrder ?? -1),
  );
  const usedTrackIds = new Set(items.map((item) => item.trackId));
  const includedIds = new Set(items.map((item) => item.id));
  const itemById = new Map(plan.items.map((item) => [item.id, item]));
  const projectedStarts = [];
  const wrapperMembership = [];
  let projectedCursor = 0;
  for (const wrapper of legacyWrappersByTimelinePosition(plan)) {
    const base = itemById.get(wrapper.baseItemId);
    if (!base) continue;
    const projectedStartFrame = projectedCursor;
    const delta = projectedStartFrame - base.startFrame;
    const memberIds = [wrapper.baseItemId, ...wrapper.layerItemIds, ...wrapper.captionItemIds,
      ...(wrapper.transitionOutItemId ? [wrapper.transitionOutItemId] : [])];
    if (memberIds.some((id) => includedIds.has(id))) {
      wrapperMembership.push([
        wrapper.sourceSceneId,
        wrapper.baseItemId,
        wrapper.layerItemIds.map((id, index) => [wrapper.sourceLayerIds[index], id]),
        wrapper.captionItemIds,
        wrapper.transitionOutItemId ?? null,
      ]);
    }
    for (const id of memberIds) {
      if (includedIds.has(id)) projectedStarts.push([id, projectedStartFrame, delta]);
    }
    const transition = wrapper.transitionOutItemId ? itemById.get(wrapper.transitionOutItemId) : undefined;
    projectedCursor += base.durationFrames - (transition?.type === "transition"
      ? transitionOverlapFrames(transition.settings.type, transition.durationFrames)
      : 0);
  }
  const sources = await Promise.all(items.flatMap((item) => "asset" in item ? [item.asset] : []).map(async (asset) => {
    const source = await resolveSafeAssetFile(dataRoot, asset);
    return [asset, source.device, source.inode, source.size, source.mtimeNs, source.ctimeNs];
  }));
  return {
    frameRange: [frame, frame + 1],
    fps: plan.fps,
    dimensions: aspect === "landscape" ? [1920, 1080] : [1080, 1920],
    aspect,
    style: plan.style,
    captionStyle: plan.captionStyle,
    captionSpeakers: plan.captionSpeakers,
    tracks: plan.tracks.filter((track) => usedTrackIds.has(track.id)).map((track) => ({
      id: track.id,
      type: track.type,
      visible: track.visible,
      order: track.order,
    })),
    items,
    projectedStarts,
    wrapperMembership,
    sources,
  };
}

async function writePlan(
  projectId,
  plan,
  expectedRevision,
  validate,
  includeCurrent = true,
) {
  return withPlanWriteLock(projectId, async (location) => {
    const { file, directory } = location;
    const currentContents = fs.readFileSync(file, "utf8");
    const currentRevision = revisionOf(currentContents);
    if (currentRevision !== expectedRevision) {
      const conflict = { conflict: true, revision: currentRevision };
      if (includeCurrent) conflict.current = JSON.parse(currentContents);
      return conflict;
    }
    if (
      !plan ||
      typeof plan !== "object" ||
      Array.isArray(plan) ||
      plan.id !== projectId
    ) {
      throw new Error("編集計画のidが作品名と一致しません");
    }
    const validatedPlan = await validate(plan);
    const nextContents = `${JSON.stringify(validatedPlan, null, 2)}\n`;
    const temporary = path.join(
      directory,
      `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`,
    );
    try {
      const writeLocation = safePlanLocation(projectId);
      if (!samePlanLocation(location, writeLocation)) {
        throw new Error("保存先が検証後に変わりました");
      }
      fs.writeFileSync(temporary, nextContents, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      const latestLocation = safePlanLocation(projectId);
      if (!samePlanLocation(location, latestLocation)) {
        throw new Error("保存先が検証後に変わりました");
      }
      const latestContents = fs.readFileSync(file, "utf8");
      if (revisionOf(latestContents) !== expectedRevision) {
        const conflict = {
          conflict: true,
          revision: revisionOf(latestContents),
        };
        if (includeCurrent) conflict.current = JSON.parse(latestContents);
        return conflict;
      }
      const renameLocation = safePlanLocation(projectId);
      if (!samePlanLocation(location, renameLocation)) {
        throw new Error("保存先が検証後に変わりました");
      }
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    return {
      conflict: false,
      plan: validatedPlan,
      revision: revisionOf(nextContents),
    };
  });
}

async function savePlan(projectId, plan, expectedRevision) {
  return writePlan(
    projectId,
    plan,
    expectedRevision,
    async (value) => {
      await validatePlan(value, dataRoot);
      return value;
    },
    true,
  );
}

async function saveEditorPlan(projectId, plan, expectedRevision) {
  return writePlan(
    projectId,
    plan,
    expectedRevision,
    async (value) => {
      const parsed = parseV2(value);
      await validatePlanV2Assets(parsed, dataRoot);
      return parsed;
    },
    false,
  );
}

function saveConflict(projectId, includeCurrent) {
  const { file } = safePlanLocation(projectId);
  const currentContents = fs.readFileSync(file, "utf8");
  const conflict = { conflict: true, revision: revisionOf(currentContents) };
  if (includeCurrent) conflict.current = JSON.parse(currentContents);
  return conflict;
}

async function saveWithLockRecovery(projectId, operation, includeCurrent) {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof PlanWriteLockedError)) throw error;
    return { ...saveConflict(projectId, includeCurrent), error: error.message };
  }
}

function sendEditorPage(response, projectId, token, port) {
  const source = fs
    .readFileSync(path.join(editorRoot, "index.html"), "utf8")
    .replaceAll("__EDITOR_PROJECT__", JSON.stringify(projectId))
    .replaceAll("__EDITOR_TOKEN__", JSON.stringify(token))
    .replaceAll(
      "__EDITOR_ORIGIN__",
      JSON.stringify(`http://127.0.0.1:${port}`),
    );
  response.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  response.end(source);
}

function serveAsset(response, encodedAsset, request) {
  let asset;
  try {
    asset = decodeURIComponent(encodedAsset);
  } catch {
    response.writeHead(400);
    response.end("Bad asset path");
    return;
  }
  try {
    const file = resolveAsset(dataRoot, `assets/${asset}`);
    serveFile(response, file, request, {
      headers: {
        "Content-Security-Policy":
          "default-src 'none'; script-src 'none'; sandbox",
      },
    });
  } catch {
    response.writeHead(404);
    response.end("Not found");
  }
}

const videoExtensions = new Set([".mp4", ".mov", ".webm", ".m4v", ".mkv"]);
const assetListCacheTtlMs = 15_000;
const assetListDeadlineMs = 12_000;
const assetProbeTimeoutMs = 1_500;
const maxAssetScanEntries = 2_000;
const maxAssetProbeFiles = 100;
const assetProbeConcurrency = 3;
let assetListCache = null;
let assetListPromise = null;

function probeVideoDuration(file, deadline) {
  const timeoutMs = Math.min(assetProbeTimeoutMs, deadline - Date.now());
  if (timeoutMs <= 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    let output = "";
    let timedOut = false;
    let settled = false;
    let timer;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    let child;
    try {
      child = spawn(
        "ffprobe",
        [
          "-v",
          "error",
          "-show_entries",
          "format=duration:stream=codec_type",
          "-of",
          "json",
          file,
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
    } catch {
      finish(null);
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (output.length + chunk.length > 64 * 1024) {
        timedOut = true;
        child.kill("SIGKILL");
        return;
      }
      output += chunk;
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (timedOut) {
        finish({ timedOut: true });
        return;
      }
      if (code !== 0) {
        finish(null);
        return;
      }
      try {
        const metadata = JSON.parse(output);
        if (
          !metadata.streams?.some((stream) => stream.codec_type === "video")
        ) {
          finish(null);
          return;
        }
        const durationSeconds = Number(metadata.format?.duration);
        finish(
          Number.isFinite(durationSeconds) && durationSeconds > 0
            ? { durationSeconds, timedOut: false }
            : null,
        );
      } catch {
        finish(null);
      }
    });
  });
}

async function listVideoAssets() {
  const deadline = Date.now() + assetListDeadlineMs;
  const assetRoot = path.join(dataRoot, "assets");
  let realRoot;
  try {
    if (!(await fs.promises.stat(assetRoot)).isDirectory())
      return { assets: [], truncated: false };
    realRoot = await fs.promises.realpath(assetRoot);
  } catch {
    return { assets: [], truncated: false };
  }
  const pending = [{ directory: assetRoot, relativePath: "" }];
  const candidates = [];
  let scannedEntries = 0;
  let truncated = false;

  scan: while (pending.length > 0) {
    if (Date.now() >= deadline) {
      truncated = true;
      break;
    }
    const current = pending.pop();
    let realDirectory;
    let directory;
    try {
      realDirectory = await fs.promises.realpath(current.directory);
      const relativeRealPath = path.relative(realRoot, realDirectory);
      if (
        relativeRealPath.startsWith("..") ||
        path.isAbsolute(relativeRealPath)
      )
        continue;
      directory = await fs.promises.opendir(current.directory);
    } catch {
      continue;
    }
    for await (const entry of directory) {
      if (Date.now() >= deadline || scannedEntries >= maxAssetScanEntries) {
        truncated = true;
        break scan;
      }
      scannedEntries += 1;
      if (entry.isSymbolicLink()) continue;
      const relativePath = current.relativePath
        ? `${current.relativePath}/${entry.name}`
        : entry.name;
      const asset = `assets/${relativePath}`;
      if (entry.isDirectory()) {
        pending.push({
          directory: path.join(current.directory, entry.name),
          relativePath,
        });
        continue;
      }
      if (
        !entry.isFile() ||
        !videoExtensions.has(path.extname(entry.name).toLowerCase())
      )
        continue;
      candidates.push({ asset });
    }
  }

  candidates.sort((left, right) => left.asset.localeCompare(right.asset));
  if (candidates.length > maxAssetProbeFiles) truncated = true;
  const probeCandidates = candidates
    .slice(0, maxAssetProbeFiles)
    .flatMap((candidate) => {
      try {
        return [
          { ...candidate, file: resolveAsset(dataRoot, candidate.asset) },
        ];
      } catch {
        // Skip files rejected by the same assets/ realpath boundary used by plan validation.
        return [];
      }
    });
  const assets = [];
  let nextIndex = 0;
  let completed = 0;
  const workers = Array.from(
    { length: Math.min(assetProbeConcurrency, probeCandidates.length) },
    async () => {
      while (nextIndex < probeCandidates.length && Date.now() < deadline) {
        const candidate = probeCandidates[nextIndex];
        nextIndex += 1;
        const duration = await probeVideoDuration(candidate.file, deadline);
        completed += 1;
        if (duration?.timedOut) truncated = true;
        else if (duration)
          assets.push({
            asset: candidate.asset,
            durationSeconds: duration.durationSeconds,
          });
      }
    },
  );
  await Promise.all(workers);
  if (
    completed < candidates.length ||
    (candidates.length > 0 && Date.now() >= deadline)
  )
    truncated = true;
  assets.sort((left, right) => left.asset.localeCompare(right.asset));
  return { assets, truncated };
}

function getVideoAssetList(refresh = false) {
  if (assetListPromise) return assetListPromise;
  if (!refresh && assetListCache && Date.now() < assetListCache.expiresAt) {
    return Promise.resolve(assetListCache.value);
  }
  assetListPromise = listVideoAssets()
    .then((value) => {
      assetListCache = { expiresAt: Date.now() + assetListCacheTtlMs, value };
      return value;
    })
    .finally(() => {
      assetListPromise = null;
    });
  return assetListPromise;
}

export function startEditor(
  projectId,
  port = 4173,
  voiceService = {
    generateVoiceAsset,
    getVoiceAssetDurationFrames,
    getVoiceEngineAvailability,
  },
  videoProxyService,
  timelineThumbnailService,
  previewFrameCacheService,
) {
  const { file } = safePlanLocation(projectId);
  if (!fs.existsSync(file))
    throw new Error(
      `編集計画が見つかりません: ${path.relative(dataRoot, file)}`,
    );
  const token = crypto.randomBytes(24).toString("hex");
  const origin = `http://127.0.0.1:${port}`;
  const videoProxies = videoProxyService ?? createVideoProxyService({ dataRoot, cacheRoot });
  const timelineThumbnails = timelineThumbnailService ?? createTimelineThumbnailService({ dataRoot, cacheRoot });
  const previewFrames = previewFrameCacheService ?? createPreviewFrameCache();
  const server = http.createServer(async (request, response) => {
    const host = request.headers.host;
    if (host !== `127.0.0.1:${port}`) {
      response.writeHead(403);
      response.end("Invalid host");
      return;
    }
    const url = new URL(request.url ?? "/", origin);
    const pathname = url.pathname;
    try {
      if (request.method === "GET" && pathname === "/") {
        sendEditorPage(response, projectId, token, port);
        return;
      }
      if (
        request.method === "GET" &&
        (pathname === "/editor-next" || pathname.startsWith("/editor-next/"))
      ) {
        serveNextEditorFile(response, pathname, request, {
          projectId,
          token,
          origin,
        });
        return;
      }
      if (request.method === "GET" && pathname === "/api/plan") {
        const result = await readPlan(projectId);
        sendJson(response, 200, {
          plan: result.plan,
          revision: result.revision,
          timeline: result.checked.timeline,
        });
        return;
      }
      if (request.method === "GET" && pathname === "/api/editor-plan") {
        const result = await readEditorPlan(projectId);
        sendJson(response, 200, {
          plan: result.plan,
          revision: result.revision,
          sourceSchemaVersion: result.sourceSchemaVersion,
          durationFrames: result.durationFrames,
        });
        return;
      }
      if (request.method === "GET" && pathname === "/api/render-jobs/active") {
        if (!editorTokenMatches(token, request.headers["x-editor-token"])) {
          sendJson(response, 403, {
            error: "編集セッションが無効です。ページを再読み込みしてください",
          });
          return;
        }
        sendJson(response, 200, { job: await getActiveRenderJob(projectId) });
        return;
      }
      const renderJobMatch = pathname.match(
        /^\/api\/render-jobs\/([a-f0-9-]{36})$/,
      );
      if (request.method === "GET" && renderJobMatch) {
        if (!editorTokenMatches(token, request.headers["x-editor-token"])) {
          sendJson(response, 403, {
            error: "編集セッションが無効です。ページを再読み込みしてください",
          });
          return;
        }
        const job = await getRenderJob(projectId, renderJobMatch[1]);
        sendJson(
          response,
          job ? 200 : 404,
          job ? { job } : { error: "書き出しjobが見つかりません" },
        );
        return;
      }
      if (request.method === "GET" && pathname === "/api/assets") {
        if (!editorTokenMatches(token, request.headers["x-editor-token"])) {
          sendJson(response, 403, {
            error: "編集セッションが無効です。ページを再読み込みしてください",
          });
          return;
        }
        const result = await getVideoAssetList(
          url.searchParams.get("refresh") === "1",
        );
        sendJson(response, 200, result);
        return;
      }
      if (request.method === "GET" && pathname === "/api/editor/assets") {
        if (!editorTokenMatches(token, request.headers["x-editor-token"])) {
          sendJson(response, 403, {
            error: "編集セッションが無効です。ページを再読み込みしてください",
          });
          return;
        }
        if ([...url.searchParams.keys()].some((key) => key !== "refresh")) {
          sendJson(response, 400, {
            error: "素材一覧APIで指定できるクエリはrefreshのみです",
          });
          return;
        }
        const result = await getAssetCatalog(
          dataRoot,
          url.searchParams.get("refresh") === "1",
        );
        sendJson(response, 200, result);
        return;
      }
      if (
        request.method === "GET" &&
        pathname === "/api/editor/assets/metadata"
      ) {
        if (!editorTokenMatches(token, request.headers["x-editor-token"])) {
          sendJson(response, 403, {
            error: "編集セッションが無効です。ページを再読み込みしてください",
          });
          return;
        }
        if (
          [...url.searchParams.keys()].some((key) => key !== "asset") ||
          url.searchParams.getAll("asset").length !== 1
        ) {
          sendJson(response, 400, {
            error: "素材情報APIにはassetを1つだけ指定してください",
          });
          return;
        }
        const asset = url.searchParams.get("asset");
        if (!asset) {
          sendJson(response, 400, { error: "素材パスが必要です" });
          return;
        }
        const result = await getAssetMetadata(dataRoot, asset);
        sendJson(response, 200, result);
        return;
      }
      if (
        request.method === "GET" &&
        pathname === "/api/editor/voice/availability"
      ) {
        if (!editorTokenMatches(token, request.headers["x-editor-token"])) {
          sendJson(response, 403, {
            error: "編集セッションが無効です。ページを再読み込みしてください",
          });
          return;
        }
        sendJson(response, 200, {
          engines: await voiceService.getVoiceEngineAvailability(),
        });
        return;
      }
      if (request.method === "GET" && pathname === "/api/editor/voice/catalog") {
        if (!editorTokenMatches(token, request.headers["x-editor-token"])) {
          sendJson(response, 403, {
            error: "編集セッションが無効です。ページを再読み込みしてください",
          });
          return;
        }
        if (
          [...url.searchParams.keys()].some((key) => key !== "engine") ||
          url.searchParams.getAll("engine").length !== 1
        ) {
          sendJson(response, 400, {
            error: "音声一覧APIにはengineを1つだけ指定してください",
          });
          return;
        }
        const engine = url.searchParams.get("engine");
        if (engine !== "voicevox" && engine !== "aivis" && engine !== "elevenlabs") {
          sendJson(response, 400, { error: "未対応の音声エンジンです" });
          return;
        }
        sendJson(response, 200, { voices: await getVoiceCatalog(engine) });
        return;
      }
      if (request.method === "GET" && pathname === "/editor.js") {
        serveFile(response, path.join(editorRoot, "editor.js"), request);
        return;
      }
      if (request.method === "GET" && pathname === "/editor.css") {
        serveFile(response, path.join(editorRoot, "editor.css"), request);
        return;
      }
      if (request.method === "GET" && pathname === "/timeline.mjs") {
        serveFile(
          response,
          path.join(sourceRoot, "src", "timeline.mjs"),
          request,
        );
        return;
      }
      if (request.method === "GET" && pathname.startsWith("/assets/")) {
        serveAsset(response, pathname.slice("/assets/".length), request);
        return;
      }
      if (request.method === "GET" && pathname === "/api/preview-image") {
        const asset = url.searchParams.get("asset");
        if (!asset) {
          const error = new Error("プレビュー画像の素材指定がありません。素材を選び直してください。");
          error.statusCode = 400;
          throw error;
        }
        const file = await getPreviewImage(dataRoot, asset, { cacheRoot });
        serveFile(response, file, request);
        return;
      }
      if (request.method === "GET" && pathname === "/api/timeline-thumbnail") {
        if (!editorTokenMatches(token, request.headers["x-editor-token"])) {
          sendJson(response, 403, { error: "編集セッションが無効です。ページを再読み込みしてください" });
          return;
        }
        const asset = url.searchParams.get("asset");
        const frameValues = url.searchParams.getAll("frame");
        const fpsValues = url.searchParams.getAll("fps");
        const frame = Number(url.searchParams.get("frame"));
        const fps = Number(url.searchParams.get("fps"));
        if (!asset || url.searchParams.getAll("asset").length !== 1 || frameValues.length !== 1 || fpsValues.length !== 1 || !Number.isSafeInteger(frame) || frame < 0 || !Number.isFinite(fps) || fps <= 0 || [...url.searchParams.keys()].some((key) => !["asset", "frame", "fps"].includes(key))) {
          const error = new Error("thumbnail素材または抽出位置が不正です。");
          error.statusCode = 400;
          throw error;
        }
        const file = await timelineThumbnails.get(asset, frame, fps);
        const thumbnail = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = await thumbnail.stat();
        if (!stat.isFile() || stat.size === 0) {
          await thumbnail.close();
          throw new Error("thumbnail cacheが通常ファイルではありません。");
        }
        response.writeHead(200, {
          "Content-Type": "image/jpeg",
          "Content-Length": stat.size,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        thumbnail.createReadStream({ autoClose: true }).pipe(response);
        return;
      }
      if (request.method === "GET" && pathname === "/api/video-proxy/status") {
        if (!editorTokenMatches(token, request.headers["x-editor-token"])) {
          sendJson(response, 403, {
            error: "編集セッションが無効です。ページを再読み込みしてください",
          });
          return;
        }
        const asset = url.searchParams.get("asset");
        if (
          !asset ||
          [...url.searchParams.keys()].some((key) => !["asset", "retry", "priority"].includes(key))
        ) {
          const error = new Error("動画proxyの素材指定が不正です。");
          error.statusCode = 400;
          throw error;
        }
        sendJson(response, 200, await videoProxies.status(asset, {
          retry: url.searchParams.get("retry") === "1",
          priority: url.searchParams.get("priority") === "interactive",
        }));
        return;
      }
      if (request.method === "POST" && pathname === "/api/video-proxy/cancel") {
        if (request.headers.origin !== origin || !editorTokenMatches(token, request.headers["x-editor-token"])) {
          sendJson(response, 403, {
            error: "編集セッションが無効です。ページを再読み込みしてください",
          });
          return;
        }
        const body = await readRequestBody(request);
        if (typeof body.asset !== "string") throw new Error("動画proxyの素材指定が不正です。");
        await videoProxies.cancel(body.asset);
        sendJson(response, 200, { state: "cancelled" });
        return;
      }
      if (request.method === "GET" && pathname === "/api/video-proxy") {
        const asset = url.searchParams.get("asset");
        if (!asset || [...url.searchParams.keys()].some((key) => key !== "asset")) {
          const error = new Error("動画proxyの素材指定が不正です。");
          error.statusCode = 400;
          throw error;
        }
        const proxyFile = await videoProxies.getFile(asset);
        if (!proxyFile) {
          sendJson(response, 503, { error: "動画proxyはまだ準備できていません。" });
          return;
        }
        const { handle: proxyHandle, stat } = proxyFile;
        let stream;
        let responseError;
        try {
          if (!response.destroyed) {
            const range = request.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
            if (request.headers.range && !range) {
              response.writeHead(416, {
                "Content-Range": `bytes */${stat.size}`,
                "Cache-Control": "no-store",
              });
              response.end();
            } else {
              let start = range?.[1] ? Number(range[1]) : 0;
              let end = range?.[2] ? Number(range[2]) : stat.size - 1;
              if (range && !range[1]) {
                start = Math.max(0, stat.size - end);
                end = stat.size - 1;
              }
              if (start > end || start >= stat.size) {
                response.writeHead(416, {
                  "Content-Range": `bytes */${stat.size}`,
                  "Cache-Control": "no-store",
                });
                response.end();
              } else {
                end = Math.min(end, stat.size - 1);
                response.writeHead(range ? 206 : 200, {
                  "Content-Type": "video/mp4",
                  "Content-Length": end - start + 1,
                  "Accept-Ranges": "bytes",
                  ...(range ? { "Content-Range": `bytes ${start}-${end}/${stat.size}` } : {}),
                  "Cache-Control": "no-store",
                  "X-Content-Type-Options": "nosniff",
                });
                stream = proxyHandle.createReadStream({ start, end, autoClose: false });
                await pipeline(stream, response);
              }
            }
          }
        } catch (error) {
          responseError = error;
        } finally {
          stream?.destroy();
          try {
            await proxyHandle.close();
          } catch (error) {
            responseError ??= error;
          }
        }
        if (responseError) throw responseError;
        return;
      }
      if (
        request.method === "GET" &&
        pathname === "/node_modules/gsap/dist/gsap.min.js"
      ) {
        serveFile(
          response,
          path.join(sourceRoot, "node_modules", "gsap", "dist", "gsap.min.js"),
          request,
        );
        return;
      }
      if (
        ["PUT", "POST"].includes(request.method) &&
        pathname.startsWith("/api/")
      ) {
        if (request.headers.origin !== origin) {
          sendJson(response, 403, {
            error: "同一オリジンからのみ編集できます",
          });
          return;
        }
        if (!editorTokenMatches(token, request.headers["x-editor-token"])) {
          sendJson(response, 403, {
            error: "編集セッションが無効です。ページを再読み込みしてください",
          });
          return;
        }
        const binding = {
          origin: request.headers.origin,
          host: request.headers.host,
          token: request.headers["x-editor-token"],
        };
        if (
          request.method === "POST" &&
          pathname === "/api/editor/assets/import"
        ) {
          const result = await createAssetImport(
            dataRoot,
            await readRequestBody(request),
            binding,
          );
          sendJson(response, 201, result);
          return;
        }
        const uploadMatch = pathname.match(
          /^\/api\/editor\/assets\/import\/([a-f0-9-]+)\/([a-zA-Z0-9_-]+)$/,
        );
        if (request.method === "PUT" && uploadMatch) {
          if (request.headers["content-type"] !== "application/octet-stream") {
            request.resume();
            sendJson(response, 415, {
              error: "素材データはapplication/octet-streamで送信してください",
            });
            return;
          }
          const result = await uploadAssetImportFile(
            uploadMatch[1],
            uploadMatch[2],
            request,
            request.headers["content-length"],
            binding,
          );
          sendJson(response, 200, { file: result });
          return;
        }
        const body = await readRequestBody(request);
        if (
          request.method === "POST" &&
          pathname === "/api/render-jobs/preflight"
        ) {
          if (
            typeof body.revision !== "string" ||
            !Array.isArray(body.aspects) ||
            body.aspects.length === 0 ||
            new Set(body.aspects).size !== body.aspects.length ||
            body.aspects.some(
              (aspect) => !["landscape", "portrait"].includes(aspect),
            )
          )
            throw new Error("revisionと対象画角が必要です");
          const result = await preflightRenderJob(
            projectId,
            body.revision,
            body.aspects,
          );
          sendJson(response, 200, result);
          return;
        }
        if (request.method === "POST" && pathname === "/api/render-jobs") {
          if (typeof body.revision !== "string")
            throw new Error("編集計画revisionが必要です");
          const result = await startRenderJob(
            projectId,
            body.aspects ?? ["landscape", "portrait"],
            body.revision,
            { source: "editor", observedOutputs: body.observedOutputs, range: body.range },
          );
          if (result.revisionConflict) {
            sendJson(response, 409, {
              error:
                "編集計画が更新されました。再読み込みしてから書き出してください",
              conflict: true,
              revision: result.revision,
            });
            return;
          }
          if (result.conflict) {
            sendJson(response, 409, {
              error: "この作品の書き出しjobは実行中です",
              job: result.job,
            });
            return;
          }
          sendJson(response, 202, { job: result.job });
          return;
        }
        const cancelRenderMatch = pathname.match(
          /^\/api\/render-jobs\/([a-f0-9-]{36})\/cancel$/,
        );
        if (request.method === "POST" && cancelRenderMatch) {
          const job = await cancelRenderJob(projectId, cancelRenderMatch[1]);
          sendJson(
            response,
            job ? 202 : 404,
            job ? { job } : { error: "書き出しjobが見つかりません" },
          );
          return;
        }
        if (
          request.method === "POST" &&
          pathname === "/api/editor/voice/generate"
        ) {
          if (
            typeof body.revision !== "string" ||
            typeof body.metadata !== "object" ||
            !body.metadata ||
            Array.isArray(body.metadata)
          ) {
            throw new Error("音声生成情報と編集計画revisionが必要です");
          }
          let metadata = body.metadata;
          if (Object.hasOwn(metadata, "instructions"))
            throw new Error(
              "engine固有指示は未対応です。指示はテキスト本文に含めてください",
            );
          metadata = parseVoiceGenerationMetadata(metadata);
          const preserveAssets = readPreservedVoiceAssets(body.preserveAssets);
          const engine = metadata.engine;
          const current = await readEditorPlan(projectId);
          if (current.revision !== body.revision) {
            sendJson(response, 409, {
              error:
                "編集計画が更新されました。再読み込みしてから生成してください",
              conflict: true,
              revision: current.revision,
            });
            return;
          }
          const sourceCaptionId = body.sourceCaptionId;
          let sourceCaption;
          if (sourceCaptionId !== undefined) {
            sourceCaption = current.plan.items.find(
              (item) => item.id === sourceCaptionId && item.type === "caption",
            );
            if (!sourceCaption) throw new Error("生成元の字幕が見つかりません");
          }
          let replaceItem;
          if (body.replaceItemId !== undefined) {
            replaceItem = current.plan.items.find(
              (item) => item.id === body.replaceItemId,
            );
            if (!replaceItem || replaceItem.type !== "audio")
              throw new Error("置換対象の音声アイテムが見つかりません");
          }
          if (!replaceItem && sourceCaptionId !== undefined)
            replaceItem = current.plan.items.find(
              (item) =>
                item.type === "audio" &&
                item.sourceCaptionId === sourceCaptionId,
            );
          const linkedSourceVideo = replaceItem?.groupId
            ? current.plan.items.find(
                (item) =>
                  item.type === "video" &&
                  item.groupId === replaceItem.groupId &&
                  item.asset === replaceItem.asset &&
                  item.settings.sourceAudio?.hasAudio === true &&
                  item.startFrame === replaceItem.startFrame &&
                  item.durationFrames === replaceItem.durationFrames &&
                  item.sourceStartFrame === replaceItem.sourceStartFrame,
              )
            : undefined;
          const sourceAudioWrapper = replaceItem
            ? current.plan.legacyV1?.sceneWrappers.find(
                (wrapper) => wrapper.sourceAudioItemId === replaceItem.id,
              )
            : undefined;
          let trackId = sourceAudioWrapper
            ? "audio-sfx"
            : (replaceItem?.trackId ?? body.trackId);
          if (
            sourceCaptionId !== undefined &&
            !replaceItem &&
            trackId === "audio-voice" &&
            current.plan.legacyV1?.audioItems.voiceItemId
          )
            trackId = "audio-sfx";
          const track = current.plan.tracks.find(
            (candidate) => candidate.id === trackId,
          );
          const legacyCategoryTrack =
            current.plan.legacyV1 &&
            !replaceItem &&
            {
              "audio-music": "music",
              "audio-voice": "voice",
              "audio-sfx": "sfx",
            }[trackId];
          const createVoiceTrack =
            !current.plan.legacyV1 &&
            !replaceItem &&
            sourceCaptionId !== undefined &&
            trackId === "audio-voice";
          if (
            (!track &&
              !sourceAudioWrapper &&
              !legacyCategoryTrack &&
              !createVoiceTrack) ||
            (track && track.type !== "audio")
          )
            throw new Error("音声アイテムを配置する音声トラックが必要です");
          const affectedTrackIds = new Set([trackId]);
          if (sourceAudioWrapper) {
            affectedTrackIds.add(replaceItem.trackId);
            const sourceVideo = current.plan.items.find(
              (item) => item.id === sourceAudioWrapper.baseItemId,
            );
            if (sourceVideo?.type === "video")
              affectedTrackIds.add(sourceVideo.trackId);
          }
          if (
            linkedSourceVideo &&
            current.plan.items.filter(
              (item) =>
                item.id !== replaceItem.id &&
                item.groupId === replaceItem.groupId,
            ).length === 1
          )
            affectedTrackIds.add(linkedSourceVideo.trackId);
          const lockedTrack = current.plan.tracks.find(
            (candidate) =>
              affectedTrackIds.has(candidate.id) && candidate.locked,
          );
          if (lockedTrack)
            throw new Error(
              `トラック「${lockedTrack.id}」はロック中のため音声を生成できません`,
            );
          let legacyAudioCategory;
          if (current.plan.legacyV1 && !replaceItem) {
            legacyAudioCategory = {
              "audio-music": "music",
              "audio-voice": "voice",
              "audio-sfx": "sfx",
            }[trackId];
            if (!legacyAudioCategory)
              throw new Error(
                "v1由来の計画では音楽・ナレーション・効果音トラックを選択してください",
              );
            if (
              (legacyAudioCategory === "music" &&
                current.plan.legacyV1.audioItems.musicItemId) ||
              (legacyAudioCategory === "voice" &&
                current.plan.legacyV1.audioItems.voiceItemId)
            )
              throw new Error(
                `v1の${legacyAudioCategory === "music" ? "音楽" : "ナレーション"}枠は既に使用されています`,
              );
          }
          const startFrame =
            replaceItem?.startFrame ??
            body.startFrame ??
            sourceCaption?.startFrame;
          if (!Number.isSafeInteger(startFrame) || startFrame < 0)
            throw new Error("開始フレームは0以上の整数が必要です");
          await withVoiceGenerationSlot(async () => {
            const selectedEngine = (
              await voiceService.getVoiceEngineAvailability()
            ).find((entry) => entry.engine === engine);
            if (!selectedEngine?.available)
              throw new VoiceProviderError("provider_unavailable");
            const latest = await readEditorPlan(projectId);
            if (latest.revision !== body.revision) {
              sendJson(response, 409, {
                error:
                  "編集計画が更新されました。再読み込みしてから生成してください",
                conflict: true,
                revision: latest.revision,
              });
              return;
            }
            const newlyLockedTrack = latest.plan.tracks.find(
              (candidate) =>
                affectedTrackIds.has(candidate.id) && candidate.locked,
            );
            if (newlyLockedTrack)
              throw new Error(
                `トラック「${newlyLockedTrack.id}」はロック中のため音声を生成できません`,
              );
            const asset = await voiceService.generateVoiceAsset(metadata);
            try {
              const durationFrames =
                await voiceService.getVoiceAssetDurationFrames(
                  asset,
                  current.plan.fps,
                );
              const nextPlan = structuredClone(current.plan);
              const settings = {
                ...(replaceItem?.settings ?? { gain: 1 }),
                voiceGeneration: metadata,
              };
              if (replaceItem)
                fitAudioSettingsToDuration(settings, durationFrames);
              const item = {
                id: replaceItem?.id ?? `voice-${crypto.randomUUID()}`,
                trackId,
                type: "audio",
                asset,
                startFrame,
                durationFrames,
                sourceStartFrame: 0,
                ...(sourceCaptionId === undefined
                  ? replaceItem?.sourceCaptionId === undefined
                    ? {}
                    : { sourceCaptionId: replaceItem.sourceCaptionId }
                  : { sourceCaptionId }),
                ...(replaceItem?.groupId && !linkedSourceVideo
                  ? { groupId: replaceItem.groupId }
                  : {}),
                settings,
              };
              if (replaceItem) {
                nextPlan.items[
                  nextPlan.items.findIndex(
                    (candidate) => candidate.id === replaceItem.id,
                  )
                ] = item;
                if (sourceAudioWrapper) {
                  const nextSourceAudioWrapper =
                    nextPlan.legacyV1.sceneWrappers.find(
                      (wrapper) => wrapper.sourceAudioItemId === replaceItem.id,
                    );
                  const sourceVideo = nextPlan.items.find(
                    (candidate) =>
                      candidate.id === nextSourceAudioWrapper?.baseItemId,
                  );
                  if (
                    !nextSourceAudioWrapper ||
                    !sourceVideo ||
                    sourceVideo.type !== "video"
                  )
                    throw new Error("置換元の動画音声アイテムが見つかりません");
                  sourceVideo.settings.sourceAudio.hasAudio = false;
                  delete nextSourceAudioWrapper.sourceAudioItemId;
                  nextPlan.legacyV1.audioItems.sfxItemIds.push(item.id);
                  if (
                    !nextPlan.legacyV1.sceneWrappers.some(
                      (wrapper) => wrapper.sourceAudioItemId !== undefined,
                    )
                  ) {
                    nextPlan.legacyV1.trackOrderIds =
                      nextPlan.legacyV1.trackOrderIds.filter(
                        (id) => id !== "audio-video",
                      );
                    if (
                      !nextPlan.items.some(
                        (candidate) => candidate.trackId === "audio-video",
                      )
                    ) {
                      nextPlan.tracks = nextPlan.tracks.filter(
                        (candidate) => candidate.id !== "audio-video",
                      );
                    }
                  }
                  if (
                    !nextPlan.tracks.some(
                      (candidate) => candidate.id === "audio-sfx",
                    )
                  ) {
                    nextPlan.tracks.push({
                      id: "audio-sfx",
                      type: "audio",
                      order:
                        Math.max(
                          ...nextPlan.tracks.map(
                            (candidate) => candidate.order,
                          ),
                        ) + 1,
                      visible: true,
                      locked: false,
                      gain: 1,
                      muted: false,
                    });
                  }
                  if (!nextPlan.legacyV1.trackOrderIds.includes("audio-sfx"))
                    nextPlan.legacyV1.trackOrderIds.push("audio-sfx");
                }
                if (linkedSourceVideo) {
                  const remainingGroup = nextPlan.items.filter(
                    (candidate) =>
                      candidate.id !== replaceItem.id &&
                      candidate.groupId === replaceItem.groupId,
                  );
                  if (remainingGroup.length === 1)
                    delete remainingGroup[0].groupId;
                }
              } else nextPlan.items.push(item);
              if (sourceCaptionId !== undefined) {
                const caption = nextPlan.items.find(
                  (candidate) =>
                    candidate.id === sourceCaptionId &&
                    candidate.type === "caption",
                );
                if (caption) caption.settings.voiceGeneration = metadata;
              }
              if (
                !nextPlan.tracks.some((candidate) => candidate.id === trackId)
              ) {
                nextPlan.tracks.push({
                  id: trackId,
                  type: "audio",
                  order:
                    Math.max(
                      ...nextPlan.tracks.map((candidate) => candidate.order),
                    ) + 1,
                  visible: true,
                  locked: false,
                  gain: 1,
                  muted: false,
                });
                if (nextPlan.legacyV1) {
                  const legacyTrackIds = new Set([
                    ...nextPlan.legacyV1.trackOrderIds,
                    trackId,
                  ]);
                  nextPlan.legacyV1.trackOrderIds = nextPlan.tracks
                    .filter((candidate) => legacyTrackIds.has(candidate.id))
                    .sort((left, right) => left.order - right.order)
                    .map((candidate) => candidate.id);
                }
              }
              if (legacyAudioCategory === "music")
                nextPlan.legacyV1.audioItems.musicItemId = item.id;
              else if (legacyAudioCategory === "voice")
                nextPlan.legacyV1.audioItems.voiceItemId = item.id;
              else if (legacyAudioCategory === "sfx")
                nextPlan.legacyV1.audioItems.sfxItemIds.push(item.id);
              if (nextPlan.legacyV1) await prepareRenderPlan(nextPlan);
              const saved = await saveWithLockRecovery(
                projectId,
                () => saveEditorPlan(projectId, nextPlan, body.revision),
                false,
              );
              if (saved.conflict) {
                sendJson(response, 409, {
                  error:
                    "音声は生成しましたが、編集計画が更新されたため追加できませんでした。素材は保持されています。再読み込みしてから再試行してください",
                  conflict: true,
                  revision: saved.revision,
                  asset,
                });
                return;
              }
              await removeSupersededGeneratedVoiceAsset(
                replaceItem?.asset,
                voiceService,
                preserveAssets,
              );
              sendJson(response, 201, {
                item,
                plan: saved.plan,
                revision: saved.revision,
                asset,
              });
            } catch (error) {
              try {
                await (
                  voiceService.removeGeneratedVoiceAsset ??
                  removeGeneratedVoiceAsset
                )(asset);
              } catch {
                // Preserve the original duration or save error; cleanup is best effort.
              }
              throw error;
            }
          });
          return;
        }
        if (
          request.method === "POST" &&
          pathname === "/api/editor/voice/adopt"
        ) {
          if (
            typeof body.revision !== "string" ||
            typeof body.sourceCaptionId !== "string" ||
            typeof body.asset !== "string" ||
            typeof body.metadata !== "object" ||
            !body.metadata ||
            Array.isArray(body.metadata)
          )
            throw new Error(
              "編集計画revision、字幕ID、生成済みWAV、音声生成設定が必要です",
            );
          if (Object.hasOwn(body.metadata, "instructions"))
            throw new Error(
              "engine固有指示は未対応です。指示はテキスト本文に含めてください",
            );
          const metadata = parseVoiceGenerationMetadata(body.metadata);
          const preserveAssets = readPreservedVoiceAssets(body.preserveAssets);
          if (!/^assets\/audio\/voice-[0-9a-f-]+\.wav$/.test(body.asset))
            throw new Error("生成された音声WAVの相対パスが必要です");
          const resolved = await resolveSafeAssetFile(dataRoot, body.asset);
          if (resolved.kind !== "audio" || resolved.extension !== ".wav")
            throw new Error("採用できる生成WAVが見つかりません");
          const current = await readEditorPlan(projectId);
          if (current.revision !== body.revision) {
            sendJson(response, 409, {
              error:
                "編集計画が更新されました。生成済みWAVは保持されています。再読み込みして再採用してください",
              conflict: true,
              revision: current.revision,
              asset: body.asset,
            });
            return;
          }
          const caption = current.plan.items.find(
            (item) =>
              item.id === body.sourceCaptionId && item.type === "caption",
          );
          if (!caption) throw new Error("生成元の字幕が見つかりません");
          const durationFrames = await voiceService.getVoiceAssetDurationFrames(
            body.asset,
            current.plan.fps,
          );
          if (!Number.isSafeInteger(durationFrames) || durationFrames < 1)
            throw new Error("生成WAVの尺が不正です");
          const nextPlan = structuredClone(current.plan);
          const existing = nextPlan.items.find(
            (item) =>
              item.type === "audio" &&
              item.sourceCaptionId === body.sourceCaptionId,
          );
          const supersededAsset = existing?.asset;
          const trackId =
            existing?.trackId ??
            (nextPlan.legacyV1?.audioItems.voiceItemId
              ? "audio-sfx"
              : "audio-voice");
          let track = nextPlan.tracks.find(
            (candidate) => candidate.id === trackId,
          );
          if (!track) {
            track = {
              id: trackId,
              type: "audio",
              order:
                Math.max(
                  -1,
                  ...nextPlan.tracks.map((candidate) => candidate.order),
                ) + 1,
              visible: true,
              locked: false,
              gain: 1,
              muted: false,
            };
            nextPlan.tracks.push(track);
            if (nextPlan.legacyV1) {
              nextPlan.legacyV1.trackOrderIds.push(trackId);
              nextPlan.legacyV1.trackOrderIds = nextPlan.tracks
                .filter((candidate) =>
                  nextPlan.legacyV1.trackOrderIds.includes(candidate.id),
                )
                .sort((left, right) => left.order - right.order)
                .map((candidate) => candidate.id);
            }
          }
          if (track.type !== "audio" || track.locked)
            throw new Error(
              "ナレーショントラックがロック中か、音声トラックではありません",
            );
          const item = {
            id: existing?.id ?? `voice-${crypto.randomUUID()}`,
            trackId,
            type: "audio",
            asset: body.asset,
            startFrame: existing?.startFrame ?? caption.startFrame,
            durationFrames,
            sourceStartFrame: 0,
            sourceCaptionId: body.sourceCaptionId,
            ...(existing?.groupId ? { groupId: existing.groupId } : {}),
            settings: {
              ...(existing?.settings ?? { gain: 1 }),
              voiceGeneration: metadata,
            },
          };
          if (existing)
            fitAudioSettingsToDuration(item.settings, durationFrames);
          if (existing)
            nextPlan.items[
              nextPlan.items.findIndex(
                (candidate) => candidate.id === existing.id,
              )
            ] = item;
          else nextPlan.items.push(item);
          if (nextPlan.legacyV1 && !existing) {
            if (trackId === "audio-voice")
              nextPlan.legacyV1.audioItems.voiceItemId = item.id;
            else nextPlan.legacyV1.audioItems.sfxItemIds.push(item.id);
          }
          if (nextPlan.legacyV1) await prepareRenderPlan(nextPlan);
          const saved = await saveWithLockRecovery(
            projectId,
            () => saveEditorPlan(projectId, nextPlan, body.revision),
            false,
          );
          if (saved.conflict) {
            sendJson(response, 409, {
              error:
                "WAVは保持されていますが、編集計画が更新されたため採用できませんでした。再読み込みして再採用してください",
              conflict: true,
              revision: saved.revision,
              asset: body.asset,
            });
            return;
          }
          await removeSupersededGeneratedVoiceAsset(
            supersededAsset,
            voiceService,
            preserveAssets,
          );
          sendJson(response, 200, {
            item,
            plan: saved.plan,
            revision: saved.revision,
            asset: body.asset,
          });
          return;
        }
        if (request.method === "PUT" && pathname === "/api/plan") {
          const saved = await saveWithLockRecovery(
            projectId,
            () => savePlan(projectId, body.plan, body.revision),
            true,
          );
          if (saved.conflict) {
            sendJson(response, 409, {
              error:
                "別の編集で編集計画が更新されました。再読み込みしてから編集してください",
              ...saved,
            });
            return;
          }
          sendJson(response, 200, {
            plan: body.plan,
            revision: saved.revision,
          });
          return;
        }
        if (request.method === "PUT" && pathname === "/api/editor-plan") {
          const saved = await saveWithLockRecovery(
            projectId,
            () => saveEditorPlan(projectId, body.plan, body.revision),
            false,
          );
          if (saved.conflict) {
            sendJson(response, 409, {
              error:
                saved.error ??
                "編集計画が更新されました。再読み込みしてから保存してください",
              conflict: true,
              revision: saved.revision,
            });
            return;
          }
          const durationFrames = saved.plan.items.reduce(
            (duration, item) =>
              Math.max(duration, item.startFrame + item.durationFrames),
            0,
          );
          sendJson(response, 200, {
            plan: saved.plan,
            revision: saved.revision,
            sourceSchemaVersion: 2,
            durationFrames,
          });
          return;
        }
        if (request.method === "POST" && pathname === "/api/validate-plan") {
          if (!body.plan || body.plan.id !== projectId)
            throw new Error("検証する編集計画のidが不正です");
          await validatePlan(body.plan, dataRoot);
          sendJson(response, 200, { valid: true });
          return;
        }
        if (request.method === "POST" && pathname === "/api/preview") {
          if (!body.plan || body.plan.id !== projectId)
            throw new Error("プレビューする編集計画のidが不正です");
          const { renderPlan } = await prepareRenderPlan(body.plan);
          if (!new Set(["landscape", "portrait"]).has(body.aspect))
            throw new Error("aspectはlandscapeまたはportraitにしてください");
          response.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          response.end(previewDocument(renderPlan, body.aspect, origin, token));
          return;
        }
        if (request.method === "POST" && pathname === "/api/preview-frame") {
          if (!body.plan || body.plan.id !== projectId || body.plan.schemaVersion !== 2)
            throw new Error("プレビューする編集計画のidが不正です");
          if (!new Set(["landscape", "portrait"]).has(body.aspect) || !Number.isSafeInteger(body.frame) || body.frame < 0)
            throw new Error("画角またはframeが不正です");
          await validatePlanV2Assets(body.plan, dataRoot);
          const dependencies = await previewFrameDependencies(body.plan, body.frame, body.aspect);
          if (!dependencies) {
            response.writeHead(204, { "Cache-Control": "no-store" });
            response.end();
            return;
          }
          const key = previewFrameKey(dependencies);
          const { renderPlan } = await prepareRenderPlan(body.plan);
          const dimensions = body.aspect === "landscape" ? { width: 1920, height: 1080 } : { width: 1080, height: 1920 };
          const cached = await previewFrames.get(key, previewDocument(renderPlan, body.aspect, origin, token), body.frame, dimensions, origin);
          if (previewFrameKey(await previewFrameDependencies(body.plan, body.frame, body.aspect)) !== key) {
            previewFrames.delete(key);
            throw new Error("プレビュー素材がcapture中に変更されました");
          }
          response.writeHead(200, {
            "Content-Type": "image/png",
            "Content-Length": cached.image.byteLength,
            "Cache-Control": "no-store",
            "X-Preview-Frame-Cache": cached.hit ? "hit" : "miss",
            "X-Content-Type-Options": "nosniff",
          });
          response.end(cached.image);
          return;
        }
      }
      response.writeHead(404);
      response.end("Not found");
    } catch (error) {
      if (response.headersSent || response.destroyed) return;
      const voiceApiError = pathname === "/api/editor/voice/generate";
      const voiceCatalogApiError = pathname === "/api/editor/voice/catalog";
      const providerError =
        voiceApiError && error instanceof VoiceProviderError;
      const filesystemError =
        voiceApiError &&
        typeof error?.code === "string" &&
        /^E[A-Z0-9]+$/.test(error.code);
      if (filesystemError)
        console.error("Voice generation filesystem error:", error);
      const message = providerError
        ? error.message
        : filesystemError
          ? "音声生成に失敗しました。保存先を確認してください。"
          : error.message;
      const status = providerError
        ? 502
        : (error.statusCode ??
          (voiceCatalogApiError
            ? 502
            : filesystemError
              ? 500
              : error.message.includes("1MB")
                ? 413
                : 400));
      if (pathname.startsWith("/api/")) {
        const value = { error: message };
        if (providerError) {
          value.code = error.failureCode;
          if (error.providerStatus !== undefined)
            value.providerStatus = error.providerStatus;
        }
        if (error instanceof AssetImportError) {
          Object.assign(value, { code: error.code, ...error.details });
        }
        if (error instanceof V1ProjectionError) {
          value.message = error.message;
          value.code = error.code;
          value.path = error.path;
        }
        sendJson(response, status, value);
      } else {
        response.writeHead(status, {
          "Content-Type": "text/plain; charset=utf-8",
        });
        response.end(error.message);
      }
    }
  });
  server.on("close", () => {
    void cleanupAssetImports();
    void videoProxies.close();
    void timelineThumbnails.close();
    void previewFrames.close();
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`ビジュアル編集画面: ${origin}/editor-next`);
    console.log("終了するには Ctrl+C を押してください。");
  });
  return server;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const projectId = process.argv[2];
    if (!projectId)
      throw new Error("使い方: pnpm run edit <作品名> [--port 4173]");
    const portIndex = process.argv.indexOf("--port");
    const port = portIndex >= 0 ? Number(process.argv[portIndex + 1]) : 4173;
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error("ポート番号が不正です");
    const initial = await readEditorPlan(projectId);
    console.log(
      `編集計画を読み込みました: ${path.relative(dataRoot, initial.file)} (${initial.durationFrames} frames)`,
    );
    const server = startEditor(projectId, port);
    const stop = () => server.close();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch (error) {
    console.error(`編集画面を起動できません: ${error.message}`);
    process.exitCode = 1;
  }
}
