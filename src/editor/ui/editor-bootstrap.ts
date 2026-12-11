import { parseV2, type EditPlanV2 } from "../shared/edit-plan-v2";
import {
  EditorPlanApiError,
  type EditorPlanApi,
  type EditorPlanSnapshot,
  type EditorSession,
  type Aspect,
} from "./editor-plan-api";

export const developmentNotice =
  "開発プレビューです。保存内容はこのタブ内だけに保持されます。実計画の編集には /editor-next/ を使用してください。";

interface EditorBootstrap {
  session: EditorSession;
  api?: EditorPlanApi;
  notice?: string;
}

function developmentPlan(): EditPlanV2 {
  return parseV2({
    schemaVersion: 2,
    id: "editor-preview",
    title: "開発プレビュー",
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
          text: "この画面は開発プレビューです",
          placement: { landscape: { mode: "legacy-v1" }, portrait: { mode: "legacy-v1" } },
        },
      },
    ],
  });
}

function scriptJson(value: string): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (character) => {
    switch (character) {
      case "<":
        return "\\u003c";
      case ">":
        return "\\u003e";
      case "&":
        return "\\u0026";
      case "\u2028":
        return "\\u2028";
      case "\u2029":
        return "\\u2029";
      default:
        return character;
    }
  });
}

function createDevelopmentApi(parentOrigin: string): EditorPlanApi {
  let revisionNumber = 1;
  let current: EditorPlanSnapshot = {
    plan: developmentPlan(),
    revision: `development-${revisionNumber}`,
    sourceSchemaVersion: 2,
    durationFrames: 30,
  };
  const copy = (): EditorPlanSnapshot => ({ ...current, plan: parseV2(current.plan) });

  return {
    async load() {
      return copy();
    },
    async save(plan, revision) {
      if (revision !== current.revision) {
        throw new EditorPlanApiError(
          "開発プレビューの状態が更新されました。再読み込みしてください。",
          409,
          true,
        );
      }
      current = {
        plan: parseV2(plan),
        revision: `development-${++revisionNumber}`,
        sourceSchemaVersion: 2,
        durationFrames: plan.items.reduce(
          (maximum, item) => Math.max(maximum, item.startFrame + item.durationFrames),
          0,
        ),
      };
      return copy();
    },
    async preview(_plan: EditPlanV2, aspect: Aspect) {
      const ratio = aspect === "portrait" ? "9 / 16" : "16 / 9";
      const width = aspect === "portrait" ? "min(88vw, 50vh)" : "min(88vw, 156vh)";
      const parentOriginLiteral = scriptJson(parentOrigin);
      return `<!doctype html><html><head><meta charset="utf-8"><style>
        *{box-sizing:border-box}html,body{width:100%;height:100%;margin:0;background:#10130f;color:#edf0e9;font:16px system-ui,sans-serif}
        body{display:grid;place-items:center}.frame{width:${width};aspect-ratio:${ratio};display:grid;place-items:center;border:1px solid #60764c;background:linear-gradient(140deg,#29392b,#111a1a);text-align:center;padding:1rem}
        strong{color:#b8eb70}small{display:block;margin-top:.6rem;color:#a9b0a6}
      </style></head><body><div class="frame"><div><strong>開発プレビュー</strong><small>実レンダーではありません</small></div></div>
      <script>const parentOrigin=${parentOriginLiteral};let frame=0,playing=false,timer;function report(){parent.postMessage({type:"video-studio-time",frame,durationFrames:30},parentOrigin)}
      addEventListener("message",e=>{if(e.source!==parent||e.origin!==parentOrigin||!e.data||typeof e.data!=="object")return;const d=e.data;
      if(d.type==="video-studio-seek"){frame=Math.max(0,Math.min(30,Math.trunc(Number(d.frame)||0)));report()}
      if(d.type==="video-studio-play"&&!playing){playing=true;timer=setInterval(()=>{frame=Math.min(30,frame+1);report();if(frame>=30){clearInterval(timer);playing=false;parent.postMessage({type:"video-studio-paused"},parentOrigin)}},1000/30)}
      if(d.type==="video-studio-pause"){clearInterval(timer);playing=false;parent.postMessage({type:"video-studio-paused"},parentOrigin)}});</script></body></html>`;
    },
  };
}

export function resolveEditorBootstrap(
  session: EditorSession | undefined,
  isDevelopment: boolean,
  origin: string,
): EditorBootstrap | null {
  if (session) return { session };
  if (!isDevelopment) return null;
  const parsedOrigin = new URL(origin);
  if (!new Set(["http:", "https:"]).has(parsedOrigin.protocol) || parsedOrigin.origin === "null") {
    throw new Error("開発プレビューのオリジンが不正です");
  }
  const parentOrigin = parsedOrigin.origin;

  return {
    session: { projectId: "editor-preview", origin: parentOrigin, token: "" },
    api: createDevelopmentApi(parentOrigin),
    notice: developmentNotice,
  };
}
