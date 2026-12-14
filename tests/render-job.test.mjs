import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { once } from "node:events";
import { after, it } from "node:test";

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const isolatedRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "video-studio-render-job-test-")));
for (const entry of ["dist", "node_modules", "scripts", "src"]) {
  fs.symlinkSync(path.join(sourceRoot, entry), path.join(isolatedRoot, entry), "dir");
}
process.env.VIDEO_STUDIO_TEST_ROOT = isolatedRoot;
process.env.VIDEO_STUDIO_CACHE_DIR = path.join(isolatedRoot, ".cache");
const { createTestFixtures } = await import("./support/fixtures.mjs");
createTestFixtures(isolatedRoot);
fs.mkdirSync(path.join(isolatedRoot, "output"));
const { dataRoot } = await import("../scripts/project-utils.mjs");
const { editorTokenMatches, startEditor } = await import("../scripts/editor-server.mjs");
const { cancelRenderJob, getActiveRenderJob, getRenderJob, startRenderJob } = await import(
  "../scripts/render-job.mjs"
);

const projectId = `render-job-test-${process.pid}`;
const projectDirectory = path.join(dataRoot, "projects", projectId);
const outputFiles = ["landscape", "portrait"].map((aspect) =>
  path.join(dataRoot, "output", `${projectId}-${aspect}.mp4`),
);

after(() => {
  fs.rmSync(isolatedRoot, { recursive: true, force: true });
});

it("compares editor tokens safely for equal, malformed, and different-length values", () => {
  const expected = "a".repeat(48);
  assert.equal(editorTokenMatches(expected, expected), true);
  assert.equal(editorTokenMatches(expected, "b".repeat(48)), false);
  assert.equal(editorTokenMatches(expected, "a".repeat(47)), false);
  assert.equal(editorTokenMatches(expected, "a".repeat(49)), false);
  assert.equal(editorTokenMatches(expected, undefined), false);
  assert.equal(editorTokenMatches(expected, ["a".repeat(48)]), false);
});

it("serializes same-project requests and cancels only the active job", async () => {
  const fixture = JSON.parse(
    fs.readFileSync(path.join(dataRoot, "projects", "fixture-travel", "edit-plan.json"), "utf8"),
  );
  fixture.id = projectId;
  fixture.scenes = [
    {
      ...fixture.scenes[0],
      durationFrames: 30,
      zoom: { ...fixture.scenes[0].zoom, durationFrames: 30 },
      transitionOut: { type: "cut", durationFrames: 0 },
      captions: [],
    },
  ];
  fixture.audio = { music: null, voice: null, sfx: [] };
  fs.mkdirSync(projectDirectory, { recursive: true });
  const planContents = `${JSON.stringify(fixture)}\n`;
  fs.writeFileSync(path.join(projectDirectory, "edit-plan.json"), planContents);
  const revision = crypto.createHash("sha256").update(planContents).digest("hex");
  const portProbe = net.createServer();
  portProbe.listen(0, "127.0.0.1");
  await once(portProbe, "listening");
  const port = portProbe.address().port;
  await new Promise((resolve, reject) =>
    portProbe.close((error) => (error ? reject(error) : resolve())),
  );
  const origin = `http://127.0.0.1:${port}`;
  const server = startEditor(projectId, port);
  await once(server, "listening");
  try {
    const page = await (await fetch(`${origin}/`)).text();
    const token = JSON.parse(page.match(/window\.EDITOR_TOKEN = ("[^"]+");/)?.[1] ?? "null");
    assert.ok(token);
    const headers = { Origin: origin, "x-editor-token": token, "Content-Type": "application/json" };
    const noTokenActive = await fetch(`${origin}/api/render-jobs/active`);
    assert.equal(noTokenActive.status, 403);
    const crossOriginPreflight = await fetch(`${origin}/api/render-jobs/preflight`, {
      method: "POST",
      headers: { ...headers, Origin: "http://localhost" },
      body: JSON.stringify({ revision, aspects: ["landscape"] }),
    });
    assert.equal(crossOriginPreflight.status, 403);
    const emptyActive = await fetch(`${origin}/api/render-jobs/active`, { headers });
    assert.equal((await emptyActive.json()).job, null);
    fs.writeFileSync(outputFiles[1], "existing portrait output");
    const preflight = await fetch(`${origin}/api/render-jobs/preflight`, {
      method: "POST",
      headers,
      body: JSON.stringify({ revision, aspects: ["landscape", "portrait"] }),
    });
    assert.equal(preflight.status, 200);
    const preflightBody = await preflight.json();
    assert.equal(preflightBody.revisionMatches, true);
    assert.equal(preflightBody.outputs.landscape.path, `output/${projectId}-landscape.mp4`);
    assert.equal(path.isAbsolute(preflightBody.outputs.landscape.path), false);
    assert.equal(preflightBody.outputs.portrait.exists, true);
    const stalePreflight = await fetch(`${origin}/api/render-jobs/preflight`, {
      method: "POST",
      headers,
      body: JSON.stringify({ revision: "stale-revision", aspects: ["landscape"] }),
    });
    assert.equal((await stalePreflight.json()).revisionMatches, false);
    const allSkipped = await fetch(`${origin}/api/render-jobs`, {
      method: "POST",
      headers,
      body: JSON.stringify({ revision, aspects: { landscape: "skip", portrait: "skip" } }),
    });
    assert.equal(allSkipped.status, 400);
    const invalidRange = await fetch(`${origin}/api/render-jobs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        revision,
        aspects: { landscape: "overwrite" },
        range: { startSeconds: 0.8, endSeconds: 0.4 },
      }),
    });
    assert.equal(invalidRange.status, 400);
    fs.writeFileSync(outputFiles[0], "concurrent output");
    const outputRace = await fetch(`${origin}/api/render-jobs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        revision,
        aspects: { landscape: "overwrite" },
        observedOutputs: { landscape: false },
      }),
    });
    assert.equal(outputRace.status, 409);
    fs.rmSync(outputFiles[0], { force: true });
    const body = JSON.stringify({
      revision,
      aspects: { landscape: "overwrite", portrait: "skip" },
      observedOutputs: { landscape: false, portrait: true },
      range: { startSeconds: 0.2, endSeconds: 0.8 },
    });
    const [left, right] = await Promise.all([
      fetch(`${origin}/api/render-jobs`, { method: "POST", headers, body }),
      fetch(`${origin}/api/render-jobs`, { method: "POST", headers, body }),
    ]);
    const responses = await Promise.all(
      [left, right].map(async (response) => ({
        status: response.status,
        body: await response.json(),
      })),
    );
    const accepted = responses.find((response) => response.status === 202);
    const rejected = responses.find((response) => response.status === 409);
    assert.ok(accepted);
    assert.ok(rejected);
    assert.equal(rejected.body.job.id, accepted.body.job.id);
    assert.equal(Object.hasOwn(rejected.body.job, "sourcePlan"), false);
    assert.equal(Object.hasOwn(rejected.body.job, "renderPlan"), false);
    assert.equal(accepted.body.job.source, "editor");
    assert.deepEqual(accepted.body.job.range, { startFrame: 6, endFrame: 24 });
    assert.equal(accepted.body.job.aspects.portrait.status, "skipped");
    assert.equal(accepted.body.job.cleanup.status, "pending");
    const active = await fetch(`${origin}/api/render-jobs/active`, { headers });
    const activeJob = (await active.json()).job;
    assert.equal(activeJob.id, accepted.body.job.id);
    assert.equal(activeJob.source, "editor");

    const missingToken = await fetch(`${origin}/api/render-jobs/${accepted.body.job.id}`);
    assert.equal(missingToken.status, 403);
    const status = await fetch(`${origin}/api/render-jobs/${accepted.body.job.id}`, {
      headers: { "x-editor-token": token },
    });
    assert.equal(status.status, 200);
    const invalidOrigin = await fetch(`${origin}/api/render-jobs/${accepted.body.job.id}/cancel`, {
      method: "POST",
      headers: { ...headers, Origin: "http://localhost" },
      body: "{}",
    });
    assert.equal(invalidOrigin.status, 403);
    const cancel = await fetch(`${origin}/api/render-jobs/${accepted.body.job.id}/cancel`, {
      method: "POST",
      headers,
      body: "{}",
    });
    assert.equal(cancel.status, 202);
    const cancelled = await cancel.json();
    assert.ok(["cancelled", "succeeded"].includes(cancelled.job.status));
    assert.equal(fs.readFileSync(outputFiles[1], "utf8"), "existing portrait output");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

it("keeps stale active locks protected on read without changing the lock", async () => {
  const jobsDirectory = path.join(dataRoot, "output", ".jobs", projectId);
  const jobId = crypto.randomUUID();
  const directory = path.join(jobsDirectory, jobId);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, "job.json"),
    JSON.stringify({
      id: jobId,
      projectId,
      source: "cli",
      status: "running",
      phase: "render:landscape",
      aspects: { landscape: { status: "rendering", phase: "render" } },
    }),
  );
  const activeFile = path.join(jobsDirectory, "active.json");
  const lockContents = JSON.stringify({
    projectId,
    jobId,
    nonce: crypto.randomBytes(16).toString("hex"),
    pid: 2147483647,
  });
  fs.writeFileSync(activeFile, lockContents);
  try {
    const active = await getActiveRenderJob(projectId);
    assert.equal(active.id, jobId);
    assert.equal(active.source, "cli");
    assert.equal(active.recoveryRequired, true);
    assert.equal(active.recoveryProtected, undefined);
    assert.equal(fs.readFileSync(activeFile, "utf8"), lockContents);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(activeFile, { force: true });
  }
});

it("normalizes an unreadable active job state to an empty aspect map", async () => {
  const jobsDirectory = path.join(dataRoot, "output", ".jobs", projectId);
  const jobId = crypto.randomUUID();
  const activeFile = path.join(jobsDirectory, "active.json");
  fs.mkdirSync(jobsDirectory, { recursive: true });
  fs.writeFileSync(activeFile, JSON.stringify({ projectId, jobId, source: "cli" }));
  try {
    const active = await getActiveRenderJob(projectId);
    assert.equal(active.status, "recoveryRequired");
    assert.equal(active.recoveryProtected, true);
    assert.deepEqual(active.aspects, {});
  } finally {
    fs.rmSync(activeFile, { force: true });
  }
});

it("preserves skipped aspects when recovering a successful render after owner crash", async () => {
  const jobsDirectory = path.join(dataRoot, "output", ".jobs", projectId);
  const jobId = crypto.randomUUID();
  const directory = path.join(jobsDirectory, jobId);
  const nonce = crypto.randomBytes(16).toString("hex");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, "job.json"),
    JSON.stringify({
      id: jobId,
      projectId,
      source: "editor",
      status: "running",
      phase: "render:portrait",
      aspects: {
        landscape: { status: "succeeded", phase: "complete", progress: 1 },
        portrait: { status: "skipped", phase: "skipped", policy: "skip" },
      },
    }),
  );
  fs.writeFileSync(path.join(directory, "portrait.partial.mp4"), "abandoned skipped artifact");
  const activeFile = path.join(jobsDirectory, "active.json");
  fs.writeFileSync(activeFile, JSON.stringify({ projectId, jobId, nonce, pid: 2147483647 }));
  try {
    const recovered = await getRenderJob(projectId, jobId);
    assert.equal(recovered.status, "succeeded");
    assert.equal(recovered.aspects.landscape.status, "succeeded");
    assert.equal(recovered.aspects.portrait.status, "skipped");
    assert.equal(recovered.cleanup.status, "complete");
    assert.equal(fs.existsSync(path.join(directory, "portrait.partial.mp4")), false);
    assert.equal(fs.existsSync(activeFile), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(activeFile, { force: true });
  }
});

it(
  "preserves skipped aspects during cancellation recovery",
  { skip: process.platform === "win32" },
  async () => {
    const jobsDirectory = path.join(dataRoot, "output", ".jobs", projectId);
    const jobId = crypto.randomUUID();
    const nonce = crypto.randomBytes(16).toString("hex");
    const directory = path.join(jobsDirectory, jobId);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, "job.json"),
      JSON.stringify({
        id: jobId,
        projectId,
        source: "editor",
        status: "running",
        phase: "render:portrait",
        aspects: {
          landscape: { status: "succeeded", phase: "complete", progress: 1 },
          portrait: { status: "skipped", phase: "skipped", policy: "skip" },
        },
      }),
    );
    fs.writeFileSync(path.join(directory, "portrait.partial.mp4"), "abandoned skipped artifact");
    const activeFile = path.join(jobsDirectory, "active.json");
    fs.writeFileSync(activeFile, JSON.stringify({ projectId, jobId, nonce, pid: 1 }));
    const child = spawn(
      process.execPath,
      [
        "-e",
        "setInterval(() => {}, 1000)",
        path.join(sourceRoot, "scripts", "render-job-worker.mjs"),
        "--owner",
        nonce,
      ],
      { detached: true, stdio: "ignore" },
    );
    try {
      await once(child, "spawn");
      fs.writeFileSync(activeFile, JSON.stringify({ projectId, jobId, nonce, pid: child.pid }));
      const cancelled = await cancelRenderJob(projectId, jobId);
      assert.equal(cancelled.status, "succeeded");
      assert.equal(cancelled.aspects.landscape.status, "succeeded");
      assert.equal(cancelled.aspects.portrait.status, "skipped");
      assert.equal(cancelled.cleanup.status, "complete");
      assert.equal(fs.existsSync(path.join(directory, "portrait.partial.mp4")), false);
      assert.equal(fs.existsSync(activeFile), false);
    } finally {
      if (child.exitCode === null) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
      fs.rmSync(directory, { recursive: true, force: true });
      fs.rmSync(activeFile, { force: true });
    }
  },
);

it(
  "retries cancellation when the launcher hands ownership to the worker",
  { skip: process.platform === "win32" },
  async () => {
    const jobsDirectory = path.join(dataRoot, "output", ".jobs", projectId);
    const jobId = crypto.randomUUID();
    const nonce = crypto.randomBytes(16).toString("hex");
    const directory = path.join(jobsDirectory, jobId);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, "job.json"),
      JSON.stringify({
        id: jobId,
        projectId,
        status: "running",
        phase: "render:landscape",
        aspects: { landscape: { status: "rendering", phase: "render", progress: 0 } },
      }),
    );
    const processMarker = execFileSync("ps", [
      "-ww",
      "-p",
      String(process.pid),
      "-o",
      "lstart=,command=",
    ])
      .toString()
      .trim();
    const activeFile = path.join(jobsDirectory, "active.json");
    fs.writeFileSync(
      activeFile,
      JSON.stringify({
        projectId,
        jobId,
        nonce,
        pid: process.pid,
        launcher: true,
        processMarker,
      }),
    );
    const workerNonce = crypto.randomBytes(16).toString("hex");
    const child = spawn(
      process.execPath,
      [
        "-e",
        "setInterval(() => {}, 1000)",
        path.join(sourceRoot, "scripts", "render-job-worker.mjs"),
        "--owner",
        workerNonce,
      ],
      { detached: true, stdio: "ignore" },
    );
    try {
      await once(child, "spawn");
      const cancellation = cancelRenderJob(projectId, jobId);
      setImmediate(() =>
        fs.writeFileSync(
          activeFile,
          JSON.stringify({ projectId, jobId, nonce: workerNonce, pid: child.pid }),
        ),
      );
      const cancelled = await cancellation;
      assert.equal(cancelled.cancelRequested, true);
      assert.equal(cancelled.status, "cancelled");
    } finally {
      if (child.exitCode === null) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
      fs.rmSync(directory, { recursive: true, force: true });
      fs.rmSync(activeFile, { force: true });
    }
  },
);

it("recovers only a job with a verifiably dead owner", async () => {
  const jobsDirectory = path.join(dataRoot, "output", ".jobs", projectId);
  const deadJobId = crypto.randomUUID();
  const deadDirectory = path.join(jobsDirectory, deadJobId);
  fs.mkdirSync(deadDirectory, { recursive: true });
  fs.writeFileSync(path.join(deadDirectory, "landscape.partial.mp4"), "unfinished");
  fs.writeFileSync(
    path.join(deadDirectory, "job.json"),
    JSON.stringify({
      id: deadJobId,
      projectId,
      status: "running",
      phase: "render:landscape",
      aspects: { landscape: { status: "rendering", phase: "render", progress: 0 } },
    }),
  );
  fs.writeFileSync(
    path.join(jobsDirectory, "active.json"),
    JSON.stringify({
      jobId: deadJobId,
      nonce: crypto.randomBytes(16).toString("hex"),
      pid: 2147483647,
    }),
  );

  const recovered = await getRenderJob(projectId, deadJobId);
  assert.equal(recovered.status, "failed");
  assert.equal(fs.existsSync(path.join(deadDirectory, "landscape.partial.mp4")), false);
  assert.equal(fs.existsSync(path.join(jobsDirectory, "active.json")), false);

  const uncertainJobId = crypto.randomUUID();
  const uncertainDirectory = path.join(jobsDirectory, uncertainJobId);
  fs.mkdirSync(uncertainDirectory, { recursive: true });
  fs.writeFileSync(path.join(uncertainDirectory, "landscape.partial.mp4"), "protected");
  fs.writeFileSync(
    path.join(uncertainDirectory, "job.json"),
    JSON.stringify({
      id: uncertainJobId,
      projectId,
      status: "running",
      phase: "render:landscape",
      aspects: { landscape: { status: "rendering", phase: "render", progress: 0 } },
    }),
  );
  fs.writeFileSync(
    path.join(jobsDirectory, "active.json"),
    JSON.stringify({
      jobId: uncertainJobId,
      nonce: crypto.randomBytes(16).toString("hex"),
      pid: 0,
    }),
  );
  const protectedJob = await getRenderJob(projectId, uncertainJobId);
  assert.equal(protectedJob.status, "running");
  assert.equal(fs.existsSync(path.join(uncertainDirectory, "landscape.partial.mp4")), true);

  const activeNonce = crypto.randomBytes(16).toString("hex");
  const recoveryJobId = crypto.randomUUID();
  const recoveryDirectory = path.join(jobsDirectory, recoveryJobId);
  fs.mkdirSync(recoveryDirectory, { recursive: true });
  fs.writeFileSync(
    path.join(recoveryDirectory, "landscape.partial.mp4"),
    "protected by recovery lock",
  );
  fs.writeFileSync(
    path.join(recoveryDirectory, "job.json"),
    JSON.stringify({
      id: recoveryJobId,
      projectId,
      status: "running",
      phase: "render:landscape",
      aspects: { landscape: { status: "rendering", phase: "render", progress: 0 } },
    }),
  );
  fs.writeFileSync(
    path.join(jobsDirectory, "active.json"),
    JSON.stringify({ jobId: recoveryJobId, nonce: activeNonce, pid: 2147483647 }),
  );
  const recoveryOwnerPid = 2147483646;
  fs.writeFileSync(
    path.join(jobsDirectory, `.recovery-${activeNonce}.json`),
    JSON.stringify({
      projectId,
      jobId: recoveryJobId,
      nonce: crypto.randomBytes(16).toString("hex"),
      pid: recoveryOwnerPid,
      launcher: true,
      processMarker: "terminated-recovery-owner",
    }),
  );
  const recoveryBlocked = await getRenderJob(projectId, recoveryJobId);
  assert.equal(recoveryBlocked.recoveryRequired, true);
  assert.equal(fs.existsSync(path.join(recoveryDirectory, "landscape.partial.mp4")), true);
});

it("preserves traversal and symlink artifacts from unknown persisted aspects", async () => {
  const jobsDirectory = path.join(dataRoot, "output", ".jobs", projectId);
  const jobId = crypto.randomUUID();
  const directory = path.join(jobsDirectory, jobId);
  const traversalAspect = `../../render-job-untrusted-${process.pid}`;
  const traversalArtifact = path.resolve(directory, `${traversalAspect}.partial.mp4`);
  const symlinkTarget = path.join(
    dataRoot,
    "output",
    `render-job-symlink-target-${process.pid}.mp4`,
  );
  const symlinkArtifact = path.join(directory, "portrait.partial.mp4");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(traversalArtifact, "preserve traversal target");
  fs.writeFileSync(symlinkTarget, "preserve symlink target");
  fs.writeFileSync(path.join(directory, "landscape.partial.mp4"), "owned temp");
  try {
    fs.symlinkSync(symlinkTarget, symlinkArtifact);
  } catch (error) {
    if (!["EPERM", "EACCES", "ENOSYS"].includes(error?.code)) throw error;
  }
  const aspects = {
    landscape: { status: "rendering", phase: "render", progress: 0 },
    portrait: { status: "rendering", phase: "render", progress: 0 },
    [traversalAspect]: { status: "rendering", phase: "render", progress: 0 },
  };
  fs.writeFileSync(
    path.join(directory, "job.json"),
    JSON.stringify({ id: jobId, projectId, status: "running", phase: "render:landscape", aspects }),
  );
  fs.writeFileSync(
    path.join(jobsDirectory, "active.json"),
    JSON.stringify({
      projectId,
      jobId,
      nonce: crypto.randomBytes(16).toString("hex"),
      pid: 2147483647,
    }),
  );

  try {
    const recovered = await getRenderJob(projectId, jobId);
    assert.equal(recovered.status, "failed");
    assert.equal(fs.existsSync(path.join(directory, "landscape.partial.mp4")), false);
    assert.equal(fs.readFileSync(traversalArtifact, "utf8"), "preserve traversal target");
    assert.deepEqual(recovered.aspects[traversalAspect], aspects[traversalAspect]);
    assert.equal(fs.readFileSync(symlinkTarget, "utf8"), "preserve symlink target");
    if (fs.existsSync(symlinkArtifact))
      assert.equal(fs.lstatSync(symlinkArtifact).isSymbolicLink(), true);
  } finally {
    fs.rmSync(traversalArtifact, { force: true });
    fs.rmSync(symlinkTarget, { force: true });
  }
});

it("serializes dead-owner recovery and keeps the caller's revision check", async () => {
  const jobsDirectory = path.join(dataRoot, "output", ".jobs", projectId);
  const abandonedJobId = crypto.randomUUID();
  const abandonedDirectory = path.join(jobsDirectory, abandonedJobId);
  fs.mkdirSync(abandonedDirectory, { recursive: true });
  fs.writeFileSync(path.join(abandonedDirectory, "landscape.partial.mp4"), "unfinished");
  fs.writeFileSync(
    path.join(abandonedDirectory, "job.json"),
    JSON.stringify({
      id: abandonedJobId,
      projectId,
      status: "running",
      phase: "render:landscape",
      aspects: { landscape: { status: "rendering", phase: "render", progress: 0 } },
    }),
  );
  fs.writeFileSync(
    path.join(jobsDirectory, "active.json"),
    JSON.stringify({
      jobId: abandonedJobId,
      nonce: crypto.randomBytes(16).toString("hex"),
      pid: 2147483647,
    }),
  );

  const results = await Promise.all([
    startRenderJob(projectId, ["landscape"], "stale-revision"),
    startRenderJob(projectId, ["landscape"], "stale-revision"),
  ]);
  assert.ok(results.every((result) => result.revisionConflict || result.conflict));
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(abandonedDirectory, "job.json"))).status,
    "failed",
  );
  assert.equal(fs.existsSync(path.join(abandonedDirectory, "landscape.partial.mp4")), false);
  assert.equal(fs.existsSync(abandonedDirectory), true);
  assert.equal(fs.existsSync(path.join(jobsDirectory, "active.json")), false);

  const interruptedJobId = crypto.randomUUID();
  fs.writeFileSync(
    path.join(jobsDirectory, "active.json"),
    JSON.stringify({
      projectId,
      jobId: interruptedJobId,
      nonce: crypto.randomBytes(16).toString("hex"),
      pid: 2147483647,
    }),
  );
  const recoveredBeforeDirectory = await startRenderJob(projectId, ["landscape"], "stale-revision");
  assert.equal(recoveredBeforeDirectory.revisionConflict, true);
  assert.equal(fs.existsSync(path.join(jobsDirectory, "active.json")), false);
  assert.equal(fs.existsSync(path.join(jobsDirectory, interruptedJobId)), false);
});
