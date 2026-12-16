// Offline desktop verification for CBCT-to-Ceph: feeds the deterministic synthetic
// CBCT skull phantom through the UI, runs cephalogram synthesis, and validates
// downloaded annotated PNG, raw DRR PNG, JSON report, and CSV metrics.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";
import { generateSkullCbctPhantom } from "@neurodesk/dental-core";

let cachedSample = null;
export async function syntheticSkullCbct() {
  if (!cachedSample) {
    const phantom = await generateSkullCbctPhantom();
    cachedSample = {
      name: "synthetic-cbct-skull.nii.gz",
      mimeType: "application/gzip",
      buffer: Buffer.from(phantom.bytes),
      phantom,
    };
  }
  return cachedSample;
}

export async function uploadFixture(page) {
  const sample = await syntheticSkullCbct();
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-cbct-skull.nii.gz", {
    timeout: 60000,
  });
}

export async function verifyOffline(page, { download }) {
  await uploadFixture(page);
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Cephalogram ready · /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const annotated = await download(row("Annotated cephalogram PNG"));
  assert.equal(annotated.filename, "cbct-ceph-annotated.png");
  const annotatedImg = decode(new Uint8Array(annotated.bytes));
  assert.ok(annotatedImg.width > 100 && annotatedImg.height > 100);

  const raw = await download(row("Raw DRR PNG"));
  assert.equal(raw.filename, "cbct-ceph-raw.png");
  const rawImg = decode(new Uint8Array(raw.bytes));
  assert.ok(rawImg.width > 100 && rawImg.height > 100);

  const report = await download(row("Geometry & provenance"));
  assert.equal(report.filename, "cbct-ceph-report.json");
  const parsed = JSON.parse(report.bytes.toString("utf8"));
  assert.equal(parsed.app, "cbct-ceph");
  assert.ok(parsed.results.magnificationFactor > 1.09);

  const csv = await download(row("Geometry summary"));
  assert.equal(csv.filename, "cbct-ceph-metrics.csv");
  assert.match(csv.bytes.toString("utf8"), /midplane_mm_per_px/);
}
