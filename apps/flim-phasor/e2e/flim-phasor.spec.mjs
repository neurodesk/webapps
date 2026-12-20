import { test, expect } from "@playwright/test";

test("Example 1 (Zebrafish embryo TCSPC + Fluorescein IRF) runs through phasor, lifetime map, cursor click, and downloads", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));

  await page.goto("/");
  await expect(page.locator("#runButton")).toBeDisabled();

  const exampleSelect = page.locator("#exampleControl select");
  await exampleSelect.selectOption("zebrafish-embryo-tcspc");
  await expect(page.locator("#primaryFiles")).toContainText("embryo_tcspc_256.tif", { timeout: 60000 });
  await expect(page.locator("#referenceFiles")).toContainText("fluorescein_ref_64.tif");
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 30000 });

  await page.click("#runButton");
  await expect(page.locator("#statusText")).toContainText("Analysis complete", { timeout: 60000 });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList")).toContainText("Phasor & lifetime metrics (CSV)");
  await expect(page.locator("#resultList")).toContainText("Cursor back-projection mask (TIFF)");

  // Switch to Metrics report and verify real calibrated lifetimes
  await page.locator('[data-view="metrics"]').click();
  await expect(page.locator("#report")).toBeVisible();
  await expect(page.locator("#report")).toContainText("53,219");
  await expect(page.locator("#report")).toContainText("0.8344 ns");
  await expect(page.locator("#report")).toContainText("1.6258 ns");
  await expect(page.locator("#report")).toContainText("26,367");
  await expect(page.locator("#report")).toContainText("15,203");

  // Switch to Lifetime Map and Cursor back-projection views
  await page.locator('[data-view="map"]').click();
  await expect(page.locator("#gl1")).toBeVisible();
  await expect(page.locator("#mapSelect")).toBeVisible();
  await page.locator('[data-view="cursors"]').click();
  await expect(page.locator("#gl1")).toBeVisible();

  // Interactive click on Phasor plot moves Cursor 1 and atomically refreshes cursor counts & downloads
  await page.locator('[data-view="phasor"]').click();
  const canvasBox = await page.locator("#gl1").boundingBox();
  await page.mouse.click(canvasBox.x + canvasBox.width * 0.55, canvasBox.y + canvasBox.height * 0.45);
  await expect(page.locator("#location")).toContainText("C1 (", { timeout: 15000 });
  const movedG = await page.locator("#cursor1G").inputValue();
  expect(movedG).not.toBe("0.68");

  // Download metrics CSV and verify the moved cursor coordinates were atomically written to CSV
  const downloadPromise = page.waitForEvent("download");
  await page.locator('#resultList .nd-volume-toggle[data-stage="metrics"] .nd-download-btn').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("flim-phasor_metrics.csv");
  const csvPath = await download.path();
  const { readFileSync } = await import("node:fs");
  const csvText = readFileSync(csvPath, "utf8");
  expect(csvText).toContain(`Cursor 1,`);
  expect(csvText).not.toContain(",0.68,0.31,0.06");

  expect(errors).toEqual([]);
});

test("Example 2 (Fixed CFP / CFP-YFP FRET .ref) computes FRET efficiency, separates donor vs FRET cursors, and guards absent h2", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));

  await page.goto("/");
  await page.locator("#exampleControl select").selectOption("cfp-yfp-fret-ref");
  await expect(page.locator("#primaryFiles")).toContainText("cfp_and_cfp_yfp.ref", { timeout: 60000 });
  await expect(page.locator("#referenceFiles")).toBeHidden();
  await expect(page.locator("#fileInfo")).toContainText("h1 only", { timeout: 30000 });
  await expect(page.locator('#harmonic option[value="2"]')).toBeDisabled();

  await page.click("#runButton");
  await expect(page.locator("#statusText")).toContainText("Analysis complete", { timeout: 60000 });
  await expect(page.locator("#resultList")).toContainText("FRET efficiency E map (TIFF)");

  await page.locator('[data-view="metrics"]').click();
  await expect(page.locator("#report")).toContainText("4,094");
  await expect(page.locator("#report")).toContainText("20.5%");
  await expect(page.locator("#report")).toContainText("2.9%");
  await expect(page.locator("#report")).toContainText("23.3%");
  await expect(page.locator("#report")).toContainText("731 / 0");

  // Switch to FRET E map
  await page.locator('[data-view="map"]').click();
  await page.locator("#mapSelect").selectOption("fret");
  await expect(page.locator("#gl1")).toBeVisible();

  expect(errors).toEqual([]);
});

test("Personal file replacement clears stale IRF reference & presets, and Undo restores primary, reference, and parameters atomically", async ({ page }) => {
  await page.goto("/");
  await page.locator("#exampleControl select").selectOption("zebrafish-embryo-tcspc");
  await expect(page.locator("#primaryFiles")).toContainText("embryo_tcspc_256.tif", { timeout: 60000 });
  await expect(page.locator("#referenceFiles")).toContainText("fluorescein_ref_64.tif");
  await expect(page.locator("#fileInfo")).toContainText("256×256 × 56 bins", { timeout: 30000 });
  await expect(page.locator("#intensityMin")).toHaveValue("100");

  // Upload a tiny valid synthetic 4x4 SimFCS .ref file via primary picker
  const dim = 4;
  const nPix = dim * dim;
  const raw = new Float32Array(5 * nPix);
  for (let p = 0; p < nPix; p++) {
    raw[p] = 500;
    raw[nPix + p] = 28;
    raw[2 * nPix + p] = 0.85;
  }
  const refBuf = Buffer.from(raw.buffer);
  await page.locator("#primaryInput").setInputFiles({
    name: "personal_scan.ref",
    mimeType: "application/octet-stream",
    buffer: refBuf,
  });

  // Reference must be cleared and Undo banner must appear
  await expect(page.locator("#primaryFiles")).toContainText("personal_scan.ref", { timeout: 15000 });
  await expect(page.locator("#referenceFiles")).toBeHidden();
  await expect(page.locator("#flimUndoBar")).toBeVisible();

  // Click Undo and verify primary, reference, and settings restore atomically
  await page.locator("#flimUndoBtn").click();
  await expect(page.locator("#primaryFiles")).toContainText("embryo_tcspc_256.tif", { timeout: 15000 });
  await expect(page.locator("#referenceFiles")).toContainText("fluorescein_ref_64.tif");
  await expect(page.locator("#intensityMin")).toHaveValue("100");
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 15000 });
});

test("Editing analysis settings invalidates stale outputs cleanly", async ({ page }) => {
  await page.goto("/");
  await page.locator("#exampleControl select").selectOption("cfp-yfp-fret-ref");
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 60000 });
  await page.click("#runButton");
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "", { timeout: 60000 });

  await page.locator("#intensityMin").fill("12000");
  await page.locator("#intensityMin").dispatchEvent("change");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
});
