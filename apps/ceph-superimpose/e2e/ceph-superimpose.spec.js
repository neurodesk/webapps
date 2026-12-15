// End-to-end workflow tests for Ceph Superimpose against the production build:
// pinned dual-file synthetic example loading, Kabsch registration recovery (-5.0 deg, < 0.05 mm RMS),
// all 4 overlay modes + Report view, Flicker toggle & Wipe/Opacity controls, interactive landmark
// editing updating results, strict phantom guard, uncalibrated px mode, all 3 verified artifact
// downloads, and WebMCP neurodeskAutomation contract.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { decode } from "fast-png";
import { syntheticSerialCephPair } from "../test/offline.mjs";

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

test("pinned dual-file example runs cranial-base Kabsch + Pancherz SO, switches all overlay modes, edits landmarks, and exports verified PNG + JSON + CSV", async ({ page }) => {
  test.setTimeout(120000);
  const example = examples[0];
  await page.goto("./");

  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("#t1FileInfo")).toContainText("synthetic-ceph-t1.png", {
    timeout: 60000,
  });
  await expect(page.locator("#t2FileInfo")).toContainText("synthetic-ceph-t2.png", {
    timeout: 60000,
  });
  await expect(page.locator("#runButton")).toBeEnabled();

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Superimposition complete · /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");
  await expect(page.locator("#resultList .nd-volume-toggle")).toHaveCount(3);

  // Exercise all 4 visual overlay modes + Flicker toggle + Report view
  for (const label of ["Blend", "Flicker", "Split wipe", "Vectors", "Report"]) {
    await page.locator("nd-viewer-toolbar").getByRole("button", { name: label, exact: true }).click();
  }

  const reportText = await page.locator("#report").innerText();
  expect(reportText).toContain("Cranial-base landmark Kabsch (S, N, Se, AW)");
  expect(reportText).toContain("Maxillary base (A/OLp)");
  expect(reportText).toContain("Mandibular base (Pg/OLp)");
  expect(reportText).toContain("Overjet ((U1−L1)/OLp)");
  expect(reportText).toContain("Skeletal vs dental decomposition");
  expect(reportText).toContain("SNA");
  expect(reportText).toContain("IMPA (L1–GoMe)");
  expect(reportText).toContain(
    "Research and educational tool only; not a medical device or clinical diagnosis.",
  );

  // Download and validate all 3 frozen artifacts
  const pngFile = await downloadRow(page, "Superimposition overlay");
  expect(pngFile.name).toBe("ceph-superimpose-overlay.png");
  const decodedPng = decode(new Uint8Array(pngFile.bytes));
  expect(decodedPng.width).toBe(640);
  expect(decodedPng.height).toBe(600);
  expect(decodedPng.channels).toBe(4);

  const reportFile = await downloadRow(page, "Superimposition report");
  expect(reportFile.name).toBe("ceph-superimpose-report.json");
  const reportBefore = JSON.parse(reportFile.text);
  expect(reportBefore.app).toBe("ceph-superimpose");
  expect(reportBefore.results.calibrated).toBe(true);
  expect(reportBefore.results.facing).toBe("right");
  expect(reportBefore.results.registration.rotationDeg).toBeCloseTo(-5.0, 1);
  expect(reportBefore.results.registration.rms).toBeLessThan(0.05);
  const ojBefore = reportBefore.results.pancherz.measures.find((m) => m.id === "overjet").delta;
  expect(ojBefore).toBeCloseTo(-3.0, 1);

  const csvFile = await downloadRow(page, "Pancherz & displacements");
  expect(csvFile.name).toBe("ceph-superimpose-pancherz.csv");
  expect(csvFile.text).toContain("pancherz,a_olp,");
  expect(csvFile.text).toContain("pancherz,pg_olp,");
  expect(csvFile.text).toContain("pancherz,overjet,");
  expect(csvFile.text).toContain("decomposition,overjet_decomposition_skeletal,");
  expect(csvFile.text).toContain("angular,anb,");
  expect(csvFile.text).toContain("landmark,Pg,");
  expect(csvFile.text).toContain(",mm,calibrated-mm,");

  // Exercise Flicker button and edit T2 landmark U1 via keyboard nudge
  await page.locator("#flickerBtn").click();
  await expect(page.locator("#flickerBtn")).toHaveText("Flicker: T2");
  await page.locator("#activeTimepoint").selectOption("t2");
  await page.locator("#activeLandmark").selectOption("U1");
  await page.locator("#canvas").focus();
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Shift+ArrowRight");
  }
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Superimposition complete · /);
  const reportAfter = JSON.parse((await downloadRow(page, "Superimposition report")).text);
  const ojAfter = reportAfter.results.pancherz.measures.find((m) => m.id === "overjet").delta;
  expect(ojAfter).toBeGreaterThan(ojBefore + 5);

  // Setting scales to 0 preserves uncalibrated px without fabricating mm
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#pxPerMmT1").fill("0");
  await page.locator("#pxPerMmT2").fill("0");
  await expect(page.locator("#outputSection")).not.toHaveAttribute("open", "");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("px");

  const uncalCsv = await downloadRow(page, "Pancherz & displacements");
  expect(uncalCsv.text).toContain(",px,uncalibrated-px,");
  expect(uncalCsv.text).not.toContain(",mm,");
});

test("strict phantom guard does NOT apply synthetic truth landmarks/calibration when filename differs", async ({ page }) => {
  const pair = syntheticSerialCephPair();
  await page.goto("./");

  await page.locator("#t1Input").setInputFiles({
    name: "renamed-t1.png",
    mimeType: pair.t1.mimeType,
    buffer: pair.t1.buffer,
  });
  await expect(page.locator("#t1FileInfo")).toContainText("uncalibrated (px)");
  await page.locator("#advancedSettings > summary").click();
  await expect(page.locator("#pxPerMmT1")).toHaveValue("0");
});

test("neurodeskAutomation runs superimpose with baseline+followup inputs and downloads checksum-verified artifacts", async ({ page }) => {
  const pair = syntheticSerialCephPair();
  await page.goto("./");

  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: pair.t1.name,
    mimeType: pair.t1.mimeType,
    buffer: pair.t1.buffer,
  });
  await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("adopt", { role: "baseline" }));

  await page.locator("#neurodesk-input-transfer").setInputFiles({
    name: pair.t2.name,
    mimeType: pair.t2.mimeType,
    buffer: pair.t2.buffer,
  });
  await page.evaluate(async () => {
    await globalThis.neurodeskAutomation.dispatch("adopt", { role: "followup" });
    await globalThis.neurodeskAutomation.dispatch("start", {
      parameters: {
        method: "sn-at-sella",
        pxPerMmT1: 3,
        pxPerMmT2: 3,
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
  expect(Object.keys(report.artifacts).sort()).toEqual(["overlay", "pancherz", "provenance"]);
  expect(report.provenance.results.registration.method).toBe("sn-at-sella");
  expect(report.provenance.results.registration.rotationDeg).toBeCloseTo(-5.0, 1);

  const dlPromise = page.waitForEvent("download");
  await page.evaluate(() =>
    globalThis.neurodeskAutomation.dispatch("download", { artifactId: "pancherz" }),
  );
  const dlBytes = readFileSync(await (await dlPromise).path());
  expect(sha256(dlBytes)).toBe(report.artifacts.pancherz.sha256);
});
