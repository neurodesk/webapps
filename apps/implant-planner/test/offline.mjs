import examples from "../examples.json" with { type: "json" };
import assert from "node:assert/strict";
import { expect } from "@playwright/test";

export async function verifyOffline(page, { download }) {
  const [example] = examples;
  await page.locator("select[data-neurodesk-example]").selectOption(example.id);
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 120000,
  });
  await expect(page.locator("#fileInfo")).toContainText(example.files[0].name, {
    timeout: 60000,
  });
  // Exercise placement on the axial panel. The point tests the UI only.
  await expect(page.locator("#fileInfo")).toContainText("Place crest entry point");
  const canvas = page.locator("#canvas");
  const box = await canvas.boundingBox();
  assert.ok(box);
  await page.locator("#clickMode").selectOption("crest");
  await canvas.click({ position: { x: box.width * 0.28, y: box.height * 0.42 } });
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
