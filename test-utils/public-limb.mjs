import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { readNifti } from "../packages/components/src/file-io/NiftiUtils.js";

export async function verifyThighReconstruction(page) {
  await page.locator("#runButton").click();
  const stitched = page.locator('#resultList [data-stage="fse-stitched"] .nd-download-btn');
  await expect(stitched).toBeVisible({ timeout: 90000 });
  const pending = page.waitForEvent("download");
  await stitched.click();
  const volume = await readNifti(await readFile(await (await pending).path()));
  expect(volume.dims[2]).toBe(34);
  expect(volume.data.some(value => value > 0)).toBe(true);
}
