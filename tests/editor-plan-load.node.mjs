import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import test from "node:test";
import { migrateV1 } from "../dist/editor-server/shared/edit-plan-v2.js";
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

function revision(contents) {
  return crypto.createHash("sha256").update(contents).digest("hex");
}

function maxItemEnd(plan) {
  return plan.items.reduce(
    (maximum, item) => Math.max(maximum, item.startFrame + item.durationFrames),
    0,
  );
}

async function readSamplePlan() {
  const file = path.join(dataRoot, "projects", "fixture-travel", "edit-plan.json");
  return JSON.parse(await fs.readFile(file, "utf8"));
}

function sameSourceVideoGroup(plan, includeAudio) {
  const groupedPlan = structuredClone(plan);
  const source = groupedPlan.items.find((item) => item.type === "video");
  assert.ok(source);
  const suffix = includeAudio ? "grouped-audio" : "videos-only";
  const groupId = `load-${suffix}-group`;
  const order = Math.max(...groupedPlan.tracks.map((track) => track.order)) + 1;
  const videoTrackId = `load-${suffix}-video-track`;
  groupedPlan.tracks.push({
    id: videoTrackId,
    type: "video",
    order,
    visible: true,
    locked: false,
  });
  const createVideo = (id, startFrame) => ({
    ...structuredClone(source),
    id,
    trackId: videoTrackId,
    startFrame,
    durationFrames: 30,
    sourceStartFrame: 0,
    groupId,
    settings: { ...structuredClone(source.settings), sourceAudio: { hasAudio: true, gain: 1 } },
  });
  groupedPlan.items.push(createVideo(`load-${suffix}-video-1`, 0));
  groupedPlan.items.push(createVideo(`load-${suffix}-video-2`, 30));
  if (includeAudio) {
    const audioTrackId = `load-${suffix}-audio-track`;
    groupedPlan.tracks.push({
      id: audioTrackId,
      type: "audio",
      order: order + 1,
      visible: true,
      locked: false,
      gain: 1,
      muted: false,
    });
    groupedPlan.items.push({
      id: `load-${suffix}-audio`,
      trackId: audioTrackId,
      type: "audio",
      asset: source.asset,
      startFrame: 0,
      durationFrames: 30,
      sourceStartFrame: 0,
      groupId,
      settings: { gain: 1 },
    });
  }
  return groupedPlan;
}

async function waitForServer(child, origin) {
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
  });
  const timeoutAt = Date.now() + 10_000;
  while (Date.now() < timeoutAt) {
    if (child.exitCode !== null) throw new Error(`編集サーバーが起動前に終了しました: ${output}`);
    try {
      const response = await fetch(`${origin}/`);
      if (response.status === 200) return;
    } catch {
      // The CLI has not bound its port yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`編集サーバーの起動がタイムアウトしました: ${output}`);
}

async function stopChild(child) {
  if (child.exitCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}

test("GET /api/editor-plan migrates v1 in memory and leaves the old API unchanged", async () => {
  const projectId = "fixture-travel";
  const port = await findFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const file = path.join(dataRoot, "projects", projectId, "edit-plan.json");
  const child = spawn(
    process.execPath,
    ["scripts/editor-server.mjs", projectId, "--port", String(port)],
    {
      cwd: repositoryRoot,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  try {
    await waitForServer(child, origin);
    const originalBytes = await fs.readFile(file);
    const originalPlan = JSON.parse(originalBytes.toString("utf8"));
    const response = await fetch(`${origin}/api/editor-plan`);
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.sourceSchemaVersion, 1);
    assert.equal(result.plan.schemaVersion, 2);
    assert.equal(result.plan.id, projectId);
    assert.equal(result.revision, revision(originalBytes));
    assert.equal(result.durationFrames, maxItemEnd(result.plan));

    const oldResponse = await fetch(`${origin}/api/plan`);
    const oldResult = await oldResponse.json();
    assert.equal(oldResponse.status, 200);
    assert.deepEqual(Object.keys(oldResult), ["plan", "revision", "timeline"]);
    assert.equal(oldResult.plan.schemaVersion, 1);
    assert.equal(oldResult.revision, revision(originalBytes));

    assert.deepEqual(await fs.readFile(file), originalBytes);
    assert.deepEqual(result.plan, migrateV1(originalPlan));
  } finally {
    await stopChild(child);
  }
});

test("CLI starts on v2 and the load API validates structure, project id, and item end", async () => {
  const projectId = `editor-plan-load-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const projectDirectory = path.join(dataRoot, "projects", projectId);
  const file = path.join(projectDirectory, "edit-plan.json");
  const v1Source = await readSamplePlan();
  v1Source.id = projectId;
  const v2Plan = migrateV1(v1Source);
  const music = v2Plan.items.find(
    (item) => item.type === "audio" && item.trackId === "audio-music",
  );
  assert.ok(music);
  music.durationFrames += 137;
  const contents = `${JSON.stringify(v2Plan, null, 2)}\n`;
  const port = await findFreePort();
  const origin = `http://127.0.0.1:${port}`;
  let child;

  await fs.mkdir(projectDirectory);
  try {
    await fs.writeFile(file, contents, { encoding: "utf8", flag: "wx" });
    child = spawn(
      process.execPath,
      ["scripts/editor-server.mjs", projectId, "--port", String(port)],
      {
        cwd: repositoryRoot,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    await waitForServer(child, origin);

    const response = await fetch(`${origin}/api/editor-plan`);
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.plan.schemaVersion, 2);
    assert.equal(result.plan.id, projectId);
    assert.equal(result.sourceSchemaVersion, 2);
    assert.equal(result.revision, revision(contents));
    assert.equal(result.durationFrames, maxItemEnd(v2Plan));
    assert.equal(result.durationFrames, music.startFrame + music.durationFrames);
    assert.equal(await fs.readFile(file, "utf8"), contents);

    const mismatched = structuredClone(v2Plan);
    mismatched.id = `${projectId}-other`;
    await fs.writeFile(file, `${JSON.stringify(mismatched)}\n`);
    const mismatchResponse = await fetch(`${origin}/api/editor-plan`);
    const mismatchError = await mismatchResponse.json();
    assert.equal(mismatchResponse.status, 400);
    assert.match(mismatchError.error, /作品フォルダ名と編集計画idが一致しません/);

    const invalid = structuredClone(v2Plan);
    invalid.items[0].trackId = "missing-track";
    await fs.writeFile(file, `${JSON.stringify(invalid)}\n`);
    const invalidResponse = await fetch(`${origin}/api/editor-plan`);
    const invalidError = await invalidResponse.json();
    assert.equal(invalidResponse.status, 400);
    assert.match(invalidError.error, /trackId/);

    const videosOnly = sameSourceVideoGroup(v2Plan, false);
    await fs.writeFile(file, `${JSON.stringify(videosOnly)}\n`);
    const videosOnlyResponse = await fetch(`${origin}/api/editor-plan`);
    const videosOnlyResult = await videosOnlyResponse.json();
    assert.equal(videosOnlyResponse.status, 200);
    assert.equal(
      videosOnlyResult.plan.items.filter((item) => item.groupId === "load-videos-only-group")
        .length,
      2,
    );

    const groupedAudio = sameSourceVideoGroup(v2Plan, true);
    await fs.writeFile(file, `${JSON.stringify(groupedAudio)}\n`);
    const groupedAudioResponse = await fetch(`${origin}/api/editor-plan`);
    const groupedAudioResult = await groupedAudioResponse.json();
    assert.equal(groupedAudioResponse.status, 200);
    assert.equal(
      groupedAudioResult.plan.items.find((item) => item.id === "load-grouped-audio-audio")
        .sourceVideoItemId,
      undefined,
    );
  } finally {
    if (child) await stopChild(child);
    await fs.rm(projectDirectory, { recursive: true, force: true });
  }
});
