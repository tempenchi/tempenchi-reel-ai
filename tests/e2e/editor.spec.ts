import { expect, test } from "@playwright/test";

const jobId = "5d5e8611-b0a3-4c52-a6fc-9ecee530e1d7";

test("keeps clip edge handles behind sticky track headers while horizontally scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 900 });
  await page.goto("/editor-next/");
  await expect(page.getByRole("status").filter({ hasText: "保存済み" })).toBeVisible();

  const scroll = page.locator("#timeline-scroll");
  const edge = page.locator(".clip-edge:not(:disabled)").first();
  const header = page.locator(".track-lane .track-heading").first();
  await expect(edge).toBeVisible();
  await header.scrollIntoViewIfNeeded();
  const point = await page.evaluate(({ edgeSelector, headerSelector }) => {
    const timeline = document.querySelector<HTMLElement>("#timeline-scroll")!;
    const clipEdge = document.querySelector<HTMLElement>(edgeSelector)!;
    const trackHeader = document.querySelector<HTMLElement>(headerSelector)!;
    const trackContent = clipEdge.parentElement!;
    const headerRect = trackHeader.getBoundingClientRect();
    // Place the real trim handle at the track's leading edge to reproduce horizontal overflow under the sticky header.
    clipEdge.style.left = "0px";
    timeline.scrollLeft += trackContent.getBoundingClientRect().left - (headerRect.left + 5);
    const movedEdgeRect = clipEdge.getBoundingClientRect();
    return {
      x: movedEdgeRect.left + movedEdgeRect.width / 2,
      y: movedEdgeRect.top + movedEdgeRect.height / 2,
      overlapsHeader:
        movedEdgeRect.right > headerRect.left &&
        movedEdgeRect.left < headerRect.right &&
        movedEdgeRect.bottom > headerRect.top &&
        movedEdgeRect.top < headerRect.bottom,
    };
  }, { edgeSelector: ".clip-edge:not(:disabled)", headerSelector: ".track-lane .track-heading" });
  await expect.poll(() => scroll.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  expect(point.overlapsHeader).toBe(true);

  const hit = await page.evaluate(
    ({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest(".track-heading")),
    point,
  );
  expect(hit).toBe(true);
});

test("imports and places an asset, edits a caption, saves track state, and cancels a selected export", async ({ page }) => {
  await page.goto("/editor-next/");
  await expect(page.getByRole("status").filter({ hasText: "保存済み" })).toBeVisible();
  await expect(page.locator(".preview-stage")).toHaveAttribute("aria-busy", "false");

  await page.getByTestId("asset-file-input").setInputFiles({
    name: "e2e-import.svg",
    mimeType: "image/svg+xml",
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#70d6ff"/></svg>'),
  });
  await expect(page.getByTestId("asset-import-result").filter({ hasText: "成功" })).toBeVisible();
  const importedAsset = page.locator('[data-asset-path="assets/e2e-import.svg"]');
  await expect(importedAsset).toBeVisible();
  await importedAsset.click();
  await page.getByTestId("add-asset-to-timeline").click();
  await expect(page.locator(".timeline-item-image")).toHaveCount(2);
  const placedImageId = await page.locator(".timeline-item-image").nth(1).getAttribute("data-item-id");
  expect(placedImageId).toBeTruthy();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "保存済み" })).toBeVisible();

  await page.locator(".timeline-item-caption").click();
  const captionText = page.getByTestId("caption-text");
  await expect(captionText).toHaveValue("編集前の字幕");
  await captionText.fill("E2Eで編集した字幕");
  await captionText.blur();
  await expect(page.locator(".timeline-item-caption")).toContainText("E2Eで編集した字幕");
  await expect(page.getByRole("button", { name: "保存", exact: true })).toBeEnabled();

  await page.locator("#project-title").fill("CI editor E2E 保存確認");
  await page.locator("#project-title").press("Tab");
  await expect(page.getByRole("button", { name: "保存", exact: true })).toBeEnabled();

  const videoTrackId = await page.locator('[data-testid="track-lane"]').first().getAttribute("data-track-id");
  expect(videoTrackId).toBeTruthy();
  const visibilityToggle = page.getByRole("button", { name: `トラック表示: ${videoTrackId}` });
  if (await visibilityToggle.getAttribute("aria-pressed") === "true") await visibilityToggle.click();
  await page.getByRole("button", { name: `トラックをロック: ${videoTrackId}` }).click();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "保存済み" })).toBeVisible();
  await page.reload();

  await expect(page.locator(`.timeline-item-image[data-item-id="${placedImageId}"]`)).toHaveCount(1);
  await page.locator(".timeline-item-caption").click();
  await expect(page.getByTestId("caption-text")).toHaveValue("E2Eで編集した字幕");
  await expect(page.locator("#project-title")).toHaveValue("CI editor E2E 保存確認");
  await expect(page.getByRole("button", { name: `トラック表示: ${videoTrackId}` })).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("button", { name: `トラックをロック解除: ${videoTrackId}` })).toHaveAttribute("aria-pressed", "true");

  await page.route("**/api/render-jobs", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await route.fulfill({
      status: 202,
      json: {
        job: {
          id: jobId,
          status: "running",
          phase: "render:portrait",
          source: "editor",
          aspects: { portrait: { status: "rendering", phase: "render" } },
          cleanup: { status: "pending" },
        },
      },
    });
  });
  let exportCancelled = false;
  await page.route(`**/api/render-jobs/${jobId}`, async (route) => {
    await route.fulfill({
      json: {
        job: {
          id: jobId,
          status: exportCancelled ? "cancelled" : "running",
          phase: exportCancelled ? "cancelled" : "render:portrait",
          source: "editor",
          aspects: { portrait: { status: exportCancelled ? "cancelled" : "rendering", phase: exportCancelled ? "cancelled" : "render" } },
          cleanup: { status: exportCancelled ? "complete" : "pending" },
        },
      },
    });
  });
  await page.route(`**/api/render-jobs/${jobId}/cancel`, async (route) => {
    exportCancelled = true;
    await route.fulfill({
      status: 202,
      json: {
        job: {
          id: jobId,
          status: "cancelled",
          phase: "cancelled",
          source: "editor",
          aspects: { portrait: { status: "cancelled", phase: "cancelled" } },
          cleanup: { status: "complete" },
        },
      },
    });
  });

  await page.getByRole("button", { name: "書き出し", exact: true }).click();
  await expect(page.getByRole("heading", { name: "動画を書き出す" })).toBeVisible();
  await page.getByLabel("横 16:9").uncheck();
  await expect(page.getByLabel("縦 9:16")).toBeChecked();
  const exportRequest = page.waitForRequest(
    (request) => request.url().endsWith("/api/render-jobs") && request.method() === "POST",
  );
  await page.getByRole("button", { name: "書き出し開始" }).click();
  expect((await exportRequest).postDataJSON().aspects).toEqual({ portrait: "overwrite" });
  await page.getByRole("button", { name: "キャンセル" }).click();
  await expect(page.getByText("キャンセル済み")).toBeVisible();
});

test("keeps editor shortcuts available while the preview iframe has focus", async ({ page }) => {
  await page.goto("/editor-next/");
  await expect(page.getByRole("status").filter({ hasText: "保存済み" })).toBeVisible();
  await expect(page.locator(".preview-stage")).toHaveAttribute("aria-busy", "false");

  const title = page.locator("#project-title");
  const originalTitle = await title.inputValue();
  const editedTitle = `${originalTitle} iframe`;
  await title.fill(editedTitle);
  await title.press("Tab");
  await expect(page.getByRole("button", { name: "保存", exact: true })).toBeEnabled();
  await expect(page.locator(".preview-stage")).toHaveAttribute("aria-busy", "false");

  const previewBody = page.frameLocator(".preview-stage iframe").locator("body");
  await previewBody.click({ position: { x: 8, y: 8 } });
  await page.keyboard.press("Meta+z");
  await expect(title).toHaveValue(originalTitle);
  await expect(page.locator(".preview-stage")).toHaveAttribute("aria-busy", "false");
  await previewBody.click({ position: { x: 8, y: 8 } });
  await page.keyboard.press("Meta+Shift+z");
  await expect(title).toHaveValue(editedTitle);

  await page.locator(".preview-stage").waitFor({ state: "visible" });
  await previewBody.click({ position: { x: 8, y: 8 } });
  await page.keyboard.press("Space");
  await expect(page.getByRole("button", { name: "一時停止" })).toBeVisible();
  await page.keyboard.press("Space");
  await expect(page.getByRole("button", { name: "再生" })).toBeVisible();

  const playhead = page.getByTestId("playhead-slider");
  await playhead.evaluate((element) => {
    const slider = element as HTMLInputElement;
    slider.value = "20";
    slider.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(playhead).toHaveValue("20");
  await previewBody.click({ position: { x: 8, y: 8 } });
  await page.keyboard.press("w");
  await expect(playhead).toHaveValue("0");
});
