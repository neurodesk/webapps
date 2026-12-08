import assert from "node:assert/strict";
import { expect } from "@playwright/test";

export async function verifyOffline(page, { download }) {
  const select = page.locator("select[data-neurodesk-example]");
  await select.selectOption("synthetic-lower-limb");
  await expect(page.locator("#runButton")).toBeEnabled({ timeout: 30_000 });

  // Exercise the full offline multi-stack workflow (FSE + UTE dES + DTI + mrdegibbs + PyHySCO + Shoreline + Greedy + tractography)
  await page.locator("#tractSettings > summary").click();
  await page.locator("#trackScale").selectOption("0.25");

  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toContainText("Done", { timeout: 120_000 });

  const fse = await download('#resultList .nd-volume-toggle[data-stage="fse-stitched"] .nd-download-btn');
  const des = await download('#resultList .nd-volume-toggle[data-stage="ute-des"] .nd-download-btn');
  const dti = await download('#resultList .nd-volume-toggle[data-stage="dti-stitched"] .nd-download-btn');
  const csv = await download('#resultList .nd-volume-toggle[data-stage="metrics"] .nd-download-btn');

  assert.ok(fse.bytes.length > 500, "stitched FSE NIfTI should be non-empty");
  assert.ok(des.bytes.length > 300, "stitched UTE dES NIfTI should be non-empty");
  assert.ok(dti.bytes.length > 500, "stitched DTI NIfTI should be non-empty");
  const csvText = new TextDecoder().decode(csv.bytes);
  assert.ok(csvText.includes("GM,Medial Gastrocnemius") && csvText.includes("SOL,Soleus"), "metrics CSV should include GM and SOL");

  return {
    fseBytes: fse.bytes.length,
    desBytes: des.bytes.length,
    dtiBytes: dti.bytes.length,
    csvBytes: csv.bytes.length,
  };
}
