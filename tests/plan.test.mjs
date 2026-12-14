import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Window } from "happy-dom";
import { renderCaption } from "../src/components/captions.mjs";
import { getTimeline } from "../src/timeline.mjs";
import { renderHtml } from "../src/render-html.mjs";
import { resolveAsset, validatePlan } from "../src/validate-plan.mjs";
import { loadPlan, dataRoot } from "../scripts/project-utils.mjs";
import { validateProbeResult } from "../scripts/verify-render.mjs";
import { createV1RenderPlan } from "../dist/editor-server/shared/render-plan.js";

test("V2 captions use CSS-safe DOM IDs while retaining their item IDs for editing", async () => {
  const { markup, animation } = renderCaption(
    { startFrame: 0 },
    { text: "caption", startFrame: 0, durationFrames: 10 },
    0,
    0,
    30,
    0,
    undefined,
    { itemId: "1-caption" },
  );
  const window = new Window();
  window.document.body.innerHTML = markup;
  const selector = animation.match(/tl\.fromTo\("([^"]+)"/)?.[1];

  assert.equal(selector, "#v2-caption-1-caption .caption-text");
  assert.equal(window.document.querySelectorAll(selector).length, 1);
  assert.equal(window.document.querySelector('[data-caption-item-id="1-caption"]')?.id, "v2-caption-1-caption");
  window.close();
});

test("timeline keeps crossfades on whole frame boundaries", async () => {
  const plan = { scenes: [
    { id: "one", durationFrames: 90, transitionOut: { type: "crossfade", durationFrames: 12 } },
    { id: "two", durationFrames: 60, transitionOut: { type: "cut", durationFrames: 0 } },
  ] };
  assert.deepEqual(getTimeline(plan), {
    scenes: [
      { id: "one", durationFrames: 90, transitionOut: { type: "crossfade", durationFrames: 12 }, startFrame: 0, endFrame: 90, trackIndex: 0, incomingTransition: { type: "cut", durationFrames: 0 } },
      { id: "two", durationFrames: 60, transitionOut: { type: "cut", durationFrames: 0 }, startFrame: 78, endFrame: 138, trackIndex: 1, incomingTransition: { type: "crossfade", durationFrames: 12 } },
    ],
    durationFrames: 138,
  });
});

test("sample edit plan validates and resolves an in-root asset", async () => {
  const { plan, checked } = await loadPlan("fixture-travel");
  assert.equal(checked.timeline.durationFrames, 582);
  assert.ok(resolveAsset(dataRoot, plan.scenes[0].asset).endsWith("generated-video.mp4"));
});

test("v1 style validation rejects inherited object property names", async () => {
  const { plan } = await loadPlan("fixture-travel");
  for (const style of ["__proto__", "constructor", "toString"]) {
    await assert.rejects(validatePlan({ ...plan, style }, dataRoot), /未定義のスタイル/);
  }
});

test("v1 audio pitch mode must be boolean before it reaches rendered HTML", async () => {
  const { plan } = await loadPlan("fixture-travel");
  const malicious = structuredClone(plan);
  malicious.audio.music.preservePitch = '"><script>window.__pitchInjection = true</script><audio data-x="';
  await assert.rejects(validatePlan(malicious, dataRoot), /preservePitchはboolean/);
});

test("caption speaker colors select a high-contrast plate while legacy captions retain preset styling", async () => {
  const { plan: sample } = await loadPlan("fixture-travel");
  const legacyPlan = structuredClone(sample);
  const legacyChecked = await validatePlan(legacyPlan, dataRoot);
  const legacyHtml = renderHtml(legacyPlan, legacyChecked, "landscape");
  assert.match(legacyHtml, /\.caption-text \{[^}]*color: var\(--caption\)/);
  assert.match(legacyHtml, /class="caption-text">Generated test caption/);
  assert.doesNotMatch(legacyHtml, /class="caption-text speaker-caption"/);

  const renderSpeakerColor = async (color) => {
    const plan = structuredClone(sample);
    plan.captionSpeakers = { constructor: { label: "話者", color } };
    plan.scenes[0].captions[0].speaker = "constructor";
    const checked = await validatePlan(plan, dataRoot);
    return renderHtml(plan, checked, "landscape");
  };

  const brightTextHtml = await renderSpeakerColor("#FFE08A");
  assert.match(brightTextHtml, /class="caption-text speaker-caption" style="--speaker-caption-color:#FFE08A;--speaker-caption-bg:#010308">Generated test caption/);
  const darkTextHtml = await renderSpeakerColor("#123456");
  assert.match(darkTextHtml, /class="caption-text speaker-caption" style="--speaker-caption-color:#123456;--speaker-caption-bg:#FFFDFB">Generated test caption/);
  const middleTextHtml = await renderSpeakerColor("#777777");
  assert.match(middleTextHtml, /class="caption-text speaker-caption" style="--speaker-caption-color:#777777;--speaker-caption-bg:#010308">Generated test caption/);
  assert.match(brightTextHtml, /\.caption-text\.speaker-caption \{[^}]*background: var\(--speaker-caption-bg\); color: var\(--speaker-caption-color\); text-shadow: [^}]*var\(--speaker-caption-bg\)/);

  const lowercaseHexHtml = await renderSpeakerColor("#ffe08a");
  assert.match(lowercaseHexHtml, /--speaker-caption-color:#FFE08A;--speaker-caption-bg:#010308/);
});

test("speaker caption plates maximize contrast and remain at least 4.5:1 for all sRGB luminances", async () => {
  const plates = ["#010308", "#FFFDFB"];
  const luminance = (hexColor) => {
    const channels = hexColor.slice(1).match(/.{2}/g).map((channel) => Number.parseInt(channel, 16) / 255);
    const [red, green, blue] = channels.map((channel) => channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4);
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const contrast = (first, second) => (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
  const plateLuminances = plates.map(luminance);
  const theoreticalWorstCase = Math.sqrt((plateLuminances[1] + 0.05) / (plateLuminances[0] + 0.05));
  assert.ok(theoreticalWorstCase >= 4.5, `worst-case contrast is ${theoreticalWorstCase.toFixed(3)}:1`);

  for (let gray = 0; gray < 256; gray += 1) {
    const channel = gray.toString(16).padStart(2, "0");
    const color = `#${channel}${channel}${channel}`;
    const { markup } = renderCaption(
      { startFrame: 0 },
      { text: "sample", startFrame: 0, durationFrames: 1, speaker: "test" },
      0,
      0,
      30,
      0,
      { test: { color } },
    );
    const selectedPlate = markup.match(/--speaker-caption-bg:(#[A-F\d]{6})/i)?.[1];
    assert.ok(selectedPlate, `gray ${gray} should have a speaker background`);
    assert.ok(plates.includes(selectedPlate), `gray ${gray} selected unexpected plate ${selectedPlate}`);

    const textLuminance = luminance(color);
    const selectedContrast = contrast(textLuminance, luminance(selectedPlate));
    const bestContrast = Math.max(...plateLuminances.map((plateLuminance) => contrast(textLuminance, plateLuminance)));
    assert.ok(selectedContrast >= 4.5, `gray ${gray} contrast is ${selectedContrast.toFixed(3)}:1`);
    assert.ok(Math.abs(selectedContrast - bestContrast) < 1e-10, `gray ${gray} did not select the highest-contrast plate`);
  }
});

test("caption speaker definitions and explicit assignments are validated", async () => {
  const { plan: sample } = await loadPlan("fixture-travel");
  const invalidPlans = [
    (plan) => { plan.captionSpeakers = []; },
    (plan) => { plan.captionSpeakers = { Narrator: { label: "語り", color: "#FFE08A" } }; },
    (plan) => { plan.captionSpeakers = { narrator: { label: "  ", color: "#FFE08A" } }; },
    (plan) => { plan.captionSpeakers = { narrator: { label: "語り", color: "red" } }; },
    (plan) => { plan.captionSpeakers = { narrator: { label: "語り", color: "#12345678" } }; },
    (plan) => { plan.captionSpeakers = { narrator: "語り" }; },
    (plan) => { plan.scenes[0].captions[0].speaker = ""; },
    (plan) => { plan.scenes[0].captions[0].speaker = "constructor"; },
    (plan) => { plan.captionSpeakers = { narrator: { label: "語り", color: "#FFE08A" } }; plan.scenes[0].captions[0].speaker = "missing"; },
  ];

  for (const mutate of invalidPlans) {
    const plan = structuredClone(sample);
    mutate(plan);
    await assert.rejects(validatePlan(plan, dataRoot));
  }
});

test("caption color rendering falls back safely if plan validation is bypassed", async () => {
  const { plan: sample } = await loadPlan("fixture-travel");
  const plan = structuredClone(sample);
  plan.captionSpeakers = { narrator: { label: "語り", color: "#FFE08A" } };
  plan.scenes[0].captions[0].speaker = "narrator";
  const checked = await validatePlan(plan, dataRoot);
  plan.captionSpeakers.narrator.color = '#123456" onmouseover="alert(1)';
  const html = renderHtml(plan, checked, "landscape");
  assert.match(html, /class="caption-text">Generated test caption/);
  assert.doesNotMatch(html, /class="caption-text speaker-caption"/);
  assert.doesNotMatch(html, /onmouseover="alert\(1\)/);
});

test("composite plan normalizes layer timing and renders aspect-specific media layouts", async () => {
  const { plan, checked } = await loadPlan("fixture-composite");
  const splitScene = checked.timeline.scenes[1];
  const layer = splitScene.layers[0];
  assert.equal(layer.absoluteStartFrame, splitScene.startFrame + 12);
  assert.equal(layer.absoluteEndFrame, splitScene.startFrame + 108);

  const landscape = renderHtml(plan, checked, "landscape");
  const portrait = renderHtml(plan, checked, "portrait");
  assert.match(landscape, /id="layer-media-1-train-video" class="clip" data-start="4\.2" data-duration="3\.2"[^>]*data-media-start="0\.5"[^>]*muted playsinline/);
  assert.match(landscape, /id="layer-viewport-1-train-video" class="layer-viewport" style="left:50%;top:0%;width:50%;height:100%;z-index:1"/);
  assert.match(portrait, /id="layer-viewport-1-train-video" class="layer-viewport" style="left:0%;top:50%;width:100%;height:50%;z-index:1"/);
  assert.match(landscape, /id="layer-media-0-coffee-picture" class="clip scene-media" data-start="0\.6" data-duration="3"/);
});

test("partial base layouts keep a fixed clipping viewport outside the zoom camera", async () => {
  const { plan: sample } = await loadPlan("fixture-composite");
  const plan = structuredClone(sample);
  plan.scenes[1].zoom = { from: 1, to: 2, durationFrames: 60 };
  const checked = await validatePlan(plan, dataRoot);
  const landscape = renderHtml(plan, checked, "landscape");
  const portrait = renderHtml(plan, checked, "portrait");

  assert.match(landscape, /id="base-viewport-1" class="base-viewport" style="left:0%;top:0%;width:50%;height:100%;"><div id="camera-1" class="camera">/);
  assert.match(portrait, /id="base-viewport-1" class="base-viewport" style="left:0%;top:0%;width:100%;height:50%;"><div id="camera-1" class="camera">/);
  assert.match(landscape, /\.base-viewport \{ position: absolute; overflow: hidden; \}/);
  assert.match(landscape, /\.camera \{ position: absolute; inset: 0; width: 100%; height: 100%; overflow: hidden; transform-origin: 50% 50%; \}/);
  assert.match(landscape, /tl\.fromTo\("#camera-1", \{ scale: 1 \}, \{ scale: 2,/);
});

test("composite layer layout, timing, media, and attributes are validated", async () => {
  const { plan: sample } = await loadPlan("fixture-composite");
  const mutateLayer = (mutate) => {
    const plan = structuredClone(sample);
    mutate(plan.scenes[1].layers[0]);
    return plan;
  };

  await assert.rejects(validatePlan(mutateLayer((layer) => { layer.layout.landscape.x = 0.75; }), dataRoot), /矩形/);
  await assert.rejects(validatePlan(mutateLayer((layer) => { delete layer.layout.portrait; }), dataRoot), /portrait/);
  await assert.rejects(validatePlan(mutateLayer((layer) => { layer.layout.landscape.extra = 1; }), dataRoot), /未対応/);
  await assert.rejects(validatePlan(mutateLayer((layer) => { layer.layout = { landscape: { x: 0, y: 0, width: 0.5, height: 1 }, portrait: { x: 0.5, y: 0, width: 0.6, height: 1 } }; }), dataRoot), /矩形/);
  await assert.rejects(validatePlan(mutateLayer((layer) => { layer.startFrame = 120; layer.durationFrames = 12; }), dataRoot), /シーン内/);
  await assert.rejects(validatePlan(mutateLayer((layer) => { layer.durationFrames = 200; }), dataRoot), /シーン内/);
  await assert.rejects(validatePlan(mutateLayer((layer) => { layer.sourceStartFrame = 200; }), dataRoot), /トリム範囲/);
  await assert.rejects(validatePlan(mutateLayer((layer) => { layer.asset = "assets/../../etc/passwd"; }), dataRoot), /素材パス/);
  await assert.rejects(validatePlan(mutateLayer((layer) => { layer.asset = "assets/samples/generated-image.svg"; }), dataRoot), /動画形式/);
  await assert.rejects(validatePlan(mutateLayer((layer) => { layer.fit = "cover;display:none"; }), dataRoot), /coverまたはcontain/);
  await assert.rejects(validatePlan(mutateLayer((layer) => { layer.opacity = '1" onerror="alert(1)'; }), dataRoot), /opacity/);
  await assert.rejects(validatePlan(mutateLayer((layer) => { layer.unexpected = true; }), dataRoot), /未対応/);
});

test("scene opacity is rejected and cannot inject markup when validation is bypassed", async () => {
  const { plan: sample } = await loadPlan("fixture-composite");
  const plan = structuredClone(sample);
  const attack = '1"><script>window.__opacityInjection=true</script><img src=x onerror=alert(1)>';
  plan.scenes[0].opacity = attack;
  await assert.rejects(validatePlan(plan, dataRoot), /scenes\[0\]\.opacity.*未対応/);

  const checked = await validatePlan(sample, dataRoot);
  checked.timeline.scenes[0].opacity = attack;
  checked.timeline.scenes[0].fit = 'cover"><script>window.__styleInjection=true</script><img src=x onerror=alert(1)>';
  const html = renderHtml(sample, checked, "landscape");
  assert.doesNotMatch(html, /<script>window\.__opacityInjection|<script>window\.__styleInjection|<img src=x onerror=alert\(1\)/);
  assert.match(html, /<(?:img|video) id="media-0"[^>]*style="[^"]*opacity:1;"(?: \/>|>)/);
  assert.match(html, /object-fit:cover&quot;&gt;&lt;script&gt;/);
});

test("video volume rejects non-numeric, non-finite, out-of-range, and injected values", async () => {
  const { plan: sample } = await loadPlan("fixture-travel");
  for (const volume of ['1" onmouseover="alert(1)', NaN, Infinity, -0.01, 1.01]) {
    const plan = structuredClone(sample);
    const scene = plan.scenes.find((item) => item.type === "video");
    scene.hasAudio = true;
    scene.volume = volume;
    await assert.rejects(validatePlan(plan, dataRoot), /volume/);
  }
});

test("rendered video volume is escaped as an HTML attribute", async () => {
  const { plan: sample } = await loadPlan("fixture-travel");
  const plan = structuredClone(sample);
  const scene = plan.scenes.find((item) => item.type === "video");
  scene.hasAudio = true;
  scene.volume = 0.5;
  const checked = await validatePlan(plan, dataRoot);
  checked.timeline.scenes.find((item) => item.type === "video").volume = '1" onmouseover="alert(1)';
  const html = renderHtml(plan, checked, "landscape");
  assert.ok(html.includes('data-volume="1&quot; onmouseover=&quot;alert(1)"'));
});

test("project folder name must match edit plan id", async () => {
  const projectRoot = path.join(dataRoot, "projects");
  const temporaryDirectory = path.join(projectRoot, `mismatched-project-${process.pid}`);
  fs.mkdirSync(temporaryDirectory);
  const projectId = path.basename(temporaryDirectory);
  fs.copyFileSync(path.join(projectRoot, "fixture-travel", "edit-plan.json"), path.join(temporaryDirectory, "edit-plan.json"));
  try {
    await assert.rejects(loadPlan(projectId), /一致しません/);
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test("render verification checks expected frame count and H.264/AAC codecs", async () => {
  const { plan, checked } = await loadPlan("fixture-travel");
  const renderPlan = createV1RenderPlan(plan, checked);
  const goodProbe = {
    format: { duration: "19.4", size: "1234" },
    streams: [
      { codec_type: "video", codec_name: "h264", width: 1920, height: 1080, avg_frame_rate: "30/1", nb_read_frames: "582" },
      { codec_type: "audio", codec_name: "aac" },
    ],
  };
  assert.equal(validateProbeResult(goodProbe, renderPlan, "landscape").frames, 582);
  const partialProbe = {
    ...goodProbe,
    format: { ...goodProbe.format, duration: "18" },
    streams: [
      { ...goodProbe.streams[0], nb_read_frames: "540" },
      goodProbe.streams[1],
    ],
  };
  assert.equal(
    validateProbeResult(partialProbe, renderPlan, "landscape", "partial.mp4", {
      startFrame: 30,
      endFrame: 570,
    }).frames,
    540,
  );
  const silentRenderPlan = { ...renderPlan, audioExpected: false };
  assert.throws(
    () => validateProbeResult(goodProbe, silentRenderPlan, "landscape"),
    /audio streamは不要ですが存在します/,
  );
  assert.throws(() => validateProbeResult({ ...goodProbe, format: { ...goodProbe.format, duration: "18" } }, renderPlan, "landscape"), /尺が違います/);
  assert.throws(() => validateProbeResult({ ...goodProbe, streams: [{ ...goodProbe.streams[0], nb_read_frames: "581" }, goodProbe.streams[1]] }, renderPlan, "landscape"), /フレーム数/);
  assert.throws(() => validateProbeResult({ ...goodProbe, streams: [{ ...goodProbe.streams[0], codec_name: "hevc" }, goodProbe.streams[1]] }, renderPlan, "landscape"), /video codec/);
  assert.throws(() => validateProbeResult({ ...goodProbe, streams: [goodProbe.streams[0], { ...goodProbe.streams[1], codec_name: "mp3" }] }, renderPlan, "landscape"), /audio codec/);
});

test("asset paths reject traversal, URI encoding, URLs, and missing files", async () => {
  for (const asset of ["assets/../../etc/passwd", "assets/%2e%2e/private", "https://example.com/a.mp4", "/etc/passwd", "assets/missing-file.jpg"]) {
    assert.throws(() => resolveAsset(dataRoot, asset));
  }
});

test("asset paths reject symlinks that escape the assets root", async () => {
  const linkPath = path.join(dataRoot, "assets/samples/test-escape-link");
  const outside = path.join(os.tmpdir(), `video-studio-outside-${process.pid}`);
  fs.writeFileSync(outside, "test");
  fs.symlinkSync(outside, linkPath);
  try {
    assert.throws(() => resolveAsset(dataRoot, "assets/samples/test-escape-link"));
  } finally {
    fs.rmSync(linkPath, { force: true });
    fs.rmSync(outside, { force: true });
  }
});

test("asset paths allow filenames beginning with two dots inside assets", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "video-studio-dotfile-"));
  const assets = path.join(directory, "assets");
  fs.mkdirSync(assets);
  fs.writeFileSync(path.join(assets, "..foo"), "safe");
  try {
    assert.equal(resolveAsset(directory, "assets/..foo"), path.join(assets, "..foo"));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
