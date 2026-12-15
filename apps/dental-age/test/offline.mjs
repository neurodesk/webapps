// Offline verification for Dental Age: feeds the deterministic synthetic pediatric OPG
// phantom through the UI, runs estimation, and validates downloaded annotated PNG,
// JSON report, and per-tooth CSV outputs.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";
import { generatePediatricOpgPhantom } from "@neurodesk/dental-core";

export function syntheticPediatricOpgPng() {
  const phantom = generatePediatricOpgPhantom();
  return {
    name: phantom.filename,
    mimeType: "image/png",
    buffer: Buffer.from(phantom.pngBytes),
    phantom,
  };
}

export async function verifyOffline(page, { download }) {
  const sample = syntheticPediatricOpgPng();
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-pediatric-opg.png", {
    timeout: 60000,
  });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(
    /^Dental age ready · Willems 9\.06 y · Cameriere 10\.40 y/,
    { timeout: 60000 },
  );
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (stage) => `#resultList .nd-volume-toggle[data-stage="${stage}"] .nd-download-btn`;

  const annotated = await download(row("annotated"));
  assert.equal(annotated.filename, "dental-age-annotated.png");
  const decodedAnnotated = decode(new Uint8Array(annotated.bytes));
  assert.equal(decodedAnnotated.width, 840);
  assert.equal(decodedAnnotated.height, 420);

  const reportDl = await download(row("summary"));
  assert.equal(reportDl.filename, "dental-age-report.json");
  const report = JSON.parse(reportDl.bytes.toString("utf8"));
  assert.equal(report.app, "dental-age");
  assert.equal(report.results.willems.ageYears, 9.06);
  assert.ok(Math.abs(report.results.cameriere.ageYears - 10.4045) < 0.002);
  assert.equal(report.results.cameriere.variables.N0, 3);
  assert.equal(report.results.residuals.willemsMinusChronologicalYears, -0.44);

  const teethDl = await download(row("teeth"));
  assert.equal(teethDl.filename, "dental-age-teeth.csv");
  const csvText = teethDl.bytes.toString("utf8");
  assert.match(csvText, /31,24,LL1,Central incisor,1,H,2\.19/);
  assert.match(csvText, /35,20,LL5,Second premolar,1,E,0\.33,false,72,18,0\.25,false/);

  return {
    filename: reportDl.filename,
    willemsAgeYears: report.results.willems.ageYears,
    cameriereAgeYears: report.results.cameriere.ageYears,
  };
}
