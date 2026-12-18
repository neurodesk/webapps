import { expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";

export async function upload(page, id, path, info) {
  await page.locator(`#${id}Input`).setInputFiles(path);
  await expect(page.locator(`#${info ?? id}Info`)).toContainText(basename(path), { timeout: 90000 });
}

export async function registerNextBrainSection(page, directory) {
  const stem = join(directory, "sub-NBEX919_sample-P2306_stain-HE");
  await upload(page, "histology", `${stem}_desc-clean_BF.tif`);
  await upload(page, "tissueMask", `${stem}_desc-tissue_mask.tif`);
  await page.locator("#orientation").selectOption("coronal");
  await page.locator("#rotation").fill("0");
  await page.locator("#flip").selectOption("x");
  await page.locator("#pixelSize").fill("4");
  await page.locator("#advancedSettings > summary").click();
  await page.locator("#ransacSampleSize").fill("3");
  await page.locator("#browserRunButton").click();
  await expect(page.locator("#statusText")).toHaveText(/^Registered in the browser/, { timeout: 240000 });
  return download(page, "grid");
}

export async function download(page, stage) {
  const [file] = await Promise.all([
    page.waitForEvent("download", { timeout: 90000 }),
    page.locator(`#resultList [data-stage="${stage}"] .nd-download-btn`).click(),
  ]);
  return readFile(await file.path());
}
