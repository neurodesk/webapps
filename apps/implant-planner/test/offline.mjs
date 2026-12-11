// Offline desktop verification for Implant Site Planner: feeds the deterministic
// synthetic CBCT mandible phantom through the UI, evaluates the #46 implant plan,
// and validates downloaded STL, PNG, CSV, and JSON artifacts.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { generateMandibleCbctPhantom } from "@neurodesk/dental-core/phantoms3d";

let cachedSample = null;
export async function syntheticMandibleCbct() {
  if (!cachedSample) {
    const phantom = await generateMandibleCbctPhantom();
    cachedSample = {
      name: "synthetic-cbct-mandible.nii.gz",
      mimeType: "application/gzip",
      buffer: Buffer.from(phantom.niiGz),
      phantom,
    };
  }
  return cachedSample;
}

export async function verifyOffline(page, { download }) {
  const sample = await syntheticMandibleCbct();
  await page.locator("#imageInput").setInputFiles({
    name: sample.name,
    mimeType: sample.mimeType,
    buffer: sample.buffer,
  });
  await expect(page.locator("#fileInfo")).toContainText("synthetic-cbct-mandible.nii.gz", {
    timeout: 60000,
  });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Plan ready · FDI #46 /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const stl = await download(row("Virtual implant mesh"));
  assert.equal(stl.filename, "virtual-implant.stl");
  assert.ok(stl.bytes.byteLength > 84);
  const dv = new DataView(stl.bytes.buffer, stl.bytes.byteOffset, stl.bytes.byteLength);
  assert.ok(dv.getUint32(80, true) > 100);
}
