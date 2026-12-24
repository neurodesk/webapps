import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
// End-to-end workflow tests for Mandible Indices against the production build:
// real pinned synthetic OPG example loading, exact bilateral MI/PMI/Habets computation,
// Klemetti MCI selection, automatic gradient cortical edge refinement toggle,
// structured Report view with explicit laterality & magnification caveat,
// all 4 artifact downloads, and WebMCP / neurodeskAutomation execution.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { decode } from "fast-png";
import { syntheticOpgPng } from "../test/offline.mjs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = regressionFixtures('mandible-indices');
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function downloadStage(page, stage) {
  const pending = page.waitForEvent("download");
  await page
    .locator(`#resultList .nd-volume-toggle[data-stage="${stage}"]`)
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

test("pinned synthetic OPG example pre-places 10 landmarks, computes MI/PMI/Habets, renders report, and exports all 4 artifacts", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  await page.goto("./");

  await addRegressionFixture(page, example);
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();

  // Verify pre-placed 3.0 px/mm calibration and Klemetti MCI selection
  await page.locator("#calibrationSection > summary").click();
  await expect(page.locator("#pixelsPerMm")).toHaveValue("3");
  await page.locator("#mciRight").selectOption("C1");
  await page.locator("#mciLeft").selectOption("C2");

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(
    /^Indices ready · Right MI 4\.00 mm, Left MI 3\.00 mm, Ramus height asymmetry \(Co–Go, Habets-type index\) -3\.44%/,
    { timeout: 60000 },
  );
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(4);

  // Switch to Report tab and check explicit patient laterality, metrics, profiles, and caveats
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Report", exact: true }).click();
  await expect(page.locator("#report")).toBeVisible();
  const reportText = await page.locator("#report").innerText();
  expect(reportText).toContain("Patient Right (Image Left)");
  expect(reportText).toContain("Patient Left (Image Right)");
  expect(reportText).toContain("Ramus height asymmetry (Co–Go, Habets-type index)");
  expect(reportText).not.toContain("Condylar / Ramus");
  expect(reportText).toContain("up to ~6% vertical asymmetry");
  expect(reportText).toContain("Taguchi et al. 2006");
  expect(reportText).toContain("4.00 mm");
  expect(reportText).toContain("3.00 mm");
  expect(reportText).toContain("0.231");
  expect(reportText).toContain("0.173");
  expect(reportText).toContain("-3.44%");
  expect(reportText).toContain("3.44%");
  expect(reportText).toContain("C1 — Normal even endosteal margin");
  expect(reportText).toContain("C2 — Semilunar defects / lacunar resorption");
  expect(reportText).toContain("Panoramic magnification varies horizontally");
  expect(reportText).toContain(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );
  await expect(page.locator("#report svg.nd-chart")).toHaveCount(2);

  // Download and validate all 4 declared artifacts
  const metrics = await downloadStage(page, "metrics");
  expect(metrics.name).toBe("synthetic-opg_mandible_indices.csv");
  expect(metrics.text).toContain("Patient Right (Image Left)");
  expect(metrics.text).toContain("Patient Left (Image Right)");
  expect(metrics.text).toContain("mi_right,");
  expect(metrics.text).toContain("pmi_right,");
  expect(metrics.text).toContain("habets_asymmetry_signed,");
  expect(metrics.text).toContain("mci_right,");
  expect(metrics.text).toContain("C1");
  expect(metrics.text).toContain("C2");

  const profiles = await downloadStage(page, "profiles");
  expect(profiles.name).toBe("synthetic-opg_cortical_profiles.json");
  const profilesJson = JSON.parse(profiles.text);
  expect(profilesJson.schema).toBe("neurodesk-mandible-cortical-profiles-v1");
  expect(profilesJson.profiles.R.samples.length).toBeGreaterThan(40);
  expect(profilesJson.profiles.L.samples.length).toBeGreaterThan(40);
  expect(profilesJson.profiles.R.detectedBand.detected).toBe(true);
  expect(profilesJson.profiles.L.detectedBand.detected).toBe(true);

  const annotated = await downloadStage(page, "annotated");
  expect(annotated.name).toBe("synthetic-opg_annotated.png");
  const png = decode(new Uint8Array(annotated.bytes));
  expect(png.width).toBe(768);
  expect(png.height).toBe(384);
  expect(png.channels).toBe(4);

  const provenance = await downloadStage(page, "provenance");
  expect(provenance.name).toBe("synthetic-opg_provenance.json");
  const record = JSON.parse(provenance.text);
  expect(record.app).toBe("mandible-indices");
  expect(record.results.summary.right.mentalIndex).toBeCloseTo(4.0, 5);
  expect(record.results.summary.left.mentalIndex).toBeCloseTo(3.0, 5);
  expect(record.results.summary.right.pmi).toBeCloseTo(12 / 52, 5);
  expect(record.results.summary.left.pmi).toBeCloseTo(9 / 52, 5);
  expect(record.results.summary.bilateral.habetsSignedPct).toBeCloseTo(-3.4418, 2);
  expect(record.results.mci).toEqual({ R: "C1", L: "C2" });

  // Switch back to Radiograph view and verify stale results clear on autoRefineCortex toggle
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Radiograph", exact: true }).click();
  await page.locator("#autoRefineCortex").check();
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Indices ready · Right MI /, { timeout: 60000 });
  const refinedProv = await downloadStage(page, "provenance");
  const refinedRecord = JSON.parse(refinedProv.text);
  expect(refinedRecord.results.refinement.enabled).toBe(true);
  expect(refinedRecord.results.refinement.R.applied).toBe(true);
  expect(refinedRecord.results.refinement.L.applied).toBe(true);
  expect(refinedRecord.results.summary.right.mentalIndex).toBeGreaterThan(
    refinedRecord.results.summary.left.mentalIndex,
  );
});

test("mutating Klemetti class, calibration, or landmarks clears stale run and collapses Output", async ({ page }) => {
  const sample = syntheticOpgPng();
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  const computeAndAssertOpen = async () => {
    await page.locator("#runButton").click();
    await expect(page.locator("#outputSection")).toHaveAttribute("open", "", { timeout: 60000 });
    await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(4);
  };
  const assertCleared = async () => {
    await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
    await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  };

  // 1. Klemetti Right MCI change clears run
  await computeAndAssertOpen();
  await page.locator("#mciRight").selectOption("C2");
  await assertCleared();

  // 2. Klemetti Left MCI change clears run
  await computeAndAssertOpen();
  await page.locator("#mciLeft").selectOption("C3");
  await assertCleared();

  // 3. Calibration scale change clears run
  await computeAndAssertOpen();
  await page.locator("#calibrationSection > summary").click();
  await page.locator("#pixelsPerMm").fill("2.5");
  await assertCleared();

  // 4. Landmark nudge via keyboard clears run
  await computeAndAssertOpen();
  await page.locator("#canvas").focus();
  await page.keyboard.press("ArrowRight");
  await assertCleared();

  // 5. Place defaults clears run
  await computeAndAssertOpen();
  await page.locator("#defaultLandmarksBtn").click();
  await assertCleared();
});

test("neurodeskAutomation runs analyze with custom parameters and downloads verified artifacts", async ({ page }) => {
  const sample = syntheticOpgPng();
  await page.goto("./");
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });

  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        autoRefineCortex: false,
        pixelsPerMm: 3.0,
        mciRight: "C1",
        mciLeft: "C3",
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
    "annotated",
    "metrics",
    "profiles",
    "provenance",
  ]);
  expect(report.provenance.results.summary.right.mentalIndex).toBeCloseTo(4.0, 5);
  expect(report.provenance.results.summary.left.mentalIndex).toBeCloseTo(3.0, 5);
  expect(report.provenance.results.mci).toEqual({ R: "C1", L: "C3" });

  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "metrics" }),
  );
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(report.artifacts.metrics.sha256);
});
