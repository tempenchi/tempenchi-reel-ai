import { expect, it } from "vite-plus/test";
import { parseV2 } from "../shared/edit-plan-v2";
import { developmentNotice, resolveEditorBootstrap } from "./editor-bootstrap";
import { createEditorPlanApi, type EditorSession } from "./editor-plan-api";

function plan() {
  return parseV2({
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
}

function session(): EditorSession {
  return { projectId: "fixture-travel", origin: window.location.origin, token: "b".repeat(48) };
}

it("loads and validates the v2 editor plan from the same origin", async () => {
  const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const api = createEditorPlanApi(session(), async (input, init) => {
    requests.push({ input, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        plan: plan(),
        revision: "r1",
        sourceSchemaVersion: 1,
        durationFrames: 30,
      }),
    } as Response;
  });

  const result = await api.load();
  expect(new URL(String(requests[0].input)).origin).toBe(window.location.origin);
  expect(requests[0].init?.credentials).toBe("same-origin");
  expect(requests[0].init?.method).toBeUndefined();
  expect(result.plan.title).toBe("旅行動画");
  expect(result.revision).toBe("r1");
});

it("sends the session token and revision with an explicit v2 save", async () => {
  let request: { input: RequestInfo | URL; init?: RequestInit } | undefined;
  const api = createEditorPlanApi(session(), async (input, init) => {
    request = { input, init };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        plan: plan(),
        revision: "r2",
        sourceSchemaVersion: 2,
        durationFrames: 30,
      }),
    } as Response;
  });

  const result = await api.save(plan(), "r1");
  const headers = new Headers(request?.init?.headers);
  const body = JSON.parse(String(request?.init?.body));
  expect(request?.init?.method).toBe("PUT");
  expect(request?.init?.credentials).toBe("same-origin");
  expect(headers.get("X-Editor-Token")).toBe("b".repeat(48));
  expect(body.revision).toBe("r1");
  expect(body.plan.title).toBe("旅行動画");
  expect(result.revision).toBe("r2");
});

it("requests a same-origin preview with the selected aspect and session token", async () => {
  let request: { input: RequestInfo | URL; init?: RequestInit } | undefined;
  const api = createEditorPlanApi(session(), async (input, init) => {
    request = { input, init };
    return { ok: true, status: 200, text: async () => "<html>preview</html>" } as Response;
  });

  const html = await api.preview(plan(), "portrait");
  const headers = new Headers(request?.init?.headers);
  const body = JSON.parse(String(request?.init?.body));
  expect(new URL(String(request?.input)).origin).toBe(window.location.origin);
  expect(new URL(String(request?.input)).pathname).toBe("/api/preview");
  expect(request?.init?.method).toBe("POST");
  expect(request?.init?.credentials).toBe("same-origin");
  expect(headers.get("X-Editor-Token")).toBe("b".repeat(48));
  expect(body.aspect).toBe("portrait");
  expect(body.plan.title).toBe("旅行動画");
  expect(html).toBe("<html>preview</html>");
});

it("uses a per-instance memory-only plan in development and fails closed without a session in production", async () => {
  const first = resolveEditorBootstrap(undefined, true, window.location.origin);
  expect(first?.notice).toBe(developmentNotice);
  expect(first?.session.projectId).toBe("editor-preview");
  expect(first?.session.token).toBe("");
  expect(first?.api).toBeDefined();

  const initial = await first!.api!.load();
  await first!.api!.save({ ...initial.plan, title: "このタブ内だけ" }, initial.revision);
  expect((await first!.api!.load()).plan.title).toBe("このタブ内だけ");

  const second = resolveEditorBootstrap(undefined, true, window.location.origin);
  expect((await second!.api!.load()).plan.title).toBe("開発プレビュー");
  expect(await second!.api!.preview(initial.plan, "landscape")).toContain("video-studio-seek");
  expect(resolveEditorBootstrap(undefined, false, window.location.origin)).toBeNull();
});

it("targets development preview messages at the supplied parent origin", async () => {
  const parentOrigin = "https://editor-preview.example:4173";
  const bootstrap = resolveEditorBootstrap(undefined, true, parentOrigin);
  const html = await bootstrap!.api!.preview(plan(), "landscape");

  expect(html).toContain(`const parentOrigin=${JSON.stringify(parentOrigin)}`);
  expect(html).toContain("e.source!==parent||e.origin!==parentOrigin");
  expect((html.match(/,parentOrigin\)/g) ?? []).length).toBe(3);
  expect(html).not.toContain("location.origin");
});
