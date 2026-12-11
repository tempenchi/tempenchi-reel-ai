import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import test from "node:test";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataRoot = process.env.VIDEO_STUDIO_TEST_ROOT;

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
      if ((await fetch(`${origin}/`)).status === 200) return;
    } catch {
      // The server has not bound its port yet.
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

test("GET /api/editor/assets uses the session token and returns the bounded media catalog", async () => {
  const port = await findFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(
    process.execPath,
    ["scripts/editor-server.mjs", "fixture-travel", "--port", String(port)],
    {
      cwd: repositoryRoot,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  try {
    await waitForServer(child, origin);
    const page = await (await fetch(`${origin}/`)).text();
    const tokenLiteral = page.match(/window\.EDITOR_TOKEN = ("[^"]+");/)?.[1];
    assert.ok(tokenLiteral, "editor page exposes its bootstrapped session token");
    const token = JSON.parse(tokenLiteral);

    const unauthorized = await fetch(`${origin}/api/editor/assets`);
    assert.equal(unauthorized.status, 403);

    const response = await fetch(`${origin}/api/editor/assets`, {
      headers: { "x-editor-token": token },
    });
    assert.equal(response.status, 200);
    const catalog = await response.json();
    assert.deepEqual(Object.keys(catalog).sort(), ["assets", "folders", "truncated"]);
    assert.ok(Array.isArray(catalog.assets));
    assert.ok(Array.isArray(catalog.folders));
    assert.equal(typeof catalog.truncated, "boolean");
    assert.ok(catalog.folders.includes("assets"));
    for (const item of catalog.assets) {
      assert.match(item.asset, /^assets\//);
      assert.ok(["video", "image", "audio"].includes(item.kind));
      assert.ok(item.extension.startsWith("."));
    }

    const sampleVideo = "assets/samples/generated-video.mp4";
    const metadataUrl = `${origin}/api/editor/assets/metadata?asset=${encodeURIComponent(sampleVideo)}`;
    const metadataResponse = await fetch(metadataUrl, {
      headers: { "x-editor-token": token },
    });
    assert.equal(metadataResponse.status, 200);
    const metadata = await metadataResponse.json();
    assert.equal(metadata.asset, sampleVideo);
    assert.equal(metadata.kind, "video");
    assert.ok(metadata.durationSeconds > 0);
    assert.ok(Number.isInteger(metadata.width) && metadata.width > 0);
    assert.ok(Number.isInteger(metadata.height) && metadata.height > 0);
    assert.equal(typeof metadata.hasAudio, "boolean");

    const cachedMetadataResponse = await fetch(metadataUrl, {
      headers: { "x-editor-token": token },
    });
    assert.equal(cachedMetadataResponse.status, 200);
    assert.deepEqual(await cachedMetadataResponse.json(), metadata);

    const rejectedPath = await fetch(`${origin}/api/editor/assets?path=../../etc`, {
      headers: { "x-editor-token": token },
    });
    assert.equal(rejectedPath.status, 400);

    const missingMetadataPath = await fetch(
      `${origin}/api/editor/assets/metadata?asset=${encodeURIComponent("assets/../private.mp4")}`,
      { headers: { "x-editor-token": token } },
    );
    assert.equal(missingMetadataPath.status, 400);
    const missingAssetMetadata = await fetch(
      `${origin}/api/editor/assets/metadata?asset=${encodeURIComponent("assets/not-found.mp4")}`,
      { headers: { "x-editor-token": token } },
    );
    assert.equal(missingAssetMetadata.status, 404);
    const duplicatedAssetParameter = await fetch(
      `${origin}/api/editor/assets/metadata?asset=assets%2Fone.mp4&asset=assets%2Ftwo.mp4`,
      { headers: { "x-editor-token": token } },
    );
    assert.equal(duplicatedAssetParameter.status, 400);
    const metadataWithoutToken = await fetch(
      `${origin}/api/editor/assets/metadata?asset=assets%2Fnot-found.mp4`,
    );
    assert.equal(metadataWithoutToken.status, 403);

    const oldApiUnauthorized = await fetch(`${origin}/api/assets`);
    assert.equal(oldApiUnauthorized.status, 403);
  } finally {
    await stopChild(child);
  }
});

test("editor asset import preflights manifests, preserves successes, and publishes without overwriting", async () => {
  const port = await findFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(
    process.execPath,
    ["scripts/editor-server.mjs", "fixture-travel", "--port", String(port)],
    { cwd: repositoryRoot, stdio: ["ignore", "pipe", "pipe"] },
  );
  const suffix = `${process.pid}-${Date.now()}`;
  const folderName = `.asset-import-test-${suffix}`;
  const folderRelative = `assets/${folderName}`;
  const folderAbsolute = path.join(dataRoot, "assets", folderName);
  const outsideName = `.asset-import-outside-${suffix}`;
  const outsideAbsolute = path.join(dataRoot, "assets", outsideName);
  const linkedName = `.asset-import-link-${suffix}`;

  const headers = (token, extra = {}) => ({
    Origin: origin,
    "X-Editor-Token": token,
    ...extra,
  });
  const createImport = async (token, files, folder = folderRelative) => {
    const response = await fetch(`${origin}/api/editor/assets/import`, {
      method: "POST",
      headers: headers(token, { "Content-Type": "application/json" }),
      body: JSON.stringify({ folder, files }),
    });
    return { response, body: await response.json() };
  };
  const upload = async (token, ticket, id, data, contentLength = data.length) => {
    const response = await fetch(`${origin}/api/editor/assets/import/${ticket}/${id}`, {
      method: "PUT",
      headers: headers(token, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(contentLength),
      }),
      body: data,
    });
    return { response, body: await response.json() };
  };

  await fs.mkdir(folderAbsolute, { recursive: true });
  await fs.mkdir(outsideAbsolute, { recursive: true });
  await fs.symlink(outsideAbsolute, path.join(dataRoot, "assets", linkedName), "dir");
  try {
    await waitForServer(child, origin);
    const page = await (await fetch(`${origin}/`)).text();
    const tokenLiteral = page.match(/window\.EDITOR_TOKEN = ("[^"]+");/)?.[1];
    assert.ok(tokenLiteral);
    const token = JSON.parse(tokenLiteral);
    const beforeImport = await fetch(`${origin}/api/editor/assets`, {
      headers: { "X-Editor-Token": token },
    });
    assert.equal(beforeImport.status, 200);
    assert.equal(
      (await beforeImport.json()).assets.some((asset) => asset.asset.startsWith(`${folderRelative}/`)),
      false,
    );

    const withoutToken = await fetch(`${origin}/api/editor/assets/import`, {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ folder: folderRelative, files: [{ id: "one", name: "one.png", size: 1 }] }),
    });
    assert.equal(withoutToken.status, 403);
    const wrongOrigin = await fetch(`${origin}/api/editor/assets/import`, {
      method: "POST",
      headers: headers(token, { Origin: "http://localhost", "Content-Type": "application/json" }),
      body: JSON.stringify({ folder: folderRelative, files: [{ id: "one", name: "one.png", size: 1 }] }),
    });
    assert.equal(wrongOrigin.status, 403);

    const tooMany = await createImport(
      token,
      Array.from({ length: 101 }, (_, index) => ({ id: `f${index}`, name: `${index}.png`, size: 0 })),
    );
    assert.equal(tooMany.response.status, 413);
    assert.deepEqual(
      { code: tooMany.body.code, actual: tooMany.body.actual, limit: tooMany.body.limit },
      { code: "FILE_COUNT_LIMIT", actual: 101, limit: 100 },
    );
    const tooLargeFile = await createImport(token, [
      { id: "large", name: "large.png", size: 5 * 1024 ** 3 + 1 },
    ]);
    assert.equal(tooLargeFile.response.status, 413);
    assert.equal(tooLargeFile.body.code, "FILE_SIZE_LIMIT");
    const tooLargeBatch = await createImport(token, [0, 1, 2, 3, 4].map((index) => ({
      id: `f${index}`,
      name: `${index}.png`,
      size: 5 * 1024 ** 3,
    })));
    assert.equal(tooLargeBatch.response.status, 413);
    assert.equal(tooLargeBatch.body.code, "TOTAL_SIZE_LIMIT");

    const manifest = await createImport(token, [
      { id: "first", name: "capture.png", size: 5 },
      { id: "second", name: "capture.png", size: 6 },
      { id: "unsupported", name: "clip.avi", size: 3 },
    ]);
    assert.equal(manifest.response.status, 201);
    assert.deepEqual(manifest.body.files.map(({ id, status, code }) => [id, status, code]), [
      ["first", "pending", undefined],
      ["second", "pending", undefined],
      ["unsupported", "failed", "UNSUPPORTED_FORMAT"],
    ]);

    const first = await upload(token, manifest.body.ticket, "first", Buffer.from("first"));
    assert.equal(first.body.file.status, "succeeded");
    assert.equal(first.body.file.asset, `${folderRelative}/capture.png`);
    const duplicate = await upload(token, manifest.body.ticket, "second", Buffer.from("second"));
    assert.equal(duplicate.body.file.asset, `${folderRelative}/capture (2).png`);
    const replay = await upload(token, manifest.body.ticket, "first", Buffer.from("first"));
    assert.equal(replay.body.file.asset, first.body.file.asset);
    assert.deepEqual(await fs.readFile(path.join(folderAbsolute, "capture.png")), Buffer.from("first"));
    assert.deepEqual(await fs.readFile(path.join(folderAbsolute, "capture (2).png")), Buffer.from("second"));

    const badLength = await createImport(token, [{ id: "retry", name: "retry.png", size: 4 }]);
    const rejected = await upload(token, badLength.body.ticket, "retry", Buffer.from("bad"), 3);
    assert.equal(rejected.body.file.status, "failed");
    assert.equal(rejected.body.file.code, "CONTENT_LENGTH_MISMATCH");
    const retried = await upload(token, badLength.body.ticket, "retry", Buffer.from("good"));
    assert.equal(retried.body.file.status, "succeeded");

    const unsafeFolder = await createImport(token, [
      { id: "unsafe", name: "outside.png", size: 7 },
    ], `assets/${linkedName}`);
    const unsafe = await upload(token, unsafeFolder.body.ticket, "unsafe", Buffer.from("outside"));
    assert.equal(unsafe.body.file.status, "failed");
    assert.equal(unsafe.body.file.code, "UNSAFE_DESTINATION");
    assert.deepEqual(await fs.readdir(outsideAbsolute), []);

    const refreshed = await fetch(`${origin}/api/editor/assets`, {
      headers: { "X-Editor-Token": token },
    });
    const catalog = await refreshed.json();
    assert.ok(catalog.assets.some((asset) => asset.asset === `${folderRelative}/capture.png`));
    assert.deepEqual((await fs.readdir(folderAbsolute)).sort(), ["capture (2).png", "capture.png", "retry.png"]);
  } finally {
    await stopChild(child);
    await Promise.all([
      fs.rm(folderAbsolute, { recursive: true, force: true }),
      fs.rm(outsideAbsolute, { recursive: true, force: true }),
      fs.rm(path.join(dataRoot, "assets", linkedName), { force: true }),
    ]);
  }
});
