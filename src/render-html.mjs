import { createV1RenderPlan } from "../dist/editor-server/shared/render-plan.js";
import { renderPlanHtml } from "./render-plan-html.mjs";

/** Compatibility entry point for validated v1 plans and migrated v2 plans. */
export function renderHtml(plan, checked, aspect) {
  return renderPlanHtml(createV1RenderPlan(plan, checked), aspect);
}

export { renderPlanHtml };
