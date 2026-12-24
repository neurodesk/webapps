import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
// End-to-end workflow tests for Bone Level against the production build:
// pinned synthetic periapical molar phantom loading, exact 25% / 40% oracle verification,
// all three downloads (CSV, annotated PNG, JSON provenance), notation switching,
// uncalibrated px mode, physiologic allowance & patient age ratio,
// interactive landmark dragging, and WebMCP / neurodeskAutomation execution.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { decode } from "fast-png";
import { syntheticPeriapicalPng } from "../test/offline.mjs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = regressionFixtures('bone-level');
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

test("pinned synthetic example pre-places landmarks, verifies exact 25% / 40% oracle, views, and downloads", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  await page.goto("./");

  await addRegressionFixture(page, example);
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, { timeout: 60000 });
  await expect(page.locator("#pixelsPerMm")).toHaveValue("10");
  await expect(page.locator("#toothFdi")).toHaveValue("46");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Measurement complete · Tooth 46 · M 25.0% · D 40.0%", {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);

  // Exercise toolbar views including Original and structured Report.
  for (const label of ["Original", "Report"]) {
    await page.locator("nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
  }
  const reportText = await page.locator("#report").innerText();
  expect(reportText).toContain("Projected CEJ–crest (root axis)");
  expect(reportText).toContain("Direct CEJ–crest (Euclidean)");
  expect(reportText).toContain("25.0%");
  expect(reportText).toContain("3.50 mm");
  expect(reportText).toContain("40.0%");
  expect(reportText).toContain("5.60 mm");
  expect(reportText).toContain("2018 World Workshop RBL reference band II (15–33%");
  expect(reportText).toContain("2018 World Workshop RBL reference band III–IV (>33%");
  expect(reportText).toContain("Research and educational tool only; not a medical device or clinical diagnosis.");

  // Download and validate all three declared artifacts.
  const csv = await downloadRow(page, "Bone level metrics");
  expect(csv.name).toBe("synthetic-periapical-molar_bone_level.csv");
  expect(csv.text).toContain("mesial,46,46,fdi,schei_bone_loss_percent,25,%");
  expect(csv.text).toContain("mesial,46,46,fdi,cej_to_crest_projected,3.5,mm");
  expect(csv.text).toContain("Projected CEJ–crest (root axis)");
  expect(csv.text).toContain("mesial,46,46,fdi,cej_to_crest_direct_euclidean,3.5,mm");
  expect(csv.text).toContain("Direct CEJ–crest (Euclidean)");
  expect(csv.text).toContain("distal,46,46,fdi,schei_bone_loss_percent,40,%");
  expect(csv.text).toContain("distal,46,46,fdi,cej_to_crest_projected,5.6,mm");

  const annotated = await downloadRow(page, "Annotated radiograph");
  expect(annotated.name).toBe("synthetic-periapical-molar_annotated.png");
  const png = decode(new Uint8Array(annotated.bytes));
  expect(png.width).toBe(512);
  expect(png.height).toBe(512);
  expect(png.channels).toBe(4);

  const prov = await downloadRow(page, "Provenance report");
  expect(prov.name).toBe("synthetic-periapical-molar_provenance.json");
  const record = JSON.parse(prov.text);
  expect(record.app).toBe("bone-level");
  expect(record.results.tooth.fdi).toBe("46");
  expect(record.results.sites.mesial.scheiPercent).toBeCloseTo(25.0, 5);
  expect(record.results.sites.mesial.cejToCrestMm).toBeCloseTo(3.5, 5);
  expect(record.results.sites.distal.scheiPercent).toBeCloseTo(40.0, 5);
  expect(record.results.sites.distal.cejToCrestMm).toBeCloseTo(5.6, 5);
  expect(record.disclaimer).toBe("Research and educational tool only; not a medical device or clinical diagnosis.");
});

test("notation switching, uncalibrated pixel mode, physiologic allowance, and patient age work end to end", async ({ page }) => {
  const sample = syntheticPeriapicalPng();
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  // Switch notation to Palmer -> FDI 46 displays as LR6, canonical FDI stays 46.
  await page.locator("#notation").selectOption("palmer");
  await expect(page.locator("#toothFdi")).toHaveValue("46");
  await expect(page.locator("#landmarkSummary")).toContainText("Tooth LR6");

  // Uncalibrated pixel mode: set pixelsPerMm = 0 -> never fabricate mm!
  await page.locator("#pixelsPerMm").fill("0");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Measurement complete · Tooth LR6 · M 25.0% · D 40.0%");

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Report", exact: true }).click();
  const uncalReport = await page.locator("#report").innerText();
  expect(uncalReport).toContain("Uncalibrated (px only; millimetres not fabricated)");
  expect(uncalReport).toContain("35.0 px (uncalibrated)");
  expect(uncalReport).toContain("56.0 px (uncalibrated)");

  // Re-calibrate to 10 px/mm, open Advanced settings, set 2.0 mm allowance and age 50.
  // Changing scale must immediately clear the stale run and collapse Output.
  await page.locator("#pixelsPerMm").fill("10");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
  await page.locator("#advancedSettings summary").click();
  await page.locator("#physiologicAllowanceMm").fill("2");
  await page.locator("#patientAgeYears").fill("50");
  await page.locator("#runButton").click();
  // Mesial: (3.5 - 2.0)/14.0 = 10.7%, Distal: (5.6 - 2.0)/14.0 = 25.7%
  await expect(page.locator("#statusText")).toContainText("Measurement complete · Tooth LR6 · M 10.7% · D 25.7%");

  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Report", exact: true }).click();
  const adjReport = await page.locator("#report").innerText();
  expect(adjReport).toContain("0.51 (0.25–1.0)");

  // Changing tooth FDI or notation must also clear stale results and collapse Output.
  await page.locator("#toothFdi").selectOption("36");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
});

test("interactive keyboard nudging updates landmark position and changes measured RBL", async ({ page }) => {
  const sample = syntheticPeriapicalPng();
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  // Active landmark defaults to M_CREST; shift+ArrowDown nudges it apically by 5 px (35 -> 40 px = 28.6%).
  await page.locator("#activeLandmark").selectOption("M_CREST");
  await page.locator("#canvas").focus();
  await page.keyboard.press("Shift+ArrowDown");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("M 28.6% · D 40.0%");

  // Reset markers restores the exact 25.0% / 40.0% phantom oracle.
  await page.locator("#resetLandmarksBtn").click();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("M 25.0% · D 40.0%");
});

test("neurodeskAutomation runs measure with custom parameters, downloads verified artifacts, and rejects degenerate apex", async ({ page }) => {
  const sample = syntheticPeriapicalPng();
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
        toothFdi: 46,
        notation: "universal",
        patientAgeYears: 40,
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
  expect(Object.keys(report.artifacts).sort()).toEqual(["annotated", "metrics", "provenance"]);
  expect(report.provenance.results.tooth.active).toBe("30");
  expect(report.provenance.results.tooth.fdi).toBe("46");
  expect(report.provenance.results.sites.mesial.scheiPercent).toBeCloseTo(25.0, 5);
  expect(report.provenance.results.sites.distal.scheiPercent).toBeCloseTo(40.0, 5);
  expect(report.provenance.results.summary.rblAgeRatio.ratio).toBeCloseTo(1.0, 5);

  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "metrics" }),
  );
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(report.artifacts.metrics.sha256);

  // Degenerate CEJ == APEX landmark override must fail cleanly with a validation error.
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        landmarksJson: JSON.stringify({
          M_CEJ: { x: 184, y: 210 },
          M_CREST: { x: 184, y: 245 },
          M_APEX: { x: 184, y: 210 },
        }),
      },
    });
  });
  await expect
    .poll(
      () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
      { timeout: 60000 },
    )
    .toBe("failed");
  const failed = await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("snapshot"));
  expect(failed.error.message).toContain("at least 5 px apart");
});
