import examples from "../examples.json" with { type: "json" };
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
      buffer: Buffer.from(phantom.niiGz),
      groundTruth: phantom.groundTruth,
    };
  }
  return cached;
}

export async function verifyOffline(page, { download }) {
  const [example] = examples;
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 120000,
  });
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, {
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
