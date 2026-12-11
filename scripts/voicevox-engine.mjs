import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { chmod, mkdtemp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { cacheRoot as defaultCacheRoot, ensurePrivateDirectory } from "./paths.mjs";

const root = defaultCacheRoot;
const supportedEngineVersion = "0.26.2";
const engineVersion = process.env.VOICEVOX_ENGINE_VERSION ?? supportedEngineVersion;
const port = 50021;
const maxEngineJsonBytes = 1024 * 1024;
const hosts = new Set(["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"]);
const assets = {
  "macos-arm64": {
    manifest: { name: "voicevox_engine-macos-arm64-0.26.2.7z.txt", size: 42, sha256: "c47f2e1d71cc25c6dda8363675a18ef8e2b623c5f9a8f80860941a79275c2df7" },
    archive: { name: "voicevox_engine-macos-arm64-0.26.2.7z.001", size: 1894043993, sha256: "60aa5610682960aa74e4f1abc17a1d014c67cd569f116a37e65e6ed0bf6eb1fd" },
    directory: "macos-arm64",
  },
  "macos-x64": {
    manifest: { name: "voicevox_engine-macos-x64-0.26.2.7z.txt", size: 40, sha256: "48c608cc813fed550bae8caff2bd02ad4ad1f2eade0b2b0d5f5b2e0ab2a1be09" },
    archive: { name: "voicevox_engine-macos-x64-0.26.2.7z.001", size: 1899374094, sha256: "61fc1ce075f190605016c543c9ca3e1e1b4cd0481d6d2407d050f15bfc1fee9f" },
    directory: "macos-x64",
  },
  "linux-cpu-arm64": {
    manifest: { name: "voicevox_engine-linux-cpu-arm64-0.26.2.7z.txt", size: 46, sha256: "cf28ec52129f18894f9b95eb47280b49809cba2c763e91d7f10005b027d9e6ef" },
    archive: { name: "voicevox_engine-linux-cpu-arm64-0.26.2.7z.001", size: 1903450825, sha256: "e9a4e6d64c869efe5f522f001ade6c14e948f9674a714c630de9421af0108042" },
    directory: "linux-cpu-arm64",
  },
  "linux-cpu-x64": {
    manifest: { name: "voicevox_engine-linux-cpu-x64-0.26.2.7z.txt", size: 44, sha256: "8a1bfd34e3479dd7beb21ff35ef278337c91d6466a815c7bfbaaa44271890614" },
    archive: { name: "voicevox_engine-linux-cpu-x64-0.26.2.7z.001", size: 1908622427, sha256: "483633de02700cd918731538543a22ce895877aeb09450a990ff38af6e4c26c0" },
    directory: "linux-cpu-x64",
  },
};

export function getTarget(platform = process.platform, arch = process.arch) {
  if (platform !== "darwin" && platform !== "linux")
    throw new Error("VOICEVOX Engineの自動導入はmacOSとLinuxに対応しています。Windowsでは音声ファイル操作に必要な安全機能が使えないため未対応です。");
  if (arch !== "arm64" && arch !== "x64")
    throw new Error(`VOICEVOX EngineはこのCPUアーキテクチャに対応していません: ${arch}`);
  return platform === "darwin" ? `macos-${arch}` : `linux-cpu-${arch}`;
}

export function assertEngineVersion(version = engineVersion) {
  if (version !== supportedEngineVersion)
    throw new Error(`未対応のVOICEVOX Engineバージョンです: ${version} (対応版: ${supportedEngineVersion})`);
  return version;
}

export function parseManifest(text, expectedName) {
  const files = text.trim().split(/\r?\n/);
  if (files.length !== 1 || files[0] !== expectedName || path.basename(files[0]) !== files[0] || files[0].includes(".."))
    throw new Error("VOICEVOX Engineの配布manifestが想定と異なります。");
  return files[0];
}

export async function responseHasSpeakers(response) {
  if (!response.ok || !response.body) return false;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxEngineJsonBytes) {
        await reader.cancel();
        return false;
      }
      chunks.push(Buffer.from(value));
    }
    const speakers = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
    return Array.isArray(speakers) && speakers.length > 0;
  } catch {
    return false;
  } finally {
    reader.releaseLock();
  }
}

async function isReady(fetcher = fetch, signal) {
  try {
    return await responseHasSpeakers(await fetcher(`http://127.0.0.1:${port}/speakers`, {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(1000)]) : AbortSignal.timeout(1000),
      redirect: "error",
    }));
  } catch {
    return false;
  }
}

function releaseUrl(name, version = engineVersion) {
  return `https://github.com/VOICEVOX/voicevox_engine/releases/download/${version}/${name}`;
}

async function fetchReleaseAsset(url, fetcher, signal) {
  let current = new URL(url);
  for (let redirects = 0; redirects <= 3; redirects++) {
    if (current.protocol !== "https:" || !hosts.has(current.hostname) || (current.port && current.port !== "443") || current.username || current.password)
      throw new Error("VOICEVOX Engineのダウンロード先が想定外です。");
    const response = await fetcher(current.href, { signal, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location) throw new Error("VOICEVOX Engineのダウンロード先に転送先がありません。");
    current = new URL(location, current);
  }
  throw new Error("VOICEVOX Engineのダウンロードで転送回数が上限を超えました。");
}

async function downloadVerified(name, expected, destination, fetcher = fetch, version = engineVersion, signal) {
  const url = releaseUrl(name, version);
  const response = await fetchReleaseAsset(url, fetcher, signal);
  if (!response.ok || !response.body) throw new Error(`VOICEVOX Engineの配布物を取得できませんでした: ${name} (HTTP ${response.status})`);

  const output = createWriteStream(destination, { flags: "wx", mode: 0o600 });
  const hash = createHash("sha256");
  let size = 0;
  try {
    await pipeline(
      Readable.fromWeb(response.body),
      new Transform({
        transform(chunk, _encoding, callback) {
          size += chunk.length;
          if (size > expected.size) {
            callback(new Error(`VOICEVOX Engineの配布物サイズが不正です: ${name}`));
            return;
          }
          hash.update(chunk);
          callback(null, chunk);
        },
      }),
      output,
    );
    if (size !== expected.size || hash.digest("hex") !== expected.sha256)
      throw new Error(`VOICEVOX EngineのSHA-256またはサイズが一致しません: ${name}`);
  } catch (error) {
    output.destroy();
    await rm(destination, { force: true });
    throw error;
  }
}

function runProcess(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, options);
    const forward = (signal) => child.pid && child.kill(signal);
    const cleanup = () => {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
    };
    process.once("SIGINT", forward);
    process.once("SIGTERM", forward);
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("close", (code, signal) => {
      cleanup();
      resolve({ child, code: code ?? 1, signal });
    });
  });
}

async function installedRun(target, version = engineVersion, rootDir = root) {
  assertEngineVersion(version);
  const run = path.join(rootDir, "voicevox-engine", version, target, "run");
  try {
    const info = await stat(run);
    if (info.isFile()) return run;
  } catch {}
  return undefined;
}

export async function installEngine({ target = getTarget(), fetcher = fetch, extract = defaultExtract, rootDir = root, version = engineVersion, assetConfig = assets, signal } = {}) {
  ensurePrivateDirectory(rootDir);
  assertEngineVersion(version);
  const targetAssets = assetConfig[target];
  if (!targetAssets) throw new Error(`VOICEVOX Engineの配布物がありません: ${target}`);
  const parent = path.join(rootDir, "voicevox-engine", version);
  const destination = path.join(parent, target);
  const currentRun = await installedRun(target, version, rootDir);
  if (currentRun) return currentRun;

  await mkdir(parent, { recursive: true });
  const temporary = await mkdtemp(path.join(parent, ".install-"));
  try {
    const manifestPath = path.join(temporary, targetAssets.manifest.name);
    await downloadVerified(targetAssets.manifest.name, targetAssets.manifest, manifestPath, fetcher, version, signal);
    const manifest = await readFile(manifestPath, "utf8");
    const archiveName = parseManifest(manifest, targetAssets.archive.name);
    const archivePath = path.join(temporary, archiveName);
    await downloadVerified(archiveName, targetAssets.archive, archivePath, fetcher, version, signal);

    const extracted = path.join(temporary, "extracted");
    await mkdir(extracted);
    await extract(archivePath, extracted);
    const extractedEngine = path.join(extracted, targetAssets.directory);
    const extractedRun = path.join(extractedEngine, "run");
    const info = await stat(extractedRun).catch(() => undefined);
    if (!info?.isFile()) throw new Error("VOICEVOX Engineの展開結果にrunがありません。");
    await chmod(extractedRun, 0o755);
    await writeFile(path.join(extractedEngine, ".video-studio-install.json"), JSON.stringify({ version, target, sha256: targetAssets.archive.sha256 }));
    await rm(destination, { recursive: true, force: true });
    await rename(extractedEngine, destination);
    return path.join(destination, "run");
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function defaultExtract(archive, outputDir) {
  const result = await runProcess("7zz", ["x", archive, `-o${outputDir}`, "-y"], { stdio: "inherit" });
  if (result.code !== 0) throw new Error(`VOICEVOX Engineの7z展開に失敗しました (exit ${result.code})`);
}

function waitForChildClose(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("close", resolve);
  });
}

async function stopOwnedEngine(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  let timer;
  try {
    await Promise.race([waitForChildClose(child), new Promise((resolve) => { timer = setTimeout(resolve, 3000); })]);
  } finally {
    clearTimeout(timer);
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    await waitForChildClose(child);
  }
}

async function waitUntilReady(child, timeoutMs = 30_000, fetcher = fetch, signal) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw signal.reason ?? new Error("VOICEVOX Engineの起動待ちが中断されました。");
    if (child.spawnError) throw new Error(`VOICEVOX Engineを起動できませんでした: ${child.spawnError.message}`);
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("VOICEVOX Engineが起動中に終了しました。");
    if (await isReady(fetcher, signal)) return;
    await new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      let timer;
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      timer = setTimeout(finish, 300);
      signal?.addEventListener("abort", finish, { once: true });
    });
  }
  if (signal?.aborted) throw signal.reason ?? new Error("VOICEVOX Engineの起動待ちが中断されました。");
  throw new Error("VOICEVOX Engineの起動を確認できませんでした。");
}

export async function withEngine(runEditor, { fetcher = fetch, spawnEngine = spawn, rootDir = root, target = getTarget(), version = engineVersion, signalSource = process, setExitCode = (code) => { process.exitCode = code; } } = {}) {
  assertEngineVersion(version);
  if (await isReady(fetcher)) {
    console.log("VOICEVOX Engineは起動済みです。既存のEngineを使用します。");
    return runEditor();
  }

  const run = await installedRun(target, version, rootDir);
  if (!run) {
    console.warn("VOICEVOX Engineは未導入です。利用する場合は `mise run voicevox install` を実行してください。");
    return runEditor();
  }

  let engine;
  let receivedSignal;
  const controller = new AbortController();
  let phase = "starting";
  const onSignal = (signal) => {
    receivedSignal ??= signal;
    if (phase === "starting") controller.abort(new Error(`VOICEVOX Engineの起動待ちが${signal}で中断されました。`));
  };
  const onSigint = () => onSignal("SIGINT");
  const onSigterm = () => onSignal("SIGTERM");
  signalSource.on("SIGINT", onSigint);
  signalSource.on("SIGTERM", onSigterm);
  let startupError;
  try {
    engine = spawnEngine(run, ["--host", "127.0.0.1", "--port", String(port)], { detached: true, stdio: "inherit" });
    engine.once("error", (error) => {
      engine.spawnError = error;
    });
    await waitUntilReady(engine, 30_000, fetcher, controller.signal);
  } catch (error) {
    startupError = error;
  }

  if (startupError || receivedSignal) {
    try {
      await stopOwnedEngine(engine);
    } finally {
      signalSource.off("SIGINT", onSigint);
      signalSource.off("SIGTERM", onSigterm);
    }
    if (receivedSignal) {
      setExitCode(receivedSignal === "SIGINT" ? 130 : 143);
      return;
    }
    console.warn(`VOICEVOX Engineを起動できませんでした。編集画面は続行します: ${startupError.message}`);
    return runEditor();
  }

  phase = "editing";
  console.log("VOICEVOX Engineを起動しました。");
  try {
    return await runEditor();
  } finally {
    try {
      await stopOwnedEngine(engine);
    } finally {
      signalSource.off("SIGINT", onSigint);
      signalSource.off("SIGTERM", onSigterm);
      if (receivedSignal) setExitCode(receivedSignal === "SIGINT" ? 130 : 143);
    }
  }
}

export async function runManagedEngine({ fetcher = fetch, spawnEngine = spawn, rootDir = root, target = getTarget(), version = engineVersion, signalSource = process, setExitCode = (code) => { process.exitCode = code; } } = {}) {
  assertEngineVersion(version);
  if (await isReady(fetcher)) {
    console.log("VOICEVOX Engineは起動済みです。");
    return;
  }
  const run = await installedRun(target, version, rootDir);
  if (!run) throw new Error("VOICEVOX Engineは未導入です。`mise run voicevox install` を実行してください。");
  const child = spawnEngine(run, ["--host", "127.0.0.1", "--port", String(port)], { detached: true, stdio: "inherit" });
  child.once("error", (error) => {
    child.spawnError = error;
  });
  let receivedSignal;
  const onSignal = (signal) => {
    if (receivedSignal) return;
    receivedSignal = signal;
    setExitCode(signal === "SIGINT" ? 130 : 143);
    void stopOwnedEngine(child);
  };
  const onSigint = () => onSignal("SIGINT");
  const onSigterm = () => onSignal("SIGTERM");
  signalSource.once("SIGINT", onSigint);
  signalSource.once("SIGTERM", onSigterm);
  try {
    await waitUntilReady(child, 30_000, fetcher);
    console.log("VOICEVOX Engineを起動しました。Ctrl+Cで終了します。");
    await waitForChildClose(child);
  } catch (error) {
    if (!receivedSignal) throw error;
  } finally {
    signalSource.off("SIGINT", onSigint);
    signalSource.off("SIGTERM", onSigterm);
    await stopOwnedEngine(child);
  }
}

export async function main(args = process.argv.slice(2)) {
  const [command, ...rest] = args;
  if (command !== "status") assertEngineVersion();
  if (command === "install") {
    console.log(`VOICEVOX Engine ${engineVersion}を導入します（約2GB）。`);
    const controller = new AbortController();
    const abort = () => controller.abort();
    process.once("SIGINT", abort);
    process.once("SIGTERM", abort);
    try {
      await installEngine({ signal: controller.signal });
    } finally {
      process.off("SIGINT", abort);
      process.off("SIGTERM", abort);
    }
    console.log("VOICEVOX Engineを導入しました。");
    return;
  }
  if (command === "start") return runManagedEngine();
  if (command === "status") {
    console.log(await isReady() ? "VOICEVOX Engineは起動中です。" : "VOICEVOX Engineは起動していません。");
    return;
  }
  if (command === "edit") {
    const project = rest[0];
    if (!project) throw new Error("使い方: mise run edit");
    let target;
    try {
      target = getTarget();
    } catch (error) {
      console.warn(`VOICEVOX Engineを自動起動できません。編集画面は続行します: ${error.message}`);
      const result = await runProcess("pnpm", ["run", "edit", project], { stdio: "inherit" });
      process.exitCode = result.code;
      return;
    }
    return withEngine(async () => {
      const result = await runProcess("pnpm", ["run", "edit", project], { stdio: "inherit" });
      process.exitCode = result.code;
    }, { target });
  }
  throw new Error("使い方: mise run voicevox install|start|status");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
