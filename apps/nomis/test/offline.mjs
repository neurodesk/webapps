import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { selectExample } from "../../../test-utils/load-example.mjs";

export async function verifyOffline(page, { download }) {
  await selectExample(page, "nomis-fs6-subject");
  await expect(page.locator("#fileInfo")).toContainText("24157-m204-nis19-10672", { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 30000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Computed 502 normative Z-scores", {
    timeout: 60000,
  });
  await expect(page.locator("#report")).toBeVisible();
  await expect(page.locator("#report svg.nomis-chart")).toHaveCount(2);

  const result = await download(
    '#resultList .nd-volume-toggle[data-stage="zscores_csv"] .nd-download-btn',
  );
  const text = Buffer.from(result.bytes).toString("utf8");
  const lines = text.trim().split(/\r?\n/);
  assert.equal(lines.length, 503, "CSV should contain header + 502 DK NOMIS measures");
  assert.match(lines[0], /^subject_id,atlas_file,atlas_group,measure,/);
  const hippoRow = lines.find((l) => l.includes(",aseg.csv,Subcortical (aseg),left-hippocampus,"));
  assert.ok(hippoRow, "CSV should contain left-hippocampus row");
  const z = Number(hippoRow.split(",")[7]);
  assert.ok(Math.abs(z - -0.034908) < 1e-4, `Expected left-hippocampus Z ≈ -0.034908, got ${z}`);
  return { filename: result.filename, bytes: result.bytes.length, measures: lines.length - 1 };
}
