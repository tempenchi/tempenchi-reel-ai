import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { once } from "node:events";
import test from "node:test";
import { startEditor } from "../scripts/editor-server.mjs";
import { prepareRenderPlan, dataRoot } from "../scripts/project-utils.mjs";
import { migrateV1, parseV2 } from "../dist/editor-server/shared/edit-plan-v2.js";
import { projectMigratedV2ToV1 } from "../dist/editor-server/shared/project-v2-to-v1.js";
import {
  getVoiceEngineAvailability,
  VoiceProviderError,
} from "../dist/editor-server/server/voice-generation.js";

test("local engine availability rejects redirects without reaching their target", async (t) => {
  let targetRequests = 0;
  const target = http.createServer((_request, response) => {
    targetRequests++;
    response.end("[]");
  });
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  const targetAddress = target.address();
  assert.ok(targetAddress && typeof targetAddress !== "string");
  const redirect = http.createServer((_request, response) => {
    response.writeHead(302, { Location: `http://127.0.0.1:${targetAddress.port}/speakers` });
    response.end();
  });
  redirect.listen(0, "127.0.0.1");
  await once(redirect, "listening");
  const redirectAddress = redirect.address();
  assert.ok(redirectAddress && typeof redirectAddress !== "string");
  const originalKey = process.env.ELEVENLABS_API_KEY;
  process.env.ELEVENLABS_API_KEY = "test-key";
  t.after(async () => {
    if (originalKey === undefined) delete process.env.ELEVENLABS_API_KEY;
    else process.env.ELEVENLABS_API_KEY = originalKey;
    await Promise.all([
      new Promise((resolve, reject) =>
        target.close((error) => (error ? reject(error) : resolve())),
      ),
      new Promise((resolve, reject) =>
        redirect.close((error) => (error ? reject(error) : resolve())),
      ),
    ]);
  });
  const availability = await getVoiceEngineAvailability((url, options) =>
    fetch(
      new URL(url).pathname === "/speakers"
        ? `http://127.0.0.1:${redirectAddress.port}/speakers`
        : url,
      options,
    ),
  );
  assert.ok(
    availability
      .filter((engine) => engine.engine !== "elevenlabs")
      .every((engine) => !engine.available),
  );
  assert.equal(targetRequests, 0);
});

async function freePort() {
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("port unavailable");
  await new Promise((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

async function assertLockedGenerationRejected(t, { plan, replaceItemId, trackId }) {
  const projectId = `voice-locked-${process.pid}-${crypto.randomBytes(5).toString("hex")}`;
  const directory = path.join(dataRoot, "projects", projectId);
  const planFile = path.join(directory, "edit-plan.json");
  const sourcePlan = structuredClone(plan);
  sourcePlan.id = projectId;
  const planContents = `${JSON.stringify(sourcePlan, null, 2)}\n`;
  await fs.mkdir(directory);
  await fs.writeFile(planFile, planContents, { flag: "wx" });
  let availabilityCalls = 0;
  let generationCalls = 0;
  const server = startEditor(projectId, await freePort(), {
    async getVoiceEngineAvailability() {
      availabilityCalls++;
      return [{ engine: "voicevox", available: true }];
    },
    async generateVoiceAsset() {
      generationCalls++;
      return "assets/samples/generated-silence.wav";
    },
  });
  t.after(async () => {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await fs.rm(directory, { recursive: true, force: true });
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(`${origin}/`);
  const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
  assert.ok(token);
  const initial = await fetch(`${origin}/api/editor-plan`, {
    headers: { "X-Editor-Token": token },
  }).then((response) => response.json());
  assert.ok(initial.plan, JSON.stringify(initial));
  const audioEntries = await fs.readdir(path.join(dataRoot, "assets/audio"));
  const response = await fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({
      revision: initial.revision,
      ...(replaceItemId === undefined ? { trackId, startFrame: 0 } : { replaceItemId }),
      metadata: {
        engine: "voicevox",
        speaker: "めたん",
        model: "voicevox",
        voiceId: "2",
        text: "Should not generate",
      },
    }),
  });
  const result = await response.json();
  assert.equal(response.status, 400, JSON.stringify(result));
  assert.match(result.error, /ロック中/);
  assert.equal(availabilityCalls, 0);
  assert.equal(generationCalls, 0);
  assert.equal(await fs.readFile(planFile, "utf8"), planContents);
  assert.deepEqual(await fs.readdir(path.join(dataRoot, "assets/audio")), audioEntries);
}

const sampleVoicePlan = JSON.parse(
  await fs.readFile(path.join(dataRoot, "projects/fixture-travel/edit-plan.json"), "utf8"),
);
for (const [name, trackId] of [
  ["new audio destination", "audio-music"],
  ["normal replacement destination", "audio-music"],
  ["migrated source video", "video-main"],
  ["migrated source audio", "audio-video"],
  ["migrated replacement destination", "audio-sfx"],
]) {
  test(`voice API rejects locked ${name} before generation`, async (t) => {
    const source = structuredClone(sampleVoicePlan);
    source.scenes.find((scene) => scene.type === "video").hasAudio = true;
    const plan = migrateV1(source);
    plan.tracks.find((track) => track.id === trackId).locked = true;
    let replaceItemId;
    if (name === "normal replacement destination") {
      const sourceAudioId = plan.legacyV1.sceneWrappers.find(
        (wrapper) => wrapper.sourceAudioItemId,
      ).sourceAudioItemId;
      replaceItemId = plan.items.find(
        (item) => item.type === "audio" && item.id !== sourceAudioId,
      )?.id;
      assert.ok(replaceItemId);
    } else if (name !== "new audio destination") {
      replaceItemId = plan.legacyV1.sceneWrappers.find(
        (wrapper) => wrapper.sourceAudioItemId,
      )?.sourceAudioItemId;
      assert.ok(replaceItemId);
    }
    await assertLockedGenerationRejected(t, {
      plan,
      ...(replaceItemId === undefined ? { trackId } : { replaceItemId }),
    });
  });
}

test("voice API rejects native source-audio replacement when its video track is locked", async (t) => {
  const source = structuredClone(sampleVoicePlan);
  const videoScene = source.scenes.find((scene) => scene.type === "video");
  assert.ok(videoScene);
  videoScene.hasAudio = true;
  const plan = migrateV1(source);
  const wrapper = plan.legacyV1.sceneWrappers.find(
    (candidate) => candidate.sourceSceneId === videoScene.id,
  );
  assert.ok(wrapper?.sourceAudioItemId);
  const video = plan.items.find((item) => item.id === wrapper.baseItemId);
  const audio = plan.items.find((item) => item.id === wrapper.sourceAudioItemId);
  assert.equal(video?.type, "video");
  assert.equal(audio?.type, "audio");
  video.groupId = "native-source-audio-group";
  audio.groupId = video.groupId;
  plan.tracks.find((track) => track.id === video.trackId).locked = true;
  delete plan.legacyV1;

  await assertLockedGenerationRejected(t, {
    plan,
    replaceItemId: audio.id,
  });
});

test("voice API requires the editor token and rejects stale plans before generating", async (t) => {
  const projectId = `voice-api-${process.pid}-${crypto.randomBytes(5).toString("hex")}`;
  const directory = path.join(dataRoot, "projects", projectId);
  const planFile = path.join(directory, "edit-plan.json");
  const source = JSON.parse(
    await fs.readFile(path.join(dataRoot, "projects/fixture-travel/edit-plan.json"), "utf8"),
  );
  source.id = projectId;
  await fs.mkdir(directory);
  await fs.writeFile(planFile, `${JSON.stringify(source, null, 2)}\n`, { flag: "wx" });
  const server = startEditor(projectId, await freePort());
  t.after(async () => {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await fs.rm(directory, { recursive: true, force: true });
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(`${origin}/`);
  const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
  assert.ok(token);

  const unauthorized = await fetch(`${origin}/api/editor/voice/availability`);
  assert.equal(unauthorized.status, 403);
  const initial = await fetch(`${origin}/api/editor-plan`, {
    headers: { "X-Editor-Token": token },
  }).then((response) => response.json());
  assert.ok(initial.plan, JSON.stringify(initial));
  const trackId =
    initial.plan.tracks.find((track) => track.type === "audio")?.id ?? "missing-track";
  const stale = await fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({
      revision: "stale-revision",
      trackId,
      startFrame: 0,
      metadata: {
        engine: "voicevox",
        speaker: "めたん",
        model: "voicevox",
        voiceId: "2",
        text: "hello",
      },
    }),
  });
  assert.equal(stale.status, 409);
  assert.equal(JSON.parse(await fs.readFile(planFile, "utf8")).schemaVersion, source.schemaVersion);
  assert.equal(
    (await fs.readdir(path.join(dataRoot, "assets/audio"))).some((name) =>
      name.startsWith("voice-"),
    ),
    false,
  );
});

test("voice API replaces the selected audio item while preserving its placement and settings", async (t) => {
  const projectId = `voice-replace-${process.pid}-${crypto.randomBytes(5).toString("hex")}`;
  const directory = path.join(dataRoot, "projects", projectId);
  const source = JSON.parse(
    await fs.readFile(path.join(dataRoot, "projects/fixture-travel/edit-plan.json"), "utf8"),
  );
  source.id = projectId;
  source.scenes.find((scene) => scene.type === "video").hasAudio = true;
  await fs.mkdir(directory);
  const initialPlan = migrateV1(source);
  const originalAudio = initialPlan.items.find((item) => item.type === "audio");
  assert.ok(originalAudio);
  const originalVideo = initialPlan.items.find(
    (item) => item.type === "video" && item.asset === originalAudio.asset,
  );
  assert.ok(originalVideo);
  const unrelatedGroupMember = initialPlan.items.find((item) => item.type === "caption");
  assert.ok(unrelatedGroupMember);
  const groupId = "voice-replacement-group";
  delete initialPlan.legacyV1;
  originalVideo.durationFrames = 100;
  originalAudio.durationFrames = 100;
  for (const item of [originalVideo, originalAudio, unrelatedGroupMember]) item.groupId = groupId;
  initialPlan.items = [originalVideo, originalAudio, unrelatedGroupMember];
  const originalVideoSnapshot = structuredClone(originalVideo);
  originalAudio.settings.fadeInFrames = 60;
  originalAudio.settings.fadeOutFrames = 40;
  originalAudio.settings.gainPoints = [
    { frame: 0, value: 1, interpolation: "linear" },
    { frame: 10, value: 0.8, interpolation: "linear" },
    { frame: 80, value: 0.2, interpolation: "linear" },
  ];
  originalAudio.durationFrames = 100;
  await fs.writeFile(
    path.join(directory, "edit-plan.json"),
    `${JSON.stringify(initialPlan, null, 2)}\n`,
    { flag: "wx" },
  );
  const generatedMetadata = {
    engine: "elevenlabs",
    speaker: "Narrator",
    model: "eleven_multilingual_v2",
    voiceId: "voice-123",
    text: "Regenerated line",
    voiceSettings: {
      stability: 0.4,
      similarityBoost: 0.8,
      style: 0.2,
      useSpeakerBoost: false,
      speed: 1.1,
    },
  };
  const generatedAsset = "assets/samples/generated-silence.wav";
  let failDuration = false;
  let failFilesystem = false;
  let failProvider = false;
  let failLocalEngine = false;
  let durationFrames = 30;
  let removedAssets = [];
  let forceRevisionConflict = false;
  const voiceService = {
    async getVoiceEngineAvailability() {
      return [
        { engine: "elevenlabs", available: true },
        { engine: "voicevox", available: true },
      ];
    },
    async generateVoiceAsset(metadata) {
      if (metadata.engine === "elevenlabs") assert.deepEqual(metadata, generatedMetadata);
      if (forceRevisionConflict) await fs.appendFile(path.join(directory, "edit-plan.json"), "\n");
      if (failFilesystem) {
        throw Object.assign(new Error(`EIO: ${path.join(directory, "private.wav")}`), {
          code: "EIO",
        });
      }
      if (failProvider) throw new VoiceProviderError("unsupported_model", 422);
      if (failLocalEngine) throw new VoiceProviderError("provider_error");
      return generatedAsset;
    },
    async getVoiceAssetDurationFrames(asset, fps) {
      assert.equal(asset, generatedAsset);
      assert.equal(fps, 30);
      if (failDuration) throw new Error("invalid generated WAV");
      return durationFrames;
    },
    async removeGeneratedVoiceAsset(asset) {
      removedAssets.push(asset);
    },
  };
  const server = startEditor(projectId, await freePort(), voiceService);
  t.after(async () => {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await fs.rm(directory, { recursive: true, force: true });
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(`${origin}/`);
  const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
  assert.ok(token);
  const initial = await fetch(`${origin}/api/editor-plan`, {
    headers: { "X-Editor-Token": token },
  }).then((response) => response.json());
  assert.ok(initial.plan, JSON.stringify(initial));
  const audioItem = initial.plan.items.find((item) => item.type === "audio");
  assert.ok(audioItem);
  const response = await fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({
      revision: initial.revision,
      replaceItemId: audioItem.id,
      metadata: generatedMetadata,
    }),
  });
  const result = await response.json();
  assert.equal(response.status, 201, JSON.stringify(result));
  assert.equal(result.item.id, audioItem.id);
  assert.equal(result.item.groupId, undefined);
  assert.equal(result.item.trackId, audioItem.trackId);
  assert.equal(result.item.startFrame, audioItem.startFrame);
  assert.equal(result.item.settings.gain, audioItem.settings.gain);
  assert.equal(result.item.durationFrames, 30);
  assert.equal(result.item.settings.fadeInFrames, 30);
  assert.equal(result.item.settings.fadeOutFrames, 0);
  assert.deepEqual(
    result.item.settings.gainPoints.map((point) => point.frame),
    [0, 10, 30],
  );
  assert.ok(Math.abs(result.item.settings.gainPoints[2].value - 0.6285714285714286) < 1e-12);
  assert.equal(result.item.sourceStartFrame, 0);
  assert.equal(result.item.asset, generatedAsset);
  assert.deepEqual(result.item.settings.voiceGeneration, generatedMetadata);
  assert.equal(result.plan.items.filter((item) => item.id === audioItem.id).length, 1);
  assert.equal(
    result.plan.items.some((item) => item.id.startsWith("voice-")),
    false,
  );
  const reloaded = await fetch(`${origin}/api/editor-plan`, {
    headers: { "X-Editor-Token": token },
  }).then((reloadResponse) => reloadResponse.json());
  assert.ok(reloaded.plan, JSON.stringify(reloaded));
  const parsed = parseV2(reloaded.plan);
  assert.deepEqual(
    parsed.items.find((item) => item.id === originalVideo.id),
    originalVideoSnapshot,
  );
  assert.equal(parsed.items.find((item) => item.id === unrelatedGroupMember.id)?.groupId, groupId);
  assert.equal(parsed.items.find((item) => item.id === audioItem.id)?.groupId, undefined);
  assert.deepEqual(
    parsed.items
      .filter((item) => item.groupId === groupId)
      .map((item) => item.id)
      .sort(),
    [originalVideo.id, unrelatedGroupMember.id].sort(),
  );
  const savedAudio = parsed.items.find((item) => item.id === audioItem.id);
  assert.equal(savedAudio?.durationFrames, 30);

  failFilesystem = true;
  const filesystemFailure = await fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({
      revision: result.revision,
      replaceItemId: audioItem.id,
      metadata: generatedMetadata,
    }),
  });
  const filesystemFailureBody = await filesystemFailure.text();
  assert.equal(filesystemFailure.status, 500);
  assert.ok(!filesystemFailureBody.includes(path.join(directory, "private.wav")));
  assert.equal(
    JSON.parse(filesystemFailureBody).error,
    "音声生成に失敗しました。保存先を確認してください。",
  );
  failFilesystem = false;

  failProvider = true;
  const providerFailure = await fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({
      revision: result.revision,
      replaceItemId: audioItem.id,
      metadata: generatedMetadata,
    }),
  });
  const providerFailureBody = await providerFailure.text();
  assert.equal(providerFailure.status, 502);
  assert.deepEqual(JSON.parse(providerFailureBody), {
    error: "ElevenLabsが選択したモデルまたは設定に対応していません。",
    code: "unsupported_model",
    providerStatus: 422,
  });
  assert.ok(!providerFailureBody.includes(path.join(directory, "private.wav")));
  failProvider = false;

  failLocalEngine = true;
  const localEngineFailure = await fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({
      revision: result.revision,
      replaceItemId: audioItem.id,
      metadata: {
        engine: "voicevox",
        speaker: "めたん",
        model: "voicevox",
        voiceId: "2",
        text: "Local engine failure",
      },
    }),
  });
  const localEngineFailureBody = await localEngineFailure.text();
  assert.equal(localEngineFailure.status, 502, localEngineFailureBody);
  assert.equal(JSON.parse(localEngineFailureBody).code, "provider_error");
  assert.ok(!localEngineFailureBody.includes("stderr"));
  failLocalEngine = false;

  failDuration = true;
  const durationFailure = await fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({
      revision: result.revision,
      replaceItemId: audioItem.id,
      metadata: generatedMetadata,
    }),
  });
  assert.equal(durationFailure.status, 400);
  assert.deepEqual(removedAssets, [generatedAsset]);

  failDuration = false;
  durationFrames = 0;
  const planFailure = await fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({
      revision: result.revision,
      replaceItemId: audioItem.id,
      metadata: generatedMetadata,
    }),
  });
  assert.equal(planFailure.status, 400);
  assert.deepEqual(removedAssets, [generatedAsset, generatedAsset]);

  durationFrames = 30;
  forceRevisionConflict = true;
  const conflict = await fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({
      revision: result.revision,
      replaceItemId: audioItem.id,
      metadata: generatedMetadata,
    }),
  });
  assert.equal(conflict.status, 409);
  assert.deepEqual(removedAssets, [generatedAsset, generatedAsset]);
});

test("voice API replaces migrated V1 video audio with a projectable standalone WAV", async (t) => {
  const projectId = `voice-v1-replace-${process.pid}-${crypto.randomBytes(5).toString("hex")}`;
  const directory = path.join(dataRoot, "projects", projectId);
  const source = JSON.parse(
    await fs.readFile(path.join(dataRoot, "projects/fixture-travel/edit-plan.json"), "utf8"),
  );
  source.id = projectId;
  const videoScene = source.scenes.find((scene) => scene.type === "video");
  assert.ok(videoScene);
  videoScene.hasAudio = true;
  await fs.mkdir(directory);
  await fs.writeFile(
    path.join(directory, "edit-plan.json"),
    `${JSON.stringify(source, null, 2)}\n`,
    { flag: "wx" },
  );
  const metadata = {
    engine: "voicevox",
    speaker: "めたん",
    model: "voicevox",
    voiceId: "2",
    text: "Generated replacement",
  };
  const generatedAsset = "assets/samples/generated-silence.wav";
  let durationFrames = 45;
  const server = startEditor(projectId, await freePort(), {
    async getVoiceEngineAvailability() {
      return [{ engine: "voicevox", available: true }];
    },
    async generateVoiceAsset(value) {
      assert.deepEqual(value, metadata);
      return generatedAsset;
    },
    async getVoiceAssetDurationFrames(asset, fps) {
      assert.equal(asset, generatedAsset);
      assert.equal(fps, 30);
      return durationFrames;
    },
    async removeGeneratedVoiceAsset() {},
  });
  t.after(async () => {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await fs.rm(directory, { recursive: true, force: true });
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(`${origin}/`);
  const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
  assert.ok(token);
  const initial = await fetch(`${origin}/api/editor-plan`, {
    headers: { "X-Editor-Token": token },
  }).then((response) => response.json());
  assert.equal(initial.sourceSchemaVersion, 1);
  const migrated = parseV2(initial.plan);
  const wrapper = migrated.legacyV1?.sceneWrappers.find(
    (candidate) => candidate.sourceSceneId === videoScene.id,
  );
  assert.ok(wrapper?.sourceAudioItemId);
  const sourceAudioId = wrapper.sourceAudioItemId;
  const originalSfxIds = [...(migrated.legacyV1?.audioItems.sfxItemIds ?? [])];
  const unrelatedItemIds = migrated.items
    .filter((item) => item.id !== sourceAudioId)
    .map((item) => item.id)
    .sort();
  durationFrames = 100000;
  const overlongResponse = await fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({ revision: initial.revision, replaceItemId: sourceAudioId, metadata }),
  });
  assert.equal(overlongResponse.status, 400);
  assert.equal(
    JSON.parse(await fs.readFile(path.join(directory, "edit-plan.json"), "utf8")).schemaVersion,
    1,
  );
  durationFrames = 45;
  const response = await fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({ revision: initial.revision, replaceItemId: sourceAudioId, metadata }),
  });
  const result = await response.json();
  assert.equal(response.status, 201, JSON.stringify(result));
  assert.equal(result.item.id, sourceAudioId);
  assert.equal(result.item.trackId, "audio-sfx");
  assert.equal(result.item.asset, generatedAsset);
  assert.equal(
    result.item.startFrame,
    migrated.items.find((item) => item.id === sourceAudioId).startFrame,
  );
  assert.equal(result.item.durationFrames, 45);

  const reloaded = await fetch(`${origin}/api/editor-plan`, {
    headers: { "X-Editor-Token": token },
  }).then((reloadResponse) => reloadResponse.json());
  const parsed = parseV2(reloaded.plan);
  const reloadedWrapper = parsed.legacyV1?.sceneWrappers.find(
    (candidate) => candidate.sourceSceneId === videoScene.id,
  );
  assert.equal(reloadedWrapper?.sourceAudioItemId, undefined);
  const baseVideo = parsed.items.find((item) => item.id === reloadedWrapper?.baseItemId);
  assert.equal(baseVideo?.type, "video");
  assert.equal(baseVideo?.settings.sourceAudio?.hasAudio, false);
  assert.deepEqual(parsed.legacyV1?.audioItems.sfxItemIds, [...originalSfxIds, sourceAudioId]);
  assert.deepEqual(
    parsed.items
      .filter((item) => item.id !== sourceAudioId)
      .map((item) => item.id)
      .sort(),
    unrelatedItemIds,
  );
  const projected = projectMigratedV2ToV1(parsed);
  const projectedScene = projected.scenes.find((scene) => scene.id === videoScene.id);
  assert.equal(projectedScene?.hasAudio, false);
  assert.equal(projected.audio?.sfx?.at(-1)?.asset, generatedAsset);
  assert.equal(projected.audio?.sfx?.at(-1)?.startFrame, result.item.startFrame);
});

test("voice API preserves generated WAV when migrated V1 audio has automation", async (t) => {
  const projectId = `voice-v1-automation-${process.pid}-${crypto.randomBytes(5).toString("hex")}`;
  const directory = path.join(dataRoot, "projects", projectId);
  const source = JSON.parse(
    await fs.readFile(path.join(dataRoot, "projects/fixture-travel/edit-plan.json"), "utf8"),
  );
  source.id = projectId;
  const migrated = migrateV1(source);
  const replaceItem = migrated.items.find(
    (item) => item.type === "audio" && item.trackId === "audio-sfx",
  );
  assert.ok(replaceItem);
  replaceItem.settings.fadeInFrames = 4;
  replaceItem.settings.fadeOutFrames = 4;
  replaceItem.settings.gainPoints = [
    { frame: 0, value: 1, interpolation: "linear" },
    { frame: 12, value: 0.5, interpolation: "linear" },
    { frame: 24, value: 1, interpolation: "linear" },
  ];
  await fs.mkdir(directory);
  await fs.writeFile(
    path.join(directory, "edit-plan.json"),
    `${JSON.stringify(migrated, null, 2)}\n`,
    { flag: "wx" },
  );
  const generatedAsset = "assets/samples/generated-silence.wav";
  const removedAssets = [];
  const server = startEditor(projectId, await freePort(), {
    async getVoiceEngineAvailability() {
      return [{ engine: "voicevox", available: true }];
    },
    async generateVoiceAsset() {
      return generatedAsset;
    },
    async getVoiceAssetDurationFrames() {
      return 30;
    },
    async removeGeneratedVoiceAsset(asset) {
      removedAssets.push(asset);
    },
  });
  t.after(async () => {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await fs.rm(directory, { recursive: true, force: true });
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(`${origin}/`);
  const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
  assert.ok(token);
  const initial = await fetch(`${origin}/api/editor-plan`, {
    headers: { "X-Editor-Token": token },
  }).then((response) => response.json());
  assert.equal(initial.sourceSchemaVersion, 2);
  const response = await fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({
      revision: initial.revision,
      replaceItemId: replaceItem.id,
      metadata: {
        engine: "voicevox",
        speaker: "めたん",
        model: "voicevox",
        voiceId: "2",
        text: "Generated replacement with automation",
      },
    }),
  });
  const result = await response.json();
  assert.equal(response.status, 201, JSON.stringify(result));
  assert.equal(result.item.asset, generatedAsset);
  assert.deepEqual(removedAssets, []);
  const saved = parseV2(
    JSON.parse(await fs.readFile(path.join(directory, "edit-plan.json"), "utf8")),
  );
  const savedItem = saved.items.find((item) => item.id === replaceItem.id);
  assert.equal(savedItem?.asset, generatedAsset);
  assert.equal(savedItem?.settings.fadeInFrames, 4);
  assert.equal(savedItem?.settings.fadeOutFrames, 4);
  assert.deepEqual(
    savedItem?.settings.gainPoints?.map((point) => point.frame),
    [0, 12, 24],
  );
  assert.ok((await prepareRenderPlan(saved)).renderPlan.visualNodes.length > 0);
});

test("voice API keeps implicit gain tails within both automation point limits", async (t) => {
  const cases = [
    {
      name: "512 linear points",
      points: Array.from({ length: 512 }, (_, frame) => ({
        frame,
        value: 0.8,
        interpolation: "linear",
      })),
    },
    {
      name: "512 expanded hold points",
      points: Array.from({ length: 511 }, (_, frame) => ({
        frame,
        value: 0.8,
        interpolation: frame === 0 ? "hold" : "linear",
      })),
    },
  ];
  for (const { name, points } of cases) {
    await t.test(name, async (subtest) => {
      const projectId = `voice-gain-tail-${process.pid}-${crypto.randomBytes(5).toString("hex")}`;
      const directory = path.join(dataRoot, "projects", projectId);
      const source = JSON.parse(
        await fs.readFile(path.join(dataRoot, "projects/fixture-travel/edit-plan.json"), "utf8"),
      );
      source.id = projectId;
      const migrated = migrateV1(source);
      const replaceItem = migrated.items.find(
        (item) => item.type === "audio" && item.trackId === "audio-sfx",
      );
      assert.ok(replaceItem);
      replaceItem.durationFrames = 570;
      replaceItem.settings.gainPoints = points;
      await fs.mkdir(directory);
      await fs.writeFile(
        path.join(directory, "edit-plan.json"),
        `${JSON.stringify(migrated, null, 2)}\n`,
        { flag: "wx" },
      );
      const generatedAsset = "assets/samples/generated-silence.wav";
      const server = startEditor(projectId, await freePort(), {
        async getVoiceEngineAvailability() {
          return [{ engine: "voicevox", available: true }];
        },
        async generateVoiceAsset() {
          return generatedAsset;
        },
        async getVoiceAssetDurationFrames() {
          return 570;
        },
        async removeGeneratedVoiceAsset() {},
      });
      subtest.after(async () => {
        await new Promise((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
        await fs.rm(directory, { recursive: true, force: true });
      });
      await once(server, "listening");
      const origin = `http://127.0.0.1:${server.address().port}`;
      const page = await fetch(`${origin}/`);
      const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
      assert.ok(token);
      const initial = await fetch(`${origin}/api/editor-plan`, {
        headers: { "X-Editor-Token": token },
      }).then((response) => response.json());
      const response = await fetch(`${origin}/api/editor/voice/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
        body: JSON.stringify({
          revision: initial.revision,
          replaceItemId: replaceItem.id,
          metadata: {
            engine: "voicevox",
            speaker: "めたん",
            model: "voicevox",
            voiceId: "2",
            text: "Generated replacement with a constant automation tail",
          },
        }),
      });
      const result = await response.json();
      assert.equal(response.status, 201, JSON.stringify(result));
      const saved = parseV2(
        JSON.parse(await fs.readFile(path.join(directory, "edit-plan.json"), "utf8")),
      );
      const savedItem = saved.items.find((item) => item.id === replaceItem.id);
      assert.deepEqual(savedItem?.settings.gainPoints, points);
      assert.equal(savedItem?.settings.gainPoints?.length, points.length);
    });
  }
});

test("voice API allocates a unique order for a V1 voice category after native video tracks", async (t) => {
  const projectId = `voice-v1-add-${process.pid}-${crypto.randomBytes(5).toString("hex")}`;
  const directory = path.join(dataRoot, "projects", projectId);
  const source = JSON.parse(
    await fs.readFile(path.join(dataRoot, "projects/fixture-travel/edit-plan.json"), "utf8"),
  );
  source.id = projectId;
  const migrated = migrateV1(source);
  for (const track of migrated.tracks) if (track.order >= 4) track.order++;
  migrated.tracks.push({
    id: "native-video",
    type: "video",
    order: 4,
    visible: true,
    locked: false,
  });
  migrated.legacyV1.trackOrderIds = [...migrated.tracks]
    .filter((track) => track.id !== "native-video")
    .sort((left, right) => left.order - right.order)
    .map((track) => track.id);
  await fs.mkdir(directory);
  await fs.writeFile(
    path.join(directory, "edit-plan.json"),
    `${JSON.stringify(migrated, null, 2)}\n`,
    { flag: "wx" },
  );
  const generatedAsset = "assets/samples/generated-silence.wav";
  const server = startEditor(projectId, await freePort(), {
    async getVoiceEngineAvailability() {
      return [{ engine: "voicevox", available: true }];
    },
    async generateVoiceAsset() {
      return generatedAsset;
    },
    async getVoiceAssetDurationFrames() {
      return 45;
    },
    async removeGeneratedVoiceAsset() {},
  });
  t.after(async () => {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await fs.rm(directory, { recursive: true, force: true });
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(`${origin}/`);
  const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
  assert.ok(token);
  const initial = await fetch(`${origin}/api/editor-plan`, {
    headers: { "X-Editor-Token": token },
  }).then((response) => response.json());
  assert.equal(initial.sourceSchemaVersion, 2);
  assert.ok(!initial.plan.tracks.some((track) => track.id === "audio-voice"));
  const response = await fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({
      revision: initial.revision,
      trackId: "audio-voice",
      startFrame: 15,
      metadata: {
        engine: "voicevox",
        speaker: "めたん",
        model: "voicevox",
        voiceId: "2",
        text: "Generated voice",
      },
    }),
  });
  const result = await response.json();
  assert.equal(response.status, 201, JSON.stringify(result));
  assert.equal(result.item.trackId, "audio-voice");
  const reloaded = await fetch(`${origin}/api/editor-plan`, {
    headers: { "X-Editor-Token": token },
  }).then((reloadResponse) => reloadResponse.json());
  const parsed = parseV2(reloaded.plan);
  assert.ok(parsed.tracks.some((track) => track.id === "audio-voice"));
  assert.equal(parsed.tracks.find((track) => track.id === "audio-voice")?.order, 8);
  assert.equal(new Set(parsed.tracks.map((track) => track.order)).size, parsed.tracks.length);
  assert.deepEqual(
    parsed.legacyV1.trackOrderIds,
    [...parsed.tracks]
      .filter((track) => track.id !== "native-video")
      .sort((left, right) => left.order - right.order)
      .map((track) => track.id),
  );
  assert.equal(parsed.legacyV1.audioItems.voiceItemId, result.item.id);
  await prepareRenderPlan(parsed);
});

test("voice API rejects an occupied V1 singleton category before generation", async (t) => {
  const projectId = `voice-v1-full-${process.pid}-${crypto.randomBytes(5).toString("hex")}`;
  const directory = path.join(dataRoot, "projects", projectId);
  const source = JSON.parse(
    await fs.readFile(path.join(dataRoot, "projects/fixture-travel/edit-plan.json"), "utf8"),
  );
  source.id = projectId;
  await fs.mkdir(directory);
  await fs.writeFile(
    path.join(directory, "edit-plan.json"),
    `${JSON.stringify(source, null, 2)}\n`,
    { flag: "wx" },
  );
  let availabilityCalls = 0;
  let generationCalls = 0;
  const server = startEditor(projectId, await freePort(), {
    async getVoiceEngineAvailability() {
      availabilityCalls++;
      return [{ engine: "voicevox", available: true }];
    },
    async generateVoiceAsset() {
      generationCalls++;
      return "assets/samples/generated-silence.wav";
    },
  });
  t.after(async () => {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await fs.rm(directory, { recursive: true, force: true });
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(`${origin}/`);
  const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
  assert.ok(token);
  const initial = await fetch(`${origin}/api/editor-plan`, {
    headers: { "X-Editor-Token": token },
  }).then((response) => response.json());
  const migrated = parseV2(initial.plan);
  migrated.legacyV1.audioItems.musicItemId = migrated.items.find(
    (item) => item.type === "audio" && item.trackId === "audio-music",
  ).id;
  const putResponse = await fetch(`${origin}/api/editor-plan`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({ revision: initial.revision, plan: migrated }),
  });
  assert.equal(putResponse.status, 200, await putResponse.text());
  const planOnDisk = await fs.readFile(path.join(directory, "edit-plan.json"), "utf8");
  const reloaded = await fetch(`${origin}/api/editor-plan`, {
    headers: { "X-Editor-Token": token },
  }).then((reloadResponse) => reloadResponse.json());
  const response = await fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({
      revision: reloaded.revision,
      trackId: "audio-music",
      startFrame: 0,
      metadata: {
        engine: "voicevox",
        speaker: "めたん",
        model: "voicevox",
        voiceId: "2",
        text: "Should not generate",
      },
    }),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /枠は既に使用されています/);
  assert.equal(availabilityCalls, 0);
  assert.equal(generationCalls, 0);
  assert.equal(await fs.readFile(path.join(directory, "edit-plan.json"), "utf8"), planOnDisk);

  const unsupported = await fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({
      revision: reloaded.revision,
      trackId: "video-main",
      startFrame: 0,
      metadata: {
        engine: "voicevox",
        speaker: "めたん",
        model: "voicevox",
        voiceId: "2",
        text: "Should not generate",
      },
    }),
  });
  assert.equal(unsupported.status, 400);
  assert.equal(availabilityCalls, 0);
  assert.equal(generationCalls, 0);
});

test("voice API rechecks revision after engine availability before generation", async (t) => {
  const projectId = `voice-lock-race-${process.pid}-${crypto.randomBytes(5).toString("hex")}`;
  const directory = path.join(dataRoot, "projects", projectId);
  const source = JSON.parse(
    await fs.readFile(path.join(dataRoot, "projects/fixture-travel/edit-plan.json"), "utf8"),
  );
  source.id = projectId;
  await fs.mkdir(directory);
  await fs.writeFile(
    path.join(directory, "edit-plan.json"),
    `${JSON.stringify(source, null, 2)}\n`,
    { flag: "wx" },
  );
  let signalAvailabilityStarted;
  let releaseAvailability;
  let generationCalls = 0;
  const availabilityStarted = new Promise((resolve) => (signalAvailabilityStarted = resolve));
  const blockedAvailability = new Promise((resolve) => (releaseAvailability = resolve));
  const server = startEditor(projectId, await freePort(), {
    async getVoiceEngineAvailability() {
      signalAvailabilityStarted();
      await blockedAvailability;
      return [{ engine: "voicevox", available: true }];
    },
    async generateVoiceAsset() {
      generationCalls++;
      return "assets/samples/generated-silence.wav";
    },
  });
  t.after(async () => {
    releaseAvailability();
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await fs.rm(directory, { recursive: true, force: true });
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(`${origin}/`);
  const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
  assert.ok(token);
  const initial = await fetch(`${origin}/api/editor-plan`, {
    headers: { "X-Editor-Token": token },
  }).then((response) => response.json());
  const request = fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({
      revision: initial.revision,
      trackId: "audio-sfx",
      startFrame: 0,
      metadata: {
        engine: "voicevox",
        speaker: "めたん",
        model: "voicevox",
        voiceId: "2",
        text: "Must not generate",
      },
    }),
  });
  await availabilityStarted;
  const lockedPlan = parseV2(initial.plan);
  lockedPlan.tracks.find((track) => track.id === "audio-sfx").locked = true;
  const lockResponse = await fetch(`${origin}/api/editor-plan`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({ revision: initial.revision, plan: lockedPlan }),
  });
  assert.equal(lockResponse.status, 200, await lockResponse.text());
  const planAfterLock = await fs.readFile(path.join(directory, "edit-plan.json"), "utf8");
  const audioFilesAfterLock = await fs.readdir(path.join(dataRoot, "assets/audio"));
  releaseAvailability();
  const response = await request;
  assert.equal(response.status, 409);
  assert.equal(generationCalls, 0);
  assert.equal(await fs.readFile(path.join(directory, "edit-plan.json"), "utf8"), planAfterLock);
  assert.deepEqual(await fs.readdir(path.join(dataRoot, "assets/audio")), audioFilesAfterLock);
});

test("adopt preserves settings across conflicts and safely replaces generated WAVs", async (t) => {
  const projectId = `voice-adopt-${process.pid}-${crypto.randomBytes(5).toString("hex")}`;
  const directory = path.join(dataRoot, "projects", projectId);
  const planFile = path.join(directory, "edit-plan.json");
  const sharedProjectId = `voice-adopt-shared-${process.pid}-${crypto.randomBytes(5).toString("hex")}`;
  const sharedDirectory = path.join(dataRoot, "projects", sharedProjectId);
  const asset = `assets/audio/voice-${crypto.randomUUID()}.wav`;
  const assetFile = path.join(dataRoot, asset);
  const supersededAsset = `assets/audio/voice-${crypto.randomUUID()}.wav`;
  const supersededAssetFile = path.join(dataRoot, supersededAsset);
  const replacementAsset = `assets/audio/voice-${crypto.randomUUID()}.wav`;
  const replacementAssetFile = path.join(dataRoot, replacementAsset);
  const sharedReplacementAsset = `assets/audio/voice-${crypto.randomUUID()}.wav`;
  const sharedReplacementAssetFile = path.join(dataRoot, sharedReplacementAsset);
  const plan = {
    schemaVersion: 2,
    id: projectId,
    title: "adopt",
    fps: 30,
    style: "youtuber",
    tracks: [
      { id: "captions", type: "caption", order: 0, visible: true, locked: false },
      { id: "audio-voice", type: "audio", order: 1, visible: true, locked: false, gain: 1, muted: false },
    ],
    items: [
      {
        id: "caption-source",
        trackId: "captions",
        type: "caption",
        groupId: "caption-voice",
        startFrame: 60,
        durationFrames: 30,
        settings: {
          text: "表示文",
          narrationText: "読み上げ文",
          placement: {
            landscape: { mode: "legacy-v1" },
            portrait: { mode: "legacy-v1" },
          },
        },
      },
      {
        id: "voice-existing",
        trackId: "audio-voice",
        type: "audio",
        asset: supersededAsset,
        startFrame: 60,
        durationFrames: 300,
        sourceStartFrame: 0,
        sourceCaptionId: "caption-source",
        groupId: "caption-voice",
        settings: {
          gain: 1,
          fadeInFrames: 90,
          fadeOutFrames: 50,
          voiceGeneration: {
            engine: "aivis",
            speaker: "初期話者",
            model: "aivis",
            voiceId: "1",
            text: "以前の音声設定",
          },
          gainPoints: [
            { frame: 0, value: 0.2, interpolation: "linear" },
            { frame: 30, value: 0.8, interpolation: "linear" },
            { frame: 250, value: 0.2, interpolation: "linear" },
          ],
        },
      },
    ],
  };
  await fs.mkdir(directory);
  await fs.writeFile(planFile, `${JSON.stringify(plan, null, 2)}\n`, { flag: "wx" });
  const wav = Buffer.alloc(44 + 16_000 * 2 * 11);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24);
  wav.writeUInt32LE(32_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  await fs.writeFile(assetFile, wav, { flag: "wx" });
  await fs.writeFile(supersededAssetFile, wav, { flag: "wx" });
  let providerCalls = 0;
  let durationCalls = 0;
  let saveConflictAfterDuration = false;
  let nextGeneratedAsset = replacementAsset;
  const removedAssets = [];
  const server = startEditor(projectId, await freePort(), {
    async getVoiceEngineAvailability() {
      return [{ engine: "voicevox", available: true }];
    },
    async generateVoiceAsset() {
      providerCalls++;
      return nextGeneratedAsset;
    },
    async getVoiceAssetDurationFrames(pathname) {
      durationCalls++;
      assert.ok([asset, replacementAsset, sharedReplacementAsset].includes(pathname));
      if (saveConflictAfterDuration) {
        saveConflictAfterDuration = false;
        await fs.appendFile(planFile, "\n");
      }
      return 48;
    },
    async removeGeneratedVoiceAsset(pathname) {
      removedAssets.push(pathname);
      await fs.rm(path.join(dataRoot, pathname), { force: true });
    },
  });
  t.after(async () => {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await fs.rm(directory, { recursive: true, force: true });
    await fs.rm(sharedDirectory, { recursive: true, force: true });
    await fs.rm(assetFile, { force: true });
    await fs.rm(supersededAssetFile, { force: true });
    await fs.rm(replacementAssetFile, { force: true });
    await fs.rm(sharedReplacementAssetFile, { force: true });
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(`${origin}/`);
  const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
  assert.ok(token);
  const initial = await fetch(`${origin}/api/editor-plan`, {
    headers: { "X-Editor-Token": token },
  }).then((response) => response.json());
  const changedPlan = parseV2(initial.plan);
  changedPlan.title = "external edit";
  const changed = await fetch(`${origin}/api/editor-plan`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({ revision: initial.revision, plan: changedPlan }),
  }).then((response) => response.json());
  const metadata = {
    engine: "voicevox",
    speaker: "ずんだもん",
    model: "voicevox",
    voiceId: "3",
    text: "読み上げ文",
  };
  const sendAdopt = (revision) =>
    fetch(`${origin}/api/editor/voice/adopt`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
      body: JSON.stringify({ revision, sourceCaptionId: "caption-source", asset, metadata }),
    });
  const conflict = await sendAdopt(initial.revision);
  const conflictBody = await conflict.json();
  assert.equal(conflict.status, 409, JSON.stringify(conflictBody));
  assert.equal(conflictBody.asset, asset);
  assert.equal((await fs.stat(assetFile)).size, wav.length);
  assert.equal((await fs.stat(supersededAssetFile)).size, wav.length);
  assert.deepEqual(removedAssets, []);
  assert.equal(durationCalls, 0);
  saveConflictAfterDuration = true;
  const saveConflictResponse = await sendAdopt(changed.revision);
  const saveConflictBody = await saveConflictResponse.json();
  assert.equal(saveConflictResponse.status, 409, JSON.stringify(saveConflictBody));
  assert.equal(saveConflictBody.asset, asset);
  assert.equal((await fs.stat(assetFile)).size, wav.length);
  assert.equal((await fs.stat(supersededAssetFile)).size, wav.length);
  assert.deepEqual(removedAssets, []);
  assert.equal(durationCalls, 1);
  const adoptedResponse = await sendAdopt(saveConflictBody.revision);
  const adoptedBody = await adoptedResponse.json();
  assert.equal(adoptedResponse.status, 200, JSON.stringify(adoptedBody));
  const adopted = adoptedBody;
  assert.equal(adopted.item.sourceCaptionId, "caption-source");
  assert.equal(adopted.item.groupId, "caption-voice");
  assert.deepEqual(adopted.item.settings.voiceGeneration, metadata);
  assert.equal(adopted.plan.items.find((item) => item.id === adopted.item.id).asset, asset);
  assert.deepEqual(
    adopted.plan.items.find((item) => item.id === adopted.item.id).settings.voiceGeneration,
    metadata,
  );
  assert.equal(adopted.plan.items.filter((item) => item.groupId === "caption-voice").length, 2);
  assert.equal(adopted.item.startFrame, 60);
  assert.equal(adopted.item.durationFrames, 48);
  assert.equal(adopted.item.settings.fadeInFrames, 48);
  assert.equal(adopted.item.settings.fadeOutFrames, 0);
  assert.deepEqual(
    adopted.item.settings.gainPoints.map((point) => point.frame),
    [0, 30, 48],
  );
  assert.equal(adopted.plan.items.filter((item) => item.type === "audio").length, 1);
  assert.equal(providerCalls, 0);
  assert.equal(durationCalls, 2);
  assert.deepEqual(removedAssets, [supersededAsset]);
  await assert.rejects(fs.stat(supersededAssetFile), { code: "ENOENT" });
  assert.equal((await fs.stat(assetFile)).size, wav.length);

  await fs.writeFile(replacementAssetFile, wav, { flag: "wx" });
  const sendReplacement = (revision) =>
    fetch(`${origin}/api/editor/voice/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
      body: JSON.stringify({
        revision,
        replaceItemId: "voice-existing",
        sourceCaptionId: "caption-source",
        metadata,
        preserveAssets: [asset],
      }),
    });
  const replacement = await sendReplacement(adopted.revision);
  const replacementBody = await replacement.json();
  assert.equal(replacement.status, 201, JSON.stringify(replacementBody));
  assert.equal(replacementBody.item.asset, replacementAsset);
  assert.deepEqual(replacementBody.item.settings.voiceGeneration, metadata);
  assert.deepEqual(
    replacementBody.plan.items.find((item) => item.id === replacementBody.item.id).settings
      .voiceGeneration,
    metadata,
  );
  assert.deepEqual(removedAssets, [supersededAsset]);
  assert.equal((await fs.stat(assetFile)).size, wav.length);
  assert.equal((await fs.stat(replacementAssetFile)).size, wav.length);

  const sharedPlan = structuredClone(plan);
  sharedPlan.id = sharedProjectId;
  sharedPlan.items.find((item) => item.type === "audio").asset = replacementAsset;
  await fs.mkdir(sharedDirectory);
  await fs.writeFile(
    path.join(sharedDirectory, "edit-plan.json"),
    `${JSON.stringify(sharedPlan, null, 2)}\n`,
    { flag: "wx" },
  );
  await fs.writeFile(sharedReplacementAssetFile, wav, { flag: "wx" });
  nextGeneratedAsset = sharedReplacementAsset;
  const sharedReplacement = await fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({
      revision: replacementBody.revision,
      replaceItemId: "voice-existing",
      sourceCaptionId: "caption-source",
      metadata,
      preserveAssets: [],
    }),
  });
  const sharedReplacementBody = await sharedReplacement.json();
  assert.equal(sharedReplacement.status, 201, JSON.stringify(sharedReplacementBody));
  assert.equal(sharedReplacementBody.item.asset, sharedReplacementAsset);
  assert.deepEqual(removedAssets, [supersededAsset]);
  assert.equal((await fs.stat(replacementAssetFile)).size, wav.length);
  assert.equal((await fs.stat(sharedReplacementAssetFile)).size, wav.length);
  assert.deepEqual(removedAssets, [supersededAsset]);
  assert.equal(providerCalls, 2);
  assert.equal((await fs.stat(assetFile)).size, wav.length);
  assert.equal((await fs.stat(replacementAssetFile)).size, wav.length);
});

test("voice generation from a caption saves its independent audio item and per-caption settings", async (t) => {
  const projectId = `voice-caption-${process.pid}-${crypto.randomBytes(5).toString("hex")}`;
  const directory = path.join(dataRoot, "projects", projectId);
  const planFile = path.join(directory, "edit-plan.json");
  const asset = "assets/samples/generated-silence.wav";
  const plan = {
    schemaVersion: 2,
    id: projectId,
    title: "caption voice",
    fps: 30,
    style: "youtuber",
    tracks: [
      { id: "captions", type: "caption", order: 0, visible: true, locked: false },
      { id: "audio-music", type: "audio", order: 1, visible: true, locked: false, gain: 1, muted: false },
    ],
    items: [
      {
        id: "caption-source",
        trackId: "captions",
        type: "caption",
        startFrame: 60,
        durationFrames: 30,
        settings: {
          text: "字幕本文",
          narrationText: "読み上げ文",
          placement: {
            landscape: { mode: "legacy-v1" },
            portrait: { mode: "legacy-v1" },
          },
        },
      },
    ],
  };
  await fs.mkdir(directory);
  await fs.writeFile(planFile, `${JSON.stringify(plan, null, 2)}\n`, { flag: "wx" });
  let suppliedMetadata;
  const server = startEditor(projectId, await freePort(), {
    async getVoiceEngineAvailability() {
      return [{ engine: "voicevox", available: true }];
    },
    async generateVoiceAsset(metadata) {
      suppliedMetadata = metadata;
      return asset;
    },
    async getVoiceAssetDurationFrames() {
      return 45;
    },
  });
  t.after(async () => {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await fs.rm(directory, { recursive: true, force: true });
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(`${origin}/`);
  const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
  assert.ok(token);
  const initial = await fetch(`${origin}/api/editor-plan`, {
    headers: { "X-Editor-Token": token },
  }).then((response) => response.json());
  const response = await fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({
      revision: initial.revision,
      sourceCaptionId: "caption-source",
      trackId: "audio-voice",
      metadata: {
        engine: "voicevox",
        speaker: "めたん",
        model: "voicevox",
        voiceId: "2",
        text: "読み上げ文",
      },
    }),
  });
  const result = await response.json();
  assert.equal(response.status, 201, JSON.stringify(result));
  assert.equal(result.item.sourceCaptionId, "caption-source");
  assert.equal(result.item.startFrame, 60);
  assert.equal(result.item.durationFrames, 45);
  assert.equal(result.item.trackId, "audio-voice");
  assert.ok(result.plan.tracks.some((track) => track.id === "audio-voice"));
  assert.deepEqual(suppliedMetadata, {
    engine: "voicevox",
    speaker: "めたん",
    model: "voicevox",
    voiceId: "2",
    text: "読み上げ文",
  });
  assert.equal(
    result.plan.items.find((item) => item.id === "caption-source").settings.voiceGeneration.text,
    "読み上げ文",
  );
});

test("voice API replacement preserves unrelated groups on migrated V1 video", async (t) => {
  const projectId = `voice-v1-group-${process.pid}-${crypto.randomBytes(5).toString("hex")}`;
  const directory = path.join(dataRoot, "projects", projectId);
  const source = JSON.parse(
    await fs.readFile(path.join(dataRoot, "projects/fixture-travel/edit-plan.json"), "utf8"),
  );
  source.id = projectId;
  const videoScene = source.scenes.find((scene) => scene.type === "video");
  assert.ok(videoScene);
  videoScene.hasAudio = true;
  const migrated = migrateV1(source);
  migrated.tracks.find((track) => track.type === "caption").locked = true;
  const wrapper = migrated.legacyV1.sceneWrappers.find(
    (candidate) => candidate.sourceSceneId === videoScene.id,
  );
  assert.ok(wrapper?.sourceAudioItemId);
  const baseVideo = migrated.items.find((item) => item.id === wrapper.baseItemId);
  const caption = migrated.items.find((item) => item.type === "caption");
  const sourceAudio = migrated.items.find((item) => item.id === wrapper.sourceAudioItemId);
  assert.equal(baseVideo?.type, "video");
  assert.ok(caption);
  assert.equal(sourceAudio?.type, "audio");
  const unrelatedAudio = structuredClone(
    migrated.items.find((item) => item.type === "audio" && item.trackId === "audio-music"),
  );
  assert.ok(unrelatedAudio);
  unrelatedAudio.id = "unrelated-audio-video-item";
  unrelatedAudio.trackId = "audio-video";
  unrelatedAudio.startFrame = 0;
  unrelatedAudio.durationFrames = 45;
  unrelatedAudio.settings = { gain: 1 };
  delete unrelatedAudio.groupId;
  migrated.items.push(unrelatedAudio);
  const groupId = "feature9-video-caption-group";
  baseVideo.groupId = groupId;
  sourceAudio.groupId = groupId;
  caption.groupId = groupId;

  await fs.mkdir(directory);
  await fs.writeFile(
    path.join(directory, "edit-plan.json"),
    `${JSON.stringify(migrated, null, 2)}\n`,
    { flag: "wx" },
  );
  const generatedAsset = "assets/samples/generated-silence.wav";
  const server = startEditor(projectId, await freePort(), {
    async getVoiceEngineAvailability() {
      return [{ engine: "voicevox", available: true }];
    },
    async generateVoiceAsset() {
      return generatedAsset;
    },
    async getVoiceAssetDurationFrames() {
      return 45;
    },
    async removeGeneratedVoiceAsset() {},
  });
  t.after(async () => {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await fs.rm(directory, { recursive: true, force: true });
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(`${origin}/`);
  const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
  assert.ok(token);
  const initial = await fetch(`${origin}/api/editor-plan`, {
    headers: { "X-Editor-Token": token },
  }).then((response) => response.json());
  assert.equal(initial.sourceSchemaVersion, 2);
  const replaceId = wrapper.sourceAudioItemId;
  const response = await fetch(`${origin}/api/editor/voice/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({
      revision: initial.revision,
      replaceItemId: replaceId,
      metadata: {
        engine: "voicevox",
        speaker: "めたん",
        model: "voicevox",
        voiceId: "2",
        text: "Generated replacement",
      },
    }),
  });
  assert.equal(response.status, 201, await response.text());

  const reloaded = await fetch(`${origin}/api/editor-plan`, {
    headers: { "X-Editor-Token": token },
  }).then((reloadResponse) => reloadResponse.json());
  const parsed = parseV2(reloaded.plan);
  const reloadedWrapper = parsed.legacyV1.sceneWrappers.find(
    (candidate) => candidate.sourceSceneId === videoScene.id,
  );
  const reloadedVideo = parsed.items.find((item) => item.id === wrapper.baseItemId);
  const generated = parsed.items.find((item) => item.id === replaceId);
  assert.equal(reloadedWrapper?.sourceAudioItemId, undefined);
  assert.equal(reloadedVideo?.type, "video");
  assert.equal(reloadedVideo?.settings.sourceAudio?.hasAudio, false);
  assert.equal(reloadedVideo?.groupId, groupId);
  assert.equal(parsed.items.find((item) => item.id === caption.id)?.groupId, groupId);
  assert.equal(generated?.type, "audio");
  assert.equal(generated?.trackId, "audio-sfx");
  assert.equal(generated?.groupId, undefined);
  assert.equal(parsed.legacyV1.audioItems.sfxItemIds.at(-1), replaceId);
  assert.ok(parsed.tracks.some((track) => track.id === "audio-video"));
  assert.equal(parsed.items.find((item) => item.id === unrelatedAudio.id)?.trackId, "audio-video");
  const { renderPlan } = await prepareRenderPlan(parsed);
  assert.ok(renderPlan.audioClips.some((clip) => clip.itemId === unrelatedAudio.id));
  const projectionPlan = structuredClone(parsed);
  projectionPlan.items = projectionPlan.items.filter((item) => item.id !== unrelatedAudio.id);
  projectionPlan.tracks = projectionPlan.tracks.filter((track) => track.id !== "audio-video");
  const projected = projectMigratedV2ToV1(projectionPlan);
  const scene = projected.scenes.find((candidate) => candidate.id === videoScene.id);
  assert.equal(scene?.hasAudio, false);
  assert.equal(projected.audio?.sfx?.at(-1)?.asset, generatedAsset);
});

test("voice API enforces text and instruction limits before checking engine availability", async (t) => {
  const projectId = `voice-limits-${process.pid}-${crypto.randomBytes(5).toString("hex")}`;
  const directory = path.join(dataRoot, "projects", projectId);
  const source = JSON.parse(
    await fs.readFile(path.join(dataRoot, "projects/fixture-travel/edit-plan.json"), "utf8"),
  );
  source.id = projectId;
  await fs.mkdir(directory);
  await fs.writeFile(
    path.join(directory, "edit-plan.json"),
    `${JSON.stringify(source, null, 2)}\n`,
    { flag: "wx" },
  );
  let availabilityCalls = 0;
  let generationCalls = 0;
  let holdGeneration = false;
  let signalGenerationStarted;
  let releaseGeneration;
  const generationStarted = new Promise((resolve) => (signalGenerationStarted = resolve));
  const blockedGeneration = new Promise((resolve) => (releaseGeneration = resolve));
  const voiceService = {
    async getVoiceEngineAvailability() {
      availabilityCalls += 1;
      return [
        { engine: "voicevox", available: true },
        { engine: "elevenlabs", available: true },
      ];
    },
    async generateVoiceAsset(metadata) {
      generationCalls += 1;
      if (holdGeneration && metadata.text === "hold this request") {
        signalGenerationStarted();
        await blockedGeneration;
      }
      return "assets/samples/generated-silence.wav";
    },
    async getVoiceAssetDurationFrames() {
      return 30;
    },
  };
  const server = startEditor(projectId, await freePort(), voiceService);
  t.after(async () => {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await fs.rm(directory, { recursive: true, force: true });
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(`${origin}/`);
  const token = (await page.text()).match(/window\.EDITOR_TOKEN = "([0-9a-f]{48})"/)?.[1];
  assert.ok(token);
  const initial = await fetch(`${origin}/api/editor-plan`, {
    headers: { "X-Editor-Token": token },
  }).then((response) => response.json());
  const trackId = "audio-sfx";
  let revision = initial.revision;
  const send = (metadata) =>
    fetch(`${origin}/api/editor/voice/generate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        "X-Editor-Token": token,
      },
      body: JSON.stringify({ revision, trackId, startFrame: 0, metadata }),
    });
  const voicevoxMetadata = {
    engine: "voicevox",
    speaker: "めたん",
    model: "voicevox",
    voiceId: "2",
    text: "あ".repeat(100),
  };
  const accepted = await send(voicevoxMetadata);
  assert.equal(accepted.status, 201);
  const acceptedVoicevox = await accepted.json();
  revision = acceptedVoicevox.revision;
  assert.equal(availabilityCalls, 1);
  assert.equal(generationCalls, 1);

  const oversizedSavedPlan = structuredClone(acceptedVoicevox.plan);
  const savedAudio = oversizedSavedPlan.items.find(
    (item) => item.type === "audio" && item.settings.voiceGeneration,
  );
  assert.ok(savedAudio?.settings.voiceGeneration);
  savedAudio.settings.voiceGeneration.speaker = "あ".repeat(101);
  const rejectedSave = await fetch(`${origin}/api/editor-plan`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({ revision, plan: oversizedSavedPlan }),
  });
  assert.equal(rejectedSave.status, 400);
  assert.equal(
    (await fs.readFile(path.join(directory, "edit-plan.json"), "utf8")).includes("あ".repeat(101)),
    false,
  );
  const unsupportedSavedInstructions = structuredClone(acceptedVoicevox.plan);
  const instructionAudio = unsupportedSavedInstructions.items.find(
    (item) => item.type === "audio" && item.settings.voiceGeneration,
  );
  assert.ok(instructionAudio?.settings.voiceGeneration);
  instructionAudio.settings.voiceGeneration.instructions = "whisper";
  const rejectedInstructionsSave = await fetch(`${origin}/api/editor-plan`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Editor-Token": token },
    body: JSON.stringify({ revision, plan: unsupportedSavedInstructions }),
  });
  assert.equal(rejectedInstructionsSave.status, 400);

  const elevenLabsMetadata = {
    ...voicevoxMetadata,
    engine: "elevenlabs",
    model: "eleven_v3",
    text: "あ".repeat(5000),
    instructions: undefined,
  };
  const acceptedElevenLabs = await send(elevenLabsMetadata);
  assert.equal(acceptedElevenLabs.status, 201);
  revision = (await acceptedElevenLabs.json()).revision;
  assert.equal(availabilityCalls, 2);
  assert.equal(generationCalls, 2);

  for (const [field, value] of [
    ["speaker", "あ".repeat(101)],
    ["model", "m".repeat(101)],
    ["voiceId", "v".repeat(257)],
  ]) {
    const response = await send({ ...voicevoxMetadata, [field]: value });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, new RegExp(field));
  }
  assert.equal(availabilityCalls, 2);
  assert.equal(generationCalls, 2);

  const oversizedText = await send({ ...voicevoxMetadata, text: "あ".repeat(101) });
  assert.equal(oversizedText.status, 400);
  const oversizedElevenLabsText = await send({ ...elevenLabsMetadata, text: "あ".repeat(5001) });
  assert.equal(oversizedElevenLabsText.status, 400);
  assert.equal(availabilityCalls, 2);
  assert.equal(generationCalls, 2);

  const unsupportedModel = await send({
    ...elevenLabsMetadata,
    model: "unregistered-model",
    voiceSettings: { stability: 0.5 },
  });
  assert.equal(unsupportedModel.status, 400);
  assert.match((await unsupportedModel.json()).error, /未登録のElevenLabsモデル/);
  const unsupportedModelWithoutSettings = await send({
    ...elevenLabsMetadata,
    model: "unregistered-model",
  });
  assert.equal(unsupportedModelWithoutSettings.status, 400);
  assert.match((await unsupportedModelWithoutSettings.json()).error, /未登録のElevenLabsモデル/);
  assert.equal(availabilityCalls, 2);
  assert.equal(generationCalls, 2);

  const unsupportedInstructions = await send({
    ...voicevoxMetadata,
    engine: "elevenlabs",
    model: "eleven_v3",
    instructions: "whisper",
  });
  assert.equal(unsupportedInstructions.status, 400);
  assert.match((await unsupportedInstructions.json()).error, /engine固有指示は未対応/);
  assert.equal(availabilityCalls, 2);
  assert.equal(generationCalls, 2);

  for (const [model, voiceSettings] of [
    ["eleven_v3", { stability: 0.5, similarityBoost: 0.8 }],
    ["eleven_v4", { stability: 0.5, speed: 1 }],
  ]) {
    const unsupportedSettings = await send({
      ...elevenLabsMetadata,
      model,
      voiceSettings,
    });
    assert.equal(unsupportedSettings.status, 400);
  }
  const validV4 = await send({
    ...elevenLabsMetadata,
    model: "eleven_v4",
    voiceSettings: { stability: 0.4, similarityBoost: 0.8 },
  });
  assert.equal(validV4.status, 201);
  revision = (await validV4.json()).revision;
  const validMultilingual = await send({
    ...elevenLabsMetadata,
    model: "eleven_multilingual_v2",
    voiceSettings: {
      stability: 0.5,
      similarityBoost: 0.8,
      style: 0.2,
      useSpeakerBoost: true,
      speed: 1.1,
    },
  });
  assert.equal(validMultilingual.status, 201);
  revision = (await validMultilingual.json()).revision;

  holdGeneration = true;
  const firstConcurrentRequest = send({ ...elevenLabsMetadata, text: "hold this request" });
  await generationStarted;
  const generationCount = generationCalls;
  const rejectedConcurrentRequest = await send({
    ...elevenLabsMetadata,
    text: "reject this request",
  });
  assert.equal(rejectedConcurrentRequest.status, 429);
  assert.equal(generationCalls, generationCount);
  releaseGeneration();
  assert.equal((await firstConcurrentRequest).status, 201);
});
