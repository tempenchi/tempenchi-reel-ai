import path from "node:path";
import { spawnSync } from "node:child_process";
import { buildProject, listProjectIds, sourceRoot } from "./project-utils.mjs";

try {
  const requested = process.argv[2];
  const projects = requested
    ? [requested]
    : listProjectIds();
  if (projects.length === 0) throw new Error("projects/<作品名>/edit-plan.json がありません");
  const cli = path.join(sourceRoot, "node_modules", ".bin", "hyperframes");

  for (const projectId of projects) {
    const { plan, workRoot } = await buildProject(projectId);
    for (const aspect of ["landscape", "portrait"]) {
      const result = spawnSync(cli, ["check", path.join(workRoot, aspect), "--json", "--at-transitions", "--no-cache"], { cwd: sourceRoot, stdio: "inherit" });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`checkに失敗しました: ${plan.id}/${aspect}`);
    }
  }
} catch (error) {
  console.error(`check失敗: ${error.message}`);
  process.exitCode = 1;
}
