import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { expect } from "@playwright/test";
import { selectExample } from "../../../test-utils/load-example.mjs";

export async function verifyOffline(page, { download }) {
  await selectExample(page, "human-brain-dynamic-shim");
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 60000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("B0 shimming complete", { timeout: 120000 });

  const shimmed = await download('#resultList .nd-volume-toggle[data-stage="shimmed_b0_masked"] .nd-download-btn');
  assert.equal(shimmed.filename, "shimmed_b0_masked.nii.gz");
  const raw = gunzipSync(shimmed.bytes);
  assert.equal(raw.readInt32LE(0), 348, "shimmed_b0_masked.nii.gz must be a valid NIfTI-1 file");

  const json = await download('#resultList .nd-volume-toggle[data-stage="coefficients_json"] .nd-download-btn');
  const parsed = JSON.parse(json.bytes.toString("utf8"));
  assert.equal(parsed.schema, "neurodesk.shim-toolbox.v1");
  assert.ok(
    parsed.metrics.overall.shimmed.rmse < parsed.metrics.overall.unshimmed.rmse,
    `Expected shimmed RMSE (${parsed.metrics.overall.shimmed.rmse}) < unshimmed RMSE (${parsed.metrics.overall.unshimmed.rmse})`
  );
  return {
    filename: shimmed.filename,
    bytes: shimmed.bytes.length,
    unshimmedRmseHz: parsed.metrics.overall.unshimmed.rmse,
    shimmedRmseHz: parsed.metrics.overall.shimmed.rmse,
  };
}
