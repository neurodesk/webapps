// Offline desktop verification for Ceph Superimpose: feeds the deterministic synthetic
// T1/T2 cephalogram pair through #t1Input and #t2Input, runs cranial-base superimposition,
// and validates downloaded overlay PNG, report JSON, and Pancherz CSV.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";
import { generateSerialCephPairPhantom } from "@neurodesk/dental-core";

export function syntheticSerialCephPair() {
  const phantom = generateSerialCephPairPhantom();
  return {
    t1: {
      name: phantom.t1.filename,
      mimeType: "image/png",
      buffer: Buffer.from(phantom.t1.pngBytes),
      width: phantom.t1.width,
      height: phantom.t1.height,
    },
    t2: {
      name: phantom.t2.filename,
      mimeType: "image/png",
      buffer: Buffer.from(phantom.t2.pngBytes),
      width: phantom.t2.width,
      height: phantom.t2.height,
    },
    phantom,
  };
}

export async function uploadFixture(page) {
  const pair = syntheticSerialCephPair();
  await page.locator("#t1Input").setInputFiles({
    name: pair.t1.name,
    mimeType: pair.t1.mimeType,
    buffer: pair.t1.buffer,
  });
  await expect(page.locator("#t1FileInfo")).toContainText("synthetic-ceph-t1.png", {
    timeout: 60000,
  });

  await page.locator("#t2Input").setInputFiles({
    name: pair.t2.name,
    mimeType: pair.t2.mimeType,
    buffer: pair.t2.buffer,
  });
  await expect(page.locator("#t2FileInfo")).toContainText("synthetic-ceph-t2.png", {
    timeout: 60000,
  });
  return pair;
}

export async function verifyOffline(page, { download }) {
  const pair = await uploadFixture(page);
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Superimposition complete · /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const overlay = await download(row("Superimposition overlay"));
  assert.equal(overlay.filename, "ceph-superimpose-overlay.png");
  const png = decode(new Uint8Array(overlay.bytes));
  assert.equal(png.width, pair.t1.width);
  assert.equal(png.height, pair.t1.height);

  const report = await download(row("Superimposition report"));
  assert.equal(report.filename, "ceph-superimpose-report.json");
  const json = JSON.parse(report.bytes.toString("utf8"));
  assert.equal(json.app, "ceph-superimpose");
  assert.equal(json.results.calibrated, true);
  assert.ok(Math.abs(json.results.registration.rotationDeg - -5.0) < 0.05);
  assert.ok(json.results.registration.rms < 0.05);

  const pancherz = await download(row("Pancherz & displacements"));
  assert.equal(pancherz.filename, "ceph-superimpose-pancherz.csv");
  const csvText = pancherz.bytes.toString("utf8");
  assert.match(csvText, /pancherz,a_olp,/);
  assert.match(csvText, /pancherz,pg_olp,/);
  assert.match(csvText, /pancherz,overjet,/);
  assert.match(csvText, /angular,sna,/);

  return {
    filename: report.filename,
    rotationDeg: json.results.registration.rotationDeg,
    rms: json.results.registration.rms,
  };
}
