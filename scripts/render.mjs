import { startRenderJob, waitForRenderJob } from "./render-job.mjs";

try {
  const projectId = process.argv[2];
  if (!projectId) throw new Error("使い方: pnpm run render <作品名>");
  const started = await startRenderJob(projectId);
  if (started.conflict) throw new Error(`書き出しjobが実行中です: ${JSON.stringify(started.job)}`);
  console.log(`書き出しjob開始: ${started.job.id} (revision=${started.job.revision})`);
  await waitForRenderJob(projectId, started.job.id, (job) =>
    console.log(`書き出し進行: ${job.phase}`),
  );
} catch (error) {
  console.error(`レンダー失敗: ${error.message}`);
  process.exitCode = 1;
}
