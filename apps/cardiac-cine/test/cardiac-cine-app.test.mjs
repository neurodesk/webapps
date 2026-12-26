import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { analyze } from "../src/analyze.js";
import { csv, parseTable } from "../../../packages/analysis-workspace/src/tables.js";
import { showReport } from "../../../packages/analysis-workspace/src/view.js";

function makeNifti1({
  dims,
  affine,
  data,
  datatype = 2,
  xyztUnits = 10,
  pixdim4 = 0.05,
  voxOffset = 352,
  sclSlope = 1,
  sclInter = 0,
  extraDim5 = false,
}) {
  const bytesPerElem = datatype === 2 ? 1 : datatype === 4 ? 2 : 4;
  const totalBytes = voxOffset + data.length * bytesPerElem;
  const buf = new ArrayBuffer(totalBytes);
  const dv = new DataView(buf);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, extraDim5 ? 5 : 4, true);
  dv.setInt16(42, dims[0], true);
  dv.setInt16(44, dims[1], true);
  dv.setInt16(46, dims[2], true);
  dv.setInt16(48, dims[3], true);
  if (extraDim5) dv.setInt16(50, 1, true);
  dv.setInt16(70, datatype, true);
  dv.setInt16(72, bytesPerElem * 8, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, Math.hypot(affine[0][0], affine[1][0], affine[2][0]), true);
  dv.setFloat32(84, Math.hypot(affine[0][1], affine[1][1], affine[2][1]), true);
  dv.setFloat32(88, Math.hypot(affine[0][2], affine[1][2], affine[2][2]), true);
  dv.setFloat32(92, pixdim4, true);
  dv.setFloat32(108, voxOffset, true);
  dv.setFloat32(112, sclSlope, true);
  dv.setFloat32(116, sclInter, true);
  new Uint8Array(buf)[123] = xyztUnits;
  dv.setInt16(254, 1, true); // sform_code = 1
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      dv.setFloat32(280 + (r * 4 + c) * 4, affine[r][c], true);
    }
  }
  const magic = "n+1\0";
  for (let i = 0; i < 4; i++) new Uint8Array(buf)[344 + i] = magic.charCodeAt(i);
  for (let i = 0; i < data.length; i++) {
    if (datatype === 2) dv.setUint8(voxOffset + i, data[i]);
    else if (datatype === 4) dv.setInt16(voxOffset + i * 2, data[i], true);
    else dv.setFloat32(voxOffset + i * 4, data[i], true);
  }
  return new File([buf], "scan.nii");
}

function buildCineAndMask({ nx = 32, ny = 32, nz = 3, nt = 2, esMyo = true } = {}) {
  const n = nx * ny * nz * nt;
  const cine = new Int16Array(n);
  const mask = new Uint8Array(n);
  const cx = (nx - 1) / 2;
  const cy = (ny - 1) / 2;
  for (let t = 0; t < nt; t++) {
    const ri = t === 0 ? 7 : 5;
    const w = t === 0 ? 3 : 4.5;
    for (let z = 0; z < nz; z++) {
      const off = (t * nz + z) * nx * ny;
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          const r = Math.hypot(x - cx, y - cy);
          cine[off + x + y * nx] = r <= ri ? 500 : r <= ri + w ? 200 : 20;
          if (r <= ri) mask[off + x + y * nx] = 2;
          else if ((t === 0 || esMyo) && r <= ri + w) mask[off + x + y * nx] = 1;
        }
      }
    }
  }
  return { cine, mask, dims: [nx, ny, nz, nt] };
}

test("analyze() computes tables, NIfTI outputs, handles unit conversions and 5D singletons, and omits unavailable ES map", async () => {
  const { cine, mask, dims } = buildCineAndMask({ esMyo: true });
  const affMm = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 5, 0], [0, 0, 0, 1]];
  const affUm = [[1000, 0, 0, 0], [0, 1000, 0, 0], [0, 0, 5000, 0], [0, 0, 0, 1]];

  const resMm = await analyze(
    {
      cine: [makeNifti1({ dims, affine: affMm, data: cine, datatype: 4, xyztUnits: 10, extraDim5: true })],
      mask: [makeNifti1({ dims, affine: affMm, data: mask, datatype: 2, xyztUnits: 0 })],
    },
    { unitScale: "clinical", heartRateBpm: "70" }
  );
  const resUm = await analyze(
    {
      cine: [makeNifti1({ dims, affine: affUm, data: cine, datatype: 4, xyztUnits: 11 })],
      mask: [makeNifti1({ dims, affine: affUm, data: mask, datatype: 2, xyztUnits: 11 })],
    },
    { unitScale: "clinical", heartRateBpm: "70" }
  );

  assert.ok(Math.abs(resMm.details.global.edvMl - resUm.details.global.edvMl) < 1e-6);
  assert.equal(resMm.details.unitlessMaskMatched, true);
  assert.ok(resMm.images.ed_segmentation && resMm.images.wall_thickness_ed && resMm.images.wall_thickness_es);
  assert.ok(resMm.tables.metrics && resMm.tables.slices && resMm.tables.sectors && resMm.tables.time_volume);

  // Absent ES myocardium omits wall_thickness_es NIfTI product
  const noEs = buildCineAndMask({ esMyo: false });
  const resNoEs = await analyze(
    {
      cine: [makeNifti1({ dims, affine: affMm, data: noEs.cine, datatype: 4, xyztUnits: 10 })],
      mask: [makeNifti1({ dims, affine: affMm, data: noEs.mask, datatype: 2, xyztUnits: 10 })],
    },
    { unitScale: "clinical" }
  );
  assert.equal(resNoEs.images.wall_thickness_es, undefined);
  assert.ok(resNoEs.images.wall_thickness_ed);

  // High custom label IDs (> 255) are preserved losslessly in ed_segmentation (Uint16Array, never clamped to 255)
  const highMask = new Uint16Array(mask.length);
  for (let i = 0; i < mask.length; i += 1) {
    highMask[i] = mask[i] === 2 ? 300 : mask[i] === 1 ? 301 : 0;
  }
  const bufHi = new ArrayBuffer(352 + highMask.length * 2);
  const dvHi = new DataView(bufHi);
  dvHi.setInt32(0, 348, true);
  dvHi.setInt16(40, 4, true);
  dvHi.setInt16(42, dims[0], true);
  dvHi.setInt16(44, dims[1], true);
  dvHi.setInt16(46, dims[2], true);
  dvHi.setInt16(48, dims[3], true);
  dvHi.setInt16(70, 512, true); // UINT16
  dvHi.setInt16(72, 16, true);
  dvHi.setFloat32(76, 1, true);
  dvHi.setFloat32(80, 1, true);
  dvHi.setFloat32(84, 1, true);
  dvHi.setFloat32(88, 5, true);
  dvHi.setFloat32(108, 352, true);
  new Uint8Array(bufHi)[123] = 10;
  dvHi.setInt16(254, 1, true);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) dvHi.setFloat32(280 + (r * 4 + c) * 4, affMm[r][c], true);
  for (let i = 0; i < 4; i++) new Uint8Array(bufHi)[344 + i] = "n+1\0".charCodeAt(i);
  for (let i = 0; i < highMask.length; i++) dvHi.setUint16(352 + i * 2, highMask[i], true);

  const resHi = await analyze(
    {
      cine: [makeNifti1({ dims, affine: affMm, data: cine, datatype: 4, xyztUnits: 10 })],
      mask: [new File([bufHi], "high_labels.nii")],
    },
    { labelConvention: "custom", lvLabel: 300, myoLabel: 301, rvLabel: 0 }
  );
  assert.ok(resHi.images.ed_segmentation.preview.data instanceof Uint16Array);
  assert.ok(resHi.images.ed_segmentation.preview.data.includes(300));
  assert.ok(resHi.images.ed_segmentation.preview.data.includes(301));
  assert.equal(resHi.images.ed_segmentation.preview.data.includes(255), false);
});

test("analyze() assumes mm with warning for unitless xyzt_units=0 cine, and rejects malformed vox_offset, reserved unit codes, and grid mismatches", async () => {
  const { cine, mask, dims } = buildCineAndMask();
  const affMm = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 5, 0], [0, 0, 0, 1]];
  const affShifted = [[1, 0, 0, 2], [0, 1, 0, 0], [0, 0, 5, 0], [0, 0, 0, 1]];

  const resUnitlessCine = await analyze({
    cine: [makeNifti1({ dims, affine: affMm, data: cine, datatype: 4, xyztUnits: 0 })],
    mask: [makeNifti1({ dims, affine: affMm, data: mask, datatype: 2, xyztUnits: 10 })],
  });
  assert.equal(resUnitlessCine.details.unitlessCineAssumedMm, true);
  assert.equal(resUnitlessCine.details.provenance.assumedMillimetres, true);
  assert.ok(resUnitlessCine.details.warnings.some((w) => /assumed millimetres/i.test(w)));
  assert.match(resUnitlessCine.note, /assumed millimetres/i);

  await assert.rejects(
    analyze({
      cine: [makeNifti1({ dims, affine: affMm, data: cine, datatype: 4, xyztUnits: 4 })],
      mask: [makeNifti1({ dims, affine: affMm, data: mask, datatype: 2, xyztUnits: 10 })],
    }),
    /spatial units/i
  );

  await assert.rejects(
    analyze({
      cine: [makeNifti1({ dims, affine: affMm, data: cine, datatype: 4, voxOffset: 348 })],
      mask: [makeNifti1({ dims, affine: affMm, data: mask, datatype: 2 })],
    }),
    /vox_offset/i
  );

  await assert.rejects(
    analyze({
      cine: [makeNifti1({ dims, affine: affMm, data: cine, datatype: 4 })],
      mask: [makeNifti1({ dims, affine: affShifted, data: mask, datatype: 2 })],
    }),
    /grids differ/i
  );
});

test("analyze() never fabricates heart rate and renders unavailable Cardiac Output as '—' in report while keeping CSV empty", async () => {
  const { cine, mask, dims } = buildCineAndMask({ esMyo: false });
  const affMm = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 5, 0], [0, 0, 0, 1]];

  const resNoHr = await analyze(
    {
      cine: [makeNifti1({ dims, affine: affMm, data: cine, datatype: 4, xyztUnits: 10 })],
      mask: [makeNifti1({ dims, affine: affMm, data: mask, datatype: 2, xyztUnits: 10 })],
    },
    { unitScale: "preclinical", heartRateBpm: "", bsaM2: "1.8" }
  );

  // Never fabricates HR or CO
  assert.equal(resNoHr.details.global.heartRateBpm, null);
  assert.equal(resNoHr.details.global.cardiacOutputMlMin, null);
  assert.equal(resNoHr.details.global.cardiacOutputLMin, null);

  const coRow = resNoHr.tables.metrics.rows.find((row) => row[0] === "Cardiac Output (CO)");
  const ciRow = resNoHr.tables.metrics.rows.find((row) => row[0] === "Cardiac Index (CI)");
  const esMassRow = resNoHr.tables.metrics.rows.find((row) => row[0] === "LV Myocardial Mass (ES)");
  assert.equal(coRow[1], null);
  assert.equal(coRow[3], "Unavailable (no measured HR)");
  assert.equal(ciRow[1], null);
  assert.equal(esMassRow[1], null);

  // CSV keeps numeric missing values cleanly empty (not an em-dash string)
  const parsedCsv = parseTable(csv(resNoHr.tables.metrics));
  const coCsv = parsedCsv.find((r) => r.Metric === "Cardiac Output (CO)");
  assert.equal(coCsv.Value, "");
  assert.equal(coCsv.Unit, "mL/min");

  // Rendered HTML report table via analysis-workspace's showReport displays "—" for unavailable CO and ES metrics
  const dom = new JSDOM("<!doctype html><html><body><section id='report'></section></body></html>");
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevOption = globalThis.Option;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.Option = dom.window.Option;
  globalThis.window.matchMedia = () => ({ matches: false });
  try {
    const reportEl = dom.window.document.getElementById("report");
    showReport(reportEl, resNoHr.tables.metrics, resNoHr.note, resNoHr.plot);
    const renderedRows = [...reportEl.querySelectorAll("tbody tr")].map((tr) =>
      [...tr.querySelectorAll("td")].map((td) => td.textContent)
    );
    const renderedCo = renderedRows.find((cells) => cells[0] === "Cardiac Output (CO)");
    const renderedCi = renderedRows.find((cells) => cells[0] === "Cardiac Index (CI)");
    const renderedEsMass = renderedRows.find((cells) => cells[0] === "LV Myocardial Mass (ES)");
    assert.equal(renderedCo[1], "—");
    assert.equal(renderedCi[1], "—");
    assert.equal(renderedEsMass[1], "—");
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.Option = prevOption;
  }

  // Providing measured HR computes numeric CO cleanly
  const resWithHr = await analyze(
    {
      cine: [makeNifti1({ dims, affine: affMm, data: cine, datatype: 4, xyztUnits: 10 })],
      mask: [makeNifti1({ dims, affine: affMm, data: mask, datatype: 2, xyztUnits: 10 })],
    },
    { unitScale: "clinical", heartRateBpm: "67" }
  );
  const coWithHr = resWithHr.tables.metrics.rows.find((row) => row[0] === "Cardiac Output (CO)");
  assert.equal(typeof coWithHr[1], "number");
  assert.ok(coWithHr[1] > 0);

  // Non-periodic cine ending at ES (no filling captured after ES): PFR must render as null/empty/—
  // across JSON details, CSV export, and HTML report table (never 0 or NaN).
  const nx10 = 20;
  const ny10 = 20;
  const nz10 = 3;
  const nt10 = 10;
  const cine10 = new Int16Array(nx10 * ny10 * nz10 * nt10).fill(100);
  const mask10 = new Uint8Array(nx10 * ny10 * nz10 * nt10);
  for (let t = 0; t < nt10; t++) {
    const r = 7.5 - t * 0.45;
    for (let z = 0; z < nz10; z++) {
      for (let y = 0; y < ny10; y++) {
        for (let x = 0; x < nx10; x++) {
          if (Math.hypot(x - 9.5, y - 9.5) <= r) {
            mask10[x + nx10 * (y + ny10 * (z + nz10 * t))] = 2;
          }
        }
      }
    }
  }
  const dims10 = [nx10, ny10, nz10, nt10];
  const resNoFill = await analyze(
    {
      cine: [makeNifti1({ dims: dims10, affine: affMm, data: cine10, datatype: 4, xyztUnits: 10 })],
      mask: [makeNifti1({ dims: dims10, affine: affMm, data: mask10, datatype: 2, xyztUnits: 10 })],
    },
    { unitScale: "clinical", frameDurationMs: "40", heartRateBpm: "" }
  );
  assert.equal(resNoFill.details.dynamics.available, true);
  assert.ok(resNoFill.details.dynamics.perMlS > 0);
  assert.equal(resNoFill.details.dynamics.pfrMlS, null);
  assert.match(resNoFill.details.dynamics.pfrReason, /filling after end-systole was not captured/i);
  const pfrRow = resNoFill.tables.metrics.rows.find((row) => row[0] === "Peak Filling Rate (PFR)");
  assert.equal(pfrRow[1], null);
  assert.match(pfrRow[3], /Unavailable.*filling after end-systole was not captured/i);
  const pfrCsv = parseTable(csv(resNoFill.tables.metrics)).find((r) => r.Metric === "Peak Filling Rate (PFR)");
  assert.equal(pfrCsv.Value, "");

  const dom2 = new JSDOM("<!doctype html><html><body><section id='report'></section></body></html>");
  const prevDoc2 = globalThis.document;
  const prevWin2 = globalThis.window;
  const prevOption2 = globalThis.Option;
  globalThis.document = dom2.window.document;
  globalThis.window = dom2.window;
  globalThis.Option = dom2.window.Option;
  globalThis.window.matchMedia = () => ({ matches: false });
  try {
    const reportEl2 = dom2.window.document.getElementById("report");
    showReport(reportEl2, resNoFill.tables.metrics, resNoFill.note, resNoFill.plot);
    const rows2 = [...reportEl2.querySelectorAll("tbody tr")].map((tr) =>
      [...tr.querySelectorAll("td")].map((td) => td.textContent)
    );
    const renderedPfr = rows2.find((cells) => cells[0] === "Peak Filling Rate (PFR)");
    assert.equal(renderedPfr[1], "—");
  } finally {
    globalThis.document = prevDoc2;
    globalThis.window = prevWin2;
    globalThis.Option = prevOption2;
  }
});
