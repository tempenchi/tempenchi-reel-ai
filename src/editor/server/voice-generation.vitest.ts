import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vite-plus/test";
import {
  generateVoiceAsset,
  generateWav,
  getVoiceAssetDurationFrames,
  getVoiceCatalog,
} from "./voice-generation";

const testDataRoot = process.env.VIDEO_STUDIO_TEST_ROOT ?? process.cwd();
const testAudioDirectory = path.join(testDataRoot, "assets", "audio");
await fs.mkdir(testAudioDirectory, { recursive: true });

function oneSecondWav(): Buffer {
  const pcm = Buffer.alloc(44100 * 2);
  const wav = Buffer.alloc(44 + pcm.length);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(44100, 24);
  wav.writeUInt32LE(88200, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(pcm.length, 40);
  pcm.copy(wav, 44);
  return wav;
}

const metadata = {
  engine: "voicevox" as const,
  speaker: "めたん",
  model: "voicevox",
  voiceId: "2",
  text: "こんにちは",
};

it("maps local speaker styles to saved speaker, model, and style IDs", async () => {
  const voices = await getVoiceCatalog("voicevox", async (input) => {
    expect(String(input)).toBe("http://127.0.0.1:50021/speakers");
    return new Response(
      JSON.stringify([
        {
          name: "ずんだもん",
          styles: [
            { name: "ノーマル", id: 3 },
            { name: "あまあま", id: 1 },
          ],
        },
      ]),
    );
  });
  expect(voices).toEqual([
    { speaker: "ずんだもん", model: "voicevox", voiceId: "3", label: "ずんだもん — ノーマル (3)" },
    { speaker: "ずんだもん", model: "voicevox", voiceId: "1", label: "ずんだもん — あまあま (1)" },
  ]);
});

it("uses the server credential runner for the ElevenLabs account voice catalog", async () => {
  let command = "";
  const voices = await getVoiceCatalog("elevenlabs", fetch, async (args) => {
    command = args.join(" ");
    return {
      code: 0,
      stdout: Buffer.from(
        JSON.stringify({
          status: 200,
          voices: [{ name: "Narrator", voice_id: "voice-123", api_key: "must-not-be-returned" }],
        }),
      ),
      stderr: Buffer.alloc(0),
    };
  });
  expect(command).toContain("api.elevenlabs.io/v1/voices");
  expect(command).toContain("reader.cancel()");
  expect(voices).toEqual([
    {
      speaker: "Narrator",
      model: "eleven_multilingual_v2",
      voiceId: "voice-123",
      label: "Narrator",
    },
  ]);
  expect(JSON.stringify(voices)).not.toContain("must-not-be-returned");
});

it("reports an unavailable local catalog without returning an empty selectable list", async () => {
  await expect(
    getVoiceCatalog("aivis", async () => new Response("", { status: 503 })),
  ).rejects.toThrow("AivisSpeechの話者一覧を取得できません");
});

it("rejects input when a child exits before reading stdin, regardless of its exit code", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "voice-generation-"));
  const python = path.join(directory, "python3");
  const originalPath = process.env.PATH;
  process.env.PATH = `${directory}${path.delimiter}${originalPath ?? ""}`;
  try {
    for (const exitCode of [0, 1]) {
      await fs.writeFile(python, `#!/bin/sh\nexit ${exitCode}\n`, { mode: 0o700 });
      await expect(
        generateWav({ ...metadata, text: "x".repeat(8 * 1024 * 1024) }, "unused.wav"),
      ).rejects.toMatchObject({ failureCode: "provider_unavailable" });
    }
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it("publishes a unique WAV only after generation and measures its timeline duration", async () => {
  let asset: string | undefined;
  try {
    asset = await generateVoiceAsset(metadata, async (_request, output) => {
      await fs.writeFile(output, oneSecondWav(), { flag: "wx", mode: 0o600 });
    });
    expect(await fs.stat(path.resolve(testDataRoot, asset))).toBeTruthy();
    expect(await getVoiceAssetDurationFrames(asset, 30)).toBe(30);
  } finally {
    if (asset) await fs.rm(path.resolve(testDataRoot, asset), { force: true });
  }
});

it("leaves no published WAV when the selected engine fails", async () => {
  await expect(
    generateVoiceAsset(metadata, async () => {
      throw new Error("failed");
    }),
  ).rejects.toThrow("failed");
});

it("rejects an oversized generated WAV before publishing an asset", async () => {
  await expect(
    generateVoiceAsset(metadata, async (_request, output) => {
      const file = await fs.open(output, "wx", 0o600);
      try {
        await file.truncate(50 * 1024 * 1024 + 1);
      } finally {
        await file.close();
      }
    }),
  ).rejects.toThrow(/上限/);
});

it("rejects oversized and malformed published WAVs without exposing paths", async () => {
  const audioDirectory = testAudioDirectory;
  const malformedPath = path.join(audioDirectory, `.voice-duration-invalid-${process.pid}.wav`);
  const malformedAsset = path.relative(testDataRoot, malformedPath);
  let oversizedAsset: string | undefined;
  oversizedAsset = await generateVoiceAsset(metadata, async (_request, output) => {
    await fs.writeFile(output, oneSecondWav(), { flag: "wx", mode: 0o600 });
  });
  const replacedFile = await fs.open(path.join(testDataRoot, oversizedAsset), "r+");
  try {
    await replacedFile.truncate(50 * 1024 * 1024 + 1);
  } finally {
    await replacedFile.close();
  }
  await fs.writeFile(malformedPath, "not a wave");
  try {
    await expect(getVoiceAssetDurationFrames(oversizedAsset, 30)).rejects.toThrow(/上限/);
    await expect(getVoiceAssetDurationFrames(malformedAsset, 30)).rejects.toThrow(
      "生成結果が有効なWAVではありません。",
    );
    try {
      await getVoiceAssetDurationFrames(oversizedAsset, 30);
    } catch (error) {
      expect(String(error)).not.toContain(path.join(testDataRoot, oversizedAsset));
    }
  } finally {
    if (oversizedAsset) await fs.rm(path.join(testDataRoot, oversizedAsset), { force: true });
    await fs.rm(malformedPath, { force: true });
  }
});

it("sends a supported ElevenLabs v4 model to Create Speech, then wraps PCM as WAV", async () => {
  const output = path.join(testAudioDirectory, ".elevenlabs-test.wav");
  const elevenLabs = {
    engine: "elevenlabs" as const,
    speaker: "Narrator",
    model: "eleven_v4",
    voiceId: "voice-123",
    text: "Hello there",
    voiceSettings: {
      stability: 0.4,
      similarityBoost: 0.8,
    },
  };
  const pcm = Buffer.alloc(8);
  let args: string[] = [];
  let input = "";
  try {
    await generateWav(elevenLabs, output, async (commandArgs, commandInput) => {
      args = commandArgs;
      input = commandInput ?? "";
      return { code: 0, stdout: pcm, stderr: Buffer.alloc(0) };
    });
    expect(args[0]).toBe("-e");
    expect(args[1]).toMatch(/client\.textToSpeech\.convert\(request\.voiceId/);
    expect(args[1]).toMatch(/modelId: request\.model/);
    expect(args[1]).toMatch(/outputFormat: 'pcm_44100'/);
    expect(args[1]).toMatch(/voiceSettings: request\.voiceSettings/);
    expect(JSON.parse(input)).toEqual(elevenLabs);
    const wav = await fs.readFile(output);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wav.readUInt32LE(24)).toBe(44100);
    expect(wav.subarray(44)).toEqual(pcm);
  } finally {
    await fs.rm(output, { force: true });
  }
}, 10_000);

it("maps provider statuses to safe failures without exposing stderr content", async () => {
  const output = path.join(testAudioDirectory, ".elevenlabs-failure-test.wav");
  const elevenLabs = {
    engine: "elevenlabs" as const,
    speaker: "Narrator",
    model: "eleven_v4",
    voiceId: "voice-123",
    text: "Hello there",
  };
  for (const [status, code] of [
    [404, "invalid_voice"],
    [401, "credential_or_plan"],
    [422, "unsupported_model"],
    [503, "provider_unavailable"],
  ] as const) {
    try {
      await generateWav(elevenLabs, output, async () => ({
        code: 1,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from(`VOICE_FAILURE:${status}`),
      }));
      throw new Error("expected provider failure");
    } catch (error) {
      expect(error).toMatchObject({ failureCode: code, providerStatus: status });
      expect(String(error)).not.toContain("secret");
      expect(String(error)).not.toContain("/private");
    }
  }
  await expect(
    generateWav(elevenLabs, output, async () => ({
      code: 1,
      stdout: Buffer.alloc(0),
      stderr: Buffer.from("secret=/private/api-key=secret"),
    })),
  ).rejects.toThrow("ElevenLabsで音声を生成できませんでした。");
  await fs.rm(output, { force: true });
});

it("rejects ElevenLabs models outside the single-voice TTS capability table before invocation", async () => {
  let called = false;
  await expect(
    generateWav(
      { ...metadata, engine: "elevenlabs", model: "eleven_v3_conversational" },
      path.join(testAudioDirectory, ".elevenlabs-unsupported-model.wav"),
      async () => {
        called = true;
        return { code: 0, stdout: Buffer.alloc(8), stderr: Buffer.alloc(0) };
      },
    ),
  ).rejects.toThrow(/未登録のElevenLabsモデル/);
  expect(called).toBe(false);
});

it("rejects unsupported ElevenLabs instructions before making a provider request", async () => {
  let called = false;
  await expect(
    generateWav(
      Object.assign(
        { ...metadata, engine: "elevenlabs" as const, model: "eleven_v3" },
        { instructions: "whisper" },
      ),
      path.join(path.dirname(new URL(import.meta.url).pathname), ".elevenlabs-test.wav"),
      async () => {
        called = true;
        return { code: 0, stdout: Buffer.alloc(8), stderr: Buffer.alloc(0) };
      },
    ),
  ).rejects.toThrow("engine固有指示");
  expect(called).toBe(false);
});
