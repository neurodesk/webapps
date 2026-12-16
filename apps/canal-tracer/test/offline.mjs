import { uploadFiles } from '../../../test-utils/upload-only.mjs';
import { pinnedDentalGzip } from '../../../test-utils/dental-offline.mjs';
import examples from "../../../test/example-fixtures/canal-tracer.json" with { type: "json" };
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";
import { generateMandibleCbctPhantom } from "@neurodesk/dental-core/phantoms3d";
import { decodeNiftiVolume } from "@neurodesk/dental-core/volume3d";
import { VERIFIED_PHANTOM } from "../src/config.js";

let cachedSample = null;
export async function syntheticMandibleNifti() {
  if (!cachedSample) {
    const phantom = await generateMandibleCbctPhantom();
    cachedSample = {
      name: VERIFIED_PHANTOM.filename,
      mimeType: "application/gzip",
      buffer: pinnedDentalGzip(phantom.niiGz, examples[0].files[0]),
      phantom,
    };
  }
  return cachedSample;
}

export async function uploadFixture(page) {
  await uploadFiles(page, [["#imageInput", await syntheticMandibleNifti()]]);
}

export async function verifyOffline(page, { download }) {
  await uploadFixture(page);
  await expect(page.locator("#fileInfo")).toContainText(examples[0].files[0].name, {
    timeout: 60000,
  });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Canal traced \(right\)/, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const stl = await download(row("Mandibular canal mesh"));
  assert.equal(stl.filename, "mandibular-canal.stl");
  const stlDv = new DataView(stl.bytes.buffer, stl.bytes.byteOffset, stl.bytes.byteLength);
  const tris = stlDv.getUint32(80, true);
  assert.equal(stl.bytes.byteLength, 84 + tris * 50);

  const mask = await download(row("3D canal label mask"));
  assert.equal(mask.filename, "mandibular-canal-mask.nii.gz");
  const decodedMask = await decodeNiftiVolume(new Uint8Array(mask.bytes));
  assert.deepEqual(decodedMask.dims, [96, 88, 64]);

  const png = await download(row("Annotated multiplanar view"));
  assert.equal(png.filename, "mandibular-canal.png");
  const decodedPng = decode(new Uint8Array(png.bytes));
  assert.equal(decodedPng.width, 1200);
  assert.equal(decodedPng.height, 420);

  const csv = await download(row("Centerline & diameter profile"));
  assert.equal(csv.filename, "mandibular-canal.csv");
  assert.match(csv.bytes.toString("utf8"), /^station,side,arc_mm,/);

  const report = await download(row("Canal morphometry report"));
  assert.equal(report.filename, "mandibular-canal.json");
  const json = JSON.parse(report.bytes.toString("utf8"));
  assert.equal(json.app, "canal-tracer");
  assert.ok(json.summary.lengthMm >= 29 && json.summary.lengthMm <= 50);
  assert.ok(Math.abs(json.summary.meanDiameterMm - 3.2) <= 1.0);

  return { filename: stl.filename, summary: json.summary };
}
