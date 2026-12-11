import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Readable } from "node:stream";
import { classifyAssetExtension, isSafeAssetPath } from "../shared/asset-types.js";
import { invalidateAssetCatalog } from "./asset-catalog.js";

const maxFiles = 100;
const maxFileBytes = 5 * 1024 ** 3;
const maxTotalBytes = 20 * 1024 ** 3;
const ticketTtlMs = 15 * 60 * 1000;
const maxTickets = 8;
const maxFilenameBytes = 255;
const assetImportHelper = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../scripts/editor-asset-import.py",
);

export class AssetImportError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
    readonly details: Record<string, number | string> = {},
  ) {
    super(message);
    this.name = "AssetImportError";
  }
}

interface ManifestFile {
  id: string;
  name: string;
  size: number;
}

interface ImportBinding {
  origin: string;
  host: string;
  token: string;
}

type ImportRequest = Readable & { aborted?: boolean };

export interface AssetImportFileResult {
  id: string;
  name: string;
  size: number;
  status: "pending" | "inFlight" | "succeeded" | "failed";
  asset?: string;
  code?: string;
  message?: string;
}

interface ImportSlot {
  file: ManifestFile;
  status: AssetImportFileResult["status"];
  error?: { code: string; message: string };
  asset?: string;
  controller?: AbortController;
  phase?: "uploading" | "publishing";
  retryable?: boolean;
}

interface ImportSession {
  id: string;
  dataRoot: string;
  folder: string;
  binding: ImportBinding;
  expiresAt: number;
  slots: Map<string, ImportSlot>;
  inFlight: number;
  expired: boolean;
  timer?: NodeJS.Timeout;
  cleanup?: Promise<void>;
}

const sessions = new Map<string, ImportSession>();

function fail(
  message: string,
  statusCode: number,
  code: string,
  details: Record<string, number | string> = {},
): never {
  throw new AssetImportError(message, statusCode, code, details);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function filenameFailure(
  name: unknown,
): { code: "INVALID_FILENAME" | "UNSUPPORTED_FORMAT"; message: string } | undefined {
  if (
    typeof name !== "string" ||
    name.length === 0 ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    hasControlCharacters(name) ||
    Buffer.from(name, "utf8").toString("utf8") !== name ||
    Buffer.byteLength(name, "utf8") > maxFilenameBytes
  ) {
    return { code: "INVALID_FILENAME", message: "ファイル名が不正です。" };
  }
  if (!isSafeAssetPath(`assets/${name}`)) {
    return { code: "INVALID_FILENAME", message: "ファイル名が不正です。" };
  }
  if (!classifyAssetExtension(path.extname(name))) {
    return { code: "UNSUPPORTED_FORMAT", message: "この素材形式には対応していません。" };
  }
  return undefined;
}

function parseManifest(value: unknown): {
  folder: string;
  files: ManifestFile[];
  failures: Map<string, { code: "INVALID_FILENAME" | "UNSUPPORTED_FORMAT"; message: string }>;
} {
  if (!isRecord(value)) {
    fail("素材取り込みmanifestの形式が不正です。", 400, "INVALID_MANIFEST");
  }
  const folder = value.folder;
  if (typeof folder !== "string" || !isSafeAssetPath(folder, true)) {
    fail("保存先はassets/以下の安全なフォルダーを指定してください。", 400, "INVALID_FOLDER");
  }
  const inputFiles = value.files;
  if (!isUnknownArray(inputFiles) || inputFiles.length === 0) {
    fail("取り込むファイルを1つ以上指定してください。", 400, "INVALID_MANIFEST");
  }
  if (inputFiles.length > maxFiles) {
    fail("1回に取り込めるファイルは100件までです。", 413, "FILE_COUNT_LIMIT", {
      actual: inputFiles.length,
      limit: maxFiles,
    });
  }

  const ids = new Set<string>();
  const files: ManifestFile[] = [];
  const failures = new Map<
    string,
    { code: "INVALID_FILENAME" | "UNSUPPORTED_FORMAT"; message: string }
  >();
  let totalBytes = 0;
  for (const inputFile of inputFiles) {
    if (!isRecord(inputFile)) {
      fail("manifest内のファイル情報が不正です。", 400, "INVALID_MANIFEST");
    }
    const id = inputFile.id;
    const name = inputFile.name;
    const size = inputFile.size;
    if (
      typeof id !== "string" ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(id) ||
      ids.has(id) ||
      typeof name !== "string" ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size < 0
    ) {
      fail("manifest内のID、ファイル名、サイズが不正です。", 400, "INVALID_MANIFEST");
    }
    ids.add(id);
    if (size > maxFileBytes) {
      fail("1ファイルの上限は5 GiBです。", 413, "FILE_SIZE_LIMIT", {
        id,
        actual: size,
        limit: maxFileBytes,
      });
    }
    totalBytes += size;
    if (totalBytes > maxTotalBytes) {
      fail("1回の合計サイズ上限は20 GiBです。", 413, "TOTAL_SIZE_LIMIT", {
        actual: totalBytes,
        limit: maxTotalBytes,
      });
    }
    const file = { id, name, size };
    files.push(file);
    const invalid = filenameFailure(name);
    if (invalid) failures.set(id, invalid);
  }
  return { folder, files, failures };
}

function resultFor(id: string, slot: ImportSlot): AssetImportFileResult {
  return {
    id,
    name: slot.file.name,
    size: slot.file.size,
    status: slot.status,
    ...(slot.asset ? { asset: slot.asset } : {}),
    ...(slot.error ? slot.error : {}),
  };
}

async function cleanupSession(session: ImportSession): Promise<void> {
  if (session.cleanup) return session.cleanup;
  if (session.timer) clearTimeout(session.timer);
  session.cleanup = (async () => {
    sessions.delete(session.id);
  })();
  return session.cleanup;
}

function expireSession(session: ImportSession): void {
  if (session.expired) return;
  session.expired = true;
  session.timer = undefined;
  for (const slot of session.slots.values()) {
    if (slot.phase === "uploading") slot.controller?.abort();
  }
  if (session.inFlight === 0) void cleanupSession(session);
}

function expireOldSessions(now: number): void {
  for (const session of sessions.values()) {
    if (now >= session.expiresAt) expireSession(session);
  }
}

function getSession(ticket: string, binding: ImportBinding, now = Date.now()): ImportSession {
  const session = sessions.get(ticket);
  if (!session) fail("素材取り込みticketが見つかりません。", 404, "IMPORT_NOT_FOUND");
  if (
    session.binding.origin !== binding.origin ||
    session.binding.host !== binding.host ||
    session.binding.token !== binding.token
  ) {
    fail(
      "素材取り込みticketがこの編集セッションに属していません。",
      403,
      "IMPORT_SESSION_MISMATCH",
    );
  }
  if (session.expired || now >= session.expiresAt) {
    expireSession(session);
    fail("素材取り込みticketの有効期限が切れました。", 410, "IMPORT_SESSION_EXPIRED");
  }
  return session;
}

export async function createAssetImport(
  dataRoot: string,
  value: unknown,
  binding: ImportBinding,
  now = Date.now(),
): Promise<{ ticket: string; expiresAt: number; files: AssetImportFileResult[] }> {
  expireOldSessions(now);
  if (sessions.size >= maxTickets) {
    fail("同時に実行できる素材取り込みは8件までです。", 429, "IMPORT_SESSION_LIMIT", {
      limit: maxTickets,
    });
  }
  if (!binding.origin || !binding.host || !binding.token) {
    fail("編集セッションを確認できません。", 403, "INVALID_SESSION");
  }
  const { folder, files, failures } = parseManifest(value);
  const id = randomUUID();
  const session: ImportSession = {
    id,
    dataRoot,
    folder,
    binding,
    expiresAt: now + ticketTtlMs,
    slots: new Map<string, ImportSlot>(),
    inFlight: 0,
    expired: false,
  };
  for (const file of files) {
    const failure = failures.get(file.id);
    session.slots.set(file.id, {
      file,
      status: failure ? "failed" : "pending",
      retryable: false,
      ...(failure ? { error: failure } : {}),
    });
  }
  session.timer = setTimeout(() => expireSession(session), ticketTtlMs);
  session.timer.unref();
  sessions.set(id, session);
  return {
    ticket: id,
    expiresAt: session.expiresAt,
    files: files.map((file) => resultFor(file.id, session.slots.get(file.id)!)),
  };
}

function helperMessage(
  code: number | null,
  output: string,
): { code: string; message: string; status: number } {
  const message = output.trim();
  switch (code) {
    case 2:
      return {
        code: "INVALID_DESTINATION",
        message: "保存先またはファイル名が不正です。",
        status: 400,
      };
    case 3:
      return {
        code: "DESTINATION_NOT_FOUND",
        message: "保存先フォルダーが見つかりません。",
        status: 404,
      };
    case 4:
      return {
        code: "UNSAFE_DESTINATION",
        message: "保存先にシンボリックリンクなど安全でないパスがあります。",
        status: 400,
      };
    case 5:
      return {
        code: "UNSUPPORTED_FORMAT",
        message: "この素材形式には対応していません。",
        status: 415,
      };
    case 6:
      return {
        code: "IMPORT_UNAVAILABLE",
        message: "安全な素材コピー機能を利用できません。",
        status: 503,
      };
    default:
      return {
        code: "IMPORT_FAILED",
        message: message || "素材を保存できませんでした。",
        status: 500,
      };
  }
}

function publishAsset(
  session: ImportSession,
  slot: ImportSlot,
  request: ImportRequest,
  signal: AbortSignal,
  beforeCommit: () => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(
        "python3",
        [
          assetImportHelper,
          "--root",
          session.dataRoot,
          "--folder",
          session.folder,
          `--name=${slot.file.name}`,
          "--size",
          String(slot.file.size),
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
    } catch {
      reject(new AssetImportError("素材コピー処理を開始できません。", 503, "IMPORT_UNAVAILABLE"));
      return;
    }
    let stdout = "";
    let stderr = "";
    let stdinError: Error | undefined;
    const onStdinError = (error: Error) => {
      stdinError ??= error;
      request.resume();
    };
    child.stdin.on("error", onStdinError);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < 8_192) stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < 8_192) stderr += chunk;
    });
    let childOutcome: { code: number | null; failedToStart: boolean } | undefined;
    const exited = new Promise<{ code: number | null; failedToStart: boolean }>((done) => {
      let failedToStart = false;
      child.once("error", () => {
        failedToStart = true;
      });
      child.once("close", (code) => {
        childOutcome = { code, failedToStart };
        child.stdin.off("error", onStdinError);
        done(childOutcome);
      });
    });
    const sendChunk = async (chunk: Buffer): Promise<void> => {
      if (child.stdin.destroyed) throw new Error("asset import helper closed during upload");
      if (child.stdin.write(chunk)) return;
      await new Promise<void>((done, rejectChunk) => {
        const onDrain = () => finish();
        const onError = (error: Error) => finish(error);
        const onClose = () => finish(new Error("asset import helper closed during upload"));
        const finish = (error?: Error) => {
          child.stdin.off("drain", onDrain);
          child.stdin.off("error", onError);
          child.stdin.off("close", onClose);
          if (error) rejectChunk(error);
          else done();
        };
        child.stdin.once("drain", onDrain);
        child.stdin.once("error", onError);
        child.stdin.once("close", onClose);
        if (child.stdin.destroyed) onClose();
      });
    };
    void (async () => {
      let bytes = 0;
      const requestIterator = request.iterator({ destroyOnReturn: false });
      const drainRequest = () => {
        request.resume();
        void requestIterator
          .return?.()
          .catch(() => undefined)
          .finally(() => {
            if (!request.destroyed && !request.closed && !request.readableEnded) {
              const discardChunk = () => undefined;
              const cleanup = () => {
                request.off("data", discardChunk);
                request.off("end", cleanup);
                request.off("close", cleanup);
              };
              request.on("data", discardChunk);
              request.once("end", cleanup);
              request.once("close", cleanup);
            }
            request.resume();
          });
      };
      const onAbort = () => {
        request.destroy(new Error("asset import ticket expired"));
        child.stdin.destroy();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        while (true) {
          const next = await new Promise<
            | { kind: "request"; result: Awaited<ReturnType<typeof requestIterator.next>> }
            | { kind: "request-error"; error: unknown }
            | { kind: "stdin-error"; error: Error }
            | { kind: "child-exit"; failedToStart: boolean }
          >((done) => {
            let settled = false;
            const finish = (
              result:
                | { kind: "request"; result: Awaited<ReturnType<typeof requestIterator.next>> }
                | { kind: "request-error"; error: unknown }
                | { kind: "stdin-error"; error: Error }
                | { kind: "child-exit"; failedToStart: boolean },
            ) => {
              if (settled) return;
              settled = true;
              child.stdin.off("error", onStdinFailure);
              child.off("close", onChildClose);
              done(result);
            };
            const onStdinFailure = (error: Error) => finish({ kind: "stdin-error", error });
            const onChildClose = () =>
              finish({ kind: "child-exit", failedToStart: childOutcome?.failedToStart ?? false });
            child.stdin.once("error", onStdinFailure);
            child.once("close", onChildClose);
            if (stdinError) {
              finish({ kind: "stdin-error", error: stdinError });
            } else if (childOutcome) {
              finish({ kind: "child-exit", failedToStart: childOutcome.failedToStart });
            } else {
              requestIterator.next().then(
                (result) => finish({ kind: "request", result }),
                (error: unknown) => finish({ kind: "request-error", error }),
              );
            }
          });
          if (next.kind === "stdin-error" || next.kind === "child-exit") {
            if (next.kind === "stdin-error") throw next.error;
            if (next.failedToStart)
              throw new AssetImportError(
                "素材コピー処理を起動できません。",
                503,
                "IMPORT_UNAVAILABLE",
              );
            throw new Error("asset import helper exited during upload");
          }
          if (next.kind === "request-error") throw next.error;
          if (next.result.done) break;
          const chunk = next.result.value;
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buffer.length;
          if (bytes > slot.file.size || bytes > maxFileBytes) {
            throw new AssetImportError(
              "受信サイズがmanifestのサイズを超えました。",
              413,
              "FILE_SIZE_MISMATCH",
            );
          }
          if (signal.aborted) throw new Error("asset import ticket expired");
          await sendChunk(buffer);
        }
        if (bytes !== slot.file.size) {
          throw new AssetImportError(
            "受信サイズがmanifestのサイズと一致しません。",
            400,
            "FILE_SIZE_MISMATCH",
          );
        }
        if (signal.aborted) throw new Error("asset import ticket expired");
        beforeCommit();
        child.stdin.end(Buffer.from([1]));
      } catch (error) {
        child.stdin.destroy();
        drainRequest();
        const outcome = await exited;
        if (error instanceof AssetImportError) {
          reject(error);
        } else if (signal.aborted) {
          reject(
            new AssetImportError(
              "素材取り込みticketの有効期限が切れました。",
              410,
              "IMPORT_SESSION_EXPIRED",
            ),
          );
        } else if (request.aborted) {
          reject(new AssetImportError("素材の受信が中断されました。", 400, "UPLOAD_INTERRUPTED"));
        } else if (outcome.code !== 0 && !outcome.failedToStart) {
          const failure = helperMessage(outcome.code, stderr);
          reject(new AssetImportError(failure.message, failure.status, failure.code));
        } else {
          reject(error);
        }
        return;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
      const { code, failedToStart } = await exited;
      if (failedToStart) {
        reject(new AssetImportError("素材コピー処理を起動できません。", 503, "IMPORT_UNAVAILABLE"));
        return;
      }
      if (code !== 0) {
        const failure = helperMessage(code, stderr);
        reject(new AssetImportError(failure.message, failure.status, failure.code));
        return;
      }
      if (stdinError) {
        reject(stdinError);
        return;
      }
      try {
        const result: unknown = JSON.parse(stdout);
        if (
          !result ||
          typeof result !== "object" ||
          !("asset" in result) ||
          typeof result.asset !== "string"
        ) {
          throw new Error("invalid helper result");
        }
        resolve(result.asset);
      } catch {
        reject(
          new AssetImportError("素材コピーの結果を確認できません。", 503, "IMPORT_UNAVAILABLE"),
        );
      }
    })();
  });
}

export async function uploadAssetImportFile(
  ticket: string,
  fileId: string,
  request: ImportRequest,
  contentLength: string | string[] | undefined,
  binding: ImportBinding,
): Promise<AssetImportFileResult> {
  const session = getSession(ticket, binding);
  const slot = session.slots.get(fileId);
  if (!slot) fail("素材取り込みIDが見つかりません。", 404, "IMPORT_FILE_NOT_FOUND");

  if (slot.status === "succeeded" || (slot.status === "failed" && !slot.retryable)) {
    request.resume();
    return resultFor(fileId, slot);
  }
  if (slot.status === "inFlight") {
    request.resume();
    fail("この素材はすでに取り込み中です。", 409, "IMPORT_FILE_IN_FLIGHT");
  }

  const declaredLength =
    typeof contentLength === "string" && /^\d+$/.test(contentLength)
      ? Number(contentLength)
      : undefined;
  if (declaredLength !== slot.file.size) {
    request.resume();
    slot.status = "failed";
    slot.retryable = true;
    slot.error = {
      code: "CONTENT_LENGTH_MISMATCH",
      message: "Content-Lengthがmanifestのサイズと一致しません。",
    };
    return resultFor(fileId, slot);
  }
  const controller = new AbortController();
  slot.status = "inFlight";
  slot.phase = "uploading";
  slot.controller = controller;
  slot.error = undefined;
  session.inFlight += 1;
  try {
    if (session.expired || Date.now() >= session.expiresAt) {
      expireSession(session);
      throw new AssetImportError(
        "素材取り込みticketの有効期限が切れました。",
        410,
        "IMPORT_SESSION_EXPIRED",
      );
    }
    slot.asset = await publishAsset(session, slot, request, controller.signal, () => {
      slot.phase = "publishing";
    });
    slot.status = "succeeded";
    slot.retryable = false;
    slot.error = undefined;
    invalidateAssetCatalog(session.dataRoot);
  } catch (error) {
    const failure = controller.signal.aborted
      ? { code: "IMPORT_SESSION_EXPIRED", message: "素材取り込みticketの有効期限が切れました。" }
      : error instanceof AssetImportError
        ? { code: error.code, message: error.message }
        : {
            code: "UPLOAD_INTERRUPTED",
            message: "素材の受信に失敗しました。失敗したファイルを再試行してください。",
          };
    slot.status = "failed";
    slot.retryable = true;
    slot.asset = undefined;
    slot.error = failure;
  } finally {
    slot.controller = undefined;
    slot.phase = undefined;
    session.inFlight -= 1;
    if (session.expired && session.inFlight === 0) await cleanupSession(session);
  }
  return resultFor(fileId, slot);
}

export async function cleanupAssetImports(): Promise<void> {
  const current = [...sessions.values()];
  current.forEach(expireSession);
  await Promise.all(current.filter((session) => session.inFlight === 0).map(cleanupSession));
}

export function getAssetImportLimits() {
  return { maxFiles, maxFileBytes, maxTotalBytes, ticketTtlMs, maxTickets };
}
