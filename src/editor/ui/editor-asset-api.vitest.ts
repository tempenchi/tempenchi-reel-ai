import { expect, it } from "vite-plus/test";
import { createEditorAssetApi, EditorAssetApiError } from "./editor-asset-api";
import type { EditorSession } from "./editor-plan-api";

const session: EditorSession = {
  projectId: "fixture-travel",
  origin: window.location.origin,
  token: "c".repeat(48),
};

function catalogBody() {
  return {
    assets: [
      { asset: "assets/travel/station.mp4", kind: "video", extension: ".mp4" },
      { asset: "assets/music/guide.wav", kind: "audio", extension: ".wav" },
    ],
    folders: ["assets", "assets/music", "assets/travel"],
    truncated: false,
  };
}

it("requests a same-origin catalog with the session token and refresh option", async () => {
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const api = createEditorAssetApi(session, async (input, init) => {
    requests.push({ input, init });
    return { ok: true, status: 200, json: async () => catalogBody() } as Response;
  });

  const initial = await api.list();
  const refreshed = await api.list(true);
  expect(initial.assets[0]).toEqual({
    asset: "assets/travel/station.mp4",
    kind: "video",
    extension: ".mp4",
  });
  expect(new URL(String(requests[0]?.input)).pathname).toBe("/api/editor/assets");
  expect(requests[0]?.init?.credentials).toBe("same-origin");
  expect(new Headers(requests[0]?.init?.headers).get("X-Editor-Token")).toBe(session.token);
  expect(new URL(String(requests[1]?.input)).searchParams.get("refresh")).toBe("1");
  expect(refreshed.folders).toEqual(["assets", "assets/music", "assets/travel"]);
});

it("rejects malformed or unsafe catalog entries instead of exposing them to the UI", async () => {
  const api = createEditorAssetApi(
    session,
    async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          ...catalogBody(),
          assets: [{ asset: "assets/../private.mp4", kind: "video", extension: ".mp4" }],
        }),
      }) as Response,
  );

  await expect(api.list()).rejects.toMatchObject({
    name: "EditorAssetApiError",
    status: 200,
  });
});

it("reports server and invalid response errors clearly", async () => {
  const serverError = createEditorAssetApi(
    session,
    async () =>
      ({
        ok: false,
        status: 500,
        json: async () => ({ error: "素材一覧を開けません" }),
      }) as Response,
  );
  await expect(serverError.list()).rejects.toThrow("素材一覧を開けません");

  const invalidBody = createEditorAssetApi(
    session,
    async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ assets: [], folders: ["assets"], truncated: "false" }),
      }) as Response,
  );
  await expect(invalidBody.list()).rejects.toBeInstanceOf(EditorAssetApiError);
});

it("rejects asset API sessions from a different origin", () => {
  expect(() => createEditorAssetApi({ ...session, origin: "https://attacker.example" })).toThrow(
    /一致しません/,
  );
});

it("requests and validates metadata for the exact selected asset", async () => {
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const metadata = {
    asset: "assets/travel day/station.mp4",
    kind: "video",
    extension: ".mp4",
    durationSeconds: 12.5,
    width: 1920,
    height: 1080,
    hasAudio: true,
  };
  const api = createEditorAssetApi(session, async (input, init) => {
    requests.push({ input, init });
    return { ok: true, status: 200, json: async () => metadata } as Response;
  });

  await expect(api.metadata(metadata.asset)).resolves.toEqual(metadata);
  const requestUrl = new URL(String(requests[0]?.input));
  expect(requestUrl.pathname).toBe("/api/editor/assets/metadata");
  expect(requestUrl.searchParams.get("asset")).toBe(metadata.asset);
  expect(requests[0]?.init?.credentials).toBe("same-origin");
  expect(new Headers(requests[0]?.init?.headers).get("X-Editor-Token")).toBe(session.token);
});

it("validates audio and image metadata shapes", async () => {
  const responses = [
    {
      asset: "assets/music/guide.wav",
      kind: "audio",
      extension: ".wav",
      durationSeconds: 4.2,
    },
    {
      asset: "assets/travel/map.webp",
      kind: "image",
      extension: ".webp",
      width: 1280,
      height: 720,
    },
  ];
  const api = createEditorAssetApi(
    session,
    async () => ({ ok: true, status: 200, json: async () => responses.shift() }) as Response,
  );

  await expect(api.metadata("assets/music/guide.wav")).resolves.toMatchObject({
    kind: "audio",
    durationSeconds: 4.2,
  });
  await expect(api.metadata("assets/travel/map.webp")).resolves.toMatchObject({
    kind: "image",
    width: 1280,
    height: 720,
  });
});

it("rejects metadata that does not match the requested asset or its kind", async () => {
  const badResponses = [
    {
      asset: "assets/other.mp4",
      kind: "video",
      extension: ".mp4",
      durationSeconds: 1,
      width: 1,
      height: 1,
      hasAudio: false,
    },
    {
      asset: "assets/clip.mp4",
      kind: "audio",
      extension: ".mp4",
      durationSeconds: 1,
    },
    {
      asset: "assets/clip.mp4",
      kind: "video",
      extension: ".mp4",
      durationSeconds: 0,
      width: 1,
      height: 1,
      hasAudio: false,
    },
  ];
  const api = createEditorAssetApi(
    session,
    async () => ({ ok: true, status: 200, json: async () => badResponses.shift() }) as Response,
  );

  for (let index = 0; index < 3; index += 1) {
    await expect(api.metadata("assets/clip.mp4")).rejects.toMatchObject({
      name: "EditorAssetApiError",
      status: 200,
    });
  }
});

it("surfaces metadata server errors", async () => {
  const api = createEditorAssetApi(
    session,
    async () =>
      ({
        ok: false,
        status: 404,
        json: async () => ({ error: "素材が見つかりません" }),
      }) as Response,
  );

  await expect(api.metadata("assets/missing.wav")).rejects.toThrow("素材が見つかりません");
});

it("prepares a same-origin import and exposes flat preflight limit details", async () => {
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const api = createEditorAssetApi(session, async (input, init) => {
    requests.push({ input, init });
    return {
      ok: true,
      status: 201,
      json: async () => ({
        ticket: "123e4567-e89b-12d3-a456-426614174000",
        expiresAt: Date.now() + 1000,
        files: [{ id: "file-1", name: "shot.png", size: 3, status: "pending" }],
      }),
    } as Response;
  });
  const files = [{ id: "file-1", name: "shot.png", size: 3 }];

  await expect(api.prepareImport("assets/travel", files)).resolves.toMatchObject({
    ticket: "123e4567-e89b-12d3-a456-426614174000",
    files: [{ ...files[0], status: "pending" }],
  });
  expect(new URL(String(requests[0]?.input)).pathname).toBe("/api/editor/assets/import");
  expect(requests[0]?.init?.method).toBe("POST");
  expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({ folder: "assets/travel", files });
  expect(new Headers(requests[0]?.init?.headers).get("X-Editor-Token")).toBe(session.token);

  const rejected = createEditorAssetApi(
    session,
    async () =>
      ({
        ok: false,
        status: 413,
        json: async () => ({
          error: "1回に取り込めるファイルは100件までです。",
          code: "FILE_COUNT_LIMIT",
          actual: 101,
          limit: 100,
        }),
      }) as Response,
  );
  await expect(rejected.prepareImport("assets", files)).rejects.toMatchObject({
    code: "FILE_COUNT_LIMIT",
    details: { actual: 101, limit: 100 },
  });
});

it("uploads a file with PUT and validates the exact returned file result", async () => {
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const file = new File(["abc"], "shot.png", { type: "image/png" });
  const api = createEditorAssetApi(session, async (input, init) => {
    requests.push({ input, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        file: {
          id: "file-1",
          name: file.name,
          size: file.size,
          status: "succeeded",
          asset: "assets/travel/shot.png",
        },
      }),
    } as Response;
  });

  await expect(
    api.uploadImportFile("123e4567-e89b-12d3-a456-426614174000", "file-1", file),
  ).resolves.toMatchObject({
    id: "file-1",
    status: "succeeded",
    asset: "assets/travel/shot.png",
  });
  expect(new URL(String(requests[0]?.input)).pathname).toBe(
    "/api/editor/assets/import/123e4567-e89b-12d3-a456-426614174000/file-1",
  );
  expect(requests[0]?.init?.method).toBe("PUT");
  expect(requests[0]?.init?.body).toBe(file);
  expect(new Headers(requests[0]?.init?.headers).get("X-Editor-Token")).toBe(session.token);
});

it("rejects upload results that mismatch the file or omit a safe published asset", async () => {
  const file = new File(["abc"], "shot.png", { type: "image/png" });
  const results = [
    {
      id: "file-1",
      name: "other.png",
      size: file.size,
      status: "succeeded",
      asset: "assets/shot.png",
    },
    {
      id: "file-1",
      name: file.name,
      size: file.size + 1,
      status: "succeeded",
      asset: "assets/shot.png",
    },
    { id: "file-1", name: file.name, size: file.size, status: "succeeded" },
    {
      id: "file-1",
      name: file.name,
      size: file.size,
      status: "succeeded",
      asset: "assets/../outside.png",
    },
  ];
  const api = createEditorAssetApi(
    session,
    async () =>
      ({ ok: true, status: 200, json: async () => ({ file: results.shift() }) }) as Response,
  );

  for (let index = 0; index < 4; index += 1) {
    await expect(
      api.uploadImportFile("123e4567-e89b-12d3-a456-426614174000", "file-1", file),
    ).rejects.toMatchObject({
      name: "EditorAssetApiError",
      status: 200,
    });
  }
});
