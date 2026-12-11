import { parseV2, type EditPlanV2, type VoiceGenerationMetadataV2 } from "../shared/edit-plan-v2";
import type { EditorSession } from "./editor-plan-api";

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

export interface VoicePlanSnapshot {
  plan: EditPlanV2;
  revision: string;
  asset: string;
}
export interface EditorVoiceApi {
  availability(): Promise<VoiceEngineAvailability[]>;
  catalog(engine: VoiceGenerationMetadataV2["engine"]): Promise<VoiceCatalogEntry[]>;
  generate(input: {
    revision: string;
    sourceCaptionId: string;
    trackId: string;
    metadata: VoiceGenerationMetadataV2;
    preserveAssets: string[];
  }): Promise<VoicePlanSnapshot>;
  adopt(input: {
    revision: string;
    sourceCaptionId: string;
    asset: string;
    metadata: VoiceGenerationMetadataV2;
    preserveAssets: string[];
  }): Promise<VoicePlanSnapshot>;
}

export class EditorVoiceApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly conflict = false,
    readonly asset?: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "EditorVoiceApiError";
  }
}

export function createEditorVoiceApi(
  session: EditorSession,
  fetcher: typeof fetch = fetch,
): EditorVoiceApi {
  if (session.origin !== window.location.origin)
    throw new Error("編集セッションの接続先が一致しません");
  const request = (path: string, init: RequestInit = {}) =>
    fetcher(new URL(`/api/editor/voice/${path}`, session.origin).href, {
      ...init,
      mode: "same-origin",
      credentials: "same-origin",
      headers: {
        "X-Editor-Token": session.token,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
    });
  async function read(response: Response): Promise<VoicePlanSnapshot> {
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new EditorVoiceApiError(
        "音声生成サーバーの応答を読み取れませんでした",
        response.status,
      );
    }
    const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    if (!response.ok) {
      throw new EditorVoiceApiError(
        typeof record.error === "string"
          ? record.error
          : `音声生成に失敗しました（HTTP ${response.status}）`,
        response.status,
        record.conflict === true,
        typeof record.asset === "string" ? record.asset : undefined,
        typeof record.code === "string" ? record.code : undefined,
      );
    }
    if (typeof record.revision !== "string" || typeof record.asset !== "string")
      throw new EditorVoiceApiError("音声生成サーバーの応答形式が不正です", response.status);
    return { plan: parseV2(record.plan), revision: record.revision, asset: record.asset };
  }
  return {
    async catalog(engine): Promise<VoiceCatalogEntry[]> {
      const response = await request(`catalog?engine=${encodeURIComponent(engine)}`);
      const body: unknown = await response.json();
      const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
      if (!response.ok || !Array.isArray(record.voices))
        throw new EditorVoiceApiError(
          typeof record.error === "string" ? record.error : "音声一覧を取得できませんでした",
          response.status,
        );
      return record.voices.filter(
        (voice): voice is VoiceCatalogEntry =>
          !!voice &&
          typeof voice === "object" &&
          typeof voice.speaker === "string" &&
          typeof voice.model === "string" &&
          typeof voice.voiceId === "string" &&
          typeof voice.label === "string",
      );
    },
    async availability(): Promise<VoiceEngineAvailability[]> {
      const response = await request("availability");
      const body: unknown = await response.json();
      if (
        !response.ok ||
        !body ||
        typeof body !== "object" ||
        !Array.isArray((body as { engines?: unknown }).engines)
      )
        throw new EditorVoiceApiError(
          "音声エンジンの利用状況を取得できませんでした",
          response.status,
        );
      return (body as { engines: VoiceEngineAvailability[] }).engines;
    },
    async generate(input: {
      revision: string;
      sourceCaptionId: string;
      trackId: string;
      metadata: VoiceGenerationMetadataV2;
      preserveAssets: string[];
    }): Promise<VoicePlanSnapshot> {
      return read(await request("generate", { method: "POST", body: JSON.stringify(input) }));
    },
    async adopt(input: {
      revision: string;
      sourceCaptionId: string;
      asset: string;
      metadata: VoiceGenerationMetadataV2;
      preserveAssets: string[];
    }): Promise<VoicePlanSnapshot> {
      return read(await request("adopt", { method: "POST", body: JSON.stringify(input) }));
    },
  };
}
