import { parseV2, type EditPlanV2 } from "../shared/edit-plan-v2";

export interface EditorSession {
  projectId: string;
  origin: string;
  token: string;
}

export interface EditorPlanSnapshot {
  plan: EditPlanV2;
  revision: string;
  sourceSchemaVersion: 1 | 2;
  durationFrames: number;
}

export type Aspect = "landscape" | "portrait";

export interface EditorPlanApi {
  load(): Promise<EditorPlanSnapshot>;
  save(plan: EditPlanV2, revision: string): Promise<EditorPlanSnapshot>;
  preview(plan: EditPlanV2, aspect: Aspect): Promise<string>;
  previewFrame?(
    plan: EditPlanV2,
    aspect: Aspect,
    frame: number,
  ): Promise<{ image: Blob; cache: "hit" | "miss" } | undefined>;
}

export class EditorPlanApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly conflict = false,
  ) {
    super(message);
    this.name = "EditorPlanApiError";
  }
}

type FetchFunction = typeof fetch;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

async function readSnapshot(response: Response, projectId: string): Promise<EditorPlanSnapshot> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new EditorPlanApiError(
      "編集計画サーバーから正しい応答を受け取れませんでした",
      response.status,
    );
  }

  if (!response.ok) {
    const message =
      isRecord(body) && typeof body.error === "string"
        ? body.error
        : `編集計画を読み込めませんでした（HTTP ${response.status}）`;
    throw new EditorPlanApiError(message, response.status, response.status === 409);
  }
  if (!isRecord(body) || typeof body.revision !== "string" || !body.revision) {
    throw new EditorPlanApiError("編集計画サーバーの応答形式が不正です", response.status);
  }

  const plan = parseV2(body.plan);
  if (plan.id !== projectId) {
    throw new EditorPlanApiError("編集計画の作品IDが編集セッションと一致しません", response.status);
  }
  if (body.sourceSchemaVersion !== 1 && body.sourceSchemaVersion !== 2) {
    throw new EditorPlanApiError("編集計画サーバーの形式情報が不正です", response.status);
  }
  if (!Number.isSafeInteger(body.durationFrames) || (body.durationFrames as number) < 0) {
    throw new EditorPlanApiError("編集計画サーバーの尺情報が不正です", response.status);
  }

  return {
    plan,
    revision: body.revision,
    sourceSchemaVersion: body.sourceSchemaVersion,
    durationFrames: body.durationFrames as number,
  };
}

export function createEditorPlanApi(
  session: EditorSession,
  fetcher: FetchFunction = fetch,
): EditorPlanApi {
  if (session.origin !== window.location.origin) {
    throw new Error("編集セッションの接続先が現在の画面と一致しません");
  }

  const endpoint = new URL("/api/editor-plan", session.origin).href;
  return {
    async load() {
      const response = await fetcher(endpoint, {
        mode: "same-origin",
        credentials: "same-origin",
      });
      return readSnapshot(response, session.projectId);
    },
    async save(plan, revision) {
      const response = await fetcher(endpoint, {
        method: "PUT",
        mode: "same-origin",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "X-Editor-Token": session.token,
        },
        body: JSON.stringify({ plan, revision }),
      });
      return readSnapshot(response, session.projectId);
    },
    async preview(plan, aspect) {
      const response = await fetcher(new URL("/api/preview", session.origin).href, {
        method: "POST",
        mode: "same-origin",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "X-Editor-Token": session.token,
        },
        body: JSON.stringify({ plan, aspect }),
      });
      const body = await response.text();
      if (!response.ok) {
        let message = `プレビューを生成できませんでした（HTTP ${response.status}）`;
        try {
          const parsed: unknown = JSON.parse(body);
          if (isRecord(parsed) && typeof parsed.error === "string") message = parsed.error;
        } catch {
          // Keep a stable user-facing error for non-JSON responses.
        }
        throw new EditorPlanApiError(message, response.status);
      }
      if (!body) throw new EditorPlanApiError("プレビューHTMLが空です", response.status);
      return body;
    },
    async previewFrame(plan, aspect, frame) {
      const response = await fetcher(new URL("/api/preview-frame", session.origin).href, {
        method: "POST",
        mode: "same-origin",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "X-Editor-Token": session.token,
        },
        body: JSON.stringify({ plan, aspect, frame }),
      });
      if (response.status === 204) return undefined;
      if (!response.ok)
        throw new EditorPlanApiError("プレビューframeをcaptureできませんでした", response.status);
      const cache = response.headers.get("X-Preview-Frame-Cache");
      return {
        image: await response.blob(),
        cache: cache === "hit" ? "hit" : "miss",
      };
    },
  };
}

declare global {
  interface Window {
    EDITOR_SESSION?: EditorSession;
  }
}
