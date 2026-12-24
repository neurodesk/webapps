import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
// End-to-end workflow tests for Bitewing Contact Overlap against the production build:
// real pinned synthetic example loading, exact overlap oracle (open / 1.2 mm moderate /
// 2.4 mm severe + radiopacity boost confirmation), views & report, all 3 downloads,
// notation conversion, ruler calibration, keyboard nudging, and WebMCP automation.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { decode } from "fast-png";
import { syntheticBitewingPng } from "../test/offline.mjs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = regressionFixtures('bitewing-overlap');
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

test("pinned synthetic bitewing example quantifies exact oracle, views, and all three downloads", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  await page.goto("./");

  await addRegressionFixture(page, example);
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, { timeout: 60000 });
  await expect(page.locator("#pixelsPerMm")).toHaveValue("10");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText(
    "Overlap quantified · 1 open, 1 moderate, 1 severe (max 2.40 mm)",
    { timeout: 60000 },
  );
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);

  // Exercise toolbar views including the structured contact overlap report.
  for (const label of ["Radiograph", "Report"]) {
    await page.locator("nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
  }
  const reportText = await page.locator("#report").innerText();
  expect(reportText).toContain("46–45");
  expect(reportText).toContain("45–44");
  expect(reportText).toContain("16–15");
  expect(reportText).toContain("1.20 mm");
  expect(reportText).toContain("2.40 mm");
  expect(reportText).toContain("confirmed");
  expect(reportText).toContain("Severe overlap QC flag");
  expect(reportText).toContain("App-defined heuristic QC bands");
  expect(reportText).toContain("Sewerin, 1981");
  expect(reportText).not.toMatch(/retake/i);
  expect(reportText).toContain("Research and educational tool only");

  // Download and validate CSV, annotated PNG, and JSON provenance.
  const csv = await downloadRow(page, "Overlap metrics");
  expect(csv.name).toBe("synthetic-bitewing_bitewing_overlap.csv");
  expect(csv.text).toContain("c1,46–45,46–45,lower,local,100,90,10,9,0,0,4,0.4,0,0,open,");
  expect(csv.text).toContain("c2,45–44,45–44,lower,local,100,100,10,10,12,1.2,0,0,12,12,moderate,");
  expect(csv.text).toContain("c3,16–15,16–15,upper,local,110,110,11,11,24,2.4,0,0,21.82,21.82,severe,");

  const annotated = await downloadRow(page, "Annotated radiograph");
  expect(annotated.name).toBe("synthetic-bitewing_annotated.png");
  const png = decode(new Uint8Array(annotated.bytes));
  expect(png.width).toBe(640);
  expect(png.height).toBe(480);
  expect(png.channels).toBe(4);

  const prov = await downloadRow(page, "Provenance report");
  expect(prov.name).toBe("synthetic-bitewing_provenance.json");
  const record = JSON.parse(prov.text);
  expect(record.app).toBe("bitewing-overlap");
  expect(record.calibration.pixelsPerMm).toBe(10);
  expect(record.results.contacts[0].grade).toBe("open");
  expect(record.results.contacts[0].gapPx).toBe(4);
  expect(record.results.contacts[1].grade).toBe("moderate");
  expect(record.results.contacts[1].overlapMm).toBeCloseTo(1.2, 4);
  expect(record.results.contacts[1].radiopacityConfirmed).toBe(true);
  expect(record.results.contacts[2].grade).toBe("severe");
  expect(record.results.contacts[2].overlapMm).toBeCloseTo(2.4, 4);
  expect(record.results.contacts[2].radiopacityConfirmed).toBe(true);
  expect(record.results.summary.severeOverlapFlag).toBe(true);
  expect("retakeRecommended" in record.results.summary).toBe(false);

  // Changing notation, axis mode, or calibration clears stale outputs and collapses Output.
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#notation").selectOption("universal");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(0);
});

test("notation switching, ruler calibration, and keyboard handle nudging update results", async ({ page }) => {
  const sample = syntheticBitewingPng();
  await page.goto("./");
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  // Open Advanced settings, switch to Universal notation and Two-point calibration bar
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#notation").selectOption("universal");
  await expect(page.locator("#activeContact")).toContainText("30–29");
  await page.locator("#calibrationMode").selectOption("ruler");
  await page.locator("#axisMode").selectOption("horizontal");

  // Nudge c1's A_RIGHT handle right by 5 px (closing the 4 px gap into a 1 px minimal overlap!)
  await page.locator("#activeContact").selectOption("c1");
  await page.locator("#activeLandmark").selectOption("aRight");
  await page.locator("#canvas").focus();
  await page.keyboard.press("Shift+ArrowRight");

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Overlap quantified", { timeout: 60000 });
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Report", exact: true }).click();
  const reportText = await page.locator("#report").innerText();
  expect(reportText).toContain("30–29 (FDI 46–45)");
  expect(reportText).toContain("Minimal");
  expect(reportText).toContain("ruler");
});

test("neurodeskAutomation preserves example 10 px/mm scale, accepts contactsJson, and downloads verified artifacts", async ({ page }) => {
  const sample = syntheticBitewingPng();
  await page.goto("./");
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });

  // Omit pixelsPerMm so the loaded example's 10 px/mm calibration must be preserved.
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        notation: "palmer",
        axisMode: "local",
        calibrationMode: "auto",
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
    "provenance",
  ]);
  expect(report.provenance.calibration.pixelsPerMm).toBe(10);
  expect(report.provenance.notation).toBe("palmer");
  expect(report.provenance.results.contacts[0].pairLabel).toBe("LR6–LR5");
  expect(report.provenance.results.contacts[1].overlapMm).toBeCloseTo(1.2, 4);
  expect(report.provenance.results.contacts[2].overlapMm).toBeCloseTo(2.4, 4);
  expect(report.provenance.results.summary.severeOverlapFlag).toBe(true);

  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "metrics" }),
  );
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(report.artifacts.metrics.sha256);

  // Supply explicit contact coordinates via contactsJson in batch automation.
  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        notation: "fdi",
        axisMode: "horizontal",
        calibrationMode: "auto",
        contactsJson: JSON.stringify([
          {
            id: "batch1",
            toothA: 46,
            toothB: 45,
            aLeft: [100, 200],
            aRight: [200, 200],
            bLeft: [180, 200],
            bRight: [280, 200],
          },
        ]),
      },
    });
  });

  await expect
    .poll(
      () => page.evaluate(async () => (await globalThis.neurodeskAutomation.dispatch("snapshot")).state),
      { timeout: 60000 },
    )
    .toMatch(/succeeded|failed/);

  const customSnapshot = await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("snapshot"));
  expect(customSnapshot.error?.message ?? null).toBeNull();
  expect(customSnapshot.report.provenance.results.contacts).toHaveLength(1);
  expect(customSnapshot.report.provenance.results.contacts[0].id).toBe("batch1");
  expect(customSnapshot.report.provenance.results.contacts[0].overlapPx).toBe(20);
  expect(customSnapshot.report.provenance.results.contacts[0].overlapMm).toBeCloseTo(2.0, 4);
  expect(customSnapshot.report.provenance.results.contacts[0].grade).toBe("severe");
});
