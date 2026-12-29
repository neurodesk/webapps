import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { selectExample } from "../../../test-utils/load-example.mjs";

export async function verifyOffline(page, { download }) {
  await selectExample(page, "openneuro-ds003775-rest-edf");
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 180000 });

  const result = await download('#resultList .nd-volume-toggle[data-stage="metrics"] .nd-download-btn');
  assert.equal(result.filename, "eeg-explorer_metrics.csv");
  const lines = new TextDecoder().decode(result.bytes).trim().split("\n");
  assert.equal(lines.length, 65, "header + 64 EEG channels");
  assert.match(lines[0], /^channel,canonical_1010,qc_status,/);
  const ozRow = lines.find((line) => line.startsWith("Oz,Oz,good,"));
  assert.ok(ozRow, "Oz row present and good");
  return { filename: result.filename, bytes: result.bytes.length };
}
