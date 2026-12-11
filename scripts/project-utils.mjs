import fs from "node:fs";
import path from "node:path";
import { cacheRoot, dataRoot, ensurePrivateDirectory, sourceRoot } from "./paths.mjs";
import { validatePlan, validatePlanV2Assets } from "../src/validate-plan.mjs";
import { renderPlanHtml } from "../src/render-html.mjs";
import { parseV2 } from "../dist/editor-server/shared/edit-plan-v2.js";
import {
  createV1RenderPlan,
  createV2RenderPlan,
  partitionV2RenderPlan,
  validateV2AudioExportGains,
} from "../dist/editor-server/shared/render-plan.js";
import {
  projectMigratedV2ToV1,
  V1ProjectionError,
} from "../dist/editor-server/shared/project-v2-to-v1.js";

export { cacheRoot, dataRoot, sourceRoot };

export function planPath(projectId) {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(projectId ?? ""))
    throw new Error("作品名は小文字英数字、_、-のみで指定してください");
  ensurePrivateDirectory(dataRoot);
  return path.join(dataRoot, "projects", projectId, "edit-plan.json");
}

export function listProjectIds(root = dataRoot) {
  try {
    return fs
      .readdirSync(path.join(root, "projects"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

export async function prepareRenderPlan(sourcePlan) {
  if (sourcePlan?.schemaVersion === 1) {
    const plan = sourcePlan;
    const checked = await validatePlan(plan, dataRoot);
    return { plan, checked, renderPlan: createV1RenderPlan(plan, checked) };
  }
  if (sourcePlan?.schemaVersion !== 2) {
    throw new Error("schemaVersion 1または2の編集計画が必要です");
  }

  let plan;
  try {
    plan = parseV2(sourcePlan);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const errorPath = message.match(/^([^:]+):/)?.[1] ?? "edit-plan";
    const detail = message.startsWith(`${errorPath}: `)
      ? message.slice(errorPath.length + 2)
      : message;
    throw new V1ProjectionError("INVALID_V2_PLAN", errorPath, detail);
  }
  const partition = partitionV2RenderPlan(plan);
  let checked;
  let legacyRenderPlan;
  if (partition.legacyPlan) {
    // The V1 scene graph is only a compatibility skeleton for mixed V2 plans.
    // Slides are rendered from the original V2 items after projection, so use a
    // temporary crossfade marker here to preserve the overlap and scene order.
    const projectionSource = structuredClone(partition.legacyPlan);
    const wrapperTransitionIds = new Set(
      (projectionSource.legacyV1?.sceneWrappers ?? []).flatMap((wrapper) =>
        wrapper.transitionOutItemId ? [wrapper.transitionOutItemId] : [],
      ),
    );
    for (const item of projectionSource.items) {
      if (item.type !== "transition" || !wrapperTransitionIds.has(item.id)) continue;
      if (item.settings.type.startsWith("slide-")) {
        item.settings.type = "crossfade";
        delete item.settings.animationDurationFrames;
      }
    }
    const legacyPlan = projectMigratedV2ToV1(projectionSource);
    checked = await validatePlan(legacyPlan, dataRoot);
    legacyRenderPlan = createV1RenderPlan(legacyPlan, checked);
  }
  const style = await validatePlanV2Assets(plan, dataRoot);
  const renderPlan = createV2RenderPlan(plan, style, partition, legacyRenderPlan);
  return { plan, checked, renderPlan };
}

export async function loadPlan(projectId) {
  const file = planPath(projectId);
  if (!fs.existsSync(file))
    throw new Error(`編集計画が見つかりません: ${path.relative(dataRoot, file)}`);
  const sourcePlan = JSON.parse(fs.readFileSync(file, "utf8"));
  if (sourcePlan.id !== projectId)
    throw new Error(`作品フォルダ名と編集計画idが一致しません: ${projectId} != ${sourcePlan.id}`);
  return prepareRenderPlan(sourcePlan);
}

export async function buildProject(projectId, options = {}) {
  ensurePrivateDirectory(dataRoot);
  const { plan, renderPlan } = options.plan
    ? {
        plan: options.plan,
        renderPlan: options.renderPlan ?? (await prepareRenderPlan(options.plan)).renderPlan,
      }
    : await loadPlan(projectId);
  if (plan.schemaVersion === 2) validateV2AudioExportGains(plan);
  const workRoot = options.workRoot ?? path.join(dataRoot, "output", ".work", plan.id);
  fs.mkdirSync(workRoot, { recursive: true });
  for (const aspect of ["landscape", "portrait"]) {
    const stage = path.join(workRoot, aspect);
    fs.rmSync(stage, { recursive: true, force: true });
    fs.mkdirSync(stage, { recursive: true });
    fs.symlinkSync(
      options.assetsRoot ?? path.join(dataRoot, "assets"),
      path.join(stage, "assets"),
      "dir",
    );
    fs.symlinkSync(path.join(sourceRoot, "node_modules"), path.join(stage, "node_modules"), "dir");
    fs.writeFileSync(path.join(stage, "index.html"), renderPlanHtml(renderPlan, aspect));
    fs.writeFileSync(path.join(stage, "edit-plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
    fs.writeFileSync(
      path.join(stage, "meta.json"),
      `${JSON.stringify({ id: `${plan.id}-${aspect}`, name: plan.title ?? plan.id }, null, 2)}\n`,
    );
  }
  return { plan, renderPlan, workRoot };
}
