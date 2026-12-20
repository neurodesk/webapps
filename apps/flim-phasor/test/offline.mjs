import assert from "node:assert/strict";
import { expect } from "@playwright/test";

export async function verifyOffline(page, { download }) {
  const picker = page.locator("select[data-neurodesk-example]");
  await picker.selectOption({ index: 1 });
  await expect(page.locator("[data-neurodesk-examples]")).toHaveAttribute("data-example-state", "ready", {
    timeout: 120000,
  });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 120000 });

  const result = await download('#resultList .nd-volume-toggle[data-stage="metrics"] .nd-download-btn');
  assert.equal(result.filename, "flim-phasor_metrics.csv");
  const lines = new TextDecoder().decode(result.bytes).trim().split("\n");
  assert.equal(lines.length, 4, "header + whole_valid + 2 cursors");
  assert.match(lines[0], /^region,pixel_count,valid_fraction,g_median,/);
  assert.match(lines[1], /^whole_valid,53219,/);
  return { filename: result.filename, bytes: result.bytes.length };
}
