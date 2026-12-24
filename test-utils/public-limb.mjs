import { expect } from "@playwright/test";
import { readNifti } from "../packages/components/src/file-io/NiftiUtils.js";

export async function verifyThighReconstruction(page, download) {
  await page.locator("#runButton").click();
  const stitched = '#resultList [data-stage="fse-stitched"] .nd-download-btn';
  await expect(page.locator(stitched)).toBeVisible({ timeout: 240000 });
  const { bytes, filename } = await download(stitched);
  const volume = await readNifti(bytes);
  expect(volume.dims[2]).toBeGreaterThanOrEqual(140);
  expect(volume.data.some(value => value > 0)).toBe(true);
  return { filename, bytes: bytes.length };
}
