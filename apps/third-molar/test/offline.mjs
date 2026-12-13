// Offline desktop verification for Third Molar Risk: loads the bundled
// synthetic impacted third molar CBCT phantom through the UI and validates exports.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";
import examples from "../examples.json" with { type: "json" };

export async function verifyOffline(page, { download }) {
  const [example] = examples;
  // Reference landmarks require the pinned file's exact compressed bytes.
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 120000,
  });
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, {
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
