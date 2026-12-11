import type { EditorSession } from "./editor-plan-api";

export class EditorTimelineThumbnailApiError extends Error {
  constructor(readonly status: number) {
    super("thumbnailを取得できませんでした");
    this.name = "EditorTimelineThumbnailApiError";
  }
}

export function createEditorTimelineThumbnailApi(
  session: EditorSession,
  fetcher: typeof fetch = fetch,
): (asset: string, frame: number, fps: number) => Promise<Blob> {
  if (session.origin !== window.location.origin)
    throw new Error("編集セッションの接続先が現在の画面と一致しません");
  return async (asset, frame, fps) => {
    const url = new URL("/api/timeline-thumbnail", session.origin);
    url.searchParams.set("asset", asset);
    url.searchParams.set("frame", String(frame));
    url.searchParams.set("fps", String(fps));
    const response = await fetcher(url.href, {
      mode: "same-origin",
      credentials: "same-origin",
      headers: { "X-Editor-Token": session.token },
    });
    if (!response.ok) throw new EditorTimelineThumbnailApiError(response.status);
    return response.blob();
  };
}
