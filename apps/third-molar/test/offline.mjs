import { uploadFiles } from '../../../test-utils/upload-only.mjs';
import { pinnedDentalGzip } from '../../../test-utils/dental-offline.mjs';
import { generateThirdMolarCbctPhantom } from "@neurodesk/dental-core/phantoms3d";
// Offline desktop verification for Third Molar Risk: uploads a generated
// synthetic impacted third molar CBCT phantom through the UI and validates exports.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";
import examples from "../../../test/example-fixtures/third-molar.json" with { type: "json" };

export async function syntheticThirdMolar() {
  const phantom = await generateThirdMolarCbctPhantom();
  return {
    name: examples[0].files[0].name,
    mimeType: "application/gzip",
    buffer: pinnedDentalGzip(phantom.niiGz, examples[0].files[0]),
  };
}

export async function uploadFixture(page) {
  await uploadFiles(page, [["#imageInput", await syntheticThirdMolar()]]);
}

export async function verifyOffline(page, { download }) {
  await uploadFixture(page);
  await expect(page.locator("#fileInfo")).toContainText(examples[0].files[0].name, {
    timeout: 60000,
  });
  await expect(page.locator("#landmarkStatus")).toContainText("9 / 9 landmarks · 4 canal pts", {
    timeout: 60000,
  });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Analysis complete · FDI #48 /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const pngFile = await download(row("Annotated M3/IAN 3-panel view"));
  assert.equal(pngFile.filename, "third-molar-risk.png");
  const img = decode(new Uint8Array(pngFile.bytes));
  assert.ok(img.width >= 600 && img.height >= 400);
}
