import type { EditPlanV2 } from "../shared/edit-plan-v2";

export interface PlanHistory {
  past: EditPlanV2[];
  present: EditPlanV2;
  future: EditPlanV2[];
}

function clonePlan(plan: EditPlanV2): EditPlanV2 {
  return structuredClone(plan);
}

export function clonePlanSnapshot(plan: EditPlanV2): EditPlanV2 {
  return clonePlan(plan);
}

export function createPlanHistory(initial: EditPlanV2): PlanHistory {
  return { past: [], present: clonePlan(initial), future: [] };
}

export function plansAreEqual(left: EditPlanV2, right: EditPlanV2): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function applyPlanEdit(history: PlanHistory, nextPlan: EditPlanV2): PlanHistory {
  if (plansAreEqual(history.present, nextPlan)) return history;
  return {
    past: [...history.past, clonePlan(history.present)],
    present: clonePlan(nextPlan),
    future: [],
  };
}

export function undoPlanEdit(history: PlanHistory): PlanHistory {
  if (history.past.length === 0) return history;
  const previous = history.past.at(-1);
  if (!previous) return history;
  return {
    past: history.past.slice(0, -1),
    present: clonePlan(previous),
    future: [...history.future, clonePlan(history.present)],
  };
}

export function redoPlanEdit(history: PlanHistory): PlanHistory {
  if (history.future.length === 0) return history;
  const next = history.future.at(-1);
  if (!next) return history;
  return {
    past: [...history.past, clonePlan(history.present)],
    present: clonePlan(next),
    future: history.future.slice(0, -1),
  };
}

export function replacePlanAfterSave(history: PlanHistory, savedPlan: EditPlanV2): PlanHistory {
  return { ...history, present: clonePlan(savedPlan), future: [] };
}

export function isPlanDirty(history: PlanHistory | null, savedPlan: EditPlanV2 | null): boolean {
  return history !== null && savedPlan !== null && !plansAreEqual(history.present, savedPlan);
}

export function canUndo(history: PlanHistory | null): boolean {
  return history !== null && history.past.length > 0;
}

export function canRedo(history: PlanHistory | null): boolean {
  return history !== null && history.future.length > 0;
}
