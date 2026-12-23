import { expect, test } from "@playwright/test";

test.describe("FRAP Kinetics E2E", () => {
  test("Example 1 (OME-TIFF movie) runs through movie scrub, recovery plot, metrics, and downloads", async ({ page }) => {
    await page.goto("/");
    const picker = page.locator("select[data-neurodesk-example]");
    await picker.selectOption("live-cell-circle-frap");
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
      timeout: 90000,
    });
    await expect(page.locator("#runButton")).toBeEnabled();

    await page.locator("#runButton").click();
    await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });

    // Switch across all three viewer tabs
    await page.locator('[data-view="movie"]').click();
    await expect(page.locator("#frameSlider")).toBeVisible();
    await page.locator('[data-view="metrics"]').click();
    await expect(page.locator("#report")).toContainText("Soumpasis 2D diffusion");
    await expect(page.locator("#report")).toContainText("0.1445");

    // Verify metrics CSV and ROI bitmask TIFF downloads
    const [dlMetrics] = await Promise.all([
      page.waitForEvent("download"),
      page.locator('#resultList .nd-volume-toggle[data-stage="metrics"] .nd-download-btn').click(),
    ]);
    expect(dlMetrics.suggestedFilename()).toBe("frap-kinetics_metrics.csv");

    const [dlMask] = await Promise.all([
      page.waitForEvent("download"),
      page.locator('#resultList .nd-volume-toggle[data-stage="roi_mask"] .nd-download-btn').click(),
    ]);
    expect(dlMask.suggestedFilename()).toBe("frap-kinetics_roi_mask.tif");

    // Click inside Movie & ROIs canvas to reposition circle ROI and inspect pixel intensity
    await page.locator('[data-view="movie"]').click();
    await expect(page.locator("#gl1")).toBeVisible();
    const box = await page.locator("#gl1").boundingBox();
    expect(box).not.toBeNull();
    const beforeX = await page.locator("#bleachX").inputValue();
    await page.mouse.click(box.x + box.width * 0.45, box.y + box.height * 0.55);
    await expect(page.locator("#location")).toContainText("I=");
    await expect(page.locator("#bleachX")).not.toHaveValue(beforeX);
  });

  test("Example 2 (Grh-WT-Halo CSV) selects double-exponential recovery and suppresses uncalibrated D", async ({ page }) => {
    await page.goto("/");
    const picker = page.locator("select[data-neurodesk-example]");
    await picker.selectOption("chromatin-grh-frap");
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
      timeout: 60000,
    });
    await page.locator("#runButton").click();
    await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 60000 });

    await page.locator('[data-view="metrics"]').click();
    await expect(page.locator("#report")).toContainText("Double exponential");
    await expect(page.locator("#report")).toContainText("79.43 s");
    await expect(page.locator("#report")).toContainText("26.3%");
    await expect(page.locator("#report")).toContainText("N/A");
  });

  test("Replacing an example resets example coordinates and Undo restores both file and parameters atomically", async ({ page }) => {
    await page.goto("/");
    const picker = page.locator("select[data-neurodesk-example]");
    await picker.selectOption("live-cell-circle-frap");
    await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
      timeout: 90000,
    });
    await expect(page.locator("#bleachDelaySec")).toHaveValue("0.2345");
    await expect(page.locator("#roiMode")).toHaveValue("circle");

    // Upload a personal CSV file — example-specific movie preset must reset cleanly
    const personalCsv = [
      "time_s,bleach,reference,background",
      ...Array.from({ length: 30 }, (_, i) => {
        const t = i * 0.5;
        const frac = i < 4 ? 1.0 : 0.2 + 0.6 * (1 - Math.exp(-0.3 * (t - 2.0)));
        return `${t},${(1000 * frac + 20).toFixed(4)},1020,20`;
      }),
    ].join("\n");
    await page.locator("#primaryInput").setInputFiles({
      name: "personal_curve.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(personalCsv, "utf8"),
    });
    await expect(page.locator("#primaryFiles")).toHaveText("personal_curve.csv");
    await expect(page.locator("#bleachDelaySec")).toHaveValue("0");
    await expect(page.locator("#roiMode")).toHaveValue("auto");
    await expect(page.locator("#frapUndoBtn")).toBeVisible();

    // Click Undo — must restore Example 1 file AND its 0.2345 s delay + circle ROI atomically
    await page.locator("#frapUndoBtn").click();
    await expect(page.locator("#primaryFiles")).toHaveText("live_cell_circle_frap.ome.tif", { timeout: 30000 });
    await expect(page.locator("#bleachDelaySec")).toHaveValue("0.2345");
    await expect(page.locator("#roiMode")).toHaveValue("circle");
    await expect(page.locator("#runButton")).toBeEnabled({ timeout: 30000 });
  });

  test("Primary file replacement clears stale ROI masks and settings edits invalidate stale outputs", async ({ page }) => {
    await page.goto("/");
    const csvA = [
      "time_s,bleach,reference,background",
      ...Array.from({ length: 24 }, (_, i) => {
        const t = i * 0.5;
        const frac = i < 4 ? 1.0 : 0.25 + 0.65 * (1 - Math.exp(-0.25 * (t - 2.0)));
        return `${t},${(1000 * frac + 20).toFixed(4)},1020,20`;
      }),
    ].join("\n");
    await page.locator("#primaryInput").setInputFiles({
      name: "curve_a.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(csvA, "utf8"),
    });
    await expect(page.locator("#runButton")).toBeEnabled();
    await expect(page.locator("#gl1")).toBeVisible();
    await expect(page.locator("#emptyState")).toBeHidden();
    await page.locator("#runButton").click();
    await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 30000 });

    // Changing normalization invalidates stale outputs immediately
    await page.locator("#normalization").selectOption("single");
    await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
    await expect(page.locator("#statusText")).toHaveText("Settings changed");

    // Replacing primary file clears any previously attached mask indicator
    await page.locator("#maskInput").setInputFiles({
      name: "stale_mask.tif",
      mimeType: "image/tiff",
      buffer: Buffer.from([0x49, 0x49, 0x2a, 0x00]),
    });
    await expect(page.locator("#maskFiles")).toHaveText("stale_mask.tif");
    await page.locator("#primaryInput").setInputFiles({
      name: "curve_b.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(csvA, "utf8"),
    });
    await expect(page.locator("#primaryFiles")).toHaveText("curve_b.csv");
    await expect(page.locator("#maskFiles")).toBeHidden();
  });
});
