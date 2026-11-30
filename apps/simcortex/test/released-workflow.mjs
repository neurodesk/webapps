import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import release from "../../../models/simcortex.manifest.json" with { type: "json" };
import examples from "../examples.json" with { type: "json" };

// Provisional budget based on a 1032-second CPU reconstruction.
const RECONSTRUCTION_TIMEOUT_MS = 40 * 60 * 1000;

export async function loadCatalogueMRI(page) {
  await page.locator("select[data-neurodesk-example]").selectOption(examples[0].id);
  await expect(page.locator("#fileInfo")).toHaveText(examples[0].files[0].name, { timeout: 120000 });
  await expect(page.locator("#runButton")).toBeEnabled();
}

export async function verifyReleasedReconstruction(page, download) {
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Reconstruction ready", { timeout: RECONSTRUCTION_TIMEOUT_MS });

  const archive = await download('#resultList [data-stage="archive"] .nd-download-btn');
  assert.equal(archive.bytes.readUInt32LE(0), 0x04034b50);
  for (const space of ["MNI152", "native"]) {
    for (const hemi of ["L", "R"]) {
      for (const surface of ["white", "pial"]) {
        const filename = `space-${space}_desc-deform_hemi-${hemi}_${surface}.surf.ply`;
        assert.ok(archive.bytes.includes(filename), `Archive lacks ${filename}`);
      }
    }
  }
  for (const filename of ["desc-seg9_dseg.nii.gz", "from-MNI152_to-native_mode-surface_xfm.txt", "from-native_to-MNI152_mode-surface_xfm.txt", "provenance.json"]) {
    assert.ok(archive.bytes.includes(filename), `Archive lacks ${filename}`);
  }

  const record = await download('#resultList [data-stage="provenance"] .nd-download-btn');
  const provenance = JSON.parse(record.bytes);
  assert.equal(provenance.synthetic, false);
  assert.equal(provenance.surface_kind, "deformed");
  assert.equal(provenance.source_webapp.commit, release.source_commit);
  const deformationSeconds = provenance.stage_seconds.deform;
  assert.ok(Number.isFinite(deformationSeconds) && deformationSeconds > 0);
  const pins = Object.values(provenance.assets_sha256);
  for (const asset of release.assets.filter(asset => /^(models|templates)\//.test(asset.filename))) {
    assert.ok(pins.includes(asset.sha256), `Provenance lacks ${asset.filename}`);
    if (asset.sha256_uncompressed) assert.ok(pins.includes(asset.sha256_uncompressed));
  }
  for (const checkpoint of Object.values(release.provenance.source_checkpoints)) {
    assert.ok(pins.includes(checkpoint.sha256), `Provenance lacks ${checkpoint.file}`);
  }
  return { filename: archive.filename, bytes: archive.bytes.length, backend: provenance.compute_backend_kind, deformationSeconds };
}
