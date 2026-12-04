import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { expect } from "@playwright/test";
import { runPetpvc } from "@neurodesk/petpvc";
import {
  makeSyntheticDiscreteMask,
  makeSyntheticPetPhantom,
  niftiFile,
} from "../e2e/fixtures.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Offline desktop check: runs Iterative Yang on a synthetic 3D PET phantom + discrete mask
// and verifies the downloaded corrected NIfTI matches @neurodesk/petpvc in Node byte for byte.
export async function verifyOffline(page, { download }) {
  const petBytes = makeSyntheticPetPhantom();
  const maskBytes = makeSyntheticDiscreteMask();
  await page.locator("#imageInput").setInputFiles(niftiFile("phantom_pet.nii", petBytes));
  await expect(page.locator("#statusText")).toHaveText("phantom_pet.nii loaded", { timeout: 60000 });
  await page.locator("#maskInput").setInputFiles(niftiFile("phantom_parc.nii", maskBytes));
  await expect(page.locator("#statusText")).toHaveText("Mask phantom_parc.nii loaded", { timeout: 60000 });
  await expect(page.locator("#runButton")).toBeEnabled();
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("IY partial volume correction ready", { timeout: 120000 });

  const result = await download('#resultList .nd-volume-toggle:has-text("Corrected PET") .nd-download-btn');
  assert.equal(result.filename, "phantom_pet_pvc_iy.nii.gz");
  const expected = await runPetpvc({
    petBytes,
    maskBytes,
    method: "IY",
    fwhmMm: [5, 5, 5],
    iterations: 10,
  });
  assert.equal(sha256(gunzipSync(result.bytes)), sha256(expected.correctedNiftiBytes));
  return { filename: result.filename, bytes: result.bytes.length };
}
