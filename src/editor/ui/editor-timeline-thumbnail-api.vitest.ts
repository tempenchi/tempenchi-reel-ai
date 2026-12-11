import { expect, it } from "vite-plus/test";
import {
  createEditorTimelineThumbnailApi,
  EditorTimelineThumbnailApiError,
} from "./editor-timeline-thumbnail-api";

const session = { projectId: "sample", origin: window.location.origin, token: "session-token" };

it("requests timeline thumbnails with the editor session token and source extraction frame", async () => {
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const api = createEditorTimelineThumbnailApi(session, async (input, init) => {
    requests.push({ input, init });
    return new Response(new Blob(["jpeg"]), { status: 200 });
  });
  const blob = await api("assets/clip.mp4", 75, 25);
  const request = requests[0];
  const url = new URL(String(request?.input));
  expect(url.pathname).toBe("/api/timeline-thumbnail");
  expect(url.searchParams.get("asset")).toBe("assets/clip.mp4");
  expect(url.searchParams.get("frame")).toBe("75");
  expect(url.searchParams.get("fps")).toBe("25");
  expect(new Headers(request?.init?.headers).get("X-Editor-Token")).toBe(session.token);
  expect(blob.size).toBe(4);
});

it("rejects failed thumbnail responses so the timeline can keep its placeholder", async () => {
  const api = createEditorTimelineThumbnailApi(
    session,
    async () => new Response(null, { status: 500 }),
  );
  await expect(api("assets/clip.mp4", 0, 30)).rejects.toThrow("thumbnailを取得できませんでした");
});

it("preserves a queue-full response status so the timeline can retry later", async () => {
  const api = createEditorTimelineThumbnailApi(
    session,
    async () => new Response(null, { status: 429 }),
  );
  await expect(api("assets/clip.mp4", 0, 30)).rejects.toMatchObject({
    name: "EditorTimelineThumbnailApiError",
    status: 429,
  } satisfies Partial<EditorTimelineThumbnailApiError>);
});
