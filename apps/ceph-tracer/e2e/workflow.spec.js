import { regressionFixtures, addRegressionFixture } from '../../../test-utils/example-fixtures.mjs';
// End-to-end workflow tests for Ceph Tracer against the production build:
// real pinned synthetic cephalogram example loading, multi-school analysis,
// Report/Original/Overlay views, interactive landmark B movement confirming
// SNB & ANB change, uncalibrated px preservation, all 4 downloads, and WebMCP automation.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "fast-png";
import { syntheticCephPng } from "../test/offline.mjs";

const examples = [...regressionFixtures('ceph-tracer'), ...JSON.parse(
  readFileSync(new URL("../examples.json", import.meta.url), "utf8"),
)];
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

test("real pinned synthetic example computes all 6 schools, updates SNB/ANB when landmark B moves, and downloads verified CSV + JSON + PNG", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  await page.goto("./");

  await addRegressionFixture(page, example);
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, {
    timeout: 60000,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Analysis complete · SNA /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(4);

  // Switch through Original, Overlay, and Report views
  for (const label of ["Original", "Overlay", "Report"]) {
    await page.locator("nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
  }

  const reportText = await page.locator("#report").innerText();
  expect(reportText).toContain("SNA (Maxillary prognathism)");
  expect(reportText).toContain("SNB (Mandibular prognathism)");
  expect(reportText).toContain("ANB (SNA − SNB)");
  expect(reportText).toContain("Facial Angle (N–Pg to FH)");
  expect(reportText).toContain("FMIA (180° − FMA − IMPA)");
  expect(reportText).toContain("Effective Midfacial Length (Co–A, medium-face composite)");
  expect(reportText).toContain("Effective Mandibular Length (Co–Gn, medium-face composite)");
  expect(reportText).toContain("Maxillomandibular Differential (Co–Gn − Co–A, medium-face composite)");
  expect(reportText).toContain("N-Perp to Point A");
  expect(reportText).toContain("Saddle Angle (N–S–Ar)");
  expect(reportText).toContain("Cranial Base Angle (N–S–Ba)");
  expect(reportText).toContain("Wits Appraisal (AO–BO on OP, pooled adult)");
  expect(reportText).toContain("pooled adult approximations");
  expect(reportText).toContain(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );

  // Download and verify all 4 artifacts
  const csv = await downloadRow(page, "Cephalometric metrics");
  expect(csv.name).toBe("synthetic-lateral-ceph-t1_ceph_metrics.csv");
  expect(csv.text).toContain("sna,SNA (Maxillary prognathism),Steiner,");
  expect(csv.text).toContain("snb,SNB (Mandibular prognathism),Steiner,");
  expect(csv.text).toContain("anb,ANB (SNA − SNB),Steiner,");
  expect(csv.text).toContain("co_a,");
  expect(csv.text).toContain("co_gn,");
  expect(csv.text).toContain("mm_diff,");
  expect(csv.text).toContain("saddle_angle,Saddle Angle (N–S–Ar),Jarabak,");
  expect(csv.text).toContain("cranial_base_angle,Cranial Base Angle (N–S–Ba),Jarabak,");
  expect(csv.text).toContain("wits,");
  expect(csv.text).toContain(",mm,");

  const lmFile = await downloadRow(page, "Traced landmarks");
  expect(lmFile.name).toBe("synthetic-lateral-ceph-t1_landmarks.json");
  const lmBefore = JSON.parse(lmFile.text);
  expect(Object.keys(lmBefore.landmarks)).toHaveLength(21);
  expect(lmBefore.calibration.pixelsPerMm).toBe(2);

  const pngFile = await downloadRow(page, "Annotated cephalogram");
  expect(pngFile.name).toBe("synthetic-lateral-ceph-t1_annotated.png");
  const decodedPng = decode(new Uint8Array(pngFile.bytes));
  expect(decodedPng.width).toBe(512);
  expect(decodedPng.height).toBe(512);
  expect(decodedPng.channels).toBe(4);

  const provBefore = await downloadRow(page, "Provenance report");
  expect(provBefore.name).toBe("synthetic-lateral-ceph-t1_provenance.json");
  const recBefore = JSON.parse(provBefore.text);
  expect(recBefore.app).toBe("ceph-tracer");
  expect(recBefore.results.calibrated).toBe(true);
  const snbBefore = recBefore.results.summary.snb;
  const anbBefore = recBefore.results.summary.anb;

  // Move landmark B posteriorly using active landmark selection + keyboard nudging on Overlay view
  await page.locator("nd-viewer-toolbar").getByRole("button", { name: "Overlay", exact: true }).click();
  await page.locator("#activeLandmark").selectOption("B");
  await page.locator("#canvas").focus();
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Shift+ArrowLeft");
  }
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");

  // Re-compute analysis and verify SNB decreased and ANB increased
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Analysis complete · SNA /, {
    timeout: 60000,
  });

  const provAfter = await downloadRow(page, "Provenance report");
  const recAfter = JSON.parse(provAfter.text);
  expect(recAfter.landmarks.B.xPx).toBeLessThan(lmBefore.landmarks.B.xPx - 20);
  expect(recAfter.results.summary.snb).toBeLessThan(snbBefore - 4);
  expect(recAfter.results.summary.anb).toBeGreaterThan(anbBefore + 4);
  expect(recAfter.results.summary.skeletalClass).toBe("Class II");

  // Setting pixelsPerMm = 0 clears stale output and leaves linear measures in px without fabricating mm
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#pixelsPerMm").fill("0");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("uncalibrated px");

  const uncalCsv = await downloadRow(page, "Cephalometric metrics");
  expect(uncalCsv.text).toContain(",px,");
  expect(uncalCsv.text).toContain("uncalibrated-px");
  expect(uncalCsv.text).not.toContain(",mm,");
});

test("neurodeskAutomation runs analyze with custom parameters and downloads verified artifacts", async ({ page }) => {
  const sample = syntheticCephPng();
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
        preset: "tweed",
        knownMm: 50,
        rulerP1: [430, 50],
        rulerP2: [430, 150],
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
  expect(Object.keys(report.artifacts).sort()).toEqual([
    "annotated",
    "landmarks",
    "metrics",
    "provenance",
  ]);
  expect(report.provenance.calibration.kind).toBe("ruler");
  expect(report.provenance.calibration.pixelsPerMm).toBeCloseTo(2.0, 2);
  expect(report.provenance.results.measures.map((m) => m.id)).toEqual(["fma", "impa", "fmia"]);

  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "metrics" }),
  );
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(report.artifacts.metrics.sha256);
});

test("Aariz clinical example auto-applies 10 px/mm calibration and preserves it across Reset landmarks", async ({ page }) => {
  const clinical = examples.find((e) => e.id.startsWith("aariz-clinical-"));
  const file = clinical.files[0];
  const cacheDir = join(process.env.TMPDIR || tmpdir(), "ceph-ai-e2e-cache");
  mkdirSync(cacheDir, { recursive: true });
  const cachePath = join(cacheDir, file.sha256);
  if (!existsSync(cachePath)) {
    const resp = await fetch(file.url);
    expect(resp.ok).toBe(true);
    writeFileSync(cachePath, Buffer.from(await resp.arrayBuffer()));
  }
  const bytes = readFileSync(cachePath);
  expect(sha256(bytes)).toBe(file.sha256);

  await page.context().route(file.url, (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/png",
      headers: { "access-control-allow-origin": "*" },
      body: bytes,
    }),
  );

  await page.goto("./");
  const picker = page.getByRole("combobox", { name: "Input", exact: true });
  await picker.selectOption(clinical.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", { timeout: 30000 });
  await expect(page.locator("#fileInfo")).toContainText("10.0 px/mm (Aariz clinical)");
  await expect(page.locator("#pixelsPerMm")).toHaveValue("10");

  await page.locator("#resetLandmarksBtn").click();
  await expect(page.locator("#pixelsPerMm")).toHaveValue("10");
  await expect(page.locator("#fileInfo")).toContainText("10.0 px/mm (Aariz clinical)");
});
