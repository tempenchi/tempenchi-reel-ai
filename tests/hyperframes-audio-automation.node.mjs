import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { renderPlanHtml } from "../src/render-plan-html.mjs";
import { dataRoot, sourceRoot } from "../scripts/project-utils.mjs";

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: sourceRoot,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    timeout: 180_000,
    ...options,
  });
}

function createRenderPlan() {
  return {
    id: "audio-automation-fallback",
    fps: 30,
    durationFrames: 60,
    legacyDurationFrames: 0,
    style: {
      background: "#101820",
      accent: "#ffe14a",
      captionColor: "#ffffff",
      captionPlate: "rgba(8, 12, 18, 0.78)",
      captionFont: "Noto Sans JP",
      captionWeight: 900,
      captionOutline: "#111820",
      captionRadius: 22,
      titleFont: "Noto Sans JP",
    },
    visualNodes: [],
    audioClips: [
      {
        kind: "item",
        id: "audio-automation-fallback-clip",
        itemId: "audio-automation-fallback-clip",
        trackId: "audio",
        asset: "assets/samples/generated-silence.wav",
        startFrame: 0,
        durationFrames: 60,
        sourceStartFrame: 0,
        volume: 1,
      },
    ],
    audioExpected: true,
    hasNativeVisuals: false,
    hasNativeItems: true,
    isV2: true,
  };
}

test("HyperFrames treats volume automation fallback as a render failure", async () => {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "hyperframes-audio-automation-"));
  const stage = path.join(temporaryRoot, "stage");
  const wrapperPath = path.join(temporaryRoot, "ffmpeg-wrapper.cjs");
  const plainOutput = path.join(temporaryRoot, "plain.mp4");
  const degradedOutput = path.join(temporaryRoot, "degraded.mp4");

  try {
    await fs.mkdir(stage);
    await fs.symlink(path.join(dataRoot, "assets"), path.join(stage, "assets"), "dir");
    await fs.symlink(path.join(sourceRoot, "node_modules"), path.join(stage, "node_modules"), "dir");

    const plainHtml = renderPlanHtml(createRenderPlan(), "landscape");
    await fs.writeFile(path.join(stage, "index.html"), plainHtml);
    await fs.writeFile(path.join(stage, "meta.json"), JSON.stringify({ id: "audio-automation-fallback", name: "audio automation" }));

    const realFfmpeg = run("which", ["ffmpeg"]);
    assert.equal(realFfmpeg.status, 0, realFfmpeg.stderr);
    const realFfmpegPath = realFfmpeg.stdout.trim();
    await fs.writeFile(
      wrapperPath,
      [
        "#!/usr/bin/env node",
        "const fs = require('node:fs');",
        "const { spawnSync } = require('node:child_process');",
        "const args = process.argv.slice(2);",
        "const effectiveArgs = [...args];",
        "const scriptIndex = args.indexOf('-filter_complex_script');",
        "const filterScript = scriptIndex >= 0 ? fs.readFileSync(args[scriptIndex + 1], 'utf8') : '';",
        "if (process.env.VIDEO_STUDIO_TEST_FORCE_AUTOMATION_BAKE_FAILURE === '1' && scriptIndex >= 0) {",
        "  if (filterScript.includes('if(lt(t') && filterScript.includes('eval=frame')) {",
        "    process.stderr.write('forced automation filter failure\\n');",
        "    process.exit(86);",
        "  }",
        "}",
        "const outputPath = args.at(-1);",
        "const sourceInput = args.indexOf('-i') >= 0 ? args[args.indexOf('-i') + 1] : '';",
        "if (process.env.VIDEO_STUDIO_TEST_FORCE_AUTOMATION_BAKE_FAILURE === '1' && sourceInput.endsWith('generated-silence.wav') && outputPath.endsWith('-trimmed.wav')) {",
        "  const codecIndex = effectiveArgs.indexOf('pcm_s16le');",
        "  if (codecIndex >= 0) effectiveArgs[codecIndex] = 'pcm_s24le';",
        "}",
        "const result = spawnSync(process.env.VIDEO_STUDIO_TEST_REAL_FFMPEG, effectiveArgs, { stdio: 'inherit' });",
        "process.exit(result.status ?? 1);",
      ].join("\n"),
      { mode: 0o755 },
    );

    const hyperframes = path.join(sourceRoot, "node_modules", ".bin", "hyperframes");
    const renderArgs = [
      "render",
      "--output",
      plainOutput,
      "--fps",
      "30",
      "--workers",
      "1",
      "--quality",
      "draft",
      "--resolution",
      "landscape",
    ];
    const environment = {
      ...process.env,
      HYPERFRAMES_FFMPEG_PATH: wrapperPath,
      VIDEO_STUDIO_TEST_REAL_FFMPEG: realFfmpegPath,
    };
    const plainResult = run(hyperframes, renderArgs, { cwd: stage, env: environment });
    assert.equal(plainResult.status, 0, plainResult.stderr);

    const automation = JSON.stringify({
      version: 1,
      lanes: [{ target: "volume", points: [{ t: 0, v: 1 }, { t: 1, v: 0.25 }] }],
    });
    const automatedHtml = plainHtml.replace(
      'data-volume="1"',
      `data-volume="1" data-automation='${automation}'`,
    );
    assert.notEqual(automatedHtml, plainHtml, "audio automation attribute was not inserted");
    await fs.writeFile(path.join(stage, "index.html"), automatedHtml);

    const degradedResult = run(
      hyperframes,
      [...renderArgs.slice(0, 2), degradedOutput, ...renderArgs.slice(3)],
      {
        cwd: stage,
        env: { ...environment, VIDEO_STUDIO_TEST_FORCE_AUTOMATION_BAKE_FAILURE: "1" },
      },
    );
    const output = `${degradedResult.stdout}\n${degradedResult.stderr}`;
    assert.notEqual(degradedResult.status, 0, `automation fallback should fail the render\n${output}`);
    assert.match(output, /Audio processing did not preserve the requested audio result/i);
    assert.match(output, /Volume automation exceeded this ffmpeg build's expression limits/i);
  } finally {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  }
});
