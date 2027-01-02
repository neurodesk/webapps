// Reference-container parity tests against HistoQC 2.0.0 (`histoqc_2.0.0_20261204`).
// Runs our pure-ESM browser pipeline on a real CC0-1.0 H&E crop (`fixtures/he_parity_crop.png`)
// and asserts exact bit-for-bit mask SHA-256 hashes and < 1e-6 relative error on every
// numeric metric captured directly from running the official HistoQC Apptainer container.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { decode } from "fast-png";
import { separateStains } from "../src/core/color.js";
import { runHistoQc } from "../src/core/pipeline.js";

const fixturePng = decode(
  readFileSync(new URL("./fixtures/he_parity_crop.png", import.meta.url)),
);
const reference = JSON.parse(
  readFileSync(new URL("./fixtures/he_parity_reference.json", import.meta.url), "utf8"),
);

function toRgba(png) {
  const count = png.width * png.height;
  if (png.channels === 4) return new Uint8ClampedArray(png.data);
  const out = new Uint8ClampedArray(count * 4);
  for (let i = 0; i < count; i++) {
    out[i * 4] = png.data[i * 3];
    out[i * 4 + 1] = png.data[i * 3 + 1];
    out[i * 4 + 2] = png.data[i * 3 + 2];
    out[i * 4 + 3] = 255;
  }
  return out;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("HistoQC pipeline matches official histoqc_2.0.0_20261204 container bit-for-bit on real H&E crop", () => {
  const rgba = toRgba(fixturePng);
  const run = runHistoQc(rgba, fixturePng.width, fixturePng.height, reference.config, {
    slideInfo: { filename: "he_parity_crop.tif" },
  });

  // 1. Exact pixel-for-pixel SHA-256 parity on every binary QC mask
  for (const [maskName, expected] of Object.entries(reference.masks)) {
    const actualMask = run.masks[maskName];
    assert.ok(actualMask, `Missing mask "${maskName}"`);
    let count = 0;
    for (let i = 0; i < actualMask.length; i++) if (actualMask[i]) count++;
    assert.equal(count, expected.count, `Mask "${maskName}" pixel count mismatch`);
    assert.equal(sha256(actualMask), expected.sha256, `Mask "${maskName}" SHA-256 mismatch vs container`);
  }

  // 2. Exact numerical parity (< 1e-6 relative error) across all 36 container metrics
  const numericKeys = [
    "bright",
    "dark",
    "flat_areas",
    "fatlike_tissue_removed_num_regions",
    "fatlike_tissue_removed_percent",
    "small_tissue_filled_num_regions",
    "small_tissue_filled_mean_area",
    "small_tissue_filled_max_area",
    "small_tissue_filled_percent",
    "small_tissue_removed_num_regions",
    "small_tissue_removed_mean_area",
    "small_tissue_removed_max_area",
    "small_tissue_removed_percent",
    "blurry_removed_num_regions",
    "blurry_removed_mean_area",
    "blurry_removed_max_area",
    "blurry_removed_percent",
    "spur_pixels",
    "areaThresh",
    "tenenGrad_contrast",
    "michelson_contrast",
    "rms_contrast",
    "grayscale_brightness",
    "grayscale_brightness_std",
    "chan1_brightness",
    "chan1_brightness_std",
    "chan2_brightness",
    "chan2_brightness_std",
    "chan3_brightness",
    "chan3_brightness_std",
    "chan1_brightness_YUV",
    "chan1_brightness_std_YUV",
    "chan2_brightness_YUV",
    "chan2_brightness_std_YUV",
    "chan3_brightness_YUV",
    "chan3_brightness_std_YUV",
    "deconv_c0_mean",
    "deconv_c0_std",
    "deconv_c1_mean",
    "deconv_c1_std",
    "deconv_c2_mean",
    "deconv_c2_std",
    "pixels_to_use",
  ];

  for (const key of numericKeys) {
    const expected = reference.metrics[key];
    const actual = run.metrics[key];
    assert.equal(typeof actual, "number", `Metric "${key}" must be numeric`);
    const absErr = Math.abs(actual - expected);
    const tol = Math.max(1e-10, Math.abs(expected) * 1e-6);
    assert.ok(
      absErr <= tol,
      `Metric "${key}" mismatch: actual=${actual}, expected=${expected}, absErr=${absErr}`,
    );
  }

  // 3. Verify secondary stain matrix (HDX: Hematoxylin + DAB) against container skimage reference
  const hdx = separateStains(rgba, fixturePng.width, fixturePng.height, run.masks.usable, {
    stain: "hdx_from_rgb",
    useMask: true,
  });
  for (let c = 0; c < 3; c++) {
    const exp = reference.hdxStats[c];
    assert.ok(
      Math.abs(hdx.stats[c].mean - exp.mean) <= Math.max(1e-10, Math.abs(exp.mean) * 1e-6),
      `HDX channel ${c} mean mismatch: ${hdx.stats[c].mean} vs ${exp.mean}`,
    );
    assert.ok(
      Math.abs(hdx.stats[c].std - exp.std) <= Math.max(1e-10, Math.abs(exp.std) * 1e-6),
      `HDX channel ${c} std mismatch: ${hdx.stats[c].std} vs ${exp.std}`,
    );
  }
});
