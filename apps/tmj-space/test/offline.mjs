import { uploadFiles } from '../../../test-utils/upload-only.mjs';
import { pinnedDentalGzip } from '../../../test-utils/dental-offline.mjs';
import examples from "../../../test/example-fixtures/tmj-space.json" with { type: "json" };
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";
import { generateTmjCbctPhantom } from "@neurodesk/dental-core/phantoms3d";

let cached = null;

export async function syntheticTmjNiftiGz() {
  if (!cached) {
    const phantom = await generateTmjCbctPhantom();
    cached = {
      name: "synthetic-cbct-tmj.nii.gz",
      mimeType: "application/gzip",
      buffer: pinnedDentalGzip(phantom.niiGz, examples[0].files[0]),
      groundTruth: phantom.groundTruth,
    };
  }
  return cached;
}

export async function uploadFixture(page) {
  await uploadFiles(page, [["#imageInput", await syntheticTmjNiftiGz()]]);
}

export async function verifyOffline(page, { download }) {
  await uploadFixture(page);
  await expect(page.locator("#fileInfo")).toContainText(examples[0].files[0].name, {
    timeout: 60000,
  });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Measured · R AJS /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const pngFile = await download(row("Annotated multi-panel TMJ"));
  assert.equal(pngFile.filename, "tmj-joint-space.png");
  const decoded = decode(new Uint8Array(pngFile.bytes));
  assert.equal(decoded.width, 1200);
}
