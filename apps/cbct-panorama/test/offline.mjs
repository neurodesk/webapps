import examples from "../examples.json" with { type: "json" };
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { decode } from "fast-png";

export async function verifyOffline(page, { download }) {
  const [example] = examples;
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 120000,
  });
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, {
    timeout: 60000,
  });
  await expect(page.locator("#fileInfo")).toContainText("preset arch");
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Panorama ready · arch /, {
    timeout: 60000,
  });
  await expect(page.locator("#outputSection")).toHaveAttribute("open", "");

  const row = (label) => `#resultList .nd-volume-toggle:has-text("${label}") .nd-download-btn`;

  const panoPng = await download(row("Synthetic panoramic"));
  assert.equal(panoPng.filename, "cbct-panorama.png");
  const img = decode(new Uint8Array(panoPng.bytes));
  assert.ok(img.width > 50 && img.height > 30);

  const jsonFile = await download(row("Arch geometry & provenance"));
  assert.equal(jsonFile.filename, "cbct-panorama.json");
  const parsed = JSON.parse(jsonFile.bytes.toString("utf8"));
  assert.equal(parsed.results.archOrigin, "example-preset");
  assert.ok(Math.abs(parsed.results.totalArchLengthMm - 95.07) < 0.5);
}
