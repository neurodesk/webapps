import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
// End-to-end workflow tests for Implant Site Planner against the production build:
// real pinned synthetic CBCT mandible example loading, 10 mm adequate plan evaluation,
// ridge width & clearance readouts, verified STL/PNG/CSV/JSON downloads,
// 14 mm safety margin violation check, and WebMCP automation with custom parameters.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { decode } from "fast-png";
import { generateMandibleCbctPhantom } from "@neurodesk/dental-core/phantoms3d";
import { verifyOffline } from "../test/offline.mjs";
import { selectExample } from "../../../test-utils/load-example.mjs";

const examples = regressionFixtures('implant-planner');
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

test("pinned CBCT mandible example evaluates 8 mm wall-clearance plan, downloads verified STL/PNG/CSV/JSON, and flags 10 mm violation", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  await page.goto("./");

  await addRegressionFixture(page, example);
  await selectExample(page, example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, {
    timeout: 60000,
  });
  await expect(page.locator("#fileInfo")).toContainText("Reference #46 landmarks loaded");
  await expect(page.locator("#lengthMm")).toHaveValue("8");
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Plan ready · FDI #46 /, {
    timeout: 60000,
  });
  await expect(page.locator("#statusText")).toContainText(">= 2.0 mm wall clearance");
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(4);

  // Switch through views to Report and inspect readouts
  for (const label of ["Cross-Section", "Axial", "Plan", "Report"]) {
    await page.locator("nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
  }

  const reportText = await page.locator("#report").innerText();
  expect(reportText).toContain("FDI #46");
  expect(reportText).toContain("Alveolar Ridge Width (1 mm apical to crest)");
  expect(reportText).toContain("Alveolar Ridge Width (3 mm apical to crest)");
  expect(reportText).toContain("Alveolar Ridge Width (5 mm apical to crest)");
  expect(reportText).toContain("Minimum Buccal Residual Bone Wall");
  expect(reportText).toContain("3D Clearance to Superior Canal Wall / Sinus Floor");
  expect(reportText).toContain(">= 2.0 mm wall clearance");
  expect(reportText).not.toContain("Safety margin adequate");
  expect(reportText).toContain("Spray");
  expect(reportText).toContain("not calibrated Hounsfield Units");
  expect(reportText).toContain(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );

  // Download and verify all 4 artifacts
  const stl = await downloadRow(page, "Virtual implant mesh");
  expect(stl.name).toBe("virtual-implant.stl");
  expect(stl.bytes.byteLength).toBeGreaterThan(84);
  const triCount = stl.bytes.readUInt32LE(80);
  expect(triCount).toBeGreaterThan(100);
  expect(stl.bytes.byteLength).toBe(84 + triCount * 50);

  const png = await downloadRow(page, "Annotated axial & cross-section");
  expect(png.name).toBe("implant-plan.png");
  const decodedPng = decode(new Uint8Array(png.bytes));
  expect(decodedPng.width).toBe(1024);
  expect(decodedPng.height).toBe(560);
  expect(decodedPng.channels).toBe(4);

  const csv = await downloadRow(page, "Planning geometry & clearance");
  expect(csv.name).toBe("implant-plan.csv");
  expect(csv.text).toContain("ridge_width_1mm,");
  expect(csv.text).toContain("ridge_width_3mm,");
  expect(csv.text).toContain("ridge_width_5mm,");
  expect(csv.text).toContain("hazard_clearance_3d,");
  expect(csv.text).toContain(">= 2.0 mm wall clearance");

  const jsonFile = await downloadRow(page, "Implant plan & provenance");
  expect(jsonFile.name).toBe("implant-plan.json");
  const planDoc = JSON.parse(jsonFile.text);
  expect(planDoc.app).toBe("implant-planner");
  expect(planDoc.results.summary.clearanceMm).toBeGreaterThan(2.0);
  expect(planDoc.results.summary.clearanceStatus).toBe("adequate");
  expect(planDoc.results.summary.clearanceLabel).toBe(">= 2.0 mm wall clearance");
  expect(planDoc.results.summary.width3Mm).toBeGreaterThan(6.0);
  expect(planDoc.results.summary.width3Mm).toBeLessThan(9.0);
  expect(planDoc.results.summary.ridgeHeightMm).toBeLessThan(13.0);
  expect(planDoc.results.greyValues.calibratedHu).toBe(false);

  // Change implant length to 10 mm -> stale output clears -> re-evaluate -> < 1.0 mm violation
  await page.locator("#lengthMm").fill("10");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("< 1.0 mm wall clearance / contact", {
    timeout: 60000,
  });

  const jsonAfter = await downloadRow(page, "Implant plan & provenance");
  const planAfter = JSON.parse(jsonAfter.text);
  expect(planAfter.results.summary.clearanceMm).toBeLessThan(1.0);
  expect(planAfter.results.summary.clearanceStatus).toBe("violation");
  expect(planAfter.results.summary.safetyMarginMet).toBe(false);
});

test("neurodeskAutomation runs plan with explicit crestMmJson, canal centerline + hazardRadiusMm, and downloads verified artifacts", async ({ page }) => {
  const built = await generateMandibleCbctPhantom();
  const buf = Buffer.from(built.niiGz);
  await page.goto("./");

  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: "custom-mandible.nii.gz",
    mimeType: "application/gzip",
    buffer: buf,
  });

  const crestJson = JSON.stringify(built.groundTruth.implantCrestMm);
  const hazardJson = JSON.stringify(built.groundTruth.implantCanalMm);

  await page.evaluate(
    async ({ crestMmJson, hazardMmJson }) => {
      await globalThis.neurodeskAutomation.dispatch("adopt", { role: "image" });
      await globalThis.neurodeskAutomation.dispatch("start", {
        parameters: {
          toothFdi: "46",
          diameterMm: 4.1,
          lengthMm: 8.0,
          buccolingualTiltDeg: 0,
          mesiodistalTiltDeg: 0,
          hazardRadiusMm: 1.6,
          crestMmJson,
          hazardMmJson,
        },
      });
    },
    { crestMmJson: crestJson, hazardMmJson: hazardJson },
  );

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
  expect(Object.keys(report.artifacts).sort()).toEqual([
    "annotated",
    "metrics",
    "plan",
    "stl",
  ]);
  expect(report.provenance.results.summary.clearanceStatus).toBe("adequate");
  expect(report.provenance.results.summary.clearanceMm).toBeGreaterThan(2.0);
  expect(report.provenance.results.clearance.centerlineMode).toBe(true);

  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "stl" }),
  );
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(report.artifacts.stl.sha256);
});

test("interactive click placement of Crest Entry and Superior Canal Wall / Sinus Floor on a non-example CBCT evaluates cleanly", async ({ page }) => {
  const built = await generateMandibleCbctPhantom();
  const buf = Buffer.from(built.niiGz);
  await page.goto("./");

  await page.locator("#imageInput").setInputFiles({
    name: "interactive-user-cbct.nii.gz",
    mimeType: "application/gzip",
    buffer: buf,
  });
  await expect(page.locator("#fileInfo")).toContainText("Place crest entry point");

  // Click Axial panel (left half of canvas) to place Crest Entry
  const box = await page.locator("#canvas").boundingBox();
  expect(box).not.toBeNull();
  await page.locator("#clickMode").selectOption("crest");
  await page.mouse.click(box.x + box.width * 0.28, box.y + box.height * 0.42);
  await expect(page.locator("#statusText")).toContainText("Crest entry placed at");

  // Switch to Superior Canal Wall / Sinus Floor mode and click Cross-Section panel (right half of canvas)
  await page.locator("#clickMode").selectOption("hazard");
  await page.mouse.click(box.x + box.width * 0.75, box.y + box.height * 0.68);
  await expect(page.locator("#statusText")).toContainText("Superior canal wall / sinus floor placed at");

  // Evaluate plan and verify 4 output artifacts
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Plan ready · FDI #46 /, { timeout: 60000 });
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(4);
});

test("the desktop offline verifier completes on the bundled example", async ({ page }) => {
  await page.goto("./");
  await verifyOffline(page, {
    download: async (selector) => {
      const pending = page.waitForEvent("download");
      await page.locator(selector).click();
      const file = await pending;
      return { filename: file.suggestedFilename(), bytes: readFileSync(await file.path()) };
    },
  });
});
