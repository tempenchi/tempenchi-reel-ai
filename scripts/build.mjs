import path from "node:path";
import { buildProject, dataRoot, listProjectIds } from "./project-utils.mjs";

try {
  const projectId = process.argv[2];
  const ids = projectId ? [projectId] : listProjectIds();
  if (ids.length === 0) throw new Error("projects/<作品名>/edit-plan.json がありません");
  for (const id of ids) {
    const { plan, workRoot } = await buildProject(id);
    console.log(`生成しました: ${plan.id} → ${path.relative(dataRoot, workRoot)}/{landscape,portrait}/index.html`);
  }
} catch (error) {
  console.error(`ビルド失敗: ${error.message}`);
  process.exitCode = 1;
}
