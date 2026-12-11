import assert from "node:assert/strict";
import test from "node:test";
import { createPreviewFrameCache } from "../scripts/editor-preview-frame-cache.mjs";

test("preview frame cache coalesces captures and evicts least recently used frames by byte limit", async () => {
  let captures = 0;
  const cache = createPreviewFrameCache({
    byteLimit: 4,
    capture: async (_html, frame) => {
      captures += 1;
      return Buffer.from(String(frame).padEnd(3, "x"));
    },
  });
  try {
    const [first, duplicate] = await Promise.all([
      cache.get("frame-1", "", 1, { width: 1, height: 1 }),
      cache.get("frame-1", "", 1, { width: 1, height: 1 }),
    ]);
    assert.equal(first.hit, false);
    assert.equal(duplicate.hit, false);
    assert.equal(captures, 1);
    assert.equal((await cache.get("frame-1", "", 1, { width: 1, height: 1 })).hit, true);
    await cache.get("frame-2", "", 2, { width: 1, height: 1 });
    assert.equal(cache.getStats().bytes, 3);
    assert.equal((await cache.get("frame-1", "", 1, { width: 1, height: 1 })).hit, false);
  } finally {
    await cache.close();
  }
});

test("preview frame cache removes failed work so a later request can retry", async () => {
  let captures = 0;
  const cache = createPreviewFrameCache({
    capture: async () => {
      captures += 1;
      if (captures === 1) throw new Error("capture failed");
      return Buffer.from("ok");
    },
  });
  try {
    await assert.rejects(cache.get("frame", "", 0, { width: 1, height: 1 }), /capture failed/);
    assert.equal((await cache.get("frame", "", 0, { width: 1, height: 1 })).image.toString(), "ok");
  } finally {
    await cache.close();
  }
});

test("preview frame cache bounds queued captures and rejects queued work during shutdown", async () => {
  let release;
  const cache = createPreviewFrameCache({
    queueLimit: 1,
    capture: () => new Promise((resolve) => { release = resolve; }),
  });
  const active = cache.get("active", "", 0, { width: 1, height: 1 });
  const queued = cache.get("queued", "", 1, { width: 1, height: 1 });
  await assert.rejects(cache.get("overflow", "", 2, { width: 1, height: 1 }), /queue is full/);
  release?.(Buffer.from("frame"));
  await cache.close();
  await assert.rejects(queued, /cache is closed/);
  await assert.rejects(active, /cache is closed/);
});
