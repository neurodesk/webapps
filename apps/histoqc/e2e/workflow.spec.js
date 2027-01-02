// End-to-end workflow tests for HistoQC against the production build:
// - Real pinned H&E examples (NextBrain TIFF at 2048 px default & InstanSeg calibrated OME-TIFF)
// - Interactive overlay toggles, viewer tabs, structured QC report, and all 5 downloads
// - Invalid settings error surfacing (H1), corrupt TIFF load error styling (H2), failed fetch + retry (L4)
// - WebMCP / neurodeskAutomation execution & artifact SHA-256 verification
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { decode } from "fast-png";
import { syntheticHistologyPng } from "../test/offline.mjs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = JSON.parse(readFileSync(new URL("../examples.json", import.meta.url), "utf8"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function downloadRow(page, label) {
  const pending = page.waitForEvent("download");
  await page
    .locator("#resultList .nd-volume-toggle")
    .filter({ hasText: label })
    .getByRole("button", { name: "Download", exact: true })
    .click();
  const dl = await pending;
  const path = await dl.path();
  return {
    name: dl.suggestedFilename(),
    bytes: readFileSync(path),
    text: readFileSync(path, "utf8"),
  };
}

test("real pinned NextBrain H&E TIFF example runs at 2048 px default (~39% usable) with report, overlay toggles, and all 5 downloads", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0]; // nextbrain-he-section
  await page.goto("./");

  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^QC complete · /, { timeout: 90000 });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#overlaySection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(5);

  // Toggle mask overlays and exercise all viewer toolbar tabs
  await page.locator("#showPen").uncheck();
  await page.locator("#showPen").check();
  for (const label of ["Usable mask", "H&E stains", "Original", "Report"]) {
    await page.locator("nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
  }
  const reportText = await page.locator("#report").innerText();
  expect(reportText).toContain("Slide overview & tissue coverage");
  expect(reportText).toContain("Artifact & morphological exclusion breakdown");
  expect(reportText).toContain("Fat-like adipose removal");
  expect(reportText).toContain("Tenengrad contrast");
  expect(reportText).toContain("Hematoxylin");

  // Validate downloadable artifacts & tight usable-tissue parity range (~39% matching native container)
  const usable = await downloadRow(page, "Usable tissue mask");
  expect(usable.name).toBe("sub-NBEX919_sample-P2306_stain-HE_desc-20um_BF_mask_use.png");
  const usablePng = decode(new Uint8Array(usable.bytes));
  expect(usablePng.width).toBe(2048);
  expect(usablePng.channels).toBe(1);
  const usableOn = usablePng.data.reduce((sum, v) => sum + (v === 255 ? 1 : 0), 0);
  const usablePct = (usableOn / (usablePng.width * usablePng.height)) * 100;
  expect(usablePct).toBeGreaterThan(34);
  expect(usablePct).toBeLessThan(44);

  const artifacts = await downloadRow(page, "Artifact union mask");
  expect(artifacts.name).toBe("sub-NBEX919_sample-P2306_stain-HE_desc-20um_BF_artifacts_mask.png");
  const artifactsPng = decode(new Uint8Array(artifacts.bytes));
  expect(artifactsPng.width).toBe(usablePng.width);
  expect(artifactsPng.height).toBe(usablePng.height);

  const overlay = await downloadRow(page, "QC overlay");
  expect(overlay.name).toBe("sub-NBEX919_sample-P2306_stain-HE_desc-20um_BF_qc_overlay.png");
  const overlayPng = decode(new Uint8Array(overlay.bytes));
  expect(overlayPng.channels).toBe(4);

  const tsv = await downloadRow(page, "HistoQC metrics");
  expect(tsv.name).toBe("sub-NBEX919_sample-P2306_stain-HE_desc-20um_BF_histoqc_results.tsv");
  expect(tsv.text).toContain("#dataset:filename\t");
  expect(tsv.text).toContain("fatlike_tissue_removed_num_regions");
  expect(tsv.text).toContain("sub-NBEX919_sample-P2306_stain-HE_desc-20um_BF.tif");

  const json = await downloadRow(page, "QC provenance report");
  expect(json.name).toBe("sub-NBEX919_sample-P2306_stain-HE_desc-20um_BF_histoqc_report.json");
  const record = JSON.parse(json.text);
  expect(record.app).toBe("histoqc");
  expect(record.qcStatus).toBe("pass");
  expect(record.metrics.pixels_to_use).toBe(usableOn);
  expect(record.metrics.deconv_c1_mean).toBeGreaterThan(0.02);
});

test("real calibrated OME-TIFF example preserves 0.5 um/px metadata and handles failed fetch + retry", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[1]; // instanseg-he-brightfield
  let failOnce = true;

  await page.route(example.files[0].url, async (route) => {
    if (failOnce) {
      failOnce = false;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });

  await page.goto("./");

  // First attempt fails cleanly and surfaces explicit error state
  const select = page.locator("select[data-neurodesk-example]");
  await select.selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "error");
  await expect(page.locator("#runButton")).toBeDisabled();

  // Retry succeeds and reads OME-XML pixel calibration
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText(/0\.50?\d* µm\/px/, { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^QC complete · /, { timeout: 60000 });
  const json = await downloadRow(page, "QC provenance report");
  const record = JSON.parse(json.text);
  expect(record.slide.vendor).toBe("ome-tiff");
  expect(record.slide.mppX).toBeCloseTo(0.5, 3);
  expect(record.metrics.usable_tissue_percent).toBeGreaterThan(80);
});

test("invalid settings surface field errors and corrupt TIFF shows error status", async ({ page }) => {
  await page.goto("./");

  // Corrupt TIFF shows error styling and empties progress bar (H2)
  await page.locator("#imageInput").setInputFiles({
    name: "corrupt.tif",
    mimeType: "image/tiff",
    buffer: Buffer.from("II*\0not-a-valid-tiff"),
  });
  await expect(page.locator("#statusText")).toHaveClass(/error/, { timeout: 15000 });
  await expect(page.locator("#progress")).toHaveAttribute("value", "0");

  // Load valid slide, then set invalid white cutoff = 2 and click Run (H1)
  await page.locator("#imageInput").setInputFiles(syntheticHistologyPng());
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 30000 });
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#brightThreshold").fill("2");
  await page.locator("#runButton").click();

  await expect(page.locator("#brightThreshold")).toHaveAttribute("aria-invalid", "true");
  await expect(page.locator("#statusText")).toHaveClass(/error/);
  await expect(page.locator("#statusText")).toContainText("Bright threshold must be between 0.5 and 1");
});

test("neurodeskAutomation runs analyze with custom parameters and downloads verified artifacts", async ({ page }) => {
  const sample = syntheticHistologyPng();
  await page.goto("./");
  await page.locator("#neurodesk-input-transfer").setInputFiles(sample);

  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        tissueMethod: "threshold",
        detectPen: true,
        detectDark: true,
        detectFolds: true,
        detectBlur: true,
        spurDiskRadius: 2,
        finalAreaThreshold: 100,
      },
    });
  });

  await expect
    .poll(
      () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
      { timeout: 60000 },
    )
    .toMatch(/succeeded|failed/);

  const snapshot = await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("snapshot"));
  expect(snapshot.error?.message ?? null).toBeNull();
  const { report } = snapshot;
  expect(Object.keys(report.artifacts).sort()).toEqual([
    "artifactMask",
    "json",
    "overlay",
    "tsv",
    "usableMask",
  ]);
  expect(report.provenance.penCountsByColor.green).toBeGreaterThan(200);
  expect(report.provenance.metrics.pixels_to_use).toBeGreaterThan(5000);

  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "tsv" }),
  );
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(report.artifacts.tsv.sha256);
});
