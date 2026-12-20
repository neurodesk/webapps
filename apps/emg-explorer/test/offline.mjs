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

  const result = await download('#resultList .nd-volume-toggle[data-stage="channels"] .nd-download-btn');
  assert.equal(result.filename, "emg-explorer_channels.csv");
  const lines = new TextDecoder().decode(result.bytes).trim().split("\n");
  assert.equal(lines.length, 9, "header + 8 HipBridgeEMG bilateral channels");
  assert.match(lines[0], /^channel_index,channel_name,status,/);
  assert.match(lines[8], /^7,Right Biceps femoris caput longus,ok,/);
  return { filename: result.filename, bytes: result.bytes.length };
}
