import assert from "node:assert/strict";
import { expect } from "@playwright/test";

export async function verifyOffline(page, { download }) {
  const picker = page.locator("select[data-neurodesk-example]");
  await picker.selectOption({ index: 1 });
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 120000,
  });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 180000 });

  const result = await download('#resultList .nd-volume-toggle[data-stage="metrics"] .nd-download-btn');
  assert.equal(result.filename, "fnirs-explorer_metrics.csv");
  const lines = new TextDecoder().decode(result.bytes).trim().split("\n");
  assert.equal(lines.length, 69, "header + 68 fNIRS pairs");
  assert.match(lines[0], /^channel,source,detector,type,distance_mm,/);
  const s13Row = lines.find((line) => line.startsWith("S13_D18,S13,D18,long,"));
  assert.ok(s13Row, "S13_D18 motor channel row present");
  return { filename: result.filename, bytes: result.bytes.length };
}
