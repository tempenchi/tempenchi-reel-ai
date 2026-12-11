export function finalizeRenderJob({ state, persist, cleanup, releaseLock }) {
  state.cleanup = { status: "running", startedAt: new Date().toISOString() };
  try {
    persist();
  } catch {
    // Cleanup still runs even if its start phase cannot be persisted.
  }
  try {
    cleanup();
    state.cleanup = { status: "complete", completedAt: new Date().toISOString() };
  } catch {
    state.cleanup = { status: "failed", error: "一時ファイルの後片付けを完了できませんでした" };
  }
  try {
    persist();
  } catch {
    state.cleanup = { status: "failed", error: "後片付け状態を保存できませんでした" };
    try {
      persist();
    } catch {
      // The active lock is released below so a persistence failure cannot block future renders forever.
    }
  } finally {
    try {
      releaseLock();
    } catch {
      // Keep uncertain locks for explicit recovery.
    }
  }
}

export function finalizeQueuedCancellation({ state, persist, cleanup, releaseLock }) {
  state.status = "cancelled";
  state.phase = "cancelled";
  for (const aspect of Object.values(state.aspects ?? {})) {
    if (aspect.status !== "skipped") {
      aspect.status = "cancelled";
      aspect.phase = "cancelled";
    }
  }
  state.completedAt = new Date().toISOString();
  finalizeRenderJob({ state, persist, cleanup, releaseLock });
}
