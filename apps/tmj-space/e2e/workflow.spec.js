// End-to-end workflow tests for TMJ Joint Space against the production build:
// real pinned bilateral TMJ CBCT phantom loading, bilateral joint space measurement,
// verifying AJS/SJS/PJS/MJS/CJS/LJS & Pullinger-Hollender concentricity & bilateral asymmetry,
// downloading verified PNG/CSV/JSON artifacts, stale output clearing, and WebMCP automation.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { decode } from "fast-png";
import { syntheticTmjNiftiGz } from "../test/offline.mjs";

const examples = JSON.parse(
  readFileSync(new URL("../examples.json", import.meta.url), "utf8"),
);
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

test("real pinned TMJ CBCT example measures bilateral spaces, reports Pullinger concentricity, and downloads PNG/CSV/JSON", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  await page.goto("./");

  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, {
    timeout: 60000,
  });
  await expect(page.locator("#runButton")).toBeEnabled();
  await expect(page.locator("#rightCenterMmJson")).toHaveValue("[34, 0, -1.5]");
  await expect(page.locator("#leftCenterMmJson")).toHaveValue("[-34, 0, -1.5]");

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Measured · R AJS /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);

  // Switch to Report view and verify AJS/SJS/PJS, Pullinger, Ikeda caveat, and asymmetry
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Report", exact: true }).click();
  const reportText = await page.locator("#report").innerText();
  expect(reportText).toContain("Pullinger & Hollender (1986) Condylar Concentricity");
  expect(reportText).toContain("Anterior Joint Space (AJS)");
  expect(reportText).toContain("Superior Joint Space (SJS)");
  expect(reportText).toContain("Posterior Joint Space (PJS)");
  expect(reportText).toContain("Medial Joint Space (MJS)");
  expect(reportText).toContain("Central Joint Space (CJS)");
  expect(reportText).toContain("Lateral Joint Space (LJS)");
  expect(reportText).toContain("Bilateral Right–Left Joint Space Asymmetry");
  expect(reportText).toContain("adolescent/young-adult CBCT optimal-position reference values");
  expect(reportText).toContain("Ikeda, Kawamura & Ikeda (2011)");
  expect(reportText).toContain("Exploratory symmetric log ratio (ln(PJS/AJS))");
  expect(reportText).toContain("Oral Surg Oral Med Oral Pathol 1986;62(6):719–727");
  expect(reportText).not.toContain("J Prosthet Dent");
  expect(reportText).toContain("+23.5%");
  expect(reportText).toContain(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );

  // Download and verify all 3 artifacts
  const pngFile = await downloadRow(page, "Annotated multi-panel TMJ");
  expect(pngFile.name).toBe("tmj-joint-space.png");
  const decodedPng = decode(new Uint8Array(pngFile.bytes));
  expect(decodedPng.width).toBe(1200);
  expect(decodedPng.height).toBeGreaterThan(500);
  expect(decodedPng.channels).toBe(4);

  const csvFile = await downloadRow(page, "Joint space & Pullinger metrics");
  expect(csvFile.name).toBe("tmj-joint-space.csv");
  expect(csvFile.text).toContain("right,ajs,Anterior Joint Space (AJS),Oblique Sagittal,");
  expect(csvFile.text).toContain("right,sjs,Superior Joint Space (SJS),Oblique Sagittal,");
  expect(csvFile.text).toContain("right,pjs,Posterior Joint Space (PJS),Oblique Sagittal,");
  expect(csvFile.text).toContain("left,ajs,Anterior Joint Space (AJS),Oblique Sagittal,");
  expect(csvFile.text).toContain("pullinger_linear_pct");
  expect(csvFile.text).toContain("pullinger_log_ratio");
  expect(csvFile.text).toContain("bilateral-asymmetry,diff_ajs");

  const jsonFile = await downloadRow(page, "Joint space & provenance report");
  expect(jsonFile.name).toBe("tmj-joint-space.json");
  const rec = JSON.parse(jsonFile.text);
  expect(rec.app).toBe("tmj-space");
  expect(rec.results.right.spaces.ajs.distanceMm).toBeLessThan(rec.results.right.spaces.pjs.distanceMm);
  expect(rec.results.right.pullinger.linearRatioPct).toBeGreaterThan(0);
  expect(Math.abs(rec.results.right.spaces.sjs.distanceMm - 2.4)).toBeLessThanOrEqual(0.8);
  expect(Math.abs(rec.results.left.pullinger.linearRatioPct)).toBeLessThan(12);
  expect(rec.results.left.pullinger.category).toBe("concentric");
  expect(Math.abs(rec.results.left.spaces.sjs.distanceMm - 2.4)).toBeLessThanOrEqual(0.8);
  expect(rec.results.asymmetry).toBeTruthy();

  // Switching back to MPR Panels and changing bone threshold clears stale results
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "MPR Panels", exact: true }).click();
  await page.locator("#boneThreshold").fill("500");
  await page.locator("#boneThreshold").dispatchEvent("input");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
});

test("neurodeskAutomation runs bilateral and single-side TMJ analysis and downloads verified artifacts", async ({ page }) => {
  const sample = await syntheticTmjNiftiGz();
  await page.goto("./");

  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "custom-tmj-scan.nii.gz",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });

  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        side: "bilateral",
        boneThreshold: 450,
        rightCenterMmJson: "[34, 0, -1.5]",
        rightAngleDeg: -20,
        leftCenterMmJson: "[-34, 0, -1.5]",
        leftAngleDeg: 20,
      },
    });
  });

  await expect
    .poll(
      () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
      { timeout: 60000 },
    )
    .toMatch(/succeeded|failed/);

  const snapshot = await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("snapshot"),
  );
  expect(snapshot.error?.message ?? null).toBeNull();
  const { report } = snapshot;
  expect(Object.keys(report.artifacts).sort()).toEqual(["annotated", "metrics", "provenance"]);
  expect(report.provenance.results.right.pullinger.linearRatioPct).toBeGreaterThan(0);
  expect(report.provenance.results.left.pullinger.category).toBe("concentric");
  expect(report.provenance.results.asymmetry).toBeTruthy();

  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "metrics" }),
  );
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(report.artifacts.metrics.sha256);
});

test("neurodeskAutomation preserves current UI parameters when optional fields are omitted", async ({ page }) => {
  const sample = await syntheticTmjNiftiGz();
  await page.goto("./");

  // Customize UI boneThreshold and side before WebMCP run omits them
  await page.locator("#side").selectOption("right");
  await page.locator("#boneThreshold").fill("520");
  await page.locator("#boneThreshold").dispatchEvent("input");

  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "custom-tmj-scan.nii.gz",
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });

  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        rightCenterMmJson: "[34, 0, -1.5]",
        rightAngleDeg: -20,
      },
    });
  });

  await expect
    .poll(
      () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
      { timeout: 60000 },
    )
    .toMatch(/succeeded|failed/);

  const snapshot = await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("snapshot"),
  );
  expect(snapshot.error?.message ?? null).toBeNull();
  expect(snapshot.report.provenance.parameters.side).toBe("right");
  expect(snapshot.report.provenance.parameters.boneThreshold).toBe(520);
  expect(snapshot.report.provenance.results.right).toBeTruthy();
  expect(snapshot.report.provenance.results.left).toBeNull();
});
