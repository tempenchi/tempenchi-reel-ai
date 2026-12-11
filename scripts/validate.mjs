import { loadPlan } from "./project-utils.mjs";

try {
  const projectId = process.argv[2];
  if (!projectId) throw new Error("使い方: pnpm run validate <作品名>");
  const { plan, renderPlan } = await loadPlan(projectId);
  console.log(JSON.stringify({
    id: plan.id,
    fps: renderPlan.fps,
    durationFrames: renderPlan.durationFrames,
    durationSeconds: renderPlan.durationFrames / renderPlan.fps,
    sceneCount: renderPlan.visualNodes.filter((node) => node.kind === "legacy-scene").length,
    nativeVisualCount: renderPlan.visualNodes.filter((node) => node.kind === "native-media").length,
    aspects: ["1920x1080", "1080x1920"],
  }, null, 2));
} catch (error) {
  console.error(`編集計画エラー: ${error.message}`);
  process.exitCode = 1;
}
