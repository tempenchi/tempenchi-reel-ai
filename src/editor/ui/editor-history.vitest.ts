import { expect, it } from "vite-plus/test";
import { parseV2, type EditPlanV2 } from "../shared/edit-plan-v2";
import {
  applyPlanEdit,
  canRedo,
  canUndo,
  createPlanHistory,
  isPlanDirty,
  redoPlanEdit,
  replacePlanAfterSave,
  undoPlanEdit,
} from "./editor-history";

function plan(title = "旅行動画"): EditPlanV2 {
  return parseV2({
    schemaVersion: 2,
    id: "fixture-travel",
    title,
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

it("creates independent snapshots and tracks dirty state against a saved plan", () => {
  const initial = plan();
  const history = createPlanHistory(initial);
  const saved = plan();

  initial.title = "外部から変更";
  expect(history.present.title).toBe("旅行動画");
  expect(isPlanDirty(history, saved)).toBe(false);

  const proposedEdit = { ...history.present, title: "編集済み" };
  const changed = applyPlanEdit(history, proposedEdit);
  proposedEdit.title = "編集後に外部から変更";
  expect(changed.present.title).toBe("編集済み");
  expect(isPlanDirty(changed, saved)).toBe(true);
});

it("undoes and redoes edits using independent plan snapshots", () => {
  const first = createPlanHistory(plan());
  const second = applyPlanEdit(first, { ...first.present, title: "変更1" });
  const third = applyPlanEdit(second, { ...second.present, title: "変更2" });

  expect(canUndo(third)).toBe(true);
  expect(canRedo(third)).toBe(false);
  const undoneOnce = undoPlanEdit(third);
  expect(undoneOnce.present.title).toBe("変更1");
  expect(canRedo(undoneOnce)).toBe(true);

  const undoneTwice = undoPlanEdit(undoneOnce);
  expect(undoneTwice.present.title).toBe("旅行動画");
  const redoneOnce = redoPlanEdit(undoneTwice);
  expect(redoneOnce.present.title).toBe("変更1");
  const redoneTwice = redoPlanEdit(redoneOnce);
  expect(redoneTwice.present.title).toBe("変更2");
  expect(isPlanDirty(undoneTwice, plan())).toBe(false);
});

it("undoes, redoes, and reloads media speed and pitch settings", () => {
  const initial = parseV2({
    schemaVersion: 2,
    id: "media-history",
    fps: 30,
    style: "default",
    tracks: [
      { id: "audio", type: "audio", order: 0, visible: true, locked: false, gain: 1, muted: false },
    ],
    items: [
      {
        id: "audio-one",
        trackId: "audio",
        type: "audio",
        asset: "assets/music.wav",
        startFrame: 0,
        durationFrames: 120,
        sourceStartFrame: 0,
        settings: { gain: 1 },
      },
    ],
  });
  const edited = structuredClone(initial);
  const editedAudio = edited.items[0];
  if (editedAudio?.type !== "audio") throw new Error("audio fixture is missing");
  editedAudio.settings.speed = 2.5;
  editedAudio.settings.preservePitch = false;
  const history = applyPlanEdit(createPlanHistory(initial), edited);
  expect(undoPlanEdit(history).present.items[0]?.settings).not.toHaveProperty("speed");
  const redone = redoPlanEdit(undoPlanEdit(history));
  expect(redone.present.items[0]).toMatchObject({
    settings: { speed: 2.5, preservePitch: false },
  });
  expect(parseV2(JSON.parse(JSON.stringify(redone.present))).items[0]).toMatchObject({
    settings: { speed: 2.5, preservePitch: false },
  });
});

it("discards redo history after a new edit and ignores duplicate edits", () => {
  const initial = createPlanHistory(plan());
  const firstEdit = applyPlanEdit(initial, { ...initial.present, title: "変更1" });
  const undone = undoPlanEdit(firstEdit);
  const duplicate = applyPlanEdit(undone, plan());

  expect(duplicate).toBe(undone);
  const branched = applyPlanEdit(undone, { ...undone.present, title: "別の変更" });
  expect(branched.present.title).toBe("別の変更");
  expect(canRedo(branched)).toBe(false);
  expect(redoPlanEdit(branched)).toBe(branched);
});

it("discards redo history when saving an undone plan", () => {
  const initial = createPlanHistory(plan());
  const edited = applyPlanEdit(initial, { ...initial.present, title: "変更" });
  const undone = undoPlanEdit(edited);
  const saved = replacePlanAfterSave(undone, undone.present);

  expect(saved.present.title).toBe("旅行動画");
  expect(canRedo(saved)).toBe(false);
  expect(redoPlanEdit(saved)).toBe(saved);
});
