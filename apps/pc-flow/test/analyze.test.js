import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseNiftiVolumeHeader } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { analyze } from "../src/analyze.js";

function buildNifti1({ dims, data, datatype = 16, xyztUnits = 10, affine = null, voxOffset = 352 }) {
  const ndim = dims.length;
  const bytesPerVoxel = datatype === 2 ? 1 : datatype === 512 ? 2 : 4;
  const headerLen = Math.max(352, voxOffset);
  const totalBytes = headerLen + data.length * bytesPerVoxel;
  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);
  view.setInt32(0, 348, true);
  view.setInt16(40, ndim, true);
  for (let i = 0; i < ndim; i++) view.setInt16(42 + i * 2, dims[i], true);
  for (let i = ndim; i < 7; i++) view.setInt16(42 + i * 2, 1, true);
  view.setInt16(70, datatype, true);
  view.setInt16(72, bytesPerVoxel * 8, true);
  view.setFloat32(76, 1, true);
  const aff = affine ?? [
    [0.5, 0, 0, 0],
    [0, 0.5, 0, 0],
    [0, 0, 5.0, 0],
    [0, 0, 0, 1],
  ];
  view.setFloat32(80, Math.hypot(aff[0][0], aff[1][0], aff[2][0]), true);
  view.setFloat32(84, Math.hypot(aff[0][1], aff[1][1], aff[2][1]), true);
  view.setFloat32(88, Math.hypot(aff[0][2], aff[1][2], aff[2][2]), true);
  view.setFloat32(92, 0.1, true);
  view.setFloat32(108, voxOffset, true);
  view.setFloat32(112, 1, true);
  view.setFloat32(116, 0, true);
  view.setUint8(123, xyztUnits);
  view.setInt16(252, 0, true); // qform_code
  view.setInt16(254, 1, true); // sform_code
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      view.setFloat32(280 + (r * 4 + c) * 4, aff[r][c], true);
    }
  }
  const magic = "n+1\0";
  for (let i = 0; i < 4; i++) view.setUint8(344 + i, magic.charCodeAt(i));

  for (let i = 0; i < data.length; i++) {
    if (datatype === 2) view.setUint8(voxOffset + i, data[i]);
    else if (datatype === 512) view.setUint16(voxOffset + i * 2, data[i], true);
    else view.setFloat32(voxOffset + i * 4, data[i], true);
  }
  return new File([buf], "synthetic.nii");
}

function buildNifti2({ dims, data, xyztUnits = 10, affine = null }) {
  const ndim = dims.length;
  const voxOffset = 544;
  const buf = new ArrayBuffer(voxOffset + data.length * 4);
  const view = new DataView(buf);
  view.setInt32(0, 540, true);
  const magic = "n+2\0\r\n\x1a\n";
  for (let i = 0; i < 8; i++) view.setUint8(4 + i, magic.charCodeAt(i));
  view.setInt16(12, 16, true); // float32
  view.setInt16(14, 32, true);
  view.setBigInt64(16, BigInt(ndim), true);
  for (let i = 0; i < ndim; i++) view.setBigInt64(24 + i * 8, BigInt(dims[i]), true);
  for (let i = ndim; i < 7; i++) view.setBigInt64(24 + i * 8, 1n, true);
  const aff = affine ?? [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 5, 0],
    [0, 0, 0, 1],
  ];
  view.setFloat64(104, 1, true);
  view.setFloat64(112, 1, true);
  view.setFloat64(120, 1, true);
  view.setFloat64(128, 5, true);
  view.setFloat64(136, 0.1, true);
  view.setBigInt64(168, BigInt(voxOffset), true);
  view.setFloat64(176, 1, true);
  view.setFloat64(184, 0, true);
  view.setInt32(500, xyztUnits, true);
  view.setInt32(344, 0, true);
  view.setInt32(348, 1, true);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      view.setFloat64(400 + (r * 4 + c) * 8, aff[r][c], true);
    }
  }
  for (let i = 0; i < data.length; i++) {
    view.setFloat32(voxOffset + i * 4, data[i], true);
  }
  return new File([buf], "synthetic_n2.nii");
}

describe("pc-flow analyze()", () => {
  it("analyzes 4D phase + magnitude with unitless dynamic 4D ROI and preserves NIfTI-2 metadata", async () => {
    const nx = 16;
    const ny = 16;
    const nt = 8;
    const nPix = nx * ny;
    const ph = new Float32Array(nPix * nt);
    const mod = new Float32Array(nPix * nt).fill(100);
    const roi = new Uint8Array(nPix * nt);

    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const i = y * nx + x;
        const inVessel = x >= 6 && x < 10 && y >= 6 && y < 10;
        for (let t = 0; t < nt; t++) {
          const bg = -0.5;
          const v = inVessel ? bg + 40 + 20 * Math.sin((2 * Math.PI * t) / nt) : bg;
          ph[t * nPix + i] = v;
          if (inVessel) roi[t * nPix + i] = 1;
        }
      }
    }

    const aff = [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 5, 0],
      [0, 0, 0, 1],
    ];
    const phaseFile = buildNifti2({ dims: [nx, ny, 1, nt], data: ph, affine: aff });
    const magFile = buildNifti2({ dims: [nx, ny, 1, nt], data: mod, affine: aff });
    // Unitless (xyzt_units=0) 4D ROI matching phase affine in mm
    const roiFile = buildNifti1({ dims: [nx, ny, 1, nt], data: roi, datatype: 2, xyztUnits: 0, affine: aff });

    const out = await analyze(
      { phase: [phaseFile], magnitude: [magFile], mask: [roiFile] },
      { phaseEncoding: "cm_s", vencCmS: "100", backgroundOrder: "linear", unwrapAliasing: "off", rrIntervalMs: "1000" }
    );

    assert.equal(out.details.unitlessRoiMatched, true);
    assert.equal(out.details.maskSource, "dynamic_4d_roi");
    assert.equal(out.tables.metrics.rows.length, 1);
    const meanFlowIdx = out.tables.metrics.columns.indexOf("mean_flow_ml_min");
    const meanFlow = out.tables.metrics.rows[0][meanFlowIdx];
    // 16 pixels × 1 mm² × 40 cm/s × 0.6 = 384 mL/min
    assert.ok(Math.abs(meanFlow - 384) < 0.05, `Got ${meanFlow}`);
    assert.equal(out.tables.waveforms.rows.length, nt);

    // Output NIfTI preserves NIfTI-2 header version
    const outHdr = parseNiftiVolumeHeader(out.images.mean_velocity.bytes);
    assert.equal(outHdr.version, 2);
  });

  it("rejects malformed headers, invalid numeric syntax, and missing VENC/magnitude requirements", async () => {
    const nx = 8;
    const ny = 8;
    const nt = 4;
    const ph = new Float32Array(nx * ny * nt);
    const badOffset = buildNifti1({ dims: [nx, ny, 1, nt], data: ph, voxOffset: 348 });
    await assert.rejects(
      () => analyze({ phase: [badOffset] }, { phaseEncoding: "cm_s" }),
      /Invalid NIfTI vox_offset/
    );

    const goodPh = buildNifti1({ dims: [nx, ny, 1, nt], data: ph });
    const goodMag = buildNifti1({ dims: [nx, ny, 1, nt], data: new Float32Array(nx * ny * nt).fill(50) });

    await assert.rejects(
      () => analyze({ phase: [goodPh], magnitude: [goodMag] }, { phaseEncoding: "cm_s", vencCmS: "" }),
      /VENC \(cm\/s\) is required/
    );
    await assert.rejects(
      () => analyze({ phase: [goodPh], magnitude: [goodMag] }, { phaseEncoding: "cm_s", vencCmS: "0x64" }),
      /must be a valid number/
    );
    await assert.rejects(
      () => analyze({ phase: [goodPh] }, { phaseEncoding: "cm_s", vencCmS: "100", backgroundOrder: "none" }),
      /magnitude/i
    );

    // Reserved spatial-unit code 7 on ROI mask must be rejected (only 0 is unitless)
    const badUnitsRoi = buildNifti1({
      dims: [nx, ny, 1],
      data: new Uint8Array(nx * ny).fill(1),
      datatype: 2,
      xyztUnits: 7,
    });
    await assert.rejects(
      () => analyze({ phase: [goodPh], mask: [badUnitsRoi] }, { phaseEncoding: "cm_s", vencCmS: "100", backgroundOrder: "none" }),
      /spatial units/i
    );

    // 5D phase file with trailing dim[5]=1 is accepted
    const ph5d = buildNifti1({ dims: [nx, ny, 1, nt, 1], data: new Float32Array(nx * ny * nt).fill(20) });
    const maskOk = buildNifti1({ dims: [nx, ny, 1], data: new Uint8Array(nx * ny).fill(1), datatype: 2 });
    const out5d = await analyze(
      { phase: [ph5d], mask: [maskOk] },
      { phaseEncoding: "cm_s", vencCmS: "100", backgroundOrder: "none" }
    );
    assert.equal(out5d.tables.metrics.rows.length, 1);
  });

  it("interprets 3D x*y*frames ROI masks as dynamic frames, names mask on dim[3] mismatch, and accepts xyzt_units=0 phase with mm warning", async () => {
    const nx = 8;
    const ny = 8;
    const nt = 6;
    const nPix = nx * ny;
    const ph = new Float32Array(nPix * nt).fill(25);
    const aff = [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 5, 0],
      [0, 0, 0, 1],
    ];
    const phaseFile = buildNifti1({ dims: [nx, ny, 1, nt], data: ph, affine: aff });
    // Published-style 3D ROI mask stored as nx x ny x nt (frames along dim 3) with different z-step
    const roiData = new Uint8Array(nPix * nt);
    for (let t = 0; t < nt; t++) roiData[t * nPix + 3 * nx + 3] = 1;
    const mask3dFrames = buildNifti1({
      dims: [nx, ny, nt],
      data: roiData,
      datatype: 2,
      xyztUnits: 0,
      affine: [
        [1, 0, 0, 0],
        [0, 1, 0, 0],
        [0, 0, 1, 0],
        [0, 0, 0, 1],
      ],
    });

    const out3d = await analyze(
      { phase: [phaseFile], mask: [mask3dFrames] },
      { phaseEncoding: "cm_s", vencCmS: "100", backgroundOrder: "none" }
    );
    assert.equal(out3d.details.maskSource, "dynamic_4d_roi");
    assert.match(out3d.note, /3D ROI mask/i);
    assert.match(out3d.note, /within 0\.01 mm/i);

    // 4D mask stored as nx x ny x nt x 1 (dim[0]=4, dim[3]=nt, dim[4]=1) is also accepted
    const mask4dFrames = buildNifti1({
      dims: [nx, ny, nt, 1],
      data: roiData,
      datatype: 2,
      xyztUnits: 0,
      affine: [
        [1, 0, 0, 0],
        [0, 1, 0, 0],
        [0, 0, 1, 0],
        [0, 0, 0, 1],
      ],
    });
    const out4d = await analyze(
      { phase: [phaseFile], mask: [mask4dFrames] },
      { phaseEncoding: "cm_s", vencCmS: "100", backgroundOrder: "none" }
    );
    assert.equal(out4d.details.maskSource, "dynamic_4d_roi");

    // Non-matching multi-slice ROI mask names "ROI mask" and reports the frame count mismatch
    const badSliceMask = buildNifti1({ dims: [nx, ny, 3], data: new Uint8Array(nPix * 3).fill(1), datatype: 2, affine: aff });
    await assert.rejects(
      () => analyze({ phase: [phaseFile], mask: [badSliceMask] }, { phaseEncoding: "cm_s", vencCmS: "100", backgroundOrder: "none" }),
      /ROI mask has 3 slices\/frames.*phase series frame count \(6\)/i
    );

    // Phase series with xyzt_units=0 is accepted assuming mm and warns in report and provenance
    const unitlessPhase = buildNifti1({ dims: [nx, ny, 1, nt], data: ph, xyztUnits: 0, affine: aff });
    const staticMask = buildNifti1({ dims: [nx, ny, 1], data: new Uint8Array(nPix).fill(1), datatype: 2, affine: aff });
    const outUnitless = await analyze(
      { phase: [unitlessPhase], mask: [staticMask] },
      { phaseEncoding: "cm_s", vencCmS: "100", backgroundOrder: "none" }
    );
    assert.ok(outUnitless.details.warnings.some((w) => /assumed millimetres/i.test(w)));
    assert.match(outUnitless.note, /assumed millimetres/i);

    // Shifted 3D x*y*frames ROI mask exceeding 0.01 mm corner displacement is rejected consistently with CLI
    const shiftedMask = buildNifti1({
      dims: [nx, ny, nt],
      data: roiData,
      datatype: 2,
      xyztUnits: 0,
      affine: [
        [1, 0, 0, 0.05],
        [0, 1, 0, 0],
        [0, 0, 1, 0],
        [0, 0, 0, 1],
      ],
    });
    await assert.rejects(
      () => analyze({ phase: [phaseFile], mask: [shiftedMask] }, { phaseEncoding: "cm_s", vencCmS: "100", backgroundOrder: "none" }),
      /corner displacement/i
    );
  });
});
