import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { migrateV1 } from "../dist/editor-server/shared/edit-plan-v2.js";
import { projectMigratedV2ToV1 } from "../dist/editor-server/shared/project-v2-to-v1.js";

const repositoryRoot = process.cwd();
const dataRoot = process.env.VIDEO_STUDIO_TEST_ROOT;

async function readPlan(projectId) {
  const file = path.join(dataRoot, "projects", projectId, "edit-plan.json");
  return JSON.parse(await fs.readFile(file, "utf8"));
}

test("Node ESM loads the compiled schema and projects migrated sample plans", async () => {
  const generatedFiles = (
    await fs.readdir(path.join(repositoryRoot, "dist", "editor-server"))
  ).sort();
  assert.deepEqual(generatedFiles, ["server", "shared"]);
  assert.deepEqual(
    (await fs.readdir(path.join(repositoryRoot, "dist", "editor-server", "shared"))).sort(),
    [
      "asset-types.js",
      "audio-automation.js",
      "edit-plan-v2.js",
      "project-v2-to-v1.js",
      "render-effects.js",
      "render-plan.js",
    ],
  );
  assert.deepEqual(
    (await fs.readdir(path.join(repositoryRoot, "dist", "editor-server", "server"))).sort(),
    ["asset-catalog.js", "asset-import.js", "asset-metadata.js", "asset-path.js", "voice-generation.js"],
  );

  const travel = await readPlan("fixture-travel");
  const projectedTravel = projectMigratedV2ToV1(migrateV1(travel));
  assert.equal(projectedTravel.schemaVersion, 1);
  assert.equal(projectedTravel.id, "fixture-travel");
  assert.equal(projectedTravel.scenes.length, travel.scenes.length);
  assert.equal(projectedTravel.audio?.music?.asset, travel.audio.music.asset);
  assert.equal(projectedTravel.audio?.sfx?.length, travel.audio.sfx.length);

  const composite = await readPlan("fixture-composite");
  const projectedComposite = projectMigratedV2ToV1(migrateV1(composite));
  assert.equal(projectedComposite.scenes.length, composite.scenes.length);
  assert.deepEqual(
    projectedComposite.scenes[0]?.layers?.map((layer) => layer.id),
    composite.scenes[0]?.layers?.map((layer) => layer.id),
  );
});

for (const symlinkPath of ["dist", path.join("dist", "editor-server")]) {
  test(`build refuses a symlink at ${symlinkPath} without touching its target`, async () => {
    const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "video-studio-editor-build-"));
    const temporaryRepository = path.join(temporaryRoot, "repo");
    const temporaryScripts = path.join(temporaryRepository, "scripts");
    const externalDirectory = path.join(temporaryRoot, "external");
    const externalSentinel = path.join(externalDirectory, "sentinel.txt");
    const temporaryBuildScript = path.join(temporaryScripts, "build-editor-server.mjs");
    const sourceBuildScript = fileURLToPath(
      new URL("../scripts/build-editor-server.mjs", import.meta.url),
    );

    try {
      await fs.mkdir(temporaryScripts, { recursive: true });
      await fs.mkdir(externalDirectory);
      await fs.writeFile(externalSentinel, "keep");
      await fs.copyFile(sourceBuildScript, temporaryBuildScript);
      if (symlinkPath === "dist") {
        await fs.symlink(externalDirectory, path.join(temporaryRepository, "dist"), "dir");
      } else {
        const distDirectory = path.join(temporaryRepository, "dist");
        await fs.mkdir(distDirectory);
        await fs.symlink(externalDirectory, path.join(distDirectory, "editor-server"), "dir");
      }

      const result = spawnSync(process.execPath, [temporaryBuildScript], { encoding: "utf8" });
      assert.equal(result.error, undefined);
      assert.notEqual(result.status, 0);
      assert.match(`${result.stdout}${result.stderr}`, /シンボリックリンク/);
      assert.equal(await fs.readFile(externalSentinel, "utf8"), "keep");
    } finally {
      await fs.rm(temporaryRoot, { recursive: true, force: true });
    }
  });
}
