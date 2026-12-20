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
  assert.equal(result.filename, "frap-kinetics_metrics.csv");
  const lines = new TextDecoder().decode(result.bytes).trim().split("\n");
  assert.equal(lines.length, 4, "header + 3 FRAP models");
  assert.match(lines[0], /^model,selected,identifiable,normalization,/);
  const soumpRow = lines.find((line) => line.startsWith("soumpasis,true,true,double,"));
  assert.ok(soumpRow, "Soumpasis selected for Example 1 under double normalization");
  return { filename: result.filename, bytes: result.bytes.length };
}
