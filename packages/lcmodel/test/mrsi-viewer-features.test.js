import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { gzipSync } from "fflate";
import { parseCoord } from "../src/lcmodel-io.js";
import { loadLcmodel } from "../src/wasm.js";
import { writeNifti1Float32 } from "../src/mrsi-outputs.js";
import {
  applyAffine,
  applyB0DisplayShift,
  applyQcThresholds,
  axisDirection,
  buildRoiOutlineVolume,
  complexComponent,
  computeBandIntegral,
  computeDmiTimeCourse,
  computeLineProfile,
  computeMapDelta,
  computeRoiCoverage,
  computeRoiMeanSpectrum,
  computeRoiMetaboliteStats,
  computeRoiSliceProfile,
  computeSharedWindow,
  computeSpectralMap,
  defaultPpmRange,
  defaultRefPpm,
  dmiTimeCourseCsv,
  fftComplex,
  fieldStrengthT,
  gridsMatch,
  invertAffine4,
  mrsiUnrotation,
  multiplyAffine,
  parseNucleus,
  peakMarkersFor,
  ppmBandIndices,
  profileToCsv,
  resliceVolumeToMrsiFrame,
  roiMaskLabels,
  sameAxes,
  sampleFieldMapAtMm,
  selectRoiMembers,
} from "../src/mrsi-analysis.js";
import {
  areCompatibleDicomCoils,
  assembleDicomMrsiCubes,
  buildPpmAxis,
  combineDicomCoilCubes,
  computeLazyMrsiMask,
  fidToSpectrum,
  formatLcmodelRaw,
  loadCoordGridStudy,
  loadDmiStudy,
  loadNiftiScalarVolume,
  openLazyDicomMrsi,
  openLazyNiftiMrs,
  parseCoordVoxelCoords,
  readNiftiGridGeometry,
} from "../src/mrsi-ingest.js";
import { fitSeries, spectrumSvg } from "../src/spectrum-plot.js";
import {
  applyMatchPeaks,
  renderDmiTimeCourseSvg,
  renderProfileSvg,
  renderSpectrumPython,
  renderSpectrumSvg,
} from "../src/spectrum-export.js";

/** Helper to construct a Blob-like sliceable source around a Uint8Array for lazy reader tests. */
function makeSliceable(u8, name) {
  return {
    name,
    size: u8.byteLength,
    slice(start, end) {
      const sub = u8.slice(start, end);
      return { arrayBuffer: async () => sub.buffer };
    },
    arrayBuffer: async () => u8.slice().buffer,
  };
}

/** Build an uncompressed NIfTI-1 COMPLEX64 NIfTI-MRS cube for testing lazy streaming. */
function makeSyntheticNiftiMrs({
  dims = [2, 2, 1],
  nt = 32,
  nCoils = 2,
  nDyn = 1,
  nucleus = "31P",
  freqMhz = 120.0,
  swHz = 4000,
  kSpace = false,
  dim5Tag = "DIM_COIL",
  dim6Tag = "DIM_DYN",
  xyztUnits = 10, // mm (2) + s (8)
} = {}) {
  const [nx, ny, nz] = dims;
  const hasDim5 = nCoils > 1 || (dim5Tag !== "DIM_COIL" && nCoils >= 1);
  const ndim = nDyn > 1 ? 6 : (nCoils > 1 ? 5 : 4);
  const tUnitScale = (xyztUnits & 0x38) === 16 ? 1e3 : (xyztUnits & 0x38) === 24 ? 1e6 : 1;
  const xyzUnitScale = (xyztUnits & 0x07) === 1 ? 1e-3 : (xyztUnits & 0x07) === 3 ? 1e3 : 1;
  const meta = {
    SpectrometerFrequency: [freqMhz],
    ResonantNucleus: [nucleus],
    SpectralWidth: swHz,
    EchoTime: 0.03,
    RepetitionTime: 2.0,
    SequenceName: "CSI",
    ...(hasDim5 && nCoils > 1 && dim5Tag ? { dim_5: dim5Tag } : {}),
    ...(nDyn > 1 && dim6Tag ? { dim_6: dim6Tag } : {}),
    ...(kSpace ? { kSpace } : {}),
  };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(meta));
  const esize = Math.ceil((8 + jsonBytes.byteLength) / 16) * 16;
  const voxOffset = 352 + esize;
  const totalPts = nx * ny * nz * nt * nCoils * nDyn;
  const buf = new ArrayBuffer(voxOffset + totalPts * 8);
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, ndim, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, nt, true);
  dv.setInt16(50, nCoils, true);
  dv.setInt16(52, nDyn, true);
  dv.setInt16(70, 32, true); // COMPLEX64
  dv.setInt16(72, 64, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, 10 * xyzUnitScale, true);
  dv.setFloat32(84, 10 * xyzUnitScale, true);
  dv.setFloat32(88, 10 * xyzUnitScale, true);
  dv.setFloat32(92, (1 / swHz) * tUnitScale, true);
  dv.setFloat32(108, voxOffset, true);
  u8[123] = xyztUnits;
  dv.setInt16(254, 1, true);
  dv.setFloat32(280, 10 * xyzUnitScale, true);
  dv.setFloat32(300, 10 * xyzUnitScale, true);
  dv.setFloat32(320, 10 * xyzUnitScale, true);
  u8.set([0x6e, 0x2b, 0x31, 0x00], 344);
  u8[348] = 1; // extension flag
  dv.setInt32(352, esize, true);
  dv.setInt32(356, 44, true); // NIfTI-MRS JSON ecode
  u8.set(jsonBytes, 360);

  const nVox = nx * ny * nz;
  for (let d = 0; d < nDyn; d += 1) {
    // Phase drift & amplitude variation across dynamics so highest-power dynamic selection is exercised
    const dynPhase = d * 1.1;
    const dynAmp = d === nDyn - 1 ? 2.5 : 1.0;
    for (let c = 0; c < nCoils; c += 1) {
      const coilPhase = c * 0.7;
      for (let v = 0; v < nVox; v += 1) {
        const amp = (v + 1) * (c + 1) * dynAmp;
        for (let t = 0; t < nt; t += 1) {
          const idx = v + t * nVox + c * nVox * nt + d * nVox * nt * nCoils;
          const decay = Math.exp(-t * 0.08);
          const ang = dynPhase + coilPhase + 2 * Math.PI * 0.15 * t;
          dv.setFloat32(voxOffset + idx * 8, amp * decay * Math.cos(ang), true);
          dv.setFloat32(voxOffset + idx * 8 + 4, amp * decay * Math.sin(ang), true);
        }
      }
    }
  }
  return u8;
}

/** Build a synthetic Explicit, Implicit-VR, or Big-Endian Siemens MR Spectroscopy DICOM. */
function makeSyntheticDicomMrsi({
  cols = 2,
  rows = 2,
  frames = 1,
  nPts = 32,
  scale = 1,
  seriesUid = "1.2.3.4.5.1",
  seriesDesc = "CSI_TEST",
  sopInstanceUid = null,
  coilId = "RX1",
  acquisitionNumber = 1,
  implicitVr = false,
  bigEndian = false,
  withUndefinedSq = false,
  acqType = "CSI",
  dataRep = null,
  signalDomain = null,
  classicVe = false,
  shortSpecLen = false,
  ipp = "-20\\-10\\5",
  perFrameIpps = null,
  chemShiftRef = null,
  csaCreatorElem = null,
} = {}) {
  const chunks = [];
  const pushU16 = (v, le = !bigEndian) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v, le); chunks.push(b); };
  const pushU32 = (v, le = !bigEndian) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, le); chunks.push(b); };
  const pushStr = (s) => chunks.push(new TextEncoder().encode(s));
  const addTag = (g, e, vr, payload, forceExplicit = false) => {
    const le = g === 0x0002 ? true : !bigEndian;
    pushU16(g, le);
    pushU16(e, le);
    const bytes = typeof payload === "string"
      ? new TextEncoder().encode(payload.length % 2 === 1 ? `${payload} ` : payload)
      : payload;
    if (g === 0x0002 || forceExplicit || !implicitVr) {
      pushStr(vr);
      if (["OB", "OD", "OF", "OW", "SQ", "UN"].includes(vr)) {
        pushU16(0, le);
        pushU32(bytes.byteLength, le);
      } else {
        pushU16(bytes.byteLength, le);
      }
    } else {
      pushU32(bytes.byteLength, le);
    }
    chunks.push(bytes);
  };
  const leData = !bigEndian;
  const u16Bytes = (v) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v, leData); return b; };
  const u32Bytes = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, leData); return b; };
  const f64Bytes = (v) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v, leData); return b; };

  chunks.push(new Uint8Array(128));
  pushStr("DICM");
  const ts = implicitVr ? "1.2.840.10008.1.2" : (bigEndian ? "1.2.840.10008.1.2.2" : "1.2.840.10008.1.2.1");
  addTag(0x0002, 0x0010, "UI", ts, true);
  addTag(0x0008, 0x0016, "UI", "1.2.840.10008.5.1.4.1.1.4.2"); // MR Spectroscopy Storage
  if (sopInstanceUid) addTag(0x0008, 0x0018, "UI", sopInstanceUid);
  addTag(0x0008, 0x103e, "LO", seriesDesc);
  if (acqType) addTag(0x0018, 0x9200, "CS", acqType);
  if (coilId) addTag(0x0018, 0x1250, "SH", coilId);
  addTag(0x0018, 0x0050, "DS", "15.0");
  addTag(0x0018, 0x0080, "DS", "2000");
  addTag(0x0018, 0x0081, "DS", "35");
  addTag(0x0018, 0x9052, "FD", f64Bytes(2000)); // SpectralWidth
  if (chemShiftRef != null) addTag(0x0018, 0x9053, "FD", f64Bytes(chemShiftRef)); // ChemicalShiftReference
  addTag(0x0018, 0x9098, "FD", f64Bytes(123.25)); // TransmitterFrequency
  addTag(0x0018, 0x9100, "CS", "1H");
  addTag(0x0020, 0x000d, "UI", "1.2.3.4.5");
  addTag(0x0020, 0x000e, "UI", seriesUid);
  if (acquisitionNumber != null) addTag(0x0020, 0x0012, "IS", String(acquisitionNumber));
  addTag(0x0020, 0x0032, "DS", ipp); // LPS IPP -> RAS [20, 10, 5]
  addTag(0x0020, 0x0037, "DS", "1\\0\\0\\0\\1\\0");
  addTag(0x0028, 0x0008, "IS", String(frames));
  addTag(0x0028, 0x0010, "US", u16Bytes(rows));
  addTag(0x0028, 0x0011, "US", u16Bytes(cols));
  addTag(0x0028, 0x0030, "DS", "10\\10");
  addTag(0x0028, 0x9002, "UL", u32Bytes(nPts)); // DataPointColumns
  if (dataRep) addTag(0x0028, 0x9108, "CS", dataRep); // Data Representation (PS3.3 C.8.14.4)
  if (signalDomain) addTag(0x0028, 0x9003, "CS", signalDomain); // Signal Domain Columns
  if (csaCreatorElem != null) {
    const groupByte = csaCreatorElem & 0xff;
    addTag(0x0029, csaCreatorElem, "LO", "SIEMENS CSA HEADER");
    const csaText = "### ASCCONV BEGIN ###\nsSpecPara.lFinalMatrixSizePhase = 2\nsSpecPara.lFinalMatrixSizeRead = 2\n### ASCCONV END ###";
    addTag(0x0029, (groupByte << 8) | 0x20, "OB", new TextEncoder().encode(csaText));
  }
  if (Array.isArray(perFrameIpps) && perFrameIpps.length) {
    for (const ippStr of perFrameIpps) {
      addTag(0x0020, 0x0032, "DS", ippStr);
    }
  }

  if (withUndefinedSq) {
    // Undefined-length SharedFunctionalGroupsSequence (5200,9229) with an empty undefined-length item
    pushU16(0x5200, leData); pushU16(0x9229, leData);
    if (!implicitVr) { pushStr("SQ"); pushU16(0, leData); }
    pushU32(0xffffffff, leData);
    pushU16(0xfffe, leData); pushU16(0xe000, leData); pushU32(0xffffffff, leData); // item start
    pushU16(0xfffe, leData); pushU16(0xe00d, leData); pushU32(0, leData); // item end
    pushU16(0xfffe, leData); pushU16(0xe0dd, leData); pushU32(0, leData); // sequence delimiter
  }

  const nVox = cols * rows * frames;
  const specBytes = new Uint8Array(nVox * nPts * 8);
  const sdv = new DataView(specBytes.buffer);
  for (let v = 0; v < nVox; v += 1) {
    for (let t = 0; t < nPts; t += 1) {
      const off = (v * nPts + t) * 8;
      sdv.setFloat32(off, scale * (v + 1) * Math.exp(-t * 0.1), leData);
      sdv.setFloat32(off + 4, 0, leData);
    }
  }
  if (classicVe) {
    addTag(0x7fe1, 0x1010, "OB", shortSpecLen ? specBytes.subarray(0, 16) : specBytes);
  } else {
    addTag(0x5600, 0x0020, "OF", shortSpecLen ? specBytes.subarray(0, 16) : specBytes);
  }
  if (shortSpecLen) {
    // Trailing padding element after a short spectroscopy element must NOT satisfy required byte length.
    addTag(0x7fe0, 0x0010, "OB", new Uint8Array(specBytes.byteLength));
  }

  const totalLen = chunks.reduce((s, c) => s + c.byteLength, 0);
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const c of chunks) { out.set(c, pos); pos += c.byteLength; }
  return out;
}

test("multi-nucleus metadata handles 1H, 31P, and 2H", () => {
  assert.equal(parseNucleus(["31P"]), "31P");
  assert.equal(parseNucleus("2H"), "2H");
  assert.equal(parseNucleus("1H"), "1H");
  assert.equal(defaultRefPpm("31P"), 0.0);
  assert.equal(defaultRefPpm("2H"), 4.7);
  assert.deepEqual(defaultPpmRange("31P"), [10, -20]);
  assert.ok(peakMarkersFor("31P").some((p) => p.label === "PCr" && p.ppm === 0));
  assert.ok(peakMarkersFor("2H").some((p) => p.label === "HDO"));
  assert.ok(Math.abs(fieldStrengthT(127.73, "1H") - 3.0) < 0.05);
});

test("affine unrotation and oblique T1 reslicing align anatomical volume to MRSI axes", () => {
  const angle = Math.PI / 6; // 30 degrees rotation around Z
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const mrsiAffine = [
    [10 * c, -10 * s, 0, -10],
    [10 * s, 10 * c, 0, -10],
    [0, 0, 10, 0],
    [0, 0, 0, 1],
  ];
  const anatAffine = [
    [2, 0, 0, -20],
    [0, 2, 0, -20],
    [0, 0, 2, -10],
    [0, 0, 0, 1],
  ];
  assert.equal(sameAxes(anatAffine, mrsiAffine), false);
  const unrot = mrsiUnrotation({ dims: [4, 4, 2], affine: mrsiAffine });
  assert.ok(unrot);
  const aligned = multiplyAffine(unrot, mrsiAffine);
  assert.equal(sameAxes(aligned, anatAffine, 1e-3), true);

  // Build synthetic T1 with a linear ramp f(x,y,z) = x_mm + 2*y_mm + 3*z_mm + 100
  const dims = [16, 16, 10];
  const data = new Float32Array(dims[0] * dims[1] * dims[2]);
  for (let z = 0; z < dims[2]; z += 1) {
    for (let y = 0; y < dims[1]; y += 1) {
      for (let x = 0; x < dims[0]; x += 1) {
        const mm = applyAffine(anatAffine, [x, y, z]);
        data[x + dims[0] * (y + dims[1] * z)] = mm[0] + 2 * mm[1] + 3 * mm[2] + 100;
      }
    }
  }
  const res = resliceVolumeToMrsiFrame({ data, dims, affine: anatAffine }, { dims: [4, 4, 2], affine: mrsiAffine });
  assert.equal(res.resliced, true);
  assert.equal(sameAxes(res.affine, mrsiAffine, 1e-3), true);
  // Check interior resliced voxel preserves exact linear ramp value!
  const cx = Math.floor(res.dims[0] / 2);
  const cy = Math.floor(res.dims[1] / 2);
  const cz = Math.floor(res.dims[2] / 2);
  const mm = applyAffine(res.affine, [cx, cy, cz]);
  const expected = mm[0] + 2 * mm[1] + 3 * mm[2] + 100;
  const got = res.data[cx + res.dims[0] * (cy + res.dims[1] * cz)];
  assert.ok(Math.abs(got - expected) < 0.05, `expected ${expected}, got ${got}`);
});

test("multi-criterion QC thresholding filters by CRLB, SNR, and FWHM simultaneously", () => {
  const vals = new Float32Array([10, 12, 14, 16, NaN]);
  const qc = {
    sdPercent: new Float32Array([5, 25, 10, 8, NaN]),
    snr: new Float32Array([20, 25, 4, 15, NaN]),
    fwhmPpm: new Float32Array([0.05, 0.05, 0.05, 0.18, NaN]),
  };
  const cut = applyQcThresholds(vals, qc, { maxSdPercent: 20, minSnr: 8, maxFwhmPpm: 0.12 });
  assert.equal(cut.evaluated, 4);
  assert.equal(cut.kept, 1);
  assert.equal(cut.values[0], 10);
  assert.ok(Number.isNaN(cut.values[1])); // fails SD > 20
  assert.ok(Number.isNaN(cut.values[2])); // fails SNR < 8
  assert.ok(Number.isNaN(cut.values[3])); // fails FWHM > 0.12
  assert.deepEqual([...cut.mask], [1, 2, 2, 2, 0]);
});

test("ROI mask coverage, multi-label selection, QC-filtered ROI stats, mean spectrum, and outline", () => {
  const mrsiDims = [4, 4, 1];
  const mrsiAffine = [
    [10, 0, 0, 0],
    [0, 10, 0, 0],
    [0, 0, 10, 0],
    [0, 0, 0, 1],
  ];
  // Label mask on same grid: label 1 at (1,1,0) & (2,1,0), label 2 at (3,3,0)
  const maskVals = new Float32Array(16);
  maskVals[1 + 4 * 1] = 1;
  maskVals[2 + 4 * 1] = 1;
  maskVals[3 + 4 * 3] = 2;
  const nii = writeNifti1Float32(maskVals, mrsiDims, { affine: mrsiAffine, sformCode: 1, qformCode: 1 });
  const parsed = loadNiftiScalarVolume(gzipSync(nii), "roi.nii.gz");
  assert.deepEqual(roiMaskLabels(parsed), [1, 2]);

  const cov = computeRoiCoverage(parsed, { dims: mrsiDims, affine: mrsiAffine }, { label: 1 });
  const members = selectRoiMembers(cov, mrsiDims, 0.5);
  assert.equal(members.length, 2);
  assert.deepEqual(members.map((m) => m.coords), [[1, 1, 0], [2, 1, 0]]);

  const conc = new Float32Array(16).fill(NaN);
  const ratio = new Float32Array(16).fill(NaN);
  const sd = new Float32Array(16).fill(NaN);
  const snr = new Float32Array(16).fill(NaN);
  const fwhm = new Float32Array(16).fill(NaN);
  conc[5] = 10; ratio[5] = 1.2; sd[5] = 6; snr[5] = 22; fwhm[5] = 0.05;
  conc[6] = 14; ratio[6] = 1.6; sd[6] = 30; snr[6] = 20; fwhm[6] = 0.06;
  const mrsiRes = {
    metabolites: ["NAA"],
    maps: { NAA: { concentration: conc, ratio, sdPercent: sd } },
    qcMaps: { snr, fwhmPpm: fwhm },
  };
  const roiStats = computeRoiMetaboliteStats(mrsiRes, members, { maxSdPercent: 20, minSnr: 10 });
  assert.equal(roiStats.rows.length, 1);
  assert.equal(roiStats.rows[0].n, 1); // voxel 6 rejected by SD > 20
  assert.equal(roiStats.rows[0].mean, 10);

  const meanSpec = computeRoiMeanSpectrum([
    { ppm: [4, 3, 2], real: [2, 4, 6], imag: [0, 2, 4] },
    { ppm: [4, 3, 2], real: [4, 6, 8], imag: [2, 4, 6] },
  ]);
  assert.deepEqual([...meanSpec.real], [3, 5, 7]);
  assert.deepEqual([...meanSpec.imag], [1, 3, 5]);

  const outline = buildRoiOutlineVolume(parsed, { label: 1 });
  assert.equal(outline.data[5], 1);
  assert.equal(outline.data[0], 0);
});

test("spectral-point and ppm-band integral maps work with baseline subtraction and log scale", async () => {
  const ppm = Float32Array.from([4.0, 3.5, 3.0, 2.5, 2.0, 1.5, 1.0]);
  const re = Float32Array.from([1, 1, 1, 1, 5, 1, 1]); // flat baseline = 1, peak of +4 at 2.0 ppm
  const im = new Float32Array(ppm.length);
  const rawArea = computeBandIntegral(ppm, re, im, { ppmHi: 2.5, ppmLo: 1.5, mode: "real", subtractBaseline: false });
  const corrArea = computeBandIntegral(ppm, re, im, { ppmHi: 2.5, ppmLo: 1.5, mode: "real", subtractBaseline: true });
  assert.ok(Math.abs(rawArea - (1 + 5 + 1) * 0.5) < 1e-5);
  assert.ok(Math.abs(corrArea - 4 * 0.5) < 1e-5);
  assert.ok(Math.abs(complexComponent(0, 1, "real", -Math.PI / 2) - 1) < 1e-6);

  const map = await computeSpectralMap([2, 1, 1], (x) => ({
    ppm,
    real: Float32Array.from(re, (v) => v * (x + 1)),
    imag: im,
  }), { kind: "band", ppmHi: 2.5, ppmLo: 1.5, mode: "abs", subtractBaseline: true, logScale: true });
  assert.equal(map.finiteCount, 2);
  assert.ok(Math.abs(map.values[1] - map.values[0] - Math.log10(2)) < 1e-5);
});

test("1D spatial line & ROI slice profiles, CSV export, and side-by-side map comparison", () => {
  const dims = [4, 2, 1];
  const affine = [
    [10, 0, 0, -15],
    [0, 10, 0, -5],
    [0, 0, 10, 0],
    [0, 0, 0, 1],
  ];
  const valsA = new Float32Array([1, 2, 3, 4, 2, 4, 6, 8]);
  const valsB = new Float32Array([3, 5, 7, 9, 5, 9, 13, 17]);
  assert.equal(axisDirection(affine, 0).label, "x (L-R)");
  const line = computeLineProfile(valsA, dims, affine, [1, 0, 0], 0);
  assert.deepEqual(line.values, [1, 2, 3, 4]);
  assert.equal(line.markerPos, -5);
  assert.match(profileToCsv(line, "NAA"), /position_mm,NAA/);

  const roiProf = computeRoiSliceProfile(valsA, dims, affine, [
    { index: 0, coords: [0, 0, 0] },
    { index: 4, coords: [0, 1, 0] },
    { index: 1, coords: [1, 0, 0] },
  ], 0);
  assert.equal(roiProf.values[0], 1.5);
  assert.equal(roiProf.counts[0], 2);

  assert.equal(gridsMatch({ dims, affine }, { dims, affine }), true);
  const win = computeSharedWindow(valsA, valsB);
  assert.ok(win.vmax >= win.vmin);
  const delta = computeMapDelta(valsA, valsB);
  assert.equal(delta.overlapCount, 8);
  assert.ok(delta.pearsonR > 0.95);
});

test("FFT signed oracle (power-of-2 & non-power-of-2), Imag sign, B0 shift direction, and PPMGAP rejection", () => {
  // Signed direct-DFT oracle across power-of-2 (4, 8) and non-power-of-2 (5, 6, 10, 17)
  for (const N of [4, 5, 6, 8, 10, 17]) {
    const re = Float32Array.from({ length: N }, (_, k) => Math.cos((2 * Math.PI * k) / N));
    const im = Float32Array.from({ length: N }, (_, k) => Math.sin((2 * Math.PI * k) / N));
    const fwd = fftComplex(re, im, false);
    // Forward DFT of exp(+i 2pi k/N) must peak at bin 1 (NOT N-1)!
    let peak = 0;
    for (let k = 1; k < N; k += 1) {
      if (Math.hypot(fwd.real[k], fwd.imag[k]) > Math.hypot(fwd.real[peak], fwd.imag[peak])) peak = k;
    }
    assert.equal(peak, 1, `N=${N}: forward DFT of +1-bin tone must peak at bin 1, got ${peak}`);
    const inv = fftComplex(fwd.real, fwd.imag, true);
    for (let k = 0; k < N; k += 1) {
      assert.ok(Math.abs(inv.real[k] - re[k]) < 1e-4);
      assert.ok(Math.abs(inv.imag[k] - im[k]) < 1e-4);
    }
  }

  // Imag mode must return +Im(S * e^(i*theta))
  assert.ok(Math.abs(complexComponent(1, 2, "imag", 0) - 2) < 1e-6);
  assert.ok(Math.abs(complexComponent(1, 0, "imag", Math.PI / 2) - 1) < 1e-6);

  // Signed B0 display shift & band-map agreement:
  // A +4-bin B0 shift moves a water peak from 4.65 ppm UP to 4.65 + shiftHz/f0 (index N/2 - 4).
  // Correcting with sign = -1 MUST move it BACK DOWN to index N/2 (4.65 ppm)!
  const N = 64;
  const swHz = 1000;
  const dwellS = 1 / swHz;
  const f0 = 125;
  const shiftHz = (4 * swHz) / N; // +62.5 Hz -> +0.5 ppm
  const fidRe = Float32Array.from({ length: N }, (_, t) => Math.cos(2 * Math.PI * shiftHz * t * dwellS));
  const fidIm = Float32Array.from({ length: N }, (_, t) => Math.sin(2 * Math.PI * shiftHz * t * dwellS));
  const spec = fidToSpectrum(fidRe, fidIm, { spectralWidthHz: swHz, frequencyMhz: f0, refPpm: 4.65 });
  const peakIdxOf = (re, im) => {
    let best = 0;
    for (let k = 1; k < re.length; k += 1) {
      if (Math.hypot(re[k], im[k]) > Math.hypot(re[best], im[best])) best = k;
    }
    return best;
  };
  const rawPeak = peakIdxOf(spec.real, spec.imag);
  assert.ok(spec.ppm[rawPeak] > 5.0, `shifted peak should sit above 5.0 ppm, got ${spec.ppm[rawPeak]}`);
  const corr = applyB0DisplayShift(spec.real, spec.imag, { b0Hz: shiftHz, dwellS, sign: -1 });
  const corrPeak = peakIdxOf(corr.real, corr.imag);
  assert.equal(corrPeak, N / 2, `B0-corrected peak should return to center bin ${N / 2}, got ${corrPeak}`);
  // Band integral with +b0Hz/f0 offset around 4.65 ppm must capture the shifted peak in the raw spectrum!
  const b0Area = computeBandIntegral(spec.ppm, spec.real, spec.imag, {
    ppmHi: 4.75, ppmLo: 4.55, mode: "abs", b0OffsetPpm: shiftHz / f0,
  });
  const uncorrArea = computeBandIntegral(spec.ppm, spec.real, spec.imag, {
    ppmHi: 4.75, ppmLo: 4.55, mode: "abs", b0OffsetPpm: 0,
  });
  assert.ok(b0Area > uncorrArea * 5, "B0-compensated band integral must track the shifted peak");

  // Band wholly inside an excised PPMGAP window must return null / NaN
  const gappedPpm = Float32Array.from([4.0, 3.8, 3.6, 3.4, 1.2, 1.0, 0.8]); // gap between 3.4 and 1.2
  assert.equal(ppmBandIndices(gappedPpm, 2.5, 2.0), null);

  const b0Map = {
    dims: [2, 2, 1],
    affine: [[10, 0, 0, 0], [0, 10, 0, 0], [0, 0, 10, 0], [0, 0, 0, 1]],
    data: new Float32Array([5, -12, 3, 8]),
  };
  assert.equal(sampleFieldMapAtMm(b0Map, [10, 0, 0]).hz, -12);
  assert.equal(sampleFieldMapAtMm(b0Map, [5, 0, 0]).ok, false);
});

test("lazy NIfTI-MRS matches committed WASM .RAW, multi-coil+multi-dynamic combine, xyzt_units, and rejects invalid dims/kSpace", async () => {
  const wasmBytes = await readFile(new URL("../src/lcmodel.wasm", import.meta.url));
  const lcm = await loadLcmodel(wasmBytes);
  // Build a 1H NIfTI-MRS cube with 2 coils × 3 phase-drifting dynamics AND ms/m xyzt_units!
  const dims = [2, 2, 1];
  const nt = 64;
  const swHz = 2000;
  const freqMhz = 123.25;
  const nii1h = makeSyntheticNiftiMrs({ dims, nt, nCoils: 2, nDyn: 3, nucleus: "1H", freqMhz, swHz, xyztUnits: 1 | 16 }); // metres + ms

  // Load in committed WASM
  lcm.reset();
  lcm.addFile("test_1h.nii", nii1h);
  const loaded = lcm.load({});
  assert.equal(loaded.mrsi?.length, 1);
  const wasmPacked = lcm.packMrsiVoxel(0, 1, 0, 0, { includeSpectrum: false });
  const wasmSpec = lcm.mrsiVoxelSpectrum(0, 1, 0, 0);

  // Load in JS lazy reader
  const lazy = await openLazyNiftiMrs(makeSliceable(nii1h, "test_1h.nii"), "test_1h.nii");
  assert.ok(Math.abs(lazy.header.dwellS - 1 / swHz) < 1e-7, `ms xyzt_units dwell mismatch: ${lazy.header.dwellS}`);
  assert.ok(Math.abs(lazy.geometry.voxelSizeMm[0] - 10) < 1e-3, `metre xyzt_units affine mismatch: ${lazy.geometry.voxelSizeMm[0]}`);
  const jsPacked = await lazy.packVoxelRaw(1, 0, 0);
  const jsSpec = await lazy.readVoxelSpectrum(1, 0, 0);

  // Parse ALL 2*nt complex values from both .RAW outputs and verify tight parity!
  const parseRawPairs = (txt) => txt.split(/\$END/i).pop().trim().split(/\s+/).map(Number);
  const wVals = parseRawPairs(wasmPacked.raw);
  const jVals = parseRawPairs(jsPacked.raw);
  assert.equal(wVals.length, 2 * nt);
  assert.equal(jVals.length, 2 * nt);
  for (let i = 0; i < wVals.length; i += 1) {
    assert.ok(Math.abs(wVals[i] - jVals[i]) < 1e-4, `RAW mismatch at ${i}: wasm=${wVals[i]} vs js=${jVals[i]}`);
  }
  // Peak ppm in spectrum preview must agree!
  const peakPpm = (ppm, re) => {
    let best = 0;
    for (let k = 1; k < re.length; k += 1) if (re[k] > re[best]) best = k;
    return ppm[best];
  };
  assert.ok(Math.abs(peakPpm(wasmSpec.spectrum.ppm, wasmSpec.spectrum.real) - peakPpm(jsSpec.ppm, jsSpec.real)) < 0.05);

  // Verify direct read BEFORE streaming so it does not read from the stream cache!
  const direct = await lazy.readVoxelFid(1, 0, 0);
  const streamed = [];
  await lazy.streamAllVoxels((idx, re, im) => streamed.push({ idx, re: Float32Array.from(re), im: Float32Array.from(im) }));
  assert.equal(streamed.length, 4);
  for (let t = 0; t < nt; t += 1) {
    assert.ok(Math.abs(streamed[1].re[t] - direct.real[t]) < 1e-5);
    assert.ok(Math.abs(streamed[1].im[t] - direct.imag[t]) < 1e-5);
  }
  const mask = await computeLazyMrsiMask(lazy);
  assert.equal(mask.totalVoxels, 4);

  // Zero-signal cube must get SNR 0 (never fabricated 10)
  const zeroCube = {
    dims: [2, 1, 1],
    nPts: 32,
    nucleus: "1H",
    header: { spectralWidthHz: 2000, hzpppm: 123.25, refPpm: 4.65 },
    async readVoxelFid() { return { real: new Float32Array(32), imag: new Float32Array(32) }; },
  };
  const zeroMask = await computeLazyMrsiMask(zeroCube);
  assert.deepEqual(zeroMask.snr, [0, 0]);
  assert.deepEqual(zeroMask.reasons, ["zero", "zero"]);

  // Reject array kSpace, unsupported DIM_EDIT, and untagged dim_5
  await assert.rejects(() => openLazyNiftiMrs(makeSliceable(makeSyntheticNiftiMrs({ kSpace: [true, false, false] }), "k.nii"), "k.nii"), /k-space/);
  await assert.rejects(() => openLazyNiftiMrs(makeSliceable(makeSyntheticNiftiMrs({ dim5Tag: "DIM_EDIT" }), "edit.nii"), "edit.nii"), /unsupported NIfTI-MRS higher dimension/);
  await assert.rejects(() => openLazyNiftiMrs(makeSliceable(makeSyntheticNiftiMrs({ dim5Tag: null }), "untagged.nii"), "untagged.nii"), /without a required NIfTI-MRS dimension tag/);
});

test("DICOM MRSI handles undefined-length SQ, implicit VR, big-endian, rejects SVS & duplicate coils; DMI & .coord edge cases", async () => {
  // Undefined-length sequence + Implicit VR + Explicit Big-Endian DICOM MRSI
  const dcmSq = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ withUndefinedSq: true }), "sq.dcm"), "sq.dcm");
  assert.ok(dcmSq, "undefined-length SQ must not skip SpectroscopyData");
  assert.deepEqual(dcmSq.dims, [2, 2, 1]);

  const dcmImp = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ implicitVr: true, withUndefinedSq: true }), "imp.dcm"), "imp.dcm");
  assert.ok(dcmImp, "Implicit-VR DICOM MRSI must decode dims, geometry, and SpectroscopyData");
  assert.deepEqual(dcmImp.dims, [2, 2, 1]);
  assert.equal(dcmImp.geometry.voxelSizeMm[0], 10);

  const dcmBe = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ bigEndian: true }), "be.dcm"), "be.dcm");
  assert.ok(dcmBe, "Explicit Big-Endian DICOM MRSI must decode cleanly");
  assert.deepEqual(dcmBe.dims, [2, 2, 1]);
  const beFid = await dcmBe.readVoxelFid(0, 0, 0);
  assert.ok(Math.abs(beFid.real[0] - 1) < 1e-4);

  // Single-voxel DICOM and 1x1x4 XA without (0018,9200) must return null (left for FID-A)
  const svsDcm = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ acqType: "SINGLE_VOXEL" }), "svs.dcm"), "svs.dcm");
  assert.equal(svsDcm, null);
  const svsMultiFrame = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ cols: 1, rows: 1, frames: 4, acqType: null }), "svs_mf.dcm"), "svs_mf.dcm");
  assert.equal(svsMultiFrame, null);

  // Coil compatibility check: distinct coilId + matching series/acq passes; duplicates, same coilId, missing coilId, or different acq/series fail!
  const ch1 = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ seriesUid: "1.2.3.1", sopInstanceUid: "1.9.1", coilId: "HE1", scale: 1 }), "c1.dcm"), "c1.dcm");
  const ch2 = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ seriesUid: "1.2.3.1", sopInstanceUid: "1.9.2", coilId: "HE2", scale: 2 }), "c2.dcm"), "c2.dcm");
  const dupSameCoil = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ seriesUid: "1.2.3.1", sopInstanceUid: "1.9.3", coilId: "HE1", scale: 1 }), "c1_rep.dcm"), "c1_rep.dcm");
  const dupSameSop = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ seriesUid: "1.2.3.1", sopInstanceUid: "1.9.1", coilId: "HE2", scale: 2 }), "c2_dup.dcm"), "c2_dup.dcm");
  const diffAcq = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ seriesUid: "1.2.3.1", sopInstanceUid: "1.9.4", coilId: "HE2", acquisitionNumber: 2, scale: 2 }), "c2_acq2.dcm"), "c2_acq2.dcm");
  const noCoil = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ seriesUid: "1.2.3.1", sopInstanceUid: "1.9.5", coilId: null, scale: 2 }), "noc.dcm"), "noc.dcm");
  const other = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ seriesUid: "1.2.3.99", sopInstanceUid: "1.9.6", coilId: "HE2", scale: 2 }), "other.dcm"), "other.dcm");
  assert.equal(areCompatibleDicomCoils([ch1, ch2]), true);
  assert.equal(areCompatibleDicomCoils([ch1, ch1]), false);
  assert.equal(areCompatibleDicomCoils([ch1, dupSameCoil]), false);
  assert.equal(areCompatibleDicomCoils([ch1, dupSameSop]), false);
  assert.equal(areCompatibleDicomCoils([ch1, diffAcq]), false);
  assert.equal(areCompatibleDicomCoils([ch1, noCoil]), false);
  assert.equal(areCompatibleDicomCoils([ch1, other]), false);

  // .coord: reject date-like & te30_120_300 filenames, enforce grid-size cap, and keep partial 0-based VOI unshifted
  assert.equal(parseCoordVoxelCoords("scan_2024_06_01.coord"), null);
  assert.equal(parseCoordVoxelCoords("sub-01_te30_120_300.coord"), null);
  assert.throws(() => loadCoordGridStudy([
    { name: "x200_y200_z10.coord", text: " 2 lines in following concentration table\n Conc. %SD /Cr+PCr Metabolite\n 10.0 5% 1.0 NAA\n" },
  ]), /exceed the .* limit/);
  const partialCoord = loadCoordGridStudy([
    { name: "x3_y4_z0.coord", text: " 2 lines in following concentration table\n Conc. %SD /Cr+PCr Metabolite\n 10.0 5% 1.0 NAA\n" },
    { name: "x4_y4_z0.coord", text: " 2 lines in following concentration table\n Conc. %SD /Cr+PCr Metabolite\n 12.0 5% 1.2 NAA\n" },
  ]);
  assert.deepEqual(partialCoord.dims, [5, 5, 1]);
  assert.equal(partialCoord.geometry.synthetic, true);

  // DMI: reject mismatched repetition dims AND mismatched affines (100 mm translation), preserve qform, keep freq-domain imag sign
  const dmi2x2 = makeSyntheticNiftiMrs({ dims: [2, 2, 1], nt: 32, nCoils: 1, nucleus: "2H", freqMhz: 46, swHz: 1000 });
  const dmi3x2 = makeSyntheticNiftiMrs({ dims: [3, 2, 1], nt: 32, nCoils: 1, nucleus: "2H", freqMhz: 46, swHz: 1000 });
  const dmiMeta = { spectralWidthHz: 1000, spectrometerFrequencyMhz: 46, referencePpm: 4.7, nucleus: "2H" };
  assert.throws(() => loadDmiStudy([
    { name: "rep_1.nii", bytes: dmi2x2, meta: dmiMeta },
    { name: "rep_2.nii", bytes: dmi3x2, meta: dmiMeta },
  ]), /does not match/);

  const shiftedDmi = dmi2x2.slice();
  new DataView(shiftedDmi.buffer, shiftedDmi.byteOffset, shiftedDmi.byteLength).setFloat32(292, 100, true); // srow_x[3] = +100 mm
  assert.throws(() => loadDmiStudy([
    { name: "rep_1.nii", bytes: dmi2x2, meta: dmiMeta },
    { name: "rep_2.nii", bytes: shiftedDmi, meta: dmiMeta },
  ]), /mismatched spatial geometry/);

  // Frequency-domain DMI keeps stored imaginary sign intact
  const fdDmi = loadDmiStudy([{ name: "fd.nii", bytes: dmi2x2, meta: { ...dmiMeta, isTimeDomain: false } }]);
  const fdSpec = await fdDmi.readVoxelSpectrum(0, 0, 0);
  const rawOff = 352 + Math.ceil((8 + new TextEncoder().encode(JSON.stringify({
    SpectrometerFrequency: [46], ResonantNucleus: ["2H"], SpectralWidth: 1000, EchoTime: 0.03, RepetitionTime: 2.0, SequenceName: "CSI",
  })).byteLength) / 16) * 16;
  const rawIm0 = new DataView(dmi2x2.buffer, dmi2x2.byteOffset).getFloat32(rawOff + 4 + 4 * 8, true); // v=0, t=1
  assert.ok(Math.abs(fdSpec.imag[1] - rawIm0) < 1e-5, `freq-domain DMI must preserve imag sign: got ${fdSpec.imag[1]} vs ${rawIm0}`);

  // qform-only DMI preserves qoffset instead of inventing a 240 mm FOV
  const qOnly = dmi2x2.slice();
  const qdv = new DataView(qOnly.buffer, qOnly.byteOffset, qOnly.byteLength);
  qdv.setInt16(254, 0, true); // sform_code = 0
  qdv.setInt16(252, 1, true); // qform_code = 1
  qdv.setFloat32(268, 42.5, true); // qoffset_x = 42.5 mm
  const dmiQ = loadDmiStudy([{ name: "q.nii", bytes: qOnly, meta: dmiMeta }]);
  assert.equal(dmiQ.geometry.affine[0][3], 42.5);
});

test("lazy NIfTI-MRS, Siemens DICOM MRSI, multi-coil combination, .coord grid, and 2H DMI loaders", async () => {
  // 1. Lazy NIfTI-MRS (31P, 2 coils)
  const niiBytes = makeSyntheticNiftiMrs({ dims: [2, 2, 1], nt: 32, nCoils: 2, nucleus: "31P" });
  const lazyNii = await openLazyNiftiMrs(makeSliceable(niiBytes, "p31.nii"), "p31.nii");
  assert.ok(lazyNii);
  assert.equal(lazyNii.nucleus, "31P");
  assert.equal(lazyNii.nCoils, 2);
  assert.equal(lazyNii.isPreloaded, false);
  const specComb = await lazyNii.readVoxelSpectrum(1, 0, 0, { coil: "combined" });
  const specCh0 = await lazyNii.readVoxelSpectrum(1, 0, 0, { coil: 0 });
  assert.equal(specComb.ppm.length, 32);
  assert.equal(specCh0.ppm.length, 32);
  await lazyNii.preload();
  assert.equal(lazyNii.isPreloaded, true);
  const rawPack = await lazyNii.packVoxelRaw(1, 0, 0);
  assert.match(rawPack.raw, /\$NMID/);

  // Reject kSpace=true
  const kBytes = makeSyntheticNiftiMrs({ kSpace: true });
  await assert.rejects(() => openLazyNiftiMrs(makeSliceable(kBytes, "kspace.nii"), "kspace.nii"), /k-space/);

  // 2. Lazy Siemens DICOM MRSI + multi-coil combine
  const dcm1 = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ scale: 1 }), "ch1.dcm"), "ch1.dcm");
  const dcm2 = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ scale: 2 }), "ch2.dcm"), "ch2.dcm");
  assert.ok(dcm1 && dcm2);
  assert.deepEqual(dcm1.dims, [2, 2, 1]);
  assert.equal(dcm1.geometry.affine[0][3], 20); // LPS -20 -> RAS +20
  const combined = combineDicomCoilCubes([dcm1, dcm2]);
  assert.equal(combined.nCoils, 2);
  const dcmSpec = await combined.readVoxelSpectrum(0, 1, 0);
  assert.equal(dcmSpec.ppm.length, 32);

  // 3. Pre-fitted LCModel .coord grid study
  assert.deepEqual(parseCoordVoxelCoords("voxel_x02_y03_z01.coord"), [2, 3, 1]);
  const makeCoordText = (naa) => [
    " 2 lines in following concentration table",
    " Conc. %SD /Cr+PCr Metabolite",
    ` ${naa.toFixed(2)} 5% 1.500 NAA+NAAG`,
    " 2 lines in following misc. output table",
    " FWHM = 0.045 ppm S/N = 28",
    " Data shift = 0.002 ppm Ph: 3 deg 0.0 deg/ppm",
    " 4 points on ppm-axis = NY",
    " 4.0 3.0 1.0 0.5",
    " NY phased data points follow",
    " 0.1 0.8 0.2 0.1",
    " NY points of the fit to the data follow",
    " 0.1 0.79 0.2 0.1",
    " NY background values follow",
    " 0.05 0.05 0.05 0.05",
  ].join("\n");
  const coordStudy = loadCoordGridStudy([
    { name: "x1_y1_z1.coord", text: makeCoordText(12.0) },
    { name: "x2_y1_z1.coord", text: makeCoordText(15.0) },
  ]);
  assert.equal(coordStudy.prefitted, true);
  assert.deepEqual(coordStudy.dims, [2, 1, 1]);
  assert.equal(coordStudy.fittedCount, 2);
  assert.equal(coordStudy.maps["NAA+NAAG"].concentration[0], 12);
  assert.equal(coordStudy.maps["NAA+NAAG"].concentration[1], 15);

  // 4. 2H DMI multi-repetition study + time course
  const dmiBytes = makeSyntheticNiftiMrs({ dims: [2, 2, 1], nt: 32, nCoils: 1, nucleus: "2H", freqMhz: 46, swHz: 1000 });
  const dmi = loadDmiStudy([
    { name: "rep_1.nii", bytes: dmiBytes, meta: { spectralWidthHz: 1000, spectrometerFrequencyMhz: 46, referencePpm: 4.7, nucleus: "2H", acquisitionTimeS: 0 } },
    { name: "rep_2.nii", bytes: dmiBytes, meta: { spectralWidthHz: 1000, spectrometerFrequencyMhz: 46, referencePpm: 4.7, nucleus: "2H", acquisitionTimeS: 600 } },
  ]);
  assert.equal(dmi.dmi, true);
  assert.equal(dmi.repetitions.length, 2);
  const reps = await dmi.readVoxelRepetitions(0, 0, 0);
  const tc = computeDmiTimeCourse(reps, dmi.timesS, { normalization: "hdo" });
  assert.equal(tc.timed, true);
  assert.deepEqual(tc.x, [0, 10]);
  assert.match(dmiTimeCourseCsv(tc), /time_min,HDO,Glc,Glx,Lac/);
  assert.match(renderDmiTimeCourseSvg(tc, { activeRep: 1 }), /^<svg /);
});

test("publication SVG, standalone matplotlib Python export, and 1D profile SVG", () => {
  const ppm = [4.0, 3.0, 2.0, 1.0];
  const series = [
    { label: "Data", kind: "data", values: [0.1, 0.5, 2.0, 0.2] },
    { label: "Fit", kind: "fit", values: [0.05, 0.25, 1.0, 0.1] },
    { label: "Baseline", kind: "background", values: [0.02, 0.1, 0.2, 0.05] },
    { label: "Other voxel", kind: "reference", values: [0.05, 0.25, 1.0, 0.1] },
  ];
  const matched = applyMatchPeaks(ppm, series, [4.0, 1.0]);
  // Fit and Baseline stay coupled to their parent Data trace (factor 1), while independent spectra rescale.
  assert.equal(matched.factors[0], 1);
  assert.equal(matched.factors[1], 1);
  assert.equal(matched.factors[2], 1);
  assert.equal(matched.factors[3], 2);
  assert.equal(matched.series[1].label, "Fit");
  assert.match(matched.series[3].label, /×2/);

  const pub = renderSpectrumSvg({
    ppm,
    series,
    range: [4.0, 1.0],
    title: "Voxel (1, 1, 0)",
    showRefs: true,
    showZeroLine: true,
    matchPeaks: true,
    standalone: true,
    theme: "light",
  });
  assert.match(pub.svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(pub.svg, /NAA/);
  assert.match(pub.svg, /Voxel \(1, 1, 0\)/);

  const py = renderSpectrumPython({
    ppm,
    series,
    range: [4.0, 1.0],
    title: "Voxel (1, 1, 0)",
    showRefs: true,
    showZeroLine: true,
    filename: "voxel_1_1_0.py",
  });
  assert.match(py, /import matplotlib\.pyplot as plt/);
  assert.match(py, /voxel_1_1_0\.png/);
  assert.match(py, /"NAA"/);

  const profSvg = renderProfileSvg({
    kind: "line",
    axis: 0,
    axisLabel: "x (L-R)",
    positions: [-15, -5, 5, 15],
    values: [1, 2, 3, 4],
    sds: null,
    markerPos: -5,
  }, { title: "NAA along x" });
  assert.match(profSvg, /^<svg /);
  assert.match(profSvg, /NAA along x/);
  assert.ok(formatLcmodelRaw(new Float32Array([1, 2]), new Float32Array([0, 0])).includes("$SEQPAR"));
});

test("review regression fixes: unknown nucleus, scale-invariant Pearson r, ROI ppm resampling, scalar NIfTI units, DMI sform, lazy bounds, DICOM domain/shift, Python stem", async () => {
  // 1. Explicit unsupported nucleus is preserved instead of silently becoming 1H.
  assert.equal(parseNucleus("13C"), "13C");
  assert.deepEqual(peakMarkersFor("13C"), []);
  assert.equal(fieldStrengthT(75.4, "13C"), null);

  // 2. Pearson r is invariant to small magnitude scales.
  const tinyDelta = computeMapDelta(new Float32Array([1e-10, 2e-10, 3e-10]), new Float32Array([1e-10, 2e-10, 3e-10]));
  assert.ok(Math.abs(tinyDelta.pearsonR - 1) < 1e-6);

  // 3. ROI mean spectrum aligns different ppm axes by resampling instead of array index.
  const ppmA = new Float32Array([4.0, 3.0, 2.0, 1.0]);
  const ppmB = new Float32Array([5.0, 4.0, 3.0, 2.0]);
  const specA = { ppm: ppmA, real: new Float32Array([0, 10, 0, 0]) };
  const specB = { ppm: ppmB, real: new Float32Array([0, 0, 10, 0]) };
  const meanSpec = computeRoiMeanSpectrum([specA, specB]);
  assert.equal(meanSpec.count, 2);
  // At 3.0 ppm (index 1 on ref axis), both spectra peak at 10 -> mean = 10, not 5.
  assert.ok(Math.abs(meanSpec.real[1] - 10) < 1e-4, `expected peak 10 at 3 ppm, got ${meanSpec.real[1]}`);
  assert.ok(Math.abs(meanSpec.real[0]) < 1e-4);

  // 4. Scalar NIfTI volume converts meter spatial units (xyzt_units=1) to mm.
  const mVol = writeNifti1Float32(new Float32Array([1, 1, 1, 1]), [2, 2, 1], {
    affine: [
      [0.01, 0, 0, 0.05],
      [0, 0.01, 0, 0.06],
      [0, 0, 0.01, 0.07],
      [0, 0, 0, 1],
    ],
    sformCode: 1,
    qformCode: 1,
  });
  mVol[123] = 1; // NIFTI_UNITS_METER
  const loadedScalar = loadNiftiScalarVolume(mVol, "meters.nii");
  assert.ok(Math.abs(loadedScalar.affine[0][0] - 10) < 1e-3);
  assert.ok(Math.abs(loadedScalar.affine[0][3] - 50) < 1e-2);
  assert.ok(Math.abs(loadedScalar.affine[2][3] - 70) < 1e-2);

  // 5. DMI preserves valid sform geometry even when meta.fovMm is present.
  const dmiBytes = makeSyntheticNiftiMrs({ dims: [2, 2, 1], nt: 16, nCoils: 1 });
  const ddv = new DataView(dmiBytes.buffer, dmiBytes.byteOffset, dmiBytes.byteLength);
  ddv.setInt16(254, 1, true); // sform_code = 1
  ddv.setFloat32(280, 10, true); ddv.setFloat32(292, 50, true);
  ddv.setFloat32(300, 10, true); ddv.setFloat32(308, 60, true);
  ddv.setFloat32(320, 10, true); ddv.setFloat32(324, 70, true);
  const dmiWithFov = loadDmiStudy([
    { name: "rep1.nii", bytes: dmiBytes, meta: { spectralWidthHz: 1000, spectrometerFrequencyMhz: 46, fovMm: 240 } },
  ]);
  assert.equal(dmiWithFov.geometry.synthetic, false);
  assert.ok(Math.abs(dmiWithFov.geometry.affine[0][3] - 50) < 1e-3);
  assert.ok(Math.abs(dmiWithFov.geometry.affine[1][3] - 60) < 1e-3);
  assert.ok(Math.abs(dmiWithFov.geometry.affine[2][3] - 70) < 1e-3);

  // 6. Lazy NIfTI-MRS rejects truncated payload and ignores non-MRS files (scalar OR complex) with odd unit codes.
  const nonMrsOddUnit = writeNifti1Float32(new Float32Array(64), [4, 4, 4], {
    affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
    sformCode: 1,
    qformCode: 1,
  });
  nonMrsOddUnit[123] = 7; // invalid spatial unit code on non-complex scalar NIfTI
  assert.equal(await openLazyNiftiMrs(makeSliceable(nonMrsOddUnit, "scalar_odd_unit.nii"), "scalar_odd_unit.nii"), null);

  const complexNoExtOddUnit = makeSyntheticNiftiMrs({ dims: [2, 2, 1], nt: 16 });
  complexNoExtOddUnit[348] = 0; // remove NIfTI-MRS JSON extension flag
  complexNoExtOddUnit[123] = 7; // invalid unit code
  assert.equal(await openLazyNiftiMrs(makeSliceable(complexNoExtOddUnit, "complex_no_mrs.nii"), "complex_no_mrs.nii"), null);

  const truncMrs = makeSyntheticNiftiMrs({ dims: [2, 2, 1], nt: 16 });
  const truncated = truncMrs.subarray(0, truncMrs.byteLength - 16);
  await assert.rejects(
    () => openLazyNiftiMrs(makeSliceable(truncated, "trunc.nii"), "trunc.nii"),
    /truncated NIfTI-MRS payload/i,
  );

  // 7. DICOM validates standard (0028,9108) DataRepresentation, (0028,9003) SignalDomain, declared length, multi-slice IPP step, and VE half-voxel shift.
  const validTimeDcm = makeSyntheticDicomMrsi({ dataRep: "COMPLEX", signalDomain: "TIME" });
  const validTimeCube = await openLazyDicomMrsi(makeSliceable(validTimeDcm, "valid_time.dcm"), "valid_time.dcm");
  assert.ok(validTimeCube && validTimeCube.isFrequencyDomain === false);

  const realRepDcm = makeSyntheticDicomMrsi({ dataRep: "REAL", signalDomain: "TIME" });
  await assert.rejects(
    () => openLazyDicomMrsi(makeSliceable(realRepDcm, "real_rep.dcm"), "real_rep.dcm"),
    /unsupported DICOM spectroscopy DataRepresentation/i,
  );
  const freqDcm = makeSyntheticDicomMrsi({ dataRep: "COMPLEX", signalDomain: "FREQUENCY" });
  const freqCube = await openLazyDicomMrsi(makeSliceable(freqDcm, "freq.dcm"), "freq.dcm");
  assert.equal(freqCube.isFrequencyDomain, true);
  const freqSpec = await freqCube.readVoxelSpectrum(0, 0, 0);
  // First point of synthetic data is 1.0; if an inverse FFT had been applied it would be smeared.
  assert.ok(Math.abs(freqSpec.real[0] - 1.0) < 1e-5, `expected raw frequency value 1.0, got ${freqSpec.real[0]}`);
  await assert.rejects(() => freqCube.packVoxelRaw(0, 0, 0), /frequency-domain DICOM/i);

  const shortElemDcm = makeSyntheticDicomMrsi({ shortSpecLen: true });
  assert.equal(await openLazyDicomMrsi(makeSliceable(shortElemDcm, "short_elem.dcm"), "short_elem.dcm"), null);

  // Multi-slice DICOM with reversed slice order (z: 5 -> -25 -> -55, step -30 mm in LPS/RAS Z).
  const msDcm = makeSyntheticDicomMrsi({
    frames: 3,
    dataRep: "COMPLEX",
    signalDomain: "TIME",
    perFrameIpps: ["-20\\-10\\-25", "-20\\-10\\-55"], // tag 0020,0032 already emits -20\-10\5 first -> 3 unique IPPs
  });
  const msCube = await openLazyDicomMrsi(makeSliceable(msDcm, "multislice.dcm"), "multislice.dcm");
  assert.ok(Math.abs(msCube.geometry.affine[2][2] - (-30)) < 1e-5, `expected zStep -30, got ${msCube.geometry.affine[2][2]}`);

  const veDcm = makeSyntheticDicomMrsi({ classicVe: true });
  const veCube = await openLazyDicomMrsi(makeSliceable(veDcm, "ve.dcm"), "ve.dcm");
  // LPS IPP=(-20,-10,5) -> RAS (20,10,5); dx=10, dy=10, xStep=(-10,0,0), yStep=(0,-10,0) -> half-voxel shift (-5,-5,0) => (15,5,5).
  assert.ok(Math.abs(veCube.geometry.affine[0][3] - 15) < 1e-5);
  assert.ok(Math.abs(veCube.geometry.affine[1][3] - 5) < 1e-5);
  assert.ok(Math.abs(veCube.geometry.affine[2][3] - 5) < 1e-5);

  // Mixed time/frequency DICOM coils are rejected, and frequency-domain coils with zero edge bin combine using peak bin.
  const fdCoil1 = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ dataRep: "COMPLEX", signalDomain: "FREQUENCY", coilId: "C1", sopInstanceUid: "1.9.10" }), "fd1.dcm"), "fd1.dcm");
  const fdCoil2 = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ dataRep: "COMPLEX", signalDomain: "FREQUENCY", coilId: "C2", sopInstanceUid: "1.9.11" }), "fd2.dcm"), "fd2.dcm");
  const tdCoil = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ dataRep: "COMPLEX", signalDomain: "TIME", coilId: "C2", sopInstanceUid: "1.9.12" }), "td2.dcm"), "td2.dcm");
  assert.equal(areCompatibleDicomCoils([fdCoil1, tdCoil]), false);
  assert.throws(() => combineDicomCoilCubes([fdCoil1, tdCoil]), /mixed time-domain and frequency-domain/i);
  assert.equal(areCompatibleDicomCoils([fdCoil1, fdCoil2]), true);
  // Zero edge bin (bin 0) on both frequency-domain coils with peak at bin 8: combined peak must stay nonzero!
  const zeroEdgeCoil = (base, peak) => ({
    ...base,
    async readVoxelFid() {
      const real = new Float32Array(base.nPts);
      const imag = new Float32Array(base.nPts);
      real[8] = peak;
      return { real, imag };
    },
  });
  const combinedFd = combineDicomCoilCubes([zeroEdgeCoil(fdCoil1, 3), zeroEdgeCoil(fdCoil2, 4)]);
  const combinedFdSpec = await combinedFd.readVoxelSpectrum(0, 0, 0);
  assert.ok(Math.abs(combinedFdSpec.real[8] - 5) < 1e-4, `expected combined peak 5 at bin 8, got ${combinedFdSpec.real[8]}`);

  // 8. Python export strips newlines from caller-supplied filename and handles large ppm arrays without stack overflow.
  const longPpm = new Float32Array(150_000);
  const longVals = new Float32Array(150_000);
  for (let i = 0; i < longPpm.length; i += 1) {
    longPpm[i] = 4.0 - (i / longPpm.length) * 3.0;
    longVals[i] = 1.0;
  }
  const pyLong = renderSpectrumPython({
    ppm: longPpm,
    series: [{ label: "Data", kind: "data", values: longVals }],
    filename: "evil\nimport os; os.system('id')\n.py",
  });
  const firstLines = pyLong.split("\n").slice(0, 3);
  assert.ok(!firstLines[1].includes("\n"));
  assert.equal(firstLines[2], "import matplotlib.pyplot as plt");
});

test("issue #1410: .coord native naming, study-wide indexBase, reference geometry, duplicates, and out-of-range", () => {
  // 1. Native LCModel sl<slice>_<row>-<col> and r<row>_c<col>_s<slice> map to [col, row, slice].
  assert.deepEqual(parseCoordVoxelCoords("sl2_10-12.coord"), [12, 10, 2]);
  assert.deepEqual(parseCoordVoxelCoords("r10_c12_s2.coord"), [12, 10, 2]);
  assert.deepEqual(parseCoordVoxelCoords("r3_c7.coord"), [7, 3, 0]);

  const makeSimpleCoord = (naa) => [
    " 2 lines in following concentration table",
    " Conc. %SD /Cr+PCr Metabolite",
    ` ${naa} 5% 1.500 NAA+NAAG`,
    " 1 lines in following misc. output table",
    " FWHM = 0.040 ppm S/N = 25",
    " 4 points on ppm-axis = NY",
    " 4.0 3.0 2.0 1.0",
    " NY phased data points follow",
    " 0.1 0.5 1.0 0.2",
    " NY points of the fit to the data follow",
    " 0.1 0.5 1.0 0.2",
  ].join("\n");

  // Multi-slice native LCModel .coord files are 1-based without overwriting or losing slices.
  const nativeStudy = loadCoordGridStudy([
    { name: "sl1_3-7.coord", text: makeSimpleCoord(10) },
    { name: "sl2_3-7.coord", text: makeSimpleCoord(14) },
  ]);
  assert.equal(nativeStudy.indexBase, 1);
  assert.deepEqual(nativeStudy.dims, [7, 3, 2]);
  assert.equal(nativeStudy.voxels.filter((v) => v.status === "fitted").length, 2);
  const vSl1 = nativeStudy.voxels.find((v) => v.coords[0] === 6 && v.coords[1] === 2 && v.coords[2] === 0);
  const vSl2 = nativeStudy.voxels.find((v) => v.coords[0] === 6 && v.coords[1] === 2 && v.coords[2] === 1);
  assert.ok(vSl1 && vSl2, "sl1_3-7 -> [6,2,0] and sl2_3-7 -> [6,2,1]");

  // 2. Partial grid x3_y4_z1..x5_y6_z2 shifts uniformly by 1 across ALL axes (never per-axis!).
  const partialStudy = loadCoordGridStudy([
    { name: "x3_y4_z1.coord", text: makeSimpleCoord(11) },
    { name: "x5_y6_z2.coord", text: makeSimpleCoord(13) },
  ]);
  assert.equal(partialStudy.indexBase, 1);
  assert.ok(partialStudy.voxels.some((v) => v.status === "fitted" && v.coords[0] === 2 && v.coords[1] === 3 && v.coords[2] === 0));
  assert.ok(partialStudy.voxels.some((v) => v.status === "fitted" && v.coords[0] === 4 && v.coords[1] === 5 && v.coords[2] === 1));

  // Omitted Z does not force 0-based when X/Y start at 1.
  const noZStudy = loadCoordGridStudy([
    { name: "x1_y1.coord", text: makeSimpleCoord(10) },
    { name: "x2_y2.coord", text: makeSimpleCoord(12) },
  ]);
  assert.equal(noZStudy.indexBase, 1);
  assert.deepEqual(noZStudy.dims, [2, 2, 1]);

  // Ambiguous interior partial grid (min >= 2) emits warning and honors explicit indexBase override.
  const ambigFiles = [
    { name: "x3_y4_z2.coord", text: makeSimpleCoord(10) },
    { name: "x4_y5_z3.coord", text: makeSimpleCoord(12) },
  ];
  const ambigAuto = loadCoordGridStudy(ambigFiles);
  assert.equal(ambigAuto.indexBase, 0);
  assert.ok(ambigAuto.indexBaseAmbiguous);
  assert.ok(ambigAuto.warnings.some((w) => /assumed 0-based/i.test(w)));
  const ambigOne = loadCoordGridStudy(ambigFiles, { indexBase: 1 });
  assert.equal(ambigOne.indexBase, 1);
  assert.ok(ambigOne.voxels.some((v) => v.status === "fitted" && v.coords[0] === 2 && v.coords[1] === 3 && v.coords[2] === 1));

  // 3. Reference geometry clears synthetic flag, preserves oblique affine, and rejects out-of-range / duplicates.
  const obliqueAffine = [
    [8.66, -5.0, 0, -40],
    [5.0, 8.66, 0, -30],
    [0, 0, 15, 10],
    [0, 0, 0, 1],
  ];
  const refStudy = loadCoordGridStudy(
    [
      { name: "x1_y1_z1.coord", text: makeSimpleCoord(10) },
      { name: "x2_y2_z1.coord", text: makeSimpleCoord(12) },
    ],
    { referenceGeometry: { dims: [2, 2, 1], affine: obliqueAffine, voxelSizeMm: [10, 10, 15] } },
  );
  assert.equal(refStudy.geometry.synthetic, false);
  assert.deepEqual(refStudy.geometry.affine, obliqueAffine);
  assert.throws(
    () => loadCoordGridStudy([
      { name: "x1_y1_z1.coord", text: makeSimpleCoord(10) },
      { name: "x01_y01_z01.coord", text: makeSimpleCoord(12) },
    ]),
    /duplicate/i,
  );
  assert.throws(
    () => loadCoordGridStudy(
      [{ name: "x5_y5_z1.coord", text: makeSimpleCoord(10) }],
      { indexBase: 1, referenceGeometry: { dims: [2, 2, 1], affine: obliqueAffine } },
    ),
    /do not fit grid dimensions/i,
  );
});

test("issue #1410: exact fftshift ppm axis, ROI alignment (B0/QUEST/LCModel/xcorr/PPMGAP), and DIM_DYN amplitude", async () => {
  // 1. Exact fftshift DC at Math.floor(n / 2) for even and odd n (1H and 2H).
  for (const [n, sw, hz, ref] of [[1024, 2000, 123.25, 4.65], [32, 1000, 46.0, 4.7], [33, 1000, 46.0, 4.7]]) {
    const ppm = buildPpmAxis(n, sw, hz, ref);
    assert.equal(ppm.length, n);
    assert.ok(Math.abs(ppm[Math.floor(n / 2)] - ref) < 1e-6, `n=${n}: ppm[n/2]=${ppm[Math.floor(n / 2)]} != ${ref}`);
  }

  // 2. ROI mean alignment recovers full peak height across 0, +10, -10 Hz shifts (B0 and xcorr) and respects LCModel alreadyAligned & PPMGAP.
  const n = 256;
  const swHz = 2000;
  const dwellS = 1 / swHz;
  const hzpppm = 123.25;
  const makePeakSpec = (shiftHz, extra = {}) => {
    const re = new Float32Array(n);
    const im = new Float32Array(n);
    // In NIfTI-MRS convention, +shiftHz shifts the peak UP in ppm (2.01 + shiftHz/hzpppm).
    const f0 = (2.01 - 4.65) * hzpppm + shiftHz;
    for (let t = 0; t < n; t += 1) {
      const env = 10 * Math.exp(-Math.PI * 4 * t * dwellS);
      const ang = 2 * Math.PI * f0 * t * dwellS;
      re[t] = env * Math.cos(ang);
      im[t] = env * Math.sin(ang);
    }
    const spec = fidToSpectrum(re, im, { spectralWidthHz: swHz, frequencyMhz: hzpppm, refPpm: 4.65 });
    return { ...spec, dwellS, hzpppm, ...extra };
  };
  const s0 = makePeakSpec(0);
  const refPeak = Math.max(...s0.real);
  const unaligned = computeRoiMeanSpectrum([makePeakSpec(0), makePeakSpec(10), makePeakSpec(-10)], { align: "none" });
  const b0Aligned = computeRoiMeanSpectrum(
    [makePeakSpec(0, { b0Hz: 0 }), makePeakSpec(10, { b0Hz: 10 }), makePeakSpec(-10, { b0Hz: -10 })],
    { align: "metadata" },
  );
  const xcorrAligned = computeRoiMeanSpectrum(
    [makePeakSpec(0), makePeakSpec(10), makePeakSpec(-10)],
    { align: "xcorr", nucleus: "1H", maxShiftHz: 25 },
  );
  assert.ok(Math.max(...unaligned.real) < refPeak * 0.65, "unaligned mean should be broadened");
  assert.ok(Math.max(...b0Aligned.real) > refPeak * 0.95, `B0-aligned peak ${Math.max(...b0Aligned.real)} vs ref ${refPeak}`);
  assert.ok(Math.max(...xcorrAligned.real) > refPeak * 0.92, `xcorr-aligned peak ${Math.max(...xcorrAligned.real)} vs ref ${refPeak}`);

  // LCModel alreadyAligned ignores shiftPpm/b0Hz; QUEST shiftPpm aligns; PPMGAP is not linearly bridged.
  const lcSpec = { ppm: new Float32Array([4.0, 3.0, 2.0, 1.0]), real: new Float32Array([0, 10, 0, 0]), alreadyAligned: true, b0Hz: 100, shiftPpm: 1.0, hzpppm };
  const lcMean = computeRoiMeanSpectrum([lcSpec, lcSpec], { align: "metadata" });
  assert.ok(Math.abs(lcMean.real[1] - 10) < 1e-5, "LCModel alreadyAligned must not double-shift");

  // QUEST shiftPpm aligns peaks shifted by ±0.05 ppm back onto the reference ppm grid.
  const qPpm = Float32Array.from({ length: 61 }, (_, i) => 4.0 - i * 0.05);
  const qGauss = (center) => Float32Array.from(qPpm, (p) => 10 * Math.exp(-(((p - center) / 0.06) ** 2)));
  const q0 = { ppm: qPpm, real: qGauss(2.0), shiftPpm: 0 };
  const qShift = { ppm: qPpm, real: qGauss(2.1), shiftPpm: -0.1 }; // correctedPpm = ppm + shiftPpm moves 2.1 -> 2.0
  const qMean = computeRoiMeanSpectrum([q0, qShift], { align: "metadata" });
  assert.equal(qMean.alignment.shiftAligned, 1);
  assert.ok(Math.abs(qMean.real[40] - 10) < 0.2, `QUEST shiftPpm alignment failed: got ${qMean.real[40]}`);

  // B0-aligned complex ROI with opposite-phase voxels (0 and pi) must align phase and recover full peak.
  const pPos = makePeakSpec(10, { b0Hz: 10 });
  const pOppRaw = makePeakSpec(-10, { b0Hz: -10 });
  const pOpp = {
    ...pOppRaw,
    real: Float32Array.from(pOppRaw.real, (v) => -v),
    imag: Float32Array.from(pOppRaw.imag, (v) => -v),
  };
  const b0PhaseMean = computeRoiMeanSpectrum([pPos, pOpp], { align: "metadata" });
  const b0PhasePeak = Math.max(...b0PhaseMean.real.map((r, i) => Math.hypot(r, b0PhaseMean.imag[i])));
  const refMagPeak = Math.max(...s0.real.map((r, i) => Math.hypot(r, s0.imag[i])));
  assert.ok(b0PhasePeak > refMagPeak * 0.94, `B0 opposite-phase ROI canceled: got ${b0PhasePeak} vs ${refMagPeak}`);

  // Xcorr rejects pure-noise voxels (never invents signal from noise) AND rejects shifts > maxShiftHz.
  let seed = 0x12345678;
  const randN = () => {
    const u1 = ((seed = (seed * 1664525 + 1013904223) >>> 0) + 1) / 4294967297;
    const u2 = ((seed = (seed * 1664525 + 1013904223) >>> 0) + 1) / 4294967297;
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };
  const noiseSpecs = Array.from({ length: 50 }, () => {
    const re = Float32Array.from({ length: n }, () => 0.25 * randN());
    const im = Float32Array.from({ length: n }, () => 0.25 * randN());
    return { ppm: s0.ppm, real: re, imag: im, dwellS, frequencyMhz: hzpppm };
  });
  const plainNoiseMean = computeRoiMeanSpectrum([s0, ...noiseSpecs], { align: "none" });
  const xcorrNoiseMean = computeRoiMeanSpectrum([s0, ...noiseSpecs], { align: "xcorr", nucleus: "1H", maxShiftHz: 20 });
  assert.ok(xcorrNoiseMean.alignment.xcorrAligned <= 4, `xcorr falsely aligned ${xcorrNoiseMean.alignment.xcorrAligned} noise voxels`);
  assert.ok(Math.max(...xcorrNoiseMean.real) < Math.max(...plainNoiseMean.real) * 1.6, "xcorr must not inflate noise ROI peak");

  const farShiftMean = computeRoiMeanSpectrum([makePeakSpec(0), makePeakSpec(35)], { align: "xcorr", nucleus: "1H", maxShiftHz: 20 });
  assert.equal(farShiftMean.alignment.unaligned, 1, "35 Hz shift > 20 Hz limit must be counted as unaligned");

  // Broad 14 Hz metabolite lines with ±10 Hz shifts still pass the edge-noise SNR gate and align 3/3.
  const makeBroadSpec = (shiftHz, extra = {}) => {
    const re = new Float32Array(n);
    const im = new Float32Array(n);
    const f0 = (2.01 - 4.65) * hzpppm + shiftHz;
    for (let t = 0; t < n; t += 1) {
      const env = 10 * Math.exp(-Math.PI * 14 * t * dwellS);
      const ang = 2 * Math.PI * f0 * t * dwellS;
      re[t] = env * Math.cos(ang) + 0.05 * randN();
      im[t] = env * Math.sin(ang) + 0.05 * randN();
    }
    const spec = fidToSpectrum(re, im, { spectralWidthHz: swHz, frequencyMhz: hzpppm, refPpm: 4.65 });
    return { ...spec, dwellS, frequencyMhz: hzpppm, ...extra };
  };
  const broadRef = makeBroadSpec(0);
  const broadMean = computeRoiMeanSpectrum([broadRef, makeBroadSpec(10), makeBroadSpec(-10)], { align: "xcorr", nucleus: "1H", maxShiftHz: 20 });
  assert.equal(broadMean.alignment.xcorrAligned, 3, `broad 14 Hz lines should align 3/3, got ${broadMean.alignment.xcorrAligned}`);
  assert.ok(Math.max(...broadMean.real) > Math.max(...broadRef.real) * 0.9, "broad 14 Hz ROI mean should preserve peak height");

  // Matching-axis ROI mean skips NaN bins from unreadable .coord tokens instead of poisoning the whole bin.
  const nanSpec1 = { ppm: new Float32Array([4.0, 3.0, 2.0, 1.0]), real: new Float32Array([1, NaN, 4, 2]), alreadyAligned: true };
  const nanSpec2 = { ppm: new Float32Array([4.0, 3.0, 2.0, 1.0]), real: new Float32Array([3, 8, 6, 4]), alreadyAligned: true };
  const nanMean = computeRoiMeanSpectrum([nanSpec1, nanSpec2], { align: "metadata" });
  assert.ok(Math.abs(nanMean.real[1] - 8) < 1e-5, `NaN poisoned matching-axis ROI mean: got ${nanMean.real[1]}`);
  assert.ok(Math.abs(nanMean.real[2] - 5) < 1e-5);

  const gapSpec = {
    ppm: new Float32Array([4.0, 3.5, 3.0, 1.0, 0.5]),
    real: new Float32Array([1, 1, 10, 10, 1]),
    gaps: [[3.0, 1.0]],
  };
  const gridRef = { ppm: new Float32Array([4.0, 3.0, 2.0, 1.0, 0.5]), real: new Float32Array([1, 10, 0, 10, 1]) };
  const gapMean = computeRoiMeanSpectrum([gridRef, gapSpec], { align: "none" });
  // At 2.0 ppm (inside gap), gapSpec must not contribute an interpolated 10!
  assert.ok(Math.abs(gapMean.real[2] - 0) < 1e-5, `PPMGAP was bridged: got ${gapMean.real[2]}`);

  // 3. DIM_DYN phase alignment in JS direct read + streaming recovers full amplitude (1.1 rad & opposite phase).
  const dynNii = makeSyntheticNiftiMrs({ dims: [2, 1, 1], nt: 32, nCoils: 1, nDyn: 2, dim5Tag: "DIM_COIL", dim6Tag: "DIM_DYN", nucleus: "1H", freqMhz: 123.25, swHz: 2000 });
  const dv = new DataView(dynNii.buffer, dynNii.byteOffset, dynNii.byteLength);
  const voxOff = dv.getFloat32(108, true);
  for (let d = 0; d < 2; d += 1) {
    for (let v = 0; v < 2; v += 1) {
      const ph = v === 0 ? d * 1.1 : d * Math.PI;
      for (let t = 0; t < 32; t += 1) {
        const amp = 10 * Math.exp(-t * 0.05);
        const idx = v + t * 2 + d * 2 * 32;
        dv.setFloat32(voxOff + idx * 8, amp * Math.cos(ph), true);
        dv.setFloat32(voxOff + idx * 8 + 4, amp * Math.sin(ph), true);
      }
    }
  }
  const dynLazy = await openLazyNiftiMrs(makeSliceable(dynNii, "dyn.nii"), "dyn.nii");
  const d0 = await dynLazy.readVoxelFid(0, 0, 0);
  const d1 = await dynLazy.readVoxelFid(1, 0, 0);
  assert.ok(Math.hypot(d0.real[0], d0.imag[0]) > 9.99, `1.1 rad DIM_DYN lost amplitude: ${Math.hypot(d0.real[0], d0.imag[0])}`);
  assert.ok(Math.hypot(d1.real[0], d1.imag[0]) > 9.99, `pi-rad DIM_DYN canceled: ${Math.hypot(d1.real[0], d1.imag[0])}`);
  const streamedDyn = [];
  await dynLazy.streamAllVoxels((idx, re, im) => streamedDyn.push({ idx, re0: re[0], im0: im[0] }));
  assert.ok(Math.abs(streamedDyn[0].re0 - d0.real[0]) < 1e-4);
  assert.ok(Math.abs(streamedDyn[1].re0 - d1.real[0]) < 1e-4);
});

test("issue #1410: DICOM ChemShiftRef, CSA private creator, multi-slice assembly, 5D DMI rejection, slab streaming, and tiny ppm spans", async () => {
  // 1. DICOM ChemicalShiftReference (0018,9053) overrides default 4.65 ppm.
  const csrDcm = makeSyntheticDicomMrsi({ chemShiftRef: 4.72 });
  const csrCube = await openLazyDicomMrsi(makeSliceable(csrDcm, "csr.dcm"), "csr.dcm");
  assert.ok(Math.abs(csrCube.header.refPpm - 4.72) < 1e-6);

  // 2. Classic Siemens VE CSA private creator at non-0010 slot (0029,0011) -> (0029,1110):
  //    Build a real VE file whose ONLY 2x2 spatial dimensions live in SV10 CSA at (0029,1110).
  const buildSv10 = (entries) => {
    const parts = [];
    const hdr = new Uint8Array(16);
    hdr.set(new TextEncoder().encode("SV10"), 0);
    new DataView(hdr.buffer).setUint32(8, entries.length, true);
    parts.push(hdr);
    for (const [name, vals] of entries) {
      const th = new Uint8Array(84);
      th.set(new TextEncoder().encode(name).subarray(0, 63), 0);
      new DataView(th.buffer).setUint32(76, vals.length, true);
      parts.push(th);
      for (const v of vals) {
        const vb = new TextEncoder().encode(String(v));
        const padded = (vb.byteLength + 3) & ~3;
        const item = new Uint8Array(16 + padded);
        new DataView(item.buffer).setUint32(0, vb.byteLength, true);
        item.set(vb, 16);
        parts.push(item);
      }
    }
    const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
    let pos = 0;
    for (const p of parts) { out.set(p, pos); pos += p.byteLength; }
    return out;
  };
  const buildVeCsaDicom = (withCreator) => {
    const chunks = [];
    const pushU16 = (v) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v, true); chunks.push(b); };
    const pushU32 = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, true); chunks.push(b); };
    const pushStr = (s) => chunks.push(new TextEncoder().encode(s));
    const addTag = (g, e, vr, payload) => {
      pushU16(g); pushU16(e); pushStr(vr);
      const bytes = typeof payload === "string" ? new TextEncoder().encode(payload.length % 2 === 1 ? `${payload} ` : payload) : payload;
      if (["OB", "OD", "OF", "OW", "SQ", "UN"].includes(vr)) { pushU16(0); pushU32(bytes.byteLength); }
      else { pushU16(bytes.byteLength); }
      chunks.push(bytes);
    };
    const u32b = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, true); return b; };
    const f64b = (v) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v, true); return b; };
    chunks.push(new Uint8Array(128));
    pushStr("DICM");
    addTag(0x0002, 0x0010, "UI", "1.2.840.10008.1.2.1");
    addTag(0x0008, 0x0016, "UI", "1.3.12.2.1107.5.9.1");
    addTag(0x0018, 0x9052, "FD", f64b(2000));
    addTag(0x0018, 0x9098, "FD", f64b(123.25));
    addTag(0x0020, 0x000e, "UI", "1.2.3.4.5.77");
    addTag(0x0028, 0x9002, "UL", u32b(32));
    if (withCreator) addTag(0x0029, 0x0011, "LO", "SIEMENS CSA HEADER");
    const sv10 = buildSv10([
      ["Columns", ["2"]],
      ["Rows", ["2"]],
      ["SpectroscopyAcquisitionPhaseColumns", ["2"]],
      ["SpectroscopyAcquisitionPhaseRows", ["2"]],
      ["PixelSpacing", ["10\\10"]],
      ["SliceThickness", ["15"]],
    ]);
    addTag(0x0029, 0x1110, "OB", sv10);
    const spec = new Uint8Array(4 * 32 * 8);
    new DataView(spec.buffer).setFloat32(0, 5.0, true);
    addTag(0x7fe1, 0x1010, "OB", spec);
    const out = new Uint8Array(chunks.reduce((s, c) => s + c.byteLength, 0));
    let pos = 0;
    for (const c of chunks) { out.set(c, pos); pos += c.byteLength; }
    return out;
  };
  assert.equal(await openLazyDicomMrsi(makeSliceable(buildVeCsaDicom(false), "ve_nocreator.dcm"), "ve_nocreator.dcm"), null);
  const veCsaCube = await openLazyDicomMrsi(makeSliceable(buildVeCsaDicom(true), "ve_creator11.dcm"), "ve_creator11.dcm");
  assert.ok(veCsaCube, "VE CSA at private creator slot (0029,0011) -> (0029,1110) must be decoded");
  assert.deepEqual(veCsaCube.dims, [2, 2, 1]);

  // 3. Multi-slice one-file-per-slice DICOM MRSI assembly + rejection of 2 distinct series.
  const slice1 = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ ipp: "-20\\-10\\5", sopInstanceUid: "1.9.101", coilId: "RX1" }), "s1.dcm"), "s1.dcm");
  const slice2 = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ ipp: "-20\\-10\\20", sopInstanceUid: "1.9.102", coilId: "RX1" }), "s2.dcm"), "s2.dcm");
  const stacked = assembleDicomMrsiCubes([slice2, slice1]);
  assert.deepEqual(stacked.dims, [2, 2, 2]);
  assert.ok(Math.abs(stacked.geometry.affine[2][2] - 15) < 1e-5);
  const voxZ0 = await stacked.readVoxelFid(0, 0, 0);
  const voxZ1 = await stacked.readVoxelFid(0, 0, 1);
  assert.ok(Math.abs(voxZ0.real[0] - 1) < 1e-4 && Math.abs(voxZ1.real[0] - 1) < 1e-4);

  const otherSeries = await openLazyDicomMrsi(makeSliceable(makeSyntheticDicomMrsi({ seriesUid: "1.2.3.4.5.99", seriesDesc: "CSI_OTHER", sopInstanceUid: "1.9.201" }), "other.dcm"), "other.dcm");
  assert.throws(() => assembleDicomMrsiCubes([slice1, otherSeries]), /2 separate DICOM MRSI series/i);

  // 4. 5D DMI rejects untagged dim_5 > 1, accepts trailing singletons and explicit dim_5="DIM_COIL" (both TD and FD).
  const dmi5d = makeSyntheticNiftiMrs({ dims: [2, 2, 1], nt: 16, nCoils: 2, nucleus: "2H", freqMhz: 46, swHz: 1000 });
  assert.throws(() => loadDmiStudy([{ name: "untagged5d.nii", bytes: dmi5d, meta: { spectralWidthHz: 1000, spectrometerFrequencyMhz: 46 } }]), /dim_5=2/);
  const dmiCoil = loadDmiStudy([{ name: "coil5d.nii", bytes: dmi5d, meta: { spectralWidthHz: 1000, spectrometerFrequencyMhz: 46, dim_5: "DIM_COIL" } }]);
  assert.deepEqual(dmiCoil.dims, [2, 2, 1]);
  // Frequency-domain 4-coil DMI with zero edge bin 0 and peak at bin 8 must recover combined peak sqrt(sum c^2)=20.
  const dmiFd4 = makeSyntheticNiftiMrs({ dims: [2, 1, 1], nt: 16, nCoils: 4, nucleus: "2H", freqMhz: 46, swHz: 1000 });
  const dvFd = new DataView(dmiFd4.buffer, dmiFd4.byteOffset, dmiFd4.byteLength);
  const fdOff = dvFd.getFloat32(108, true);
  dmiFd4.fill(0, fdOff);
  for (let c = 0; c < 4; c += 1) {
    const ph = c * 0.9;
    const off = fdOff + (0 + 8 * 2 + c * 2 * 16) * 8;
    dvFd.setFloat32(off, 10 * Math.cos(ph), true);
    dvFd.setFloat32(off + 4, 10 * Math.sin(ph), true);
  }
  const dmiFdStudy = loadDmiStudy([{
    name: "fd_coil4.nii",
    bytes: dmiFd4,
    meta: { spectralWidthHz: 1000, spectrometerFrequencyMhz: 46, isTimeDomain: false, dim_5: "DIM_COIL" },
  }]);
  const fdSpec = await dmiFdStudy.readVoxelSpectrum(0, 0, 0);
  const fdPeakMag = Math.hypot(fdSpec.real[8], fdSpec.imag[8]);
  assert.ok(Math.abs(fdPeakMag - 20) < 1e-3, `FD DMI DIM_COIL peak=${fdPeakMag}, expected 20`);

  // Header-only readNiftiGridGeometry works on COMPLEX64 NIfTI-MRS cubes (which loadNiftiScalarVolume rejects).
  const geomFromMrs = readNiftiGridGeometry(dmi5d, "orig_mrsi.nii");
  assert.deepEqual(geomFromMrs.dims, [2, 2, 1]);
  assert.equal(geomFromMrs.synthetic, false);
  const dmi5dSing = makeSyntheticNiftiMrs({ dims: [2, 2, 1], nt: 16, nCoils: 1, nucleus: "2H", freqMhz: 46, swHz: 1000 });
  const dvSing = new DataView(dmi5dSing.buffer, dmi5dSing.byteOffset, dmi5dSing.byteLength);
  dvSing.setInt16(40, 5, true); // ndim=5 with dim_5=1 trailing singleton
  dvSing.setInt16(50, 1, true);
  assert.deepEqual(loadDmiStudy([{ name: "sing5d.nii", bytes: dmi5dSing, meta: { spectralWidthHz: 1000, spectrometerFrequencyMhz: 46 } }]).dims, [2, 2, 1]);

  // 5. Slab-streamed spectral map uses O(nt) slab slice() reads, not O(nVox * nt).
  const bigNii = makeSyntheticNiftiMrs({ dims: [8, 8, 1], nt: 32, nCoils: 1, nucleus: "1H", freqMhz: 123.25, swHz: 2000 });
  let sliceCalls = 0;
  const counted = {
    name: "big.nii",
    size: bigNii.byteLength,
    slice(start, end) {
      sliceCalls += 1;
      const sub = bigNii.slice(start, end);
      return { arrayBuffer: async () => sub.buffer };
    },
    arrayBuffer: async () => bigNii.slice().buffer,
  };
  const bigCube = await openLazyNiftiMrs(counted, "big.nii");
  sliceCalls = 0;
  const smap = await computeSpectralMap(bigCube.dims, null, {
    kind: "band",
    ppmHi: 2.2,
    ppmLo: 1.8,
    streamVoxels: (cb) => bigCube.streamAllVoxels((idx, re, im) => {
      const spec = fidToSpectrum(re, im, {
        spectralWidthHz: bigCube.header.spectralWidthHz,
        frequencyMhz: bigCube.header.hzpppm,
        refPpm: bigCube.header.refPpm,
      });
      cb(idx, spec);
    }),
  });
  assert.equal(smap.values.length, 64);
  assert.ok(sliceCalls <= 40, `expected bounded slab reads, got ${sliceCalls} slice() calls for 64 voxels x 32 pts`);

  // 6. Degenerate / near-zero ppm ranges never hang SVG tick loops, and NaN points split polylines cleanly.
  const tinyPpm = [4.000000000000001, 4.0];
  const tinySeries = [{ label: "Data", kind: "data", values: [1, 2] }];
  assert.match(renderSpectrumSvg({ ppm: tinyPpm, series: tinySeries, range: [4.000000000000001, 4.0] }).svg, /^<svg /);
  assert.match(renderSpectrumSvg({ ppm: [4, 4], series: tinySeries, range: [4, 4] }).svg, /^<svg /);
  assert.match(spectrumSvg({ ppm: [4.000000000000001, 4.0], series: tinySeries, range: [4.000000000000001, 4.0] }), /^<svg /);

  const nanCoord = {
    ppm: [4.0, 3.5, 3.0, 2.5, 2.0, 1.5],
    data: [1, 2, NaN, 4, 3, 2],
    fit: [1, 2, 3, 4, 3, 2],
    background: [0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
    gaps: [],
  };
  const nanFitSeries = fitSeries(nanCoord);
  const svgA = spectrumSvg({ ppm: nanCoord.ppm, series: nanFitSeries, range: [4.0, 1.5], ariaLabel: "Missing value test" });
  const svgB = renderSpectrumSvg({ ppm: nanCoord.ppm, series: nanFitSeries, range: [4.0, 1.5], ariaLabel: "Missing value test" }).svg;
  assert.ok(!svgA.includes("NaN"), "spectrumSvg must not emit NaN coordinates");
  assert.ok(!svgB.includes("NaN"), "renderSpectrumSvg must not emit NaN coordinates");
  assert.equal((svgA.match(/<polyline class="lcm-data"/g) || []).length, 2, "NaN splits data curve into two visible segments");
  assert.equal((svgB.match(/<polyline class="lcm-data"/g) || []).length, 2, "NaN splits renderSpectrumSvg data curve into two visible segments");
});

test("a truncated .coord fit ends at the last measured point in both SVGs", () => {
  const coord = parseCoord([
    " 100 points on ppm-axis = NY",
    Array.from({ length: 100 }, (_, i) => (4 - i * 0.03).toFixed(2)).join(" "),
    " NY phased data points follow",
    Array(100).fill(2).join(" "),
    " NY points of the fit to the data follow",
    Array(60).fill(1).join(" "),
  ].join("\n"));
  assert.equal(coord.fit.length, 60);
  const plot = { ppm: coord.ppm, series: fitSeries(coord), range: [4, 1] };
  for (const svg of [spectrumSvg(plot), renderSpectrumSvg(plot).svg]) {
    assert.doesNotMatch(svg, /NaN|Infinity/);
    const points = svg.match(/<polyline class="lcm-fit"[^>]*points="([^"]+)"/)[1];
    assert.equal(points.trim().split(/\s+/).length, 60);
  }
});

test("a .coord ending at the fit header draws only data and the zero baseline", () => {
  const coord = parseCoord([
    " 4 points on ppm-axis = NY",
    " 4.0 3.0 2.0 1.0",
    " NY phased data points follow",
    " 2 4 3 1",
    " NY points of the fit to the data follow",
  ].join("\n"));
  const plot = { ppm: coord.ppm, series: fitSeries(coord), range: [4, 1] };
  for (const svg of [spectrumSvg(plot), renderSpectrumSvg(plot).svg]) {
    const curves = [...svg.matchAll(/<polyline class="lcm-([^"]+)"/g)];
    assert.deepEqual(curves.map((match) => match[1]), ["data", "background"]);
    assert.doesNotMatch(svg, /NaN|Infinity|>Fit<|>Residual</);
  }
});

test("Python exports omit missing fit and residual traces and plot the absent baseline at zero", () => {
  const coord = { ppm: [4, 3, 2, 1], data: [1, 3, 2, 1], fit: [], background: [] };
  const python = renderSpectrumPython({ ppm: coord.ppm, series: fitSeries(coord), matchPeaks: true });
  const labels = [...python.matchAll(/label="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(labels, ["Data", "Baseline"]);
  assert.match(python, /label="Baseline",[\s\S]*?y=\[\s*0, 0, 0, 0,\s*\]/);
});
