import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { dataRoot, sourceRoot } from "../../../scripts/paths.mjs";
import {
  isKnownElevenLabsModel,
  unsupportedElevenLabsVoiceSetting,
  type VoiceGenerationMetadataV2,
} from "../shared/edit-plan-v2.js";

const voiceFileHelper = path.join(sourceRoot, "scripts/generate-voice.py");
const maxEngineJsonBytes = 1024 * 1024;
const maxEngineAudioBytes = 50 * 1024 * 1024;

export interface VoiceEngineAvailability {
  engine: VoiceGenerationMetadataV2["engine"];
  available: boolean;
  reason?: string;
}

export interface VoiceCatalogEntry {
  speaker: string;
  model: string;
  voiceId: string;
  label: string;
}

class VoiceGenerationFileError extends Error {
  readonly code = "EIO";
}

function run(
  command: string,
  args: string[],
  input?: string | Buffer,
  maxBytes = maxEngineAudioBytes,
): Promise<{ code: number; stdout: Buffer; stderr: Buffer; stdinError?: Error }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: sourceRoot, stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    let size = 0;
    let stdinError: Error | undefined;
    const onStdinError = (error: Error) => {
      stdinError ??= error;
    };
    child.stdin.on("error", onStdinError);
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5 * 60 * 1000);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= maxBytes) chunks.push(chunk);
      else child.kill("SIGKILL");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errors.reduce((total, part) => total + part.length, 0) < 1024)
        errors.push(chunk.subarray(0, 1024));
    });
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timeout);
      child.stdin.off("error", onStdinError);
      if (size > maxBytes)
        reject(new Error(`音声エンジンの応答が上限(${maxBytes} bytes)を超えました。`));
      else
        resolve({
          code: code ?? 1,
          stdout: Buffer.concat(chunks),
          stderr: Buffer.concat(errors),
          ...(stdinError ? { stdinError } : {}),
        });
    });
    child.stdin.end(input);
  });
}

export type VoiceProviderFailureCode =
  | "invalid_voice"
  | "credential_or_plan"
  | "unsupported_model"
  | "provider_unavailable"
  | "provider_error";

const voiceProviderFailureMessages: Record<VoiceProviderFailureCode, string> = {
  invalid_voice: "指定したElevenLabsのvoice IDを利用できません。",
  credential_or_plan: "ElevenLabsの認証またはプランで音声生成が拒否されました。",
  unsupported_model: "ElevenLabsが選択したモデルまたは設定に対応していません。",
  provider_unavailable: "ElevenLabsに接続できないか、一時的に利用できません。",
  provider_error: "ElevenLabsで音声を生成できませんでした。",
};

export class VoiceProviderError extends Error {
  constructor(
    readonly failureCode: VoiceProviderFailureCode,
    readonly providerStatus?: number,
  ) {
    super(voiceProviderFailureMessages[failureCode]);
  }
}

function parseProviderFailure(stderr: Buffer): VoiceProviderError {
  const match = /^VOICE_FAILURE:(\d{3}|network)$/.exec(stderr.toString("utf8").trim());
  if (!match) return new VoiceProviderError("provider_error");
  const status = match[1] === "network" ? undefined : Number(match[1]);
  if (status === 404) return new VoiceProviderError("invalid_voice", status);
  if (status === 401 || status === 402 || status === 403)
    return new VoiceProviderError("credential_or_plan", status);
  if (status === 422) return new VoiceProviderError("unsupported_model", status);
  if (status === 429 || (status !== undefined && status >= 500))
    return new VoiceProviderError("provider_unavailable", status);
  return new VoiceProviderError(
    status === undefined ? "provider_unavailable" : "provider_error",
    status,
  );
}

async function elevenLabsCommand(args: string[], input?: string, maxBytes = maxEngineAudioBytes) {
  return run(process.execPath, args, input, maxBytes);
}

async function voiceFileOperation(
  operation: "write" | "publish" | "duration" | "remove",
  args: string[],
  input?: Buffer,
): Promise<Record<string, number>> {
  const result = await run(
    "python3",
    [voiceFileHelper, "--asset-operation", operation, ...args],
    input,
    1024,
  );
  if (result.code === 2) throw new Error(String(JSON.parse(result.stdout.toString("utf8")).error));
  if (result.code !== 0)
    throw new VoiceGenerationFileError("音声ファイルを安全に処理できませんでした。");
  if (result.stdinError)
    throw new VoiceGenerationFileError("音声ファイルを安全に処理できませんでした。");
  return result.stdout.length ? JSON.parse(result.stdout.toString("utf8")) : {};
}

async function readBounded(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) throw new Error("音声エンジンから空の応答が返りました。");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error(`音声エンジンの応答が上限(${maxBytes} bytes)を超えました。`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

export async function getVoiceEngineAvailability(
  fetcher = fetch,
): Promise<VoiceEngineAvailability[]> {
  const results: VoiceEngineAvailability[] = [];
  for (const [engine, port] of [
    ["voicevox", 50021],
    ["aivis", 10101],
  ] as const) {
    try {
      const response = await fetcher(`http://127.0.0.1:${port}/speakers`, {
        signal: AbortSignal.timeout(1500),
        redirect: "error",
      });
      const payload = await readBounded(response, maxEngineJsonBytes);
      const speakers: unknown = JSON.parse(payload.toString("utf8"));
      const available = response.ok && Array.isArray(speakers) && speakers.length > 0;
      results.push({
        engine,
        available,
        ...(available ? {} : { reason: "エンジンが起動していないか、話者がありません。" }),
      });
    } catch {
      results.push({
        engine,
        available: false,
        reason: "エンジンに接続できません。起動状態を確認してください。",
      });
    }
  }
  const check = await elevenLabsCommand([
    "-e",
    "process.stdout.write(process.env.ELEVENLABS_API_KEY ? '1' : '0')",
  ]);
  results.push({
    engine: "elevenlabs",
    available: check.code === 0 && check.stdout.toString() === "1",
    ...(check.code === 0 && check.stdout.toString() === "1"
      ? {}
      : { reason: "ELEVENLABS_API_KEYを利用できません。" }),
  });
  return results;
}

export async function getVoiceCatalog(
  engine: VoiceGenerationMetadataV2["engine"],
  fetcher = fetch,
  runElevenLabs = elevenLabsCommand,
): Promise<VoiceCatalogEntry[]> {
  if (engine === "elevenlabs") {
    const script =
      "const r=await fetch('https://api.elevenlabs.io/v1/voices',{headers:{'xi-api-key':process.env.ELEVENLABS_API_KEY},signal:AbortSignal.timeout(5000),redirect:'error'});if(!r.ok){process.stdout.write(JSON.stringify({status:r.status}));process.exit(0)}const reader=r.body?.getReader();if(!reader)throw Error();const chunks=[];let size=0;for(;;){const{done,value}=await reader.read();if(done)break;size+=value.length;if(size>1048576){await reader.cancel();throw Error()}chunks.push(Buffer.from(value))}const payload=JSON.parse(Buffer.concat(chunks).toString('utf8'));const voices=Array.isArray(payload.voices)?payload.voices.slice(0,500).flatMap(v=>v&&typeof v.voice_id==='string'&&v.voice_id&&typeof v.name==='string'&&v.name?[{voice_id:v.voice_id,name:v.name}]:[]):[];process.stdout.write(JSON.stringify({status:r.status,voices}));";
    let result: Awaited<ReturnType<typeof run>>;
    try {
      result = await runElevenLabs(["-e", script], undefined, maxEngineJsonBytes);
      const response = JSON.parse(result.stdout.toString("utf8")) as {
        status?: number;
        voices?: unknown;
      };
      if (result.code !== 0 || response.status !== 200 || !Array.isArray(response.voices))
        throw new Error();
      return response.voices.flatMap((voice): VoiceCatalogEntry[] => {
        if (!voice || typeof voice !== "object") return [];
        const row = voice as { voice_id?: unknown; name?: unknown };
        if (
          typeof row.voice_id !== "string" ||
          !row.voice_id ||
          typeof row.name !== "string" ||
          !row.name
        )
          return [];
        return [
          {
            speaker: row.name,
            model: "eleven_multilingual_v2",
            voiceId: row.voice_id,
            label: row.name,
          },
        ];
      });
    } catch {
      throw new Error("ElevenLabsの音声一覧を取得できません。認証と接続状態を確認してください。");
    }
  }

  try {
    const port = engine === "voicevox" ? 50021 : 10101;
    const response = await fetcher(`http://127.0.0.1:${port}/speakers`, {
      signal: AbortSignal.timeout(3000),
      redirect: "error",
    });
    const payload: unknown = JSON.parse(
      (await readBounded(response, maxEngineJsonBytes)).toString("utf8"),
    );
    if (!response.ok || !Array.isArray(payload)) throw new Error();
    return payload.flatMap((speaker): VoiceCatalogEntry[] => {
      if (!speaker || typeof speaker !== "object") return [];
      const row = speaker as { name?: unknown; styles?: unknown };
      if (typeof row.name !== "string" || !Array.isArray(row.styles)) return [];
      return row.styles.flatMap((style): VoiceCatalogEntry[] => {
        if (!style || typeof style !== "object") return [];
        const entry = style as { id?: unknown; name?: unknown };
        if (
          !(typeof entry.id === "number" || typeof entry.id === "string") ||
          typeof entry.name !== "string"
        )
          return [];
        const voiceId = String(entry.id);
        return [
          {
            speaker: row.name as string,
            model: engine,
            voiceId,
            label: `${row.name} — ${entry.name} (${voiceId})`,
          },
        ];
      });
    });
  } catch {
    throw new Error(
      `${engine === "voicevox" ? "VOICEVOX" : "AivisSpeech"}の話者一覧を取得できません。エンジンの起動状態を確認してください。`,
    );
  }
}

function wavHeader(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(pcm.length + 36, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export async function generateWav(
  metadata: VoiceGenerationMetadataV2,
  output: string,
  runElevenLabs = elevenLabsCommand,
): Promise<void> {
  if (Object.hasOwn(metadata, "instructions"))
    throw new Error("engine固有指示は未対応です。指示はテキスト本文に含めてください");
  if (metadata.engine === "voicevox" || metadata.engine === "aivis") {
    let result: Awaited<ReturnType<typeof run>>;
    try {
      result = await run(
        "python3",
        [
          voiceFileHelper,
          "--engine",
          metadata.engine,
          "--style-id",
          metadata.voiceId,
          "-",
          path.basename(output),
        ],
        metadata.text,
        maxEngineAudioBytes,
      );
    } catch {
      throw new VoiceProviderError("provider_unavailable");
    }
    if (result.stdinError) throw new VoiceProviderError("provider_unavailable");
    if (result.code !== 0) throw new VoiceProviderError("provider_error");
    return;
  }
  if (!isKnownElevenLabsModel(metadata.model))
    throw new Error(`未登録のElevenLabsモデルです: ${metadata.model}`);
  if (
    metadata.voiceSettings &&
    Object.keys(metadata.voiceSettings).some((setting) =>
      unsupportedElevenLabsVoiceSetting(metadata.model, setting),
    )
  ) {
    throw new Error(`${metadata.model}では指定したvoiceSettingsに対応していません`);
  }
  const program = `(async()=>{let input=''; for await (const chunk of process.stdin) input += chunk; const request=JSON.parse(input); const { ElevenLabsClient }=await import('@elevenlabs/elevenlabs-js'); const client=new ElevenLabsClient({ apiKey: process.env.ELEVENLABS_API_KEY }); const stream=await client.textToSpeech.convert(request.voiceId,{ text: request.text, modelId: request.model, outputFormat: 'pcm_44100', ...(request.voiceSettings ? { voiceSettings: request.voiceSettings } : {}) }); const chunks=[]; let size=0; for await (const chunk of stream) { const bytes=Buffer.from(chunk); size+=bytes.length; if(size>${maxEngineAudioBytes}) throw new Error('audio response too large'); chunks.push(bytes); } process.stdout.write(Buffer.concat(chunks));})().catch(error=>{const status=Number(error?.statusCode??error?.status); process.stderr.write('VOICE_FAILURE:'+(Number.isInteger(status)&&status>=100&&status<=599?status:'network')); process.exit(1);});`;
  const result = await runElevenLabs(
    ["-e", program],
    JSON.stringify(metadata),
    maxEngineAudioBytes,
  );
  if (result.stdinError) throw new VoiceProviderError("provider_unavailable");
  if (result.code !== 0) throw parseProviderFailure(result.stderr);
  if (result.stdout.length === 0) throw new VoiceProviderError("provider_error");
  await voiceFileOperation(
    "write",
    ["--temporary-name", path.basename(output)],
    wavHeader(result.stdout, 44100),
  );
}

export async function generateVoiceAsset(
  metadata: VoiceGenerationMetadataV2,
  generator = generateWav,
): Promise<string> {
  const id = crypto.randomUUID();
  const temporaryName = `.voice-${id}.wav`;
  const temporaryPath = path.join(dataRoot, "assets/audio", temporaryName);
  const finalName = `voice-${id}.wav`;
  try {
    await generator(metadata, temporaryPath);
    await voiceFileOperation("publish", [
      "--temporary-name",
      temporaryName,
      "--final-name",
      finalName,
    ]);
    return `assets/audio/${finalName}`;
  } finally {
    await voiceFileOperation("remove", ["--asset-name", temporaryName]).catch(() => undefined);
  }
}

export async function removeGeneratedVoiceAsset(asset: string): Promise<void> {
  if (!/^assets\/audio\/voice-[0-9a-f-]+\.wav$/.test(asset))
    throw new Error("削除対象が生成音声アセットではありません。");
  await voiceFileOperation("remove", ["--asset-name", path.basename(asset)]);
}

export async function getVoiceAssetDurationFrames(asset: string, fps: number): Promise<number> {
  if (!/^assets\/audio\/[A-Za-z0-9._-]+\.wav$/.test(asset))
    throw new Error("音声アセットのパスが不正です。");
  const result = await voiceFileOperation("duration", [
    "--asset-name",
    path.basename(asset),
    "--fps",
    String(fps),
  ]);
  return result.durationFrames!;
}
