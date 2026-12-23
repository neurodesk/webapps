import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { waitForExampleReady } from "./example-ready.mjs";
import { parseTable } from "../packages/analysis-workspace/src/tables.js";
import { readNiftiVolume } from "../packages/components/src/file-io/nifti-volume.js";
import { readNiftiFrames } from "../packages/components/src/file-io/NiftiUtils.js";

// Measurements from the pinned studies in docs/quality/analysis-examples.md.
const near = (value, target, tolerance = 0.001) =>
  assert.ok(value !== "" && Math.abs(Number(value) - target) < tolerance, value + " should be near " + target);
const checks = {
  "mask-compare": (rows) => {
    assert.equal(rows.length, 16);
    near(rows[0].hausdorff_mm, 6.928203);
    near(rows[0].dice, 0.924929, 1e-5);
    near(rows[0].jaccard, 0.860343, 1e-5);
    near(rows[0].mean_symmetric_surface_mm, 0.404587);
  },
  "roi-statistics": (rows) => {
    assert.equal(rows.length, 7);
    near(rows[0].voxels, 61585);
    near(rows[0].mean, 13531.007535);
    near(rows[0].sd, 4874.639226);
    near(rows[0].median, 12864.426758);
    near(rows.find((r) => r.label === "3").p75, 40522.65625);
  },
  "transform-studio": (rows) => {
    assert.equal(rows[0].interpolation, "linear");
    assert.deepEqual([rows[0].nx, rows[0].ny, rows[0].nz], ["64", "57", "16"]);
    near(rows[0].landmarks, 1);
  },
  "cohort-explorer": (rows) => {
    assert.deepEqual(rows.map((r) => r.visit), ["session-1-run-1", "session-1-run-2", "session-2-run-1", "session-2-run-2"]);
    for (const row of rows) near(row.n, 10);
    near(rows[0].mean, 0.414276);
    near(rows[3].mean, 0.413826);
    near(rows[0].median, 0.418379);
    near(rows[2].sd, 0.012224);
  },
  "connectome-studio": (rows) => {
    assert.equal(rows.length, 13);
    near(rows[0].roi_1, 1);
    near(rows[0].roi_4, 0.516704);
    near(rows[3].roi_1, 0.516704);
    near(rows[5].roi_13, 0.581777);
    for (const row of rows) {
      near(row["roi_" + row.label], 1, 1e-6);
      for (const other of rows) near(row["roi_" + other.label], Number(other["roi_" + row.label]), 1e-6);
    }
  },
  radiomics: (rows) => {
    near(rows[0].face_pairs, 124437);
    near(rows[0].surface_mm2, 482544);
    near(rows[0].contrast, 8.188674);
    near(rows[0].angular_second_moment, 0.01631732, 1e-6);
    near(rows[0].entropy_bits, 6.503964);
  },
  "cell-tracker": (rows) => {
    assert.equal(rows.length, 568);
    assert.equal(rows.filter((r) => r.candidate_parent).length, 4);
    near(rows[0].area_px2, 4025);
    near(rows[0].x_px, 504.677267);
    near(rows[0].y_px, 257.819379);
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5].map((frame) => rows.filter((r) => Number(r.frame) === frame).length),
      [90, 89, 92, 98, 99, 100]
    );
    assert.ok(rows.some((r) => Number(r.speed_px_frame) > 0));
    assert.ok(!("speed_um_s" in rows[0]));
  },
  colocalisation: (rows) => {
    near(rows[0].pearson, 0.887749);
    near(rows[0].overlap_pixels, 73505);
    near(rows[0].manders_m1, 0.948645, 1e-5);
    near(rows[0].manders_m2, 0.967241, 1e-5);
  },
  "asl-perfusion": (rows) => {
    near(rows[0].valid_voxels, 20351);
    near(rows[0].mean, 40.867711);
    near(rows[0].negative, 348);
    near(rows[0].sd, 20.972871);
  },
  "t2-mapping": (rows) => {
    near(rows[0].valid_voxels, 5380);
    near(rows[0].mean_ms, 137.030506);
    near(rows[0].max_ms, 1109.724365);
    near(rows[0].sd_ms, 75.745422);
  },
  "pet-suvr": (rows) => {
    near(rows.find((r) => r.label === "6").mean_suvr, 1);
    near(rows.find((r) => r.label === "3").mean_suvr, 4.288015);
    near(rows.find((r) => r.label === "3").sd_suvr, 1.589393);
  },
  "pet-kinetics": (rows) => {
    assert.equal(rows.length, 7);
    const ref = rows.find((r) => r.label === "6");
    near(ref.bp_nd, 0, 1e-6);
    near(ref.r1, 1, 1e-6);
    assert.equal(ref.status, "reference");
    const striatum = rows.find((r) => r.label === "3");
    near(striatum.bp_nd, 2.631528);
    near(striatum.r1, 0.946467);
    near(striatum.r2, 0.989644);
    const cortex = rows.find((r) => r.label === "1");
    near(cortex.bp_nd, 0.582271);
    near(cortex.r1, 0.920517);
  },
  "dce-mri": (rows) => {
    assert.equal(rows.length, 1);
    near(rows[0].valid_voxels, 140856);
    near(rows[0].iauc_mean, 0.100643);
    near(rows[0].iauc_sd, 0.320644);
    near(rows[0].peak_mean, 0.399551);
    near(rows[0].ttp_mean_s, 51.365, 0.01);
  },
  "dixon-fat": (rows) => {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].region, "whole_mask");
    near(rows[0].valid_voxels, 78858, 10);
    near(rows[0].ff_median_pct, 91.0, 0.2);
    near(rows[0].r2star_median_s_1 ?? rows[0]["r2star_median_s-1"], 58.75, 0.5);
    near(rows[0].off_resonance_median_hz, 13.47, 0.5);
    near(rows[0].explained_energy_median, 0.9949, 0.005);
  },
  "microct-bone": (rows) => {
    const byMetric = Object.fromEntries(rows.map((r) => [r.metric, r.value]));
    near(byMetric["BV/TV"], 29.291, 0.01);
    near(byMetric["TV"], 5.2764, 0.002);
    near(byMetric["BV"], 1.5455, 0.002);
    near(byMetric["BS"], 24.8348, 0.01);
    near(byMetric["BS/BV"], 16.0689, 0.01);
    near(byMetric["Tb.Th (mean)"], 0.2329, 0.001);
    near(byMetric["Tb.Sp (mean)"], 0.6071, 0.001);
    near(byMetric["Tb.N (spacing-derived)"], 1.1906, 0.002);
    near(byMetric["Conn.D (BoneJ)"], 32.6928, 0.01);
    assert.equal(Number(byMetric["Euler χ_raw"]), -162);
    near(byMetric["Euler χ_edge"], -171.5, 0.01);
  },
  "ivim-dki": (rows) => {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].region, "whole_mask");
    near(rows[0].eligible_voxels, 49335, 1);
    near(rows[0].valid_voxels, 49147, 1);
    near(rows[0].md_median_1e_3 ?? rows[0]["md_median_1e-3"], 1.0234, 0.001);
    near(rows[0].fa_median, 0.2918, 0.001);
    near(rows[0].mk_median, 0.7537, 0.001);
    near(rows[0].ak_median, 0.7571, 0.001);
    near(rows[0].rk_median, 0.7120, 0.001);
    near(rows[0].mkt_median, 0.7929, 0.001);
    near(rows[0].r2_median, 0.9435, 0.001);
  },
  "t1-mapping": (rows) => {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].region, "whole_mask");
    near(rows[0].eligible_voxels, 102259, 1);
    near(rows[0].valid_voxels, 93690, 1);
    near(rows[0].t1_median_ms, 1213.52, 0.05);
    near(rows[0].t1_iqr_ms, 638.45, 0.05);
    near(rows[0].r1_median_s1, 0.8240, 0.001);
    near(rows[0].m0_median, 6349.25, 0.1);
    near(rows[0].fit_r2_median, 1.0, 0.001);
  },
  "mt-mri": (rows) => {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].region, "Foreground (auto-thresholded)");
    near(rows[0].masked_voxels, 899674, 1);
    near(rows[0].valid_mtsat_voxels, 886334, 1);
    near(rows[0].valid_t1_voxels, 886808, 1);
    near(rows[0].mtsat_median_pu, 2.6020, 0.002);
    near(rows[0].t1_median_s, 1.0822, 0.001);
    near(rows[0].r1_median_s1, 0.9241, 0.001);
    near(rows[0].mtr_median_pct, 46.5553, 0.01);
  },
  "myelin-water": (rows) => {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].region, "foreground");
    near(rows[0].eligible_voxels, 5080, 1);
    near(rows[0].valid_voxels, 5080, 1);
    near(rows[0].mwf_median_pct, 8.085, 0.02);
    near(rows[0].ie_gmt2_median_ms, 78.192, 0.05);
    near(rows[0].alpha_median_deg, 164.99, 0.1);
    near(rows[0].chi2_median, 1.02, 0.005);
  },
  "dsc-mri": (rows) => {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].region, "Whole slab mask");
    near(rows[0].masked_voxels, 19348, 1);
    near(rows[0].valid_voxels, 17304, 1);
    near(rows[0].rcbv_norm_median, 1.039, 0.01);
    near(rows[0].rcbv_median_ml_100g_rel, 34.78, 0.15);
    near(rows[0].rcbf_median_ml_100g_min_rel, 210.0, 0.5);
    near(rows[0].mtt_median_s, 9.8, 0.05);
    near(rows[0].tmax_median_s, 2.0, 0.05);
    near(rows[0].ttp_median_s, 38.0, 0.05);
  },
  "msk-measures": (rows) => {
    assert.deepEqual(rows.map((r) => r.label), ["7101", "7102"]);
    near(rows[0].volume_ml, 127.099419);
    near(rows[1].volume_ml, 85.520976);
    near(rows[0].peak_slice_mm2, 1420.096068);
    near(rows[1].surface_mm2, 26433.586568, 0.01);
  },
  "rodent-atlas": (rows) => {
    assert.deepEqual(rows.map((row) => Number(row.label)), [
      313, 315, 354, 477, 512, 549, 698, 703, 771, 803, 1089, 1097
    ]);
    for (const row of rows) near(row.volume_mm3, Number(row.voxels) * 0.008);
    // An ontology parent with annotation index zero must never claim the background.
    const cortex = rows.find((row) => row.label === "315");
    assert.ok(Number(cortex.volume_mm3) > 0 && Number(cortex.volume_mm3) < 400);
  },
  "tooth-segmentation": (rows) => {
    assert.equal(rows.length, 16);
    assert.ok(rows.every((r) => r.proposed_fdi !== "" && r.flag === "review"));
    near(rows[0].volume_mm3, 229.176);
  },
  "photo-followup": (rows) => {
    assert.equal(rows.length, 4);
    assert.deepEqual(rows.map((r) => r.visit), ["day-287", "day-471", "day-618", "day-800"]);
    for (const row of rows) {
      assert.equal(row.lesion, "IL_1022425");
      assert.equal(row.flag, "");
      assert.ok(Number(row.area_mm2) > 1 && Number(row.area_mm2) < 6);
    }
    // JPEG decoding and luminance rounding vary slightly between platforms.
    near(rows[0].pixels, 4649, 120);
    near(rows[1].pixels, 13373, 250);
  },
  "ortho-progress": (rows) => {
    assert.equal(rows.length, 20);
    assert.equal(rows[0].id, "sna");
    near(rows[0].first, 74.7);
    near(rows[0].last, 80.4);
    near(rows[0].change, 5.7);
  },
  "cest-mri": (rows) => {
    assert.equal(rows.length, 5);
    assert.equal(rows[0].region, "Whole Mask");
    near(rows[0].valid_voxels, 1059, 1);
    near(rows[0].rex_valid_voxels, 1059, 1);
    near(rows[0].mtr_asym_median_pct, 0.626, 0.01);
    near(rows[0].b0_median_ppm, -0.02, 0.005);
    const roi1 = rows.find((r) => r.region === "ROI 1");
    const roi3 = rows.find((r) => r.region === "ROI 3");
    near(roi1.mtr_asym_mean_pct, 2.322, 0.02);
    near(roi3.mtr_asym_mean_pct, -1.272, 0.02);
  },
  "lung-ct-densitometry": (rows) => {
    assert.equal(rows.length, 3);
    assert.equal(rows[0].region, "Whole Lung");
    near(rows[0].voxels, 134931, 1);
    near(rows[0].volume_ml, 0.3703, 0.001);
    near(rows[0].mass_g, 0.2341, 0.001);
    near(rows[0].mean_hu, -386.7, 0.1);
    near(rows[0].perc15_hu, -493.0, 0.5);
    near(rows[0].normally_aerated_pct, 38.78, 0.05);
    near(rows[0].poorly_aerated_pct, 57.8, 0.05);
    near(rows[0].non_aerated_pct, 3.41, 0.05);
    const roi1 = rows.find((r) => r.region === "ROI 1");
    const roi2 = rows.find((r) => r.region === "ROI 2");
    near(roi1.voxels, 84918, 1);
    near(roi1.mean_hu, -394.07, 0.1);
    near(roi2.voxels, 50013, 1);
    near(roi2.mean_hu, -374.2, 0.1);
  },
  "cartilage-t1rho": (rows) => {
    assert.equal(rows.length, 3);
    assert.equal(rows[0].compartment, "All Cartilage");
    near(rows[0].mask_voxels, 1404, 1);
    near(rows[0].valid_voxels, 1404, 1);
    near(rows[0].retained_pct, 100, 0.1);
    near(rows[0].t1rho_median_ms, 77.54, 0.05);
    near(rows[0].t1rho_mean_ms, 74.78, 0.05);
    near(rows[0].r2_median, 0.9792, 0.001);
    const roi1 = rows.find((r) => r.compartment === "ROI 1");
    const roi2 = rows.find((r) => r.compartment === "ROI 2");
    near(roi1.valid_voxels, 418, 1);
    near(roi1.t1rho_median_ms, 82.02, 0.05);
    near(roi2.valid_voxels, 986, 1);
    near(roi2.t1rho_median_ms, 73.67, 0.05);
  },
  "b1-b0-mapping": (rows) => {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].region, "Whole Mask");
    near(rows[0].masked_voxels, 140281, 1);
    near(rows[0].valid_voxels, 135408, 1);
    near(rows[0].out_of_domain_voxels, 4873, 1);
    near(rows[0].b1_relative_median, 0.892493, 0.002);
    near(rows[0].b1_raw_median, 0.905017, 0.002);
  },
  "r2star-iron": (rows) => {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].region, "whole_mask");
    near(rows[0].eligible_voxels, 70336, 1);
    near(rows[0].valid_voxels, 70334, 1);
    near(rows[0].r2star_median_s1, 52.609, 0.05);
    near(rows[0].t2star_median_ms, 19.006, 0.05);
    near(rows[0].fit_r2_median, 0.9731, 0.002);
  },
  "pc-flow": (rows) => {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].vessel, "ROI 1");
    near(rows[0].mean_flow_ml_min, 227.532, 0.05);
    near(rows[0].mean_area_mm2, 13.603, 0.01);
    near(rows[0].peak_pos_vel_cm_s, 66.422, 0.05);
    near(rows[0].flow_pi, 1.0422, 0.002);
    near(rows[0].flow_ri, 0.6405, 0.002);
  },
  "cardiac-cine": (rows) => {
    const byMetric = new Map(rows.map((r) => [r.Metric, Number(r.Value)]));
    near(byMetric.get("LV End-Diastolic Volume (EDV)"), 74.67, 0.05);
    near(byMetric.get("LV End-Systolic Volume (ESV)"), 22.68, 0.05);
    near(byMetric.get("LV Ejection Fraction (EF)"), 69.63, 0.05);
    near(byMetric.get("LV Myocardial Mass (ED)"), 114.06, 0.05);
    near(byMetric.get("Systolic Wall Thickening"), 49.42, 0.05);
  },
  "tumor-kinetics": (rows) => {
    const byMetric = new Map(rows.map((r) => [r.Metric, r.Value]));
    near(Number(byMetric.get("Baseline target-label volume")), 7.749, 0.01);
    near(Number(byMetric.get("Final target-label volume")), 18.14, 0.01);
    near(Number(byMetric.get("3D centroid shift")), 3.66, 0.02);
    if (!String(byMetric.get("1D Diameter (RECIST 1.1 / RANO-BM)")).startsWith("PD")) {
      throw new Error(`Expected PD 1D category, got ${byMetric.get("1D Diameter (RECIST 1.1 / RANO-BM)")}`);
    }
    if (!String(byMetric.get("2D Product (RANO 2.0 glioma-derived)")).startsWith("PD")) {
      throw new Error(`Expected PD 2D category, got ${byMetric.get("2D Product (RANO 2.0 glioma-derived)")}`);
    }
  },
};

export const analysisApps = Object.keys(checks);

async function checkResultSelection(page) {
  const selector = page.locator('select[aria-label="View result"]');
  const choices = await selector.locator("option").evaluateAll((options) =>
    options.map(({ label, value }) => ({ label, value }))
  );
  assert.equal(new Set(choices.map((choice) => choice.label)).size, choices.length, "Distinct result names");
  const active = page.locator('#resultList .nd-view-btn[aria-pressed="true"]');
  const selected = async (role) => {
    await expect(selector).toHaveValue(role);
    await expect(active).toHaveCount(1);
    await expect(page.locator('#resultList [data-stage="' + role + '"] .nd-view-btn')).toHaveAttribute(
      "aria-pressed", "true"
    );
  };
  await selected("metrics");
  const other = choices.find((choice) => choice.value !== "metrics" && choice.value !== "__input__");
  if (other) {
    await selector.selectOption(other.value);
    await selected(other.value);
    await page.locator('#resultList [data-stage="metrics"] .nd-view-btn').click();
    await selected("metrics");
    await expect(page.locator("#report")).toBeVisible();
  }
  if (choices.some((choice) => choice.value === "__input__")) {
    const downloads = await page.locator("#resultList .nd-download-btn").count();
    await selector.selectOption("__input__");
    await expect(selector).toHaveValue("__input__");
    await expect(active).toHaveCount(0);
    await expect(page.locator("#resultList .nd-download-btn")).toHaveCount(downloads);
    await page.locator('#resultList [data-stage="metrics"] .nd-view-btn').click();
    await selected("metrics");
    await expect(page.locator("#report")).toBeVisible();
  }
}

// Independent NumPy/SciPy references, in NIfTI storage order (x fastest).
// Check the exported values as well as the summary, including background,
// negative values, points in different slices and the transformed landmark.
const imageReferences = {
  "mask-compare": {
    dims: [71, 75, 90],
    differences: [[0, 0], [13731, 1], [18634, 2], [18857, 3]],
  },
  "transform-studio": {
    dims: [64, 57, 16],
    resampled: [[0, 4.050202], [11673, 2978.662421], [46692, 1046.593387]],
  },
  "connectome-studio": {
    dims: [51, 68, 46],
    seed: [[31853, -0.579521], [94443, 0.754115]],
  },
  "asl-perfusion": {
    dims: [64, 57, 16],
    cbf: [[0, 0], [3177, -59.599216], [29870, 255.147132]],
    valid: [[0, 0], [3177, 1], [29870, 1]],
  },
  "t2-mapping": {
    dims: [80, 80, 2],
    t2: [[0, 0], [3021, 175.497894], [9416, 130.573517]],
    s0: [[0, 0], [3021, 282.502289], [9416, 336.718384]],
    fit: [[0, 0], [3021, 0.985122], [9416, 0.968082]],
    valid: [[0, 0], [3021, 1], [9416, 1]],
  },
  "pet-suvr": {
    dims: [78, 94, 85],
    suvr: [[92150, 13.725037], [244720, 1.381179], [474721, 0.427622]],
  },
  "pet-kinetics": {
    dims: [39, 47, 43],
    bp_nd: [[0, 0], [20412, 0.533288], [37608, 3.037230]],
    r1: [[0, 0], [20412, 1.136772], [37608, 0.966563]],
    fit_r2: [[0, 0], [20412, 0.899329], [37608, 0.800233]],
    valid: [[0, 0], [20412, 1], [37608, 1]],
  },
  "dce-mri": {
    dims: [96, 104, 16],
    iauc: [[2060, 0], [68746, 0.299177], [75794, 0.931202]],
    peak_conc: [[2060, 0], [68746, 0.500000], [75794, 1.370370]],
    ttp_s: [[2060, 0], [68746, 16.995001], [75794, 20.379999]],
    valid: [[2060, 0], [68746, 1], [75794, 1]],
  },
  "dixon-fat": {
    dims: [84, 80, 32],
    fat_fraction: [[0, 0], [100002, 7.689936], [101518, 97.819283]],
    r2star: [[0, 0], [100002, 212.118149], [101518, 52.076725]],
    off_resonance_hz: [[0, 0], [100002, 31.422335], [101518, 53.091648]],
    valid_mask: [[0, 0], [100002, 1], [101518, 1]],
  },
  "microct-bone": {
    dims: [100, 100, 100],
    tb_th_mm: [[64356, 0], [24852, 0.151770], [582347, 0.349922]],
    tb_sp_mm: [[64356, 0.383003], [24852, 0], [582347, 0]],
    bone_mask: [[64356, 0], [24852, 1], [582347, 1]],
  },
  "ivim-dki": {
    dims: [67, 92, 10],
    md: [[0, 0], [32009, 0.981850], [31182, 1.196844]],
    fa: [[0, 0], [32009, 0.641067], [31182, 0.242607]],
    mk: [[0, 0], [32009, 0.934151], [31182, 0.843387]],
    valid_mask: [[0, 0], [32009, 1], [31182, 1]],
  },
  "t1-mapping": {
    dims: [200, 210, 3],
    t1_ms: [[0, 0], [46128, 1036.564575], [81095, 3900.335938]],
    r1_s1: [[0, 0], [46128, 0.964725], [81095, 0.256388]],
    m0: [[0, 0], [46128, 4328.933105], [81095, 13071.222656]],
    fit_r2: [[0, 0], [46128, 1], [81095, 1]],
    valid_mask: [[0, 0], [46128, 1], [81095, 1]],
  },
  "mt-mri": {
    dims: [128, 128, 96],
    mtsat: [[0, 0], [794688, 2.130603], [793678, 2.802349]],
    t1_s: [[0, 0], [794688, 1.820827], [793678, 1.52517]],
    r1_s1: [[0, 0], [794688, 0.549201], [793678, 0.655665]],
    mtr: [[0, 0], [794688, 50.54945], [793678, 54.054054]],
    valid_mask: [[0, 0], [794688, 1], [793678, 1]],
  },
  "myelin-water": {
    dims: [80, 80, 2],
    mwf_pct: [[0, 0], [3380, 8.622705], [9157, 17.736841]],
    ie_gmt2_ms: [[0, 0], [3380, 97.260658], [9157, 78.121803]],
    alpha_deg: [[0, 0], [3380, 130.470795], [9157, 175.610962]],
    valid_mask: [[0, 0], [3380, 1], [9157, 1]],
  },
  "dsc-mri": {
    dims: [128, 128, 3],
    rcbv: [[0, 0], [20703, 16.038429], [31672, 31.576193]],
    rcbv_norm: [[0, 0], [20703, 0.479152], [31672, 0.943346]],
    rcbf: [[0, 0], [20703, 141.754028], [31672, 217.483246]],
    mtt: [[0, 0], [20703, 6.78856], [31672, 8.711345]],
    k2: [[0, 0], [20703, -0.038226], [31672, 0.004207]],
    valid_mask: [[0, 0], [20703, 1], [31672, 1]],
  },
  "cest-mri": {
    dims: [64, 64, 1],
    mtr_asym_pct: [[0, 0], [2014, 2.235766], [984, -1.054706]],
    mtr_rex_pct: [[0, 0], [2014, 11.210068], [984, -6.671993]],
    b0_ppm: [[0, 0], [2014, -0.039316], [984, -0.175122]],
    z_target: [[0, 0], [2014, 0.435551], [984, 0.402901]],
  },
  "lung-ct-densitometry": {
    dims: [134, 105, 126],
    aeration_map: [[0, 0], [256140, 2], [327321, 3]],
    air_fraction_map: [[0, 0], [256140, 0.484], [327321, 0.143]],
    lung_mask: [[0, 0], [256140, 1], [327321, 2]],
  },
  "cartilage-t1rho": {
    dims: [192, 192, 1],
    relaxation_time_ms: [[0, 0], [14917, 104.692978], [20014, 94.040428]],
    relaxation_rate_s: [[0, 0], [14917, 9.551739], [20014, 10.633724]],
    r2_map: [[0, 0], [14917, 0.978851], [20014, 0.981475]],
    fit_status_map: [[0, 0], [14917, 1], [20014, 1]],
  },
  "b1-b0-mapping": {
    dims: [88, 128, 32],
    b1_relative: [[0, 0], [185900, 1.127062], [162566, 1.003552]],
    b1_raw: [[0, 0], [185900, 1.130319], [162566, 0.963546]],
    usable_mask: [[0, 0], [185900, 1], [162566, 1]],
    validity_mask: [[0, 0], [185900, 1], [162566, 1]],
  },
  "r2star-iron": {
    dims: [128, 128, 5],
    r2star_s1: [[0, 0], [35000, 62.267342], [42000, 51.757992]],
    t2star_ms: [[0, 0], [35000, 16.059782], [42000, 19.320688]],
    fit_r2: [[0, 0], [35000, 0.830432], [42000, 0.986828]],
    usable_mask: [[0, 0], [35000, 1], [42000, 1]],
    validity_mask: [[0, 0], [35000, 1], [42000, 1]],
  },
  "pc-flow": {
    dims: [400, 400, 1],
    mean_velocity: [[0, 0], [87742, 3.288328], [88938, 42.090366]],
    peak_speed: [[0, 0], [87742, 11.584277], [88938, 66.313492]],
    background_offset: [[0, 0], [87742, -0.350619], [88938, -0.317848]],
    lumen_mask: [[0, 0], [87742, 1], [88938, 1]],
  },
  "cardiac-cine": {
    dims: [128, 128, 10],
    ed_segmentation: [[0, 0], [7751, 1], [38719, 1]],
    wall_thickness_ed: [[0, 0], [23233, 0.635646], [54464, 0.894858]],
    wall_thickness_es: [[0, 0], [24127, 0.911592], [55223, 1.556177]],
  },
  "tumor-kinetics": {
    dims: [240, 240, 155],
    change_map: [[0, 0], [557412, 1], [555962, 2], [483153, 3]],
  },
};

async function checkExports(id, rows, download) {
  async function read(role, ext) {
    const result = await download('#resultList [data-stage="' + role + '"] .nd-download-btn');
    assert.equal(result.filename, id + "_" + role + "." + ext);
    return result.bytes;
  }
  if (imageReferences[id]) {
    const { dims, ...maps } = imageReferences[id];
    for (const [role, samples] of Object.entries(maps)) {
      const raw = await read(role, "nii");
      const image = dims.some((d) => d < 2) ? readNiftiFrames(raw) : readNiftiVolume(raw);
      assert.deepEqual(image.dims, dims, role);
      for (const [index, expected] of samples) near(image.data[index], expected);
    }
  }
  if (id === "transform-studio") {
    const [point] = parseTable(new TextDecoder().decode(await read("landmarks", "csv")));
    near(point.x, 15.290141);
    near(point.y, 21.403955);
    near(point.z, -2.1026);
  }
  if (id === "ortho-progress") {
    const visits = parseTable(new TextDecoder().decode(await read("changes", "csv")));
    const sna = visits.filter((v) => v.id === "sna");
    assert.deepEqual(sna.map((v) => Number(v.from_baseline).toFixed(1)), ["0.0", "5.5", "5.7"]);
  }
  if (id === "photo-followup") {
    const visits = parseTable(new TextDecoder().decode(await read("changes", "csv")));
    assert.deepEqual(visits.map((v) => v.visit), ["day-287", "day-471", "day-618", "day-800"]);
    near(visits[0].change_mm2, 0);
    near(visits[1].area_mm2, 4.711, 0.15);
  }
  if (id === "rodent-atlas" || id === "tooth-segmentation") {
    // Recount labels in the actual export. Consistency does not imply anatomical accuracy.
    const atlas = id === "rodent-atlas";
    const { data } = readNiftiVolume(await read(atlas ? "aligned" : "teeth", "nii"));
    const counts = new Map();
    for (const label of data) if (label) counts.set(label, (counts.get(label) ?? 0) + 1);
    assert.equal(counts.size, rows.length);
    for (const row of rows) {
      const count = counts.get(Number(atlas ? row.label : row.mask_value));
      near(row.volume_mm3, count * (atlas ? 0.008 : 0.216));
    }
  }
}

// A CI runner has lost Hugging Face for over three minutes while others reached it. Only the
// deadline ends the retries, so slow failures do not shorten them.
export function loadExample(page, id) {
  return waitForExampleReady(page, id, {
    selectFirst: true,
    timeoutMs: 300_000,
    maxAttempts: Infinity,
    maxDelayMs: 30_000,
  });
}

export async function exampleWorkflow(page, id, download) {
  await loadExample(page, await page.locator("select[data-neurodesk-example] option").nth(1).getAttribute("value"));
  await page.locator("#runButton").click();
  await expect(page.locator("#statusText")).toHaveText("Analysis complete", { timeout: 180000 });
  await expect(page.locator("#report table tbody tr").first()).toBeVisible();
  const selector = '#resultList .nd-volume-toggle[data-stage="metrics"] .nd-download-btn';
  const result = await download(selector);
  assert.equal(result.filename, id + "_metrics.csv");
  const rows = parseTable(new TextDecoder().decode(result.bytes));
  checks[id](rows);
  await checkExports(id, rows, download);
  await checkResultSelection(page);
  // The table can scroll horizontally. Never split a short visit ID or unit
  // across lines just to squeeze all columns onto a phone.
  if (id === "photo-followup" || id === "ortho-progress") {
    const name = id === "photo-followup" ? "day-287" : "mm";
    const cell = page.locator("#report").getByRole("cell", { name, exact: true }).first();
    const lines = await cell.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getClientRects().length;
    });
    assert.equal(lines, 1, name + " must fit on one line");
  }
  return { filename: result.filename, bytes: result.bytes.length };
}

export function analysisBrowserTests(test, id, example) {
  test.use({ serviceWorkers: "block" });
  test("cancel, retry and download verified example measurements", async ({ page }) => {
    test.setTimeout(600000);
    await page.goto("./");
    const contract = await page.evaluate(() => globalThis.neurodeskAutomation.dispatch("describe"));
    expect(contract).toMatchObject({ app: id, defaultOperation: "analyze" });
    const picker = page.locator("select[data-neurodesk-example]");
    const state = page.locator("[data-neurodesk-examples]");
    const glob = new URL(".", example.files[0].url).href + "*";
    const pending = [];
    await page.route(glob, (route) => {
      pending.push(route);
    });
    await picker.selectOption(example.id);
    await expect(state).toHaveAttribute("data-example-state", "loading");
    await page.getByRole("button", { name: "Cancel example download" }).click();
    await expect(state).toHaveAttribute("data-example-state", "cancelled");
    await page.unroute(glob);
    await Promise.all(pending.map((route) => route.abort().catch(() => {})));
    await page.route(glob, (route) =>
      route.fulfill({ status: 404, headers: { "access-control-allow-origin": "*" } })
    );
    await picker.selectOption(example.id);
    await expect(state).toHaveAttribute("data-example-state", "error");
    await expect(page.locator("#runButton")).toBeDisabled();
    await page.unroute(glob);
    // The workflow has to recover from a dropped connection by itself.
    await page.route(glob, (route) => route.abort("namenotresolved"), { times: 1 });
    await exampleWorkflow(page, id, async (selector) => {
      const waiting = page.waitForEvent("download");
      await page.locator(selector).click();
      const file = await waiting;
      return { filename: file.suggestedFilename(), bytes: await readFile(await file.path()) };
    });
    const record = page.waitForEvent("download");
    await page.locator('#resultList [data-stage="provenance"] .nd-download-btn').click();
    const settings = JSON.parse(await readFile(await (await record).path(), "utf8"));
    for (const asset of example.files)
      assert.ok(settings.sources[asset.role].some((entry) => entry.sha256 === asset.sha256), asset.name);
    for (const [key, value] of Object.entries(example.automation?.parameters ?? {}))
      assert.equal(settings.parameters[key], value, key);
    const control = page.locator("#taskSection input, #taskSection select").first();
    if (await control.count()) {
      await control.dispatchEvent("input");
      await expect(page.locator("#report")).toBeHidden();
      await expect(page.locator("#resultList .nd-download-btn")).toHaveCount(0);
    }
  });
}
