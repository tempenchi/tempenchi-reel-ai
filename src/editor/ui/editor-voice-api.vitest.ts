import { expect, it } from "vite-plus/test";
import { parseV2 } from "../shared/edit-plan-v2";
import { createEditorVoiceApi, type VoiceEngineAvailability } from "./editor-voice-api";
import type { EditorSession } from "./editor-plan-api";

const session: EditorSession = {
  projectId: "fixture-travel",
  origin: window.location.origin,
  token: "b".repeat(48),
};

const plan = parseV2({
  schemaVersion: 2,
  id: "fixture-travel",
  title: "旅行動画",
  fps: 30,
  style: "default",
  tracks: [{ id: "captions", type: "caption", order: 0, visible: true, locked: false }],
  items: [
    {
      id: "caption-one",
      trackId: "captions",
      type: "caption",
      startFrame: 0,
      durationFrames: 30,
      settings: {
        text: "こんにちは",
        placement: { landscape: { mode: "legacy-v1" }, portrait: { mode: "legacy-v1" } },
      },
    },
  ],
});

it("keeps catalogs, availability, generation, and adoption under the same-origin voice API session", async () => {
  const paths: string[] = [];
  const adoptionBodies: unknown[] = [];
  const catalogRequests: RequestInit[] = [];
  const api = createEditorVoiceApi(session, async (input, init) => {
    const pathname = new URL(String(input)).pathname;
    paths.push(pathname);
    if (pathname.endsWith("/catalog")) catalogRequests.push(init ?? {});
    if (pathname.endsWith("/adopt")) adoptionBodies.push(JSON.parse(String(init?.body)));
    return {
      ok: true,
      status: 200,
      json: async () =>
        paths.at(-1)?.endsWith("/catalog")
          ? {
              voices: [
                {
                  speaker: "ずんだもん",
                  model: "voicevox",
                  voiceId: "3",
                  label: "ずんだもん — ノーマル (3)",
                },
              ],
            }
          : paths.at(-1)?.endsWith("/availability")
            ? {
                engines: [
                  { engine: "voicevox", available: true } satisfies VoiceEngineAvailability,
                ],
              }
            : { plan, revision: "r2", asset: "assets/audio/voice.wav" },
    } as Response;
  });

  await expect(api.catalog("voicevox")).resolves.toEqual([
    { speaker: "ずんだもん", model: "voicevox", voiceId: "3", label: "ずんだもん — ノーマル (3)" },
  ]);
  await api.availability();
  await api.generate({
    revision: "r1",
    sourceCaptionId: "caption-one",
    trackId: "audio-voice",
    preserveAssets: [],
    metadata: {
      engine: "voicevox",
      speaker: "1",
      model: "voicevox",
      voiceId: "1",
      text: "こんにちは",
    },
  });
  await api.adopt({
    revision: "r1",
    sourceCaptionId: "caption-one",
    asset: "assets/audio/voice.wav",
    preserveAssets: [],
    metadata: {
      engine: "voicevox",
      speaker: "1",
      model: "voicevox",
      voiceId: "1",
      text: "こんにちは",
    },
  });

  expect(paths).toEqual([
    "/api/editor/voice/catalog",
    "/api/editor/voice/availability",
    "/api/editor/voice/generate",
    "/api/editor/voice/adopt",
  ]);
  expect(catalogRequests[0]).toMatchObject({ mode: "same-origin", credentials: "same-origin" });
  expect(new Headers(catalogRequests[0]?.headers).get("X-Editor-Token")).toBe(session.token);
  expect(adoptionBodies).toEqual([
    {
      revision: "r1",
      sourceCaptionId: "caption-one",
      asset: "assets/audio/voice.wav",
      preserveAssets: [],
      metadata: {
        engine: "voicevox",
        speaker: "1",
        model: "voicevox",
        voiceId: "1",
        text: "こんにちは",
      },
    },
  ]);
});
