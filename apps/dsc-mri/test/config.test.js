import assert from "node:assert/strict";
import test from "node:test";
import { writeNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { buildCirculantAifMatrix, cumtrapz } from "@neurodesk/dsc-mri";
import { analyze } from "../src/analyze.js";

function gammaVariateAif(nt, tr, t0 = 24, alpha = 3.0, beta = 2.5, peakScale = 40.0) {
  const aif = new Float64Array(nt);
  for (let i = 0; i < nt; i++) {
    const dt = i * tr - t0;
    if (dt > 0) {
      const u = dt / (alpha * beta);
      aif[i] = peakScale * Math.pow(u, alpha) * Math.exp(alpha * (1.0 - u));
    }
  }
  return aif;
}

function make4DFile(name, dims3, frames, data, affine, trSec = 2.0) {
  const [nx, ny, nz] = dims3;
  const nVox = nx * ny * nz;
  const nSamples = nVox * frames;
  const buf = new ArrayBuffer(352 + nSamples * 4);
  const dv = new DataView(buf);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 4, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, frames, true);
  dv.setInt16(70, 16, true); // float32
  dv.setInt16(72, 32, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, 1.8, true);
  dv.setFloat32(84, 2.2, true);
  dv.setFloat32(88, 3.0, true);
  dv.setFloat32(92, trSec, true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setFloat32(116, 0, true);
  dv.setUint8(123, 2 | 8); // mm | sec
  dv.setInt16(252, 0, true);
  dv.setInt16(254, 1, true); // sform_code = 1
  const a = affine ?? [
    [-1.8, 0.1, 0, 10],
    [0.1, -2.2, 0, 10],
    [0, 0, 3.0, 0],
    [0, 0, 0, 1],
  ];
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      dv.setFloat32(280 + (r * 4 + c) * 4, a[r][c], true);
    }
  }
  const magic = "n+1\0";
  for (let i = 0; i < 4; i += 1) dv.setUint8(344 + i, magic.charCodeAt(i));
  new Float32Array(buf, 352, nSamples).set(data);
  return new File([buf], name, { type: "application/octet-stream" });
}

function make3DFile(name, dims3, data, affine) {
  const bytes = writeNiftiVolume(
    {
      dims: dims3,
      affine: affine ?? [
        [-1.8, 0.1, 0, 10],
        [0.1, -2.2, 0, 10],
        [0, 0, 3.0, 0],
        [0, 0, 0, 1],
      ],
      data,
    },
    name,
  );
  return new File([bytes], name, { type: "application/octet-stream" });
}

function buildSyntheticDsc(dims3, nt, tr) {
  const [nx, ny, nz] = dims3;
  const nVox = nx * ny * nz;
  const teSec = 0.045;
  const aif = gammaVariateAif(nt, tr, 24, 3.0, 2.5, 40.0);
  const G = buildCirculantAifMatrix(aif);
  const n2 = 2 * nt;

  const convolve = (cbf, mtt) => {
    const r = new Float64Array(n2);
    for (let i = 0; i < nt; i += 1) r[i] = cbf * Math.exp(-(i * tr) / mtt);
    const out = new Float64Array(nt);
    for (let i = 0; i < nt; i += 1) {
      let s = 0;
      for (let j = 0; j < n2; j += 1) s += G[i * n2 + j] * r[j];
      out[i] = s * tr;
    }
    return out;
  };

  const cNormal = convolve(0.01, 4.0);
  const cNormalInt = cumtrapz(cNormal, tr);
  const cTumorLeak = new Float64Array(nt);
  for (let t = 0; t < nt; t += 1) cTumorLeak[t] = 2.0 * cNormal[t] - 0.05 * cNormalInt[t];

  const data4d = new Float32Array(nVox * nt);
  const roiMask = new Float32Array(nVox);
  const aifMask = new Float32Array(nVox);

  for (let v = 0; v < nVox; v += 1) {
    const isAif = v === 0 || v === 1;
    const isTumor = v >= 2 && v < 8;
    const curve = isAif ? aif : isTumor ? cTumorLeak : cNormal;
    roiMask[v] = isTumor ? 2 : 1;
    if (isAif) aifMask[v] = 1;
    for (let t = 0; t < nt; t += 1) {
      data4d[t * nVox + v] = 600 * Math.exp(-teSec * curve[t]);
    }
  }
  return { data4d, roiMask, aifMask };
}

test("analyze runs oSVD + BSW with anisotropic oblique affine, multi-ROI mask, and custom AIF mask", async () => {
  const dims = [4, 4, 2];
  const nt = 45;
  const tr = 2.0;
  const { data4d, roiMask, aifMask } = buildSyntheticDsc(dims, nt, tr);

  const out = await analyze(
    {
      image: [make4DFile("dsc.nii", dims, nt, data4d, null, tr)],
      mask: [make3DFile("mask.nii", dims, roiMask)],
      aifMask: [make3DFile("aif.nii", dims, aifMask)],
    },
    {
      deconvolutionMethod: "oSVD",
      leakageCorrection: "bsw",
      teMs: 45,
      trSec: tr,
      oiThreshold: 0.065,
      baselineMode: "auto",
    },
  );

  assert.equal(out.details.aifSource, "mask");
  assert.equal(out.details.maskSource, "baseline_s0_threshold");
  assert.equal(out.details.roiMaskLoaded, true);
  assert.equal(out.details.headerTrSec, 2.0);
  // Whole slab mask + All masked ROIs + ROI 1 (normal) + ROI 2 (tumor leaking)
  assert.equal(out.tables.metrics.rows.length, 4);
  assert.equal(out.tables.curves.rows.length, nt);
  assert.ok(out.images.rcbv && out.images.rcbv_norm && out.images.rcbf && out.images.mtt && out.images.k2);
  assert.ok(out.images.aif_mask && out.images.valid_mask && out.images.svd_threshold);

  // ROI 2 (leaking tumor) has higher BSW-corrected rCBV than uncorrected rCBV and positive K2
  const roi2Row = out.tables.metrics.rows[3];
  assert.equal(roi2Row[0], "ROI 2");
  const roi2RcbvCorr = roi2Row[6];
  const roi2RcbvUncorr = roi2Row[7];
  const roi2K2 = roi2Row[14];
  assert.ok(roi2RcbvCorr > roi2RcbvUncorr + 1.0, `BSW should raise tumor rCBV (${roi2RcbvUncorr} -> ${roi2RcbvCorr})`);
  assert.ok(roi2K2 > 0.01, `Expected positive K2 in T1-leaking tumor ROI (got ${roi2K2})`);

  // Uploading a small tumor-only ROI mask must NOT change whole-slab AIF, WBNE, rCBV, or rCBF calibration
  const smallRoi = new Float32Array(dims[0] * dims[1] * dims[2]);
  for (let v = 2; v < 8; v += 1) smallRoi[v] = 1;
  const imgFile = make4DFile("dsc.nii", dims, nt, data4d, null, tr);
  const outNoRoi = await analyze(
    { image: [imgFile] },
    { deconvolutionMethod: "oSVD", leakageCorrection: "bsw", teMs: 45, trSec: tr, oiThreshold: 0.065 },
  );
  const outSmallRoi = await analyze(
    { image: [imgFile], mask: [make3DFile("tumor_roi.nii", dims, smallRoi)] },
    { deconvolutionMethod: "oSVD", leakageCorrection: "bsw", teMs: 45, trSec: tr, oiThreshold: 0.065 },
  );
  assert.equal(outSmallRoi.details.summary.aifPeak, outNoRoi.details.summary.aifPeak);
  assert.equal(outSmallRoi.details.summary.wbneMedianRcbv, outNoRoi.details.summary.wbneMedianRcbv);
  assert.equal(outSmallRoi.details.summary.rcbv.median, outNoRoi.details.summary.rcbv.median);
  assert.equal(outSmallRoi.details.summary.rcbf.median, outNoRoi.details.summary.rcbf.median);
});

test("analyze omits k2 when leakageCorrection='none', warns on TR mismatch, and rejects bad companion vox_offset < 352", async () => {
  const dims = [4, 4, 2];
  const nt = 45;
  const { data4d, roiMask, aifMask } = buildSyntheticDsc(dims, nt, 2.0);
  const imgFile = make4DFile("dsc.nii", dims, nt, data4d, null, 2.0);
  const aifFile = make3DFile("aif.nii", dims, aifMask);

  const outNone = await analyze(
    { image: [imgFile], aifMask: [aifFile] },
    {
      deconvolutionMethod: "cSVD",
      svdThreshold: 0.15,
      leakageCorrection: "none",
      teMs: 45,
      trSec: 2.5, // intentionally differs > 5% from header 2.0 s
    },
  );
  assert.equal(outNone.images.k2, undefined);
  assert.ok(outNone.details.warnings.some((w) => /differs from NIfTI header/.test(w)));

  // Reject single-file primary 4D NIfTI-1 with vox_offset = 348 (< 352 overlaps extension bytes)
  const rawPrimary = new Uint8Array(await imgFile.arrayBuffer());
  const badPrimaryOffset = rawPrimary.slice();
  new DataView(badPrimaryOffset.buffer).setFloat32(108, 348, true);
  await assert.rejects(
    () =>
      analyze(
        { image: [new File([badPrimaryOffset], "bad_primary_offset.nii")] },
        { deconvolutionMethod: "oSVD", leakageCorrection: "bsw", teMs: 45, trSec: 2.0 },
      ),
    /Primary 4D NIfTI-1.*vox_offset/,
  );

  // Reject single-file companion NIfTI-1 with vox_offset = 348 (< 352 overlaps extension bytes)
  const validMask = make3DFile("mask.nii", dims, roiMask);
  const raw = new Uint8Array(await validMask.arrayBuffer());
  const badOffset = raw.slice();
  new DataView(badOffset.buffer).setFloat32(108, 348, true);
  await assert.rejects(
    () =>
      analyze(
        { image: [imgFile], mask: [new File([badOffset], "bad_offset.nii")] },
        { deconvolutionMethod: "oSVD", leakageCorrection: "bsw", teMs: 45, trSec: 2.0 },
      ),
    /vox_offset/,
  );

  // Reject misaligned companion grid
  const shiftedAffine = [
    [-1.8, 0.1, 0, 25],
    [0.1, -2.2, 0, 10],
    [0, 0, 3.0, 0],
    [0, 0, 0, 1],
  ];
  const shiftedMask = make3DFile("shifted.nii", dims, roiMask, shiftedAffine);
  await assert.rejects(
    () =>
      analyze(
        { image: [imgFile], mask: [shiftedMask] },
        { deconvolutionMethod: "oSVD", leakageCorrection: "bsw", teMs: 45, trSec: 2.0 },
      ),
    /Image grids differ/,
  );
});
