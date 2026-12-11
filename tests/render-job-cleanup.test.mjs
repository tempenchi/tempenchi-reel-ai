import assert from "node:assert/strict";
import { it } from "node:test";
import { finalizeQueuedCancellation, finalizeRenderJob } from "../scripts/render-job-cleanup.mjs";

it("runs cleanup and releases the lock when persisting cleanup start fails", () => {
  const state = { status: "succeeded", phase: "complete" };
  let persistAttempts = 0;
  let cleanupRuns = 0;
  let lockReleases = 0;
  finalizeRenderJob({
    state,
    persist() {
      persistAttempts += 1;
      if (persistAttempts === 1) throw new Error("injected persist failure");
    },
    cleanup() {
      cleanupRuns += 1;
    },
    releaseLock() {
      lockReleases += 1;
    },
  });
  assert.equal(state.cleanup.status, "complete");
  assert.equal(persistAttempts, 2);
  assert.equal(cleanupRuns, 1);
  assert.equal(lockReleases, 1);
});

it("keeps render success separate from cleanup failure and releases the lock", () => {
  const state = { status: "succeeded", phase: "complete" };
  let lockReleases = 0;
  finalizeRenderJob({
    state,
    persist() {},
    cleanup() {
      throw new Error("injected cleanup failure");
    },
    releaseLock() {
      lockReleases += 1;
    },
  });
  assert.equal(state.status, "succeeded");
  assert.equal(state.phase, "complete");
  assert.equal(state.error, undefined);
  assert.equal(state.cleanup.status, "failed");
  assert.equal(lockReleases, 1);
});

it("finalizes launcher cancellation after snapshot while preserving skipped aspects", () => {
  const state = {
    status: "queued",
    phase: "snapshot",
    aspects: {
      landscape: { status: "overwrite", phase: "queued" },
      portrait: { status: "skipped", phase: "skipped" },
    },
  };
  let cleanupRuns = 0;
  let lockReleases = 0;
  finalizeQueuedCancellation({
    state,
    persist() {},
    cleanup() {
      cleanupRuns += 1;
    },
    releaseLock() {
      lockReleases += 1;
    },
  });
  assert.equal(state.status, "cancelled");
  assert.equal(state.aspects.landscape.status, "cancelled");
  assert.equal(state.aspects.portrait.status, "skipped");
  assert.equal(state.cleanup.status, "complete");
  assert.equal(cleanupRuns, 1);
  assert.equal(lockReleases, 1);
});
