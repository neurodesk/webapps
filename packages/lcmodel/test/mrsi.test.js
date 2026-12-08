import assert from "node:assert/strict";
import test from "node:test";
import { gunzipSync, unzipSync, strFromU8 } from "fflate";
import { aggregateMrsiMaps, MRSI_VOXEL_STATUS, sanitizeMetaboliteSlug } from "../src/mrsi.js";
import {
  auditNifti1AffineRounding,
  buildMrsiReport,
  mrsiResultTexts,
  mrsiSliceSvg,
  mrsiVoxelsCsv,
  mrsiZipArchive,
  writeNifti1Float32,
  writeNifti1Gz,
} from "../src/mrsi-outputs.js";

function makeSyntheticMrsiResult() {
  const dims = [4, 3, 2];
  const [nx, ny, nz] = dims;
  const total = nx * ny * nz;
  const geometry = {
    affine: [
      [10, 0, 0, -20.123456789],
      [0, 10, 0, -15.5],
      [0, 0, 15, 5.25],
      [0, 0, 0, 1],
    ],
    sformCode: 1,
    qformCode: 1,
    voxelSizeMm: [10, 10, 15],
    sourceNiftiVersion: 2,
    source: "NIfTI-MRS sform",
  };
  const mask = {
    dims,
    totalVoxels: total,
    selectedCount: 6,
    snr: new Array(total).fill(2),
    lipidRatio: new Array(total).fill(0.2),
    inVoi: new Array(total).fill(false),
    reasons: new Array(total).fill("low_snr"),
  };
  const voxels = Array.from({ length: total }, (_, idx) => {
    const x = idx % nx;
    const y = Math.floor(idx / nx) % ny;
    const z = Math.floor(idx / (nx * ny));
    const active = x >= 1 && x <= 2 && y === 1;
    if (!active) {
      return {
        index: idx,
        coords: [x, y, z],
        status: MRSI_VOXEL_STATUS.masked,
        maskReason: "low_snr",
        rawSnr: 2,
        lipidRatio: 0.2,
        inVoi: false,
        centerMm: null,
        fit: null,
        error: null,
      };
    }
    mask.snr[idx] = 35 + x * 4;
    mask.reasons[idx] = "selected";
    return {
      index: idx,
      coords: [x, y, z],
      status: MRSI_VOXEL_STATUS.fitted,
      maskReason: "selected",
      rawSnr: 35 + x * 4,
      lipidRatio: 0.15,
      inVoi: true,
      centerMm: [x * 10 - 20, y * 10 - 15.5, z * 15 + 5.25],
      fit: {
        method: "quest",
        unit: "a.u.",
        ratioTo: "Cr+PCr",
        water: false,
        coord: {
          ppm: [4.0, 3.0, 2.0, 1.0],
          data: [0.1, 0.8, 1.2, 0.2],
          fit: [0.1, 0.79, 1.19, 0.2],
          background: [0.05, 0.05, 0.05, 0.05],
          metabolites: [],
          gaps: [],
          summary: { snr: 30 + x, fwhmPpm: 0.04, shiftPpm: 0.002, phase0Deg: 5 },
        },
        rows: [
          { name: "NAA+NAAG", concentration: 12 + x + z, sdPercent: 3, ratio: 1.4 + 0.1 * x, combination: true },
          { name: "Cr+PCr", concentration: 8.5, sdPercent: 4, ratio: 1.0, combination: true },
          { name: "GPC+PCh", concentration: 1.9, sdPercent: 8, ratio: 0.22, combination: true },
        ],
      },
      error: null,
    };
  });
  const agg = aggregateMrsiMaps(dims, voxels, mask);
  return {
    kind: "mrsi",
    name: "synthetic_csi",
    format: "NIfTI-MRS (MRSI)",
    dims,
    geometry,
    hammingApplied: false,
    mask,
    method: "quest",
    basis: { id: "slaser-3t-te40", label: "semi-LASER, 3 T, TE 40 ms" },
    range: [4.0, 0.2],
    generated: new Date("2026-08-08T00:00:00Z"),
    voxels,
    representativeIndex: 1 + nx * (1 + ny * 0),
    ...agg,
  };
}

test("writeNifti1Float32 preserves dims, sform, qform, NaN masking, and audits float32 rounding", () => {
  const dims = [4, 3, 2];
  const geometry = {
    affine: [
      [10, 0, 0, -20.123456789],
      [0, 10, 0, -15.5],
      [0, 0, 15, 5.25],
      [0, 0, 0, 1],
    ],
    sformCode: 1,
    qformCode: 1,
    sourceNiftiVersion: 2,
  };
  const values = new Float32Array(24).fill(NaN);
  values[5] = 14.25;
  const nii = writeNifti1Float32(values, dims, geometry);
  assert.equal(nii.byteLength, 352 + 24 * 4);
  const dv = new DataView(nii.buffer, nii.byteOffset, nii.byteLength);
  assert.equal(dv.getInt32(0, true), 348);
  assert.equal(dv.getInt16(40, true), 3);
  assert.equal(dv.getInt16(42, true), 4);
  assert.equal(dv.getInt16(44, true), 3);
  assert.equal(dv.getInt16(46, true), 2);
  assert.equal(dv.getInt16(70, true), 16); // FLOAT32
  assert.equal(dv.getInt16(254, true), 1); // sform_code
  assert.ok(Math.abs(dv.getFloat32(280, true) - 10) < 1e-6);
  assert.ok(Math.abs(dv.getFloat32(280 + 12, true) - (-20.123456789)) < 1e-5);
  assert.equal(dv.getFloat32(352 + 5 * 4, true), 14.25);
  assert.ok(Number.isNaN(dv.getFloat32(352, true)));

  const gz = writeNifti1Gz(values, dims, geometry);
  assert.deepEqual(gunzipSync(gz), nii);

  const audit = auditNifti1AffineRounding(geometry, dims);
  assert.equal(audit.sourceNiftiVersion, 2);
  assert.equal(audit.exportNiftiVersion, 1);
  assert.ok(audit.maxCornerRoundingMm < 1e-5);
});

test("aggregateMrsiMaps, CSV, HTML report, SVG map, and ZIP bundle are consistent and deterministic", () => {
  const res = makeSyntheticMrsiResult();
  assert.equal(res.fittedCount, 4);
  assert.equal(res.failedCount, 0);
  assert.equal(res.maskedCount, 20);
  assert.equal(sanitizeMetaboliteSlug("NAA+NAAG"), "NAA_plus_NAAG");

  const csv = mrsiVoxelsCsv(res);
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, 25); // header + 24 voxels
  assert.match(lines[0], /NAA\+NAAG_conc_a\.u\./);

  const svg = mrsiSliceSvg(res, { metabolite: "NAA+NAAG", metric: "ratio", slice: 0 });
  assert.match(svg, /^<svg /);
  assert.doesNotMatch(svg, /#[0-9a-fA-F]{3,6}/);

  const html = buildMrsiReport(res, { app: "test", quest: "QUEST test" });
  assert.match(html, /MRSI Quantification Report: synthetic_csi/);
  assert.match(html, /NAA\+NAAG/);

  const zip1 = mrsiZipArchive(res, { app: "test" });
  const zip2 = mrsiZipArchive(res, { app: "test" });
  assert.deepEqual(zip1, zip2);
  const entries = unzipSync(zip1);
  assert.ok(entries["synthetic_csi_manifest.json"]);
  assert.ok(entries["synthetic_csi_voxels.csv"]);
  assert.ok(entries["synthetic_csi_mrsi_report.html"]);
  assert.ok(entries["maps/status_mask.nii.gz"]);
  assert.ok(entries["maps/NAA_plus_NAAG_conc.nii.gz"]);
  assert.ok(entries["maps/NAA_plus_NAAG_ratio.nii.gz"]);
  const manifest = JSON.parse(strFromU8(entries["synthetic_csi_manifest.json"]));
  assert.equal(manifest.fittedCount, 4);
  assert.equal(manifest.niftiExportAudit.sourceNiftiVersion, 2);

  const texts = mrsiResultTexts(res, { app: "test" });
  assert.ok(texts.mrsiReport && texts.mrsiVoxelsCsv && texts.mrsiMapsZip);
});

test("writeNifti1Float32 preserves distinct sform and qform independently and skips qform for sheared sform", () => {
  const dims = [2, 2, 1];
  const values = new Float32Array([1, 2, 3, 4]);
  // Distinct qform translated by +12 mm while sform has 0 mm translation
  const distinctGeom = {
    affine: [
      [10, 0, 0, 0],
      [0, 10, 0, 0],
      [0, 0, 10, 0],
      [0, 0, 0, 1],
    ],
    sform: [
      [10, 0, 0, 0],
      [0, 10, 0, 0],
      [0, 0, 10, 0],
      [0, 0, 0, 1],
    ],
    qform: [
      [10, 0, 0, 12],
      [0, 10, 0, 0],
      [0, 0, 10, 0],
      [0, 0, 0, 1],
    ],
    sformCode: 1,
    qformCode: 2,
  };
  const nii = writeNifti1Float32(values, dims, distinctGeom);
  const dv = new DataView(nii.buffer, nii.byteOffset, nii.byteLength);
  assert.equal(dv.getInt16(252, true), 2); // qform_code preserved
  assert.equal(dv.getInt16(254, true), 1); // sform_code preserved
  assert.equal(dv.getFloat32(268, true), 12); // qoffset_x == 12 mm
  assert.equal(dv.getFloat32(280 + 12, true), 0); // srow_x[3] == 0 mm

  // Sheared sform with no qform must NOT synthesize a rigid qform
  const shearedGeom = {
    affine: [
      [10, 3, 0, 0],
      [0, 10, 0, 0],
      [0, 0, 10, 0],
      [0, 0, 0, 1],
    ],
    sform: [
      [10, 3, 0, 0],
      [0, 10, 0, 0],
      [0, 0, 10, 0],
      [0, 0, 0, 1],
    ],
    qform: null,
    sformCode: 1,
    qformCode: 0,
  };
  const niiShear = writeNifti1Float32(values, dims, shearedGeom);
  const dvShear = new DataView(niiShear.buffer, niiShear.byteOffset, niiShear.byteLength);
  assert.equal(dvShear.getInt16(252, true), 0); // qform_code == 0 (no rigid synthesis)
  assert.equal(dvShear.getInt16(254, true), 1); // sform_code == 1
  assert.equal(dvShear.getFloat32(284, true), 3); // shear entry preserved in sform
});
