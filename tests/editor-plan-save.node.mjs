import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { migrateV1, parseV2 } from "../dist/editor-server/shared/edit-plan-v2.js";
import { projectMigratedV2ToV1 } from "../dist/editor-server/shared/project-v2-to-v1.js";
import { startEditor } from "../scripts/editor-server.mjs";
import { dataRoot, buildProject, prepareRenderPlan } from "../scripts/project-utils.mjs";
import { safePlanLocation, samePlanLocation } from "../scripts/plan-storage.mjs";
import { renderPlanHtml } from "../src/render-plan-html.mjs";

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

async function readSampleV1() {
  return JSON.parse(
    await fs.readFile(path.join(dataRoot, "projects", "fixture-travel", "edit-plan.json"), "utf8"),
  );
}

function sameSourceVideoGroup(plan, includeAudio) {
  const groupedPlan = structuredClone(plan);
  const source = groupedPlan.items.find((item) => item.type === "video");
  assert.ok(source);
  const suffix = includeAudio ? "grouped-audio" : "videos-only";
  const groupId = `save-${suffix}-group`;
  const order = Math.max(...groupedPlan.tracks.map((track) => track.order)) + 1;
  const videoTrackId = `save-${suffix}-video-track`;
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
  groupedPlan.items.push(createVideo(`save-${suffix}-video-1`, 0));
  groupedPlan.items.push(createVideo(`save-${suffix}-video-2`, 30));
  if (includeAudio) {
    const audioTrackId = `save-${suffix}-audio-track`;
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
      id: `save-${suffix}-audio`,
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

async function createProject(v1) {
  const projectId = `plan-save-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const directory = path.join(dataRoot, "projects", projectId);
  const file = path.join(directory, "edit-plan.json");
  await fs.mkdir(directory);
  v1.id = projectId;
  const contents = `${JSON.stringify(v1, null, 2)}\n`;
  await fs.writeFile(file, contents, { encoding: "utf8", flag: "wx" });
  return { projectId, directory, file, contents };
}

async function openEditor(projectId) {
  const port = await findFreePort();
  const server = startEditor(projectId, port);
  try {
    await once(server, "listening");
    const origin = `http://127.0.0.1:${port}`;
    const page = await fetch(`${origin}/`);
    const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
    assert.ok(token, "editor token exists in the page");
    return { server, origin, token };
  } catch (error) {
    if (server.listening) await stopEditor(server);
    throw error;
  }
}

function putPlan(origin, token, endpoint, plan, revision, extraHeaders = {}) {
  return fetch(`${origin}${endpoint}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
      "X-Editor-Token": token,
      ...extraHeaders,
    },
    body: JSON.stringify({ plan, revision }),
  });
}

async function stopEditor(server) {
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

async function readJson(response) {
  return response.json();
}

test("v1 files remain unchanged until explicit v2 save; save validates, conflicts, and locks", async () => {
  const project = await createProject(await readSampleV1());
  let server;

  try {
    const editor = await openEditor(project.projectId);
    server = editor.server;
    const { origin, token } = editor;
    const oldApiResponse = await fetch(`${origin}/api/plan`);
    const oldApi = await readJson(oldApiResponse);
    assert.equal(oldApiResponse.status, 200);
    assert.equal(oldApi.plan.schemaVersion, 1);
    assert.deepEqual(Object.keys(oldApi), ["plan", "revision", "timeline"]);

    const initialV1Bytes = await fs.readFile(project.file);
    const editorResponse = await fetch(`${origin}/api/editor-plan`);
    const editorPlan = await readJson(editorResponse);
    assert.equal(editorResponse.status, 200);
    assert.equal(editorPlan.sourceSchemaVersion, 1);
    assert.equal(editorPlan.plan.schemaVersion, 2);
    assert.deepEqual(await fs.readFile(project.file), initialV1Bytes);

    const legacySaveResponse = await putPlan(
      origin,
      token,
      "/api/plan",
      oldApi.plan,
      oldApi.revision,
    );
    const legacySaved = await readJson(legacySaveResponse);
    assert.equal(legacySaveResponse.status, 200);
    assert.equal(legacySaved.plan.schemaVersion, 1);
    assert.deepEqual(Object.keys(legacySaved), ["plan", "revision"]);
    const legacyFileContents = await fs.readFile(project.file, "utf8");
    assert.equal(JSON.parse(legacyFileContents).schemaVersion, 1);

    const currentResponse = await fetch(`${origin}/api/editor-plan`);
    const current = await readJson(currentResponse);
    const invalidPlan = structuredClone(current.plan);
    const invalidImage = invalidPlan.items.find((item) => item.type === "image");
    assert.ok(invalidImage);
    invalidImage.asset = `assets/samples/missing-${crypto.randomUUID()}.svg`;
    const beforeInvalidSave = await fs.readFile(project.file);
    const invalidSaveResponse = await putPlan(
      origin,
      token,
      "/api/editor-plan",
      invalidPlan,
      current.revision,
    );
    assert.equal(invalidSaveResponse.status, 400);
    assert.match((await readJson(invalidSaveResponse)).error, /素材がありません/);
    assert.deepEqual(await fs.readFile(project.file), beforeInvalidSave);

    const malformedPlan = structuredClone(current.plan);
    malformedPlan.fps = 29;
    const beforeMalformedSave = await fs.readFile(project.file);
    const malformedSaveResponse = await putPlan(
      origin,
      token,
      "/api/editor-plan",
      malformedPlan,
      current.revision,
    );
    assert.equal(malformedSaveResponse.status, 400);
    assert.deepEqual(await fs.readFile(project.file), beforeMalformedSave);

    const invalidLinkedGroupPlan = sameSourceVideoGroup(current.plan, true);
    invalidLinkedGroupPlan.items.find(
      (item) => item.id === "save-grouped-audio-audio",
    ).sourceVideoItemId = "save-missing-video";
    const invalidLinkedGroupSaveResponse = await putPlan(
      origin,
      token,
      "/api/editor-plan",
      invalidLinkedGroupPlan,
      current.revision,
    );
    assert.equal(invalidLinkedGroupSaveResponse.status, 400);
    assert.match(
      (await readJson(invalidLinkedGroupSaveResponse)).error,
      /items\.save-grouped-audio-audio\.sourceVideoItemId/,
    );
    assert.deepEqual(await fs.readFile(project.file), beforeMalformedSave);

    const unsupported = structuredClone(current.plan);
    const nativeSource = unsupported.items.find((item) => item.type === "video");
    assert.ok(nativeSource);
    const nativeTrackOrder = Math.max(...unsupported.tracks.map((track) => track.order)) + 1;
    unsupported.tracks.push({
      id: "native-video",
      type: "video",
      order: nativeTrackOrder,
      visible: true,
      locked: false,
    });
    const nativeVideo = {
      id: "native-video-added",
      type: "video",
      trackId: "native-video",
      asset: nativeSource.asset,
      startFrame: 30,
      durationFrames: 30,
      sourceStartFrame: 0,
      settings: structuredClone(nativeSource.settings),
    };
    nativeVideo.groupId = "native-same-source-video-group";
    nativeVideo.settings.sourceAudio = { hasAudio: true, gain: 1 };
    const secondNativeVideo = {
      ...structuredClone(nativeVideo),
      id: "native-video-added-second",
      startFrame: 60,
    };
    unsupported.items.push(nativeVideo, secondNativeVideo);
    const v2SaveResponse = await putPlan(
      origin,
      token,
      "/api/editor-plan",
      unsupported,
      current.revision,
    );
    const v2Saved = await readJson(v2SaveResponse);
    assert.equal(v2SaveResponse.status, 200);
    assert.equal(v2Saved.plan.schemaVersion, 2);
    assert.equal(v2Saved.sourceSchemaVersion, 2);
    assert.equal(
      v2Saved.plan.items.filter((item) => item.groupId === "native-same-source-video-group").length,
      2,
    );
    assert.equal(JSON.parse(await fs.readFile(project.file, "utf8")).schemaVersion, 2);
    const preparedNative = await prepareRenderPlan(v2Saved.plan);
    assert.ok(
      preparedNative.renderPlan.visualNodes.some(
        (node) => node.kind === "native-media" && node.itemId === nativeVideo.id,
      ),
    );
    const builtNative = await buildProject(project.projectId);
    const builtNativeHtml = await fs.readFile(
      path.join(builtNative.workRoot, "landscape", "index.html"),
      "utf8",
    );
    assert.match(builtNativeHtml, new RegExp(`id="native-${nativeVideo.id}"`));
    await fs.rm(builtNative.workRoot, { recursive: true, force: true });

    const previewResponse = await fetch(`${origin}/api/preview`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        "X-Editor-Token": token,
      },
      body: JSON.stringify({ plan: v2Saved.plan, aspect: "landscape" }),
    });
    const previewHtml = await previewResponse.text();
    assert.equal(previewResponse.status, 200);
    assert.match(previewHtml, new RegExp(`id="native-${nativeVideo.id}"`));
    assert.match(
      previewHtml,
      new RegExp(`id="native-${nativeVideo.id}"[^>]*data-volume="0"[^>]*\\smuted(?:\\s|>)`),
    );

    const reloaded = await readJson(await fetch(`${origin}/api/editor-plan`));
    assert.equal(reloaded.sourceSchemaVersion, 2);
    assert.equal(reloaded.revision, v2Saved.revision);
    assert.deepEqual(reloaded.plan, parseV2(unsupported));

    const staleResponse = await putPlan(
      origin,
      token,
      "/api/editor-plan",
      current.plan,
      current.revision,
    );
    const stale = await readJson(staleResponse);
    assert.equal(staleResponse.status, 409);
    assert.equal(stale.conflict, true);
    assert.equal(stale.revision, reloaded.revision);
    assert.equal("current" in stale, false);

    const lockPath = path.join(project.directory, ".edit-plan.lock");
    await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, ownerToken: "active" }), {
      encoding: "utf8",
      flag: "wx",
    });
    await fs.utimes(lockPath, new Date(0), new Date(0));
    const lockedResponse = await putPlan(
      origin,
      token,
      "/api/editor-plan",
      reloaded.plan,
      reloaded.revision,
    );
    const locked = await readJson(lockedResponse);
    assert.equal(lockedResponse.status, 409);
    assert.equal(locked.conflict, true);
    assert.equal(locked.revision, reloaded.revision);
    const legacyLockedResponse = await putPlan(
      origin,
      token,
      "/api/plan",
      oldApi.plan,
      reloaded.revision,
    );
    const legacyLocked = await readJson(legacyLockedResponse);
    assert.equal(legacyLockedResponse.status, 409);
    assert.equal(legacyLocked.conflict, true);
    assert.equal(legacyLocked.revision, reloaded.revision);
    assert.equal(legacyLocked.current.schemaVersion, 2);
    await fs.rm(lockPath);

    const externalLockDirectory = await fs.mkdtemp(
      path.join(os.tmpdir(), "video-studio-plan-lock-"),
    );
    const externalLock = path.join(externalLockDirectory, "external-lock");
    await fs.writeFile(externalLock, "external lock sentinel");
    await fs.symlink(externalLock, lockPath);
    const symlinkLockResponse = await putPlan(
      origin,
      token,
      "/api/editor-plan",
      reloaded.plan,
      reloaded.revision,
    );
    assert.equal(symlinkLockResponse.status, 400);
    assert.equal(await fs.readFile(externalLock, "utf8"), "external lock sentinel");
    await fs.rm(lockPath);
    await fs.rm(externalLockDirectory, { recursive: true, force: true });

    const exitedPid = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
    assert.ok(exitedPid);
    const staleOwnerToken = crypto.randomBytes(16).toString("hex");
    const abandonedPlanTemp = crypto.randomBytes(8).toString("hex");
    const abandonedTemporary = path.join(
      project.directory,
      `.edit-plan.json.${exitedPid}.${abandonedPlanTemp}.tmp`,
    );
    const abandonedLockTemporary = path.join(
      project.directory,
      `.edit-plan.lock.${exitedPid}.${crypto.randomBytes(16).toString("hex")}.tmp`,
    );
    await fs.writeFile(abandonedTemporary, "partial save");
    await fs.writeFile(abandonedLockTemporary, "partial lock publication");
    await fs.writeFile(lockPath, JSON.stringify({ pid: exitedPid, ownerToken: staleOwnerToken }), {
      encoding: "utf8",
      flag: "wx",
    });
    const recoveryLockPath = path.join(project.directory, `.edit-plan.recovery-${staleOwnerToken}`);
    await fs.writeFile(
      recoveryLockPath,
      JSON.stringify({ pid: process.pid, ownerToken: crypto.randomBytes(16).toString("hex") }),
      { encoding: "utf8", flag: "wx" },
    );
    const recoveryInProgressResponse = await putPlan(
      origin,
      token,
      "/api/editor-plan",
      reloaded.plan,
      reloaded.revision,
    );
    assert.equal(recoveryInProgressResponse.status, 409);
    assert.equal(await fs.readFile(abandonedTemporary, "utf8"), "partial save");
    await fs.rm(recoveryLockPath);
    const deadRecoveryOwnerToken = crypto.randomBytes(16).toString("hex");
    await fs.writeFile(
      recoveryLockPath,
      JSON.stringify({ pid: exitedPid, ownerToken: deadRecoveryOwnerToken }),
      { encoding: "utf8", flag: "wx" },
    );
    const deadRecoveryResponse = await putPlan(
      origin,
      token,
      "/api/editor-plan",
      reloaded.plan,
      reloaded.revision,
    );
    const deadRecovery = await readJson(deadRecoveryResponse);
    assert.equal(deadRecoveryResponse.status, 409);
    assert.match(deadRecovery.error, /手動で削除/);
    assert.match(deadRecovery.error, /\.edit-plan\.recovery-/);
    assert.equal(
      await fs.readFile(lockPath).then(
        () => true,
        () => false,
      ),
      true,
    );
    await fs.rm(recoveryLockPath);
    const lockRecoveryResponse = await putPlan(
      origin,
      token,
      "/api/editor-plan",
      reloaded.plan,
      reloaded.revision,
    );
    assert.equal(lockRecoveryResponse.status, 200);
    assert.equal(
      await fs.readFile(lockPath).then(
        () => true,
        () => false,
      ),
      false,
    );
    assert.equal(
      await fs.readFile(abandonedTemporary).then(
        () => true,
        () => false,
      ),
      false,
    );
    assert.equal(
      await fs.readFile(abandonedLockTemporary).then(
        () => true,
        () => false,
      ),
      false,
    );

    const concurrentBase = await readJson(await fetch(`${origin}/api/editor-plan`));
    const firstPlan = structuredClone(concurrentBase.plan);
    const secondPlan = structuredClone(concurrentBase.plan);
    firstPlan.title = "first concurrent save";
    secondPlan.title = "second concurrent save";
    const concurrentResponses = await Promise.all([
      putPlan(origin, token, "/api/editor-plan", firstPlan, concurrentBase.revision),
      putPlan(origin, token, "/api/editor-plan", secondPlan, concurrentBase.revision),
    ]);
    const statuses = concurrentResponses.map((response) => response.status).sort();
    assert.deepEqual(statuses, [200, 409]);

    const finalEntries = await fs.readdir(project.directory);
    assert.deepEqual(finalEntries, ["edit-plan.json"]);

    const invalidOrigin = await putPlan(
      origin,
      token,
      "/api/editor-plan",
      concurrentBase.plan,
      concurrentBase.revision,
      { Origin: "http://localhost" },
    );
    assert.equal(invalidOrigin.status, 403);
    const invalidToken = await putPlan(
      origin,
      "invalid",
      "/api/editor-plan",
      concurrentBase.plan,
      concurrentBase.revision,
    );
    assert.equal(invalidToken.status, 403);

    const oversizedBody = JSON.stringify({
      plan: concurrentBase.plan,
      revision: concurrentBase.revision,
      padding: "x".repeat(1024 * 1024),
    });
    const oversized = await fetch(`${origin}/api/editor-plan`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        "X-Editor-Token": token,
      },
      body: oversizedBody,
    });
    assert.equal(oversized.status, 413);
  } finally {
    if (server?.listening) await stopEditor(server);
    await fs.rm(project.directory, { recursive: true, force: true });
  }
});

test("saving and reloading a linked audio crossfade preserves preview and export timing", async () => {
  const project = await createProject(await readSampleV1());
  let server;
  let workRoot;

  try {
    const editor = await openEditor(project.projectId);
    server = editor.server;
    const { origin, token } = editor;
    const current = await readJson(await fetch(`${origin}/api/editor-plan`));
    const id = project.projectId;
    const asset = "assets/samples/generated-video.mp4";
    const framing = {
      landscape: { x: 0.5, y: 0.5 },
      portrait: { x: 0.5, y: 0.5 },
    };
    const plan = parseV2({
      schemaVersion: 2,
      sourceAudioLinksVersion: 1,
      id,
      title: "linked transition save test",
      fps: 30,
      style: "youtuber",
      tracks: [
        { id: "video", type: "video", order: 0, visible: true, locked: false },
        {
          id: "audio",
          type: "audio",
          order: 1,
          visible: true,
          locked: false,
          gain: 1,
          muted: false,
        },
        { id: "transitions", type: "transition", order: 2, visible: true, locked: false },
      ],
      items: [
        {
          id: "outgoing-video",
          trackId: "video",
          type: "video",
          asset,
          startFrame: 0,
          durationFrames: 180,
          sourceStartFrame: 0,
          groupId: "outgoing-link",
          settings: { framing, sourceAudio: { hasAudio: true, gain: 1 } },
        },
        {
          id: "incoming-video",
          trackId: "video",
          type: "video",
          asset,
          startFrame: 165,
          durationFrames: 180,
          sourceStartFrame: 0,
          groupId: "incoming-link",
          settings: { framing, sourceAudio: { hasAudio: true, gain: 1 } },
        },
        {
          id: "linked-transition",
          trackId: "transitions",
          type: "transition",
          startFrame: 165,
          durationFrames: 15,
          settings: { type: "crossfade", targetTrackId: "video", audioCrossfade: true },
        },
        {
          id: "outgoing-audio",
          trackId: "audio",
          type: "audio",
          asset,
          startFrame: 0,
          durationFrames: 180,
          sourceStartFrame: 0,
          sourceVideoItemId: "outgoing-video",
          groupId: "outgoing-link",
          settings: { gain: 0.8, fadeInFrames: 3, fadeOutFrames: 4 },
        },
        {
          id: "incoming-audio",
          trackId: "audio",
          type: "audio",
          asset,
          startFrame: 165,
          durationFrames: 180,
          sourceStartFrame: 0,
          sourceVideoItemId: "incoming-video",
          groupId: "incoming-link",
          settings: { gain: 0.7, fadeInFrames: 5, fadeOutFrames: 6 },
        },
      ],
    });
    const savedResponse = await putPlan(origin, token, "/api/editor-plan", plan, current.revision);
    assert.equal(savedResponse.status, 200);
    const saved = await readJson(savedResponse);
    const reloadedResponse = await fetch(`${origin}/api/editor-plan`);
    const reloaded = await readJson(reloadedResponse);
    assert.equal(reloadedResponse.status, 200);
    assert.equal(reloaded.revision, saved.revision);
    assert.equal(
      reloaded.plan.items.find((item) => item.id === "linked-transition").settings.audioCrossfade,
      true,
    );
    assert.equal(reloaded.plan.items.find((item) => item.id === "incoming-video").startFrame, 165);
    assert.equal(reloaded.plan.items.find((item) => item.id === "incoming-audio").startFrame, 165);
    assert.deepEqual(reloaded.plan, parseV2(plan));

    const prepared = await prepareRenderPlan(reloaded.plan);
    const expectedHtml = renderPlanHtml(prepared.renderPlan, "landscape");
    const previewResponse = await fetch(`${origin}/api/preview`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        "X-Editor-Token": token,
      },
      body: JSON.stringify({ plan: reloaded.plan, aspect: "landscape" }),
    });
    const previewHtml = await previewResponse.text();
    assert.equal(previewResponse.status, 200);

    const built = await buildProject(project.projectId);
    workRoot = built.workRoot;
    assert.deepEqual(built.plan, prepared.plan);
    assert.deepEqual(built.renderPlan, prepared.renderPlan);
    const exportedHtml = await fs.readFile(path.join(workRoot, "landscape", "index.html"), "utf8");
    assert.equal(exportedHtml, expectedHtml);
    const previewAudioTag = (itemId) => {
      const tag = previewHtml.match(new RegExp(`<audio id="audio-${itemId}"[^>]*>`))?.[0];
      assert.ok(tag, `preview audio ${itemId} exists`);
      return tag.replace(/\s(?:src|data-preview-src|data-proxy-asset|data-proxy-src)="[^"]*"/g, "");
    };
    const exportAudioTag = (itemId) => {
      const tag = exportedHtml.match(new RegExp(`<audio id="audio-${itemId}"[^>]*>`))?.[0];
      assert.ok(tag, `export audio ${itemId} exists`);
      return tag.replace(/\s(?:src|data-preview-src|data-proxy-asset|data-proxy-src)="[^"]*"/g, "");
    };
    const previewAudioGroupTag = (itemId) => {
      const tag = previewHtml.match(
        new RegExp(`<hf-audio-group id="transition-${itemId}"[^>]*>`),
      )?.[0];
      assert.ok(tag, `preview audio group ${itemId} exists`);
      return tag;
    };
    const exportAudioGroupTag = (itemId) => {
      const tag = exportedHtml.match(
        new RegExp(`<hf-audio-group id="transition-${itemId}"[^>]*>`),
      )?.[0];
      assert.ok(tag, `export audio group ${itemId} exists`);
      return tag;
    };
    for (const itemId of ["outgoing-audio", "incoming-audio"]) {
      assert.equal(previewAudioTag(itemId), exportAudioTag(itemId));
      assert.equal(previewAudioGroupTag(itemId), exportAudioGroupTag(itemId));
    }
    assert.match(exportAudioTag("incoming-audio"), /data-start="5\.5"/);
    assert.match(exportAudioTag("incoming-audio"), /data-duration="6"/);
    assert.match(exportAudioTag("incoming-audio"), /data-media-start="0"/);
    assert.match(exportAudioTag("incoming-audio"), /data-audio-group="transition-incoming-audio"/);
    assert.match(exportAudioGroupTag("incoming-audio"), /data-automation=/);
  } finally {
    if (server?.listening) await stopEditor(server);
    if (workRoot) await fs.rm(workRoot, { recursive: true, force: true });
    await fs.rm(project.directory, { recursive: true, force: true });
  }
});

test("safe plan locations reject projects, project, and edit-plan symlinks", async () => {
  const temporaryRoot = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-plan-paths-")),
  );
  const projectId = `safe-${crypto.randomBytes(6).toString("hex")}`;
  const projectsDirectory = path.join(temporaryRoot, "projects");
  const outsideDirectory = path.join(temporaryRoot, "outside");
  const outsidePlan = path.join(outsideDirectory, "edit-plan.json");
  try {
    await fs.mkdir(outsideDirectory);
    await fs.writeFile(outsidePlan, "external plan");
    await fs.symlink(outsideDirectory, projectsDirectory, "dir");
    assert.throws(() => safePlanLocation(projectId, temporaryRoot), /projects/);
    await fs.rm(projectsDirectory);

    await fs.mkdir(projectsDirectory);
    await fs.symlink(outsideDirectory, path.join(projectsDirectory, projectId), "dir");
    assert.throws(() => safePlanLocation(projectId, temporaryRoot), /作品フォルダー/);
    await fs.rm(path.join(projectsDirectory, projectId));

    const projectDirectory = path.join(projectsDirectory, projectId);
    await fs.mkdir(projectDirectory);
    await fs.symlink(outsidePlan, path.join(projectDirectory, "edit-plan.json"));
    assert.throws(() => safePlanLocation(projectId, temporaryRoot), /通常ファイル/);
    assert.equal(await fs.readFile(outsidePlan, "utf8"), "external plan");
  } finally {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("safe plan locations detect replacement by a different regular directory", async () => {
  const temporaryRoot = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-plan-replaced-")),
  );
  const projectId = `replaced-${crypto.randomBytes(6).toString("hex")}`;
  const projectsDirectory = path.join(temporaryRoot, "projects");
  const projectDirectory = path.join(projectsDirectory, projectId);
  const originalDirectory = path.join(temporaryRoot, "original-project");
  try {
    await fs.mkdir(projectDirectory, { recursive: true });
    await fs.writeFile(path.join(projectDirectory, "edit-plan.json"), "same plan contents");
    const original = safePlanLocation(projectId, temporaryRoot);
    await fs.rename(projectDirectory, originalDirectory);
    await fs.mkdir(projectDirectory);
    await fs.copyFile(
      path.join(originalDirectory, "edit-plan.json"),
      path.join(projectDirectory, "edit-plan.json"),
    );
    const replacement = safePlanLocation(projectId, temporaryRoot);
    assert.equal(original.file, replacement.file);
    assert.equal(original.directory, replacement.directory);
    assert.equal(samePlanLocation(original, replacement), false);
  } finally {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("editor startup rejects a project symlink before serving or saving external plans", async () => {
  const projectId = `save-symlink-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const projectLink = path.join(dataRoot, "projects", projectId);
  const outsideDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-save-symlink-"));
  const outsidePlan = path.join(outsideDirectory, "edit-plan.json");
  try {
    const plan = await readSampleV1();
    plan.id = projectId;
    const contents = `${JSON.stringify(plan, null, 2)}\n`;
    await fs.writeFile(outsidePlan, contents, { encoding: "utf8", flag: "wx" });
    await fs.symlink(outsideDirectory, projectLink, "dir");
    assert.throws(() => startEditor(projectId, 0), /作品フォルダー/);
    assert.equal(await fs.readFile(outsidePlan, "utf8"), contents);
  } finally {
    await fs.rm(projectLink, { force: true });
    await fs.rm(outsideDirectory, { recursive: true, force: true });
  }
});
