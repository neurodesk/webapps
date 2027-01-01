import assert from "node:assert/strict";
import test from "node:test";
import { gunzipSync, gzipSync, strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import {
  buildBidsPetStem,
  checkMetaRadioInputs,
  checkPetBidsSidecar,
  getReconMethod,
  resolveRadionuclideFromCode,
  scrubPetExportMetadata,
} from "../src/core/pet-metadata.ts";
import {
  dicomDateTimeToDcm2niixTime,
  groupDicomHeadersByFrame,
  parseDicomHeader,
} from "../src/core/dicom-header.ts";
import { enrichDcm2niixPetSidecar } from "../src/core/dicom-pet-bids.ts";
import {
  boundedGunzip,
  buildEcat7Sidecar,
  ecat7ToNiftiBytes,
  encodeNifti1Float32,
  inspectEcat7Header,
  isEcat7Bytes,
  readEcat7,
} from "../src/core/ecat7.ts";
import { convertBloodInputs } from "../src/core/blood.ts";
import {
  readNiftiVoxels,
  scrubNiftiBytes,
  summarizePetNifti,
} from "../src/core/nifti-stats.ts";
import { assertZipWithinLimit, buildPetBidsZip } from "../src/core/bids-bundle.ts";

// --- Helper: build a minimal valid Explicit VR LE DICOM buffer ---
function buildTestDicom(tags: Array<{ group: number; elem: number; vr: string; value: string | Uint8Array }>): Uint8Array {
  const chunks: Uint8Array[] = [];
  const preamble = new Uint8Array(132);
  preamble.set([0x44, 0x49, 0x43, 0x4d], 128); // "DICM"
  chunks.push(preamble);

  const longVrs = new Set(["OB", "OD", "OF", "OL", "OV", "OW", "SQ", "SV", "UC", "UN", "UR", "UT", "UV"]);
  for (const tag of tags) {
    let payload: Uint8Array;
    if (typeof tag.value === "string") {
      const pad = tag.value.length % 2 === 1 ? " " : "";
      payload = new TextEncoder().encode(tag.value + pad);
    } else {
      payload = tag.value;
    }
    const isLong = longVrs.has(tag.vr);
    const hdr = new Uint8Array(isLong ? 12 : 8);
    const v = new DataView(hdr.buffer);
    v.setUint16(0, tag.group, true);
    v.setUint16(2, tag.elem, true);
    hdr[4] = tag.vr.charCodeAt(0);
    hdr[5] = tag.vr.charCodeAt(1);
    if (isLong) {
      v.setUint32(8, payload.length, true);
    } else {
      v.setUint16(6, payload.length, true);
    }
    chunks.push(hdr, payload);
  }

  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function wrapSeqItem(inner: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + inner.length);
  const v = new DataView(out.buffer);
  v.setUint16(0, 0xfffe, true);
  v.setUint16(2, 0xe000, true);
  v.setUint32(4, inner.length, true);
  out.set(inner, 8);
  return out;
}

function buildDicomElements(tags: Array<{ group: number; elem: number; vr: string; value: string | Uint8Array }>): Uint8Array {
  const full = buildTestDicom(tags);
  return full.subarray(132);
}

// --- Helper: build a synthetic ECAT 7.3 2-frame binary ---
function buildSyntheticEcat73(
  nx: number,
  ny: number,
  nz: number,
  frameData: Int16Array[],
): Uint8Array {
  const nt = frameData.length;
  const volBytes = nx * ny * nz * 2;
  const dataBlocksPerFrame = Math.ceil(volBytes / 512);
  // Block 1 = mainheader (bytes 0..511), Block 2 = directory (bytes 512..1023)
  let nextBlock = 3; // 1-indexed ECAT block number
  const frameBlocks: Array<{ start: number; end: number }> = [];
  for (let t = 0; t < nt; t += 1) {
    const start = nextBlock; // subheader is at (start - 1) * 512; data starts at start * 512
    const end = start + dataBlocksPerFrame;
    frameBlocks.push({ start, end });
    nextBlock = end + 1;
  }
  const totalBytes = nextBlock * 512;
  const buf = new Uint8Array(totalBytes);
  const view = new DataView(buf.buffer);
  const putStr = (off: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) buf[off + i] = str.charCodeAt(i);
  };

  // Main header (block 0)
  putStr(0, "MATRIX73v");
  putStr(14, "synthetic_test.v");
  view.setUint16(46, 73, false); // SW_VERSION
  view.setUint16(50, 7, false); // FILE_TYPE = 7 (Volume 16)
  putStr(52, "HRRT");
  view.setInt32(62, 1700044200, false); // SCAN_START_TIME (2023-11-15 10:30:00 UTC)
  putStr(66, "C-11");
  view.setFloat32(74, 1223.0, false); // ISOTOPE_HALFLIFE
  putStr(78, "Raclopride");
  view.setFloat32(144, 2.5, false); // ECAT_CALIBRATION_FACTOR
  view.setUint16(148, 1, false); // CALIBRATION_UNITS = 1 (apply calibration)
  view.setUint16(352, nz, false); // NUM_PLANES
  view.setUint16(354, nt, false); // NUM_FRAMES
  view.setInt32(454, 0, false); // DOSE_START_TIME

  // Directory (block 1, byte 512)
  view.setInt32(512 + 0, 31 - nt, false);
  view.setInt32(512 + 4, 2, false); // end of dir chain
  view.setInt32(512 + 8, 0, false);
  view.setInt32(512 + 12, nt, false);

  for (let t = 0; t < nt; t += 1) {
    const row = 512 + (t + 1) * 16;
    view.setInt32(row + 0, t + 1, false); // matId
    view.setInt32(row + 4, frameBlocks[t].start, false);
    view.setInt32(row + 8, frameBlocks[t].end, false);
    view.setInt32(row + 12, 1, false);

    // Subheader at (start - 1) * 512
    const shOff = (frameBlocks[t].start - 1) * 512;
    view.setUint16(shOff + 0, 6, false); // DATA_TYPE = 6 (int16)
    view.setUint16(shOff + 2, 3, false); // NUM_DIMENSIONS
    view.setUint16(shOff + 4, nx, false);
    view.setUint16(shOff + 6, ny, false);
    view.setUint16(shOff + 8, nz, false);
    view.setFloat32(shOff + 10, 0, false); // X_OFFSET
    view.setFloat32(shOff + 14, 0, false); // Y_OFFSET
    view.setFloat32(shOff + 18, 0, false); // Z_OFFSET
    view.setFloat32(shOff + 26, t === 0 ? 0.5 : 0.25, false); // SCALE_FACTOR
    view.setFloat32(shOff + 34, 0.2, false); // X_PIXEL_SIZE (0.2 cm = 2 mm)
    view.setFloat32(shOff + 38, 0.2, false);
    view.setFloat32(shOff + 42, 0.25, false); // 2.5 mm
    view.setInt32(shOff + 46, 300000, false); // FRAME_DURATION = 300 s (msec)
    view.setInt32(shOff + 50, t * 300000, false); // FRAME_START_TIME (msec)
    view.setFloat32(shOff + 80, t === 0 ? 1.1 : 1.3, false); // DECAY_CORR_FCTR
    putStr(shOff + 122, "3D OSEM OP 6i16s");

    // Big-endian int16 pixel data at start * 512
    const pxOff = frameBlocks[t].start * 512;
    const frame = frameData[t];
    for (let i = 0; i < frame.length; i += 1) {
      view.setInt16(pxOff + i * 2, frame[i], false);
    }
  }
  return buf;
}

test("getReconMethod expands Siemens, GE, Philips, and HRRT reconstruction strings", () => {
  const siemens = getReconMethod("PSF+TOF3i21s");
  assert.equal(siemens.ReconMethodName, "Point-Spread Function modelling Time Of Flight");
  assert.deepEqual(siemens.ReconMethodParameterLabels, ["subsets", "iterations"]);
  assert.deepEqual(siemens.ReconMethodParameterValues, [21, 3]);

  const ge = getReconMethod("VPFX");
  assert.equal(ge.ReconMethodName, "VUE Point HD using Time Of Flight");
  assert.deepEqual(ge.ReconMethodParameterLabels, ["none", "none"]);

  const reproj = getReconMethod("3DKinahan-Rogers");
  assert.equal(reproj.ReconMethodName, "3D Reprojection");
  assert.deepEqual(reproj.ReconMethodParameterValues, []);

  const hrrt = getReconMethod("3D OSEM OP 6i16s");
  assert.equal(hrrt.ReconMethodName, "3D Ordered Subset Expectation Maximization Ordinary Poisson");
  assert.deepEqual(hrrt.ReconMethodParameterValues, [16, 6]);
});

test("checkMetaRadioInputs infers missing radiotracer quantities with SI unit conversions", () => {
  // 100 MBq / 10 ug = 1e8 Bq / 1e-5 g = 1e13 Bq/g
  const res1 = checkMetaRadioInputs({
    InjectedRadioactivity: 100,
    InjectedRadioactivityUnits: "MBq",
    InjectedMass: 10,
    InjectedMassUnits: "ug",
  });
  assert.equal(res1.warnings.length, 0);
  assert.ok(Math.abs(Number(res1.updates.SpecificRadioactivity) - 1e13) < 1e6);
  assert.equal(res1.updates.SpecificRadioactivityUnits, "Bq/g");

  // Molar activity (50 GBq/umol) / Molecular weight (250 g/mol) -> SpecificRadioactivity in Bq/g
  // 50e9 / 1e-6 = 5e16 Bq/mol; divided by 250 g/mol = 2e14 Bq/g
  const res2 = checkMetaRadioInputs({
    MolarActivity: 50,
    MolarActivityUnits: "GBq/umol",
    MolecularWeight: 250,
  });
  assert.equal(res2.updates.TracerMolecularWeight, 250);
  assert.ok(Math.abs(Number(res2.updates.SpecificRadioactivity) - 2e14) < 1e8);

  // Zero denominator yields 'n/a' and warning
  const res3 = checkMetaRadioInputs({
    InjectedRadioactivity: 50,
    InjectedMass: 0,
  });
  assert.equal(res3.updates.SpecificRadioactivity, "n/a");
  assert.ok(res3.warnings.some((w) => w.includes("Cannot infer SpecificRadioactivity")));
});

test("parseDicomHeader extracts nested RadionuclideCodeSequence and groups temporal frames", () => {
  const nuclideSeq = wrapSeqItem(
    buildDicomElements([
      { group: 0x0008, elem: 0x0100, vr: "SH", value: "C-111A1" },
      { group: 0x0008, elem: 0x0104, vr: "LO", value: "^18^Fluorine" },
    ]),
  );
  const radioInfoSeq = wrapSeqItem(
    buildDicomElements([
      { group: 0x0054, elem: 0x0300, vr: "SQ", value: nuclideSeq },
    ]),
  );

  const makeFrame = (tpi: number, decay: number, scatter: number) =>
    buildTestDicom([
      { group: 0x0008, elem: 0x0016, vr: "UI", value: "1.2.840.10008.5.1.4.1.1.128" },
      { group: 0x0008, elem: 0x0020, vr: "DA", value: "20240501" },
      { group: 0x0008, elem: 0x0030, vr: "TM", value: "120000" },
      { group: 0x0008, elem: 0x0031, vr: "TM", value: "120500" },
      { group: 0x0008, elem: 0x0060, vr: "CS", value: "PT" },
      { group: 0x0008, elem: 0x0070, vr: "LO", value: "SIEMENS" },
      { group: 0x0020, elem: 0x000e, vr: "UI", value: "1.2.3.4.5" },
      { group: 0x0020, elem: 0x0011, vr: "IS", value: "4174446040" },
      { group: 0x0020, elem: 0x0100, vr: "IS", value: String(tpi) },
      { group: 0x0054, elem: 0x0016, vr: "SQ", value: radioInfoSeq },
      { group: 0x0054, elem: 0x1001, vr: "CS", value: "BQML" },
      { group: 0x0054, elem: 0x1103, vr: "LO", value: "PSF+TOF3i21s" },
      { group: 0x0054, elem: 0x1321, vr: "DS", value: String(decay) },
      { group: 0x0054, elem: 0x1323, vr: "DS", value: String(scatter) },
    ]);

  const h2 = parseDicomHeader(makeFrame(2, 1.25, 0.32), "frame2.dcm");
  const h1 = parseDicomHeader(makeFrame(1, 1.05, 0.30), "frame1.dcm");
  assert.ok(h1 && h2);
  assert.equal(h1.Modality, "PT");
  assert.equal(h1.SeriesNumber, 4174446040);
  assert.equal(resolveRadionuclideFromCode(h1.RadionuclideCodeValue, h1.RadionuclideCodeMeaning), "18Fluorine");
  assert.equal(dicomDateTimeToDcm2niixTime(h1.StudyDate, h1.StudyTime), "20240501120000");

  const groups = groupDicomHeadersByFrame([h2, h1]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].frameKey, "1");
  assert.equal(groups[1].frameKey, "2");

  const enriched = enrichDcm2niixPetSidecar(
    {
      Modality: "PT",
      Unit: "BQML",
      InstitutionName: "Test Hospital",
      ConvolutionKernel: "Gaussian 4.00 mm",
      FrameTimesStart: [0, 300],
      FrameDuration: [300, 300],
      ConversionSoftware: "dcm2niix",
      ConversionSoftwareVersion: "v1.0.20261029",
    },
    [h2, h1],
    {
      niftiFrames: 2,
      omitIdentifiers: true,
      overrides: {
        TracerName: "FDG",
        InjectedRadioactivity: 185,
        InjectedMass: 5,
        ModeOfAdministration: "BOLUS",
        AcquisitionMode: "list mode",
        ImageDecayCorrected: true,
        ImageDecayCorrectionTime: 0,
        AttenuationCorrection: "CTAC",
        ManufacturersModelName: "Biograph Vision",
      },
    },
  );

  assert.equal(enriched.sidecar.Units, "Bq/mL");
  assert.equal(enriched.sidecar.Unit, undefined);
  assert.equal(enriched.sidecar.TimeZero, "12:05:00");
  assert.equal(enriched.sidecar.TracerRadionuclide, "18Fluorine");
  assert.equal(enriched.sidecar.SeriesNumber, 4174446040);
  assert.deepEqual(enriched.sidecar.DecayCorrectionFactor, [1.05, 1.25]);
  assert.deepEqual(enriched.sidecar.ScatterFraction, [0.30, 0.32]);
  assert.equal(enriched.sidecar.ReconFilterSize, 4);
  assert.equal(enriched.sidecar.ConvolutionKernel, undefined);
  assert.equal(enriched.sidecar.ModeOfAdministration, "bolus");
  assert.equal(enriched.sidecar.InstitutionName, undefined);
  assert.ok(Number(enriched.sidecar.SpecificRadioactivity) > 0);
  assert.equal(enriched.validation.valid, true);
  assert.equal(enriched.validation.missingMandatory.length, 0);
});

test("readEcat7 and ecat7ToNiftiBytes decode 4D ECAT 7.3 with exact flip, calibration, affine, and sidecar", () => {
  const nx = 4;
  const ny = 4;
  const nz = 3;
  const vol = nx * ny * nz;
  const f0 = new Int16Array(vol);
  const f1 = new Int16Array(vol);
  for (let i = 0; i < vol; i += 1) {
    f0[i] = i * 100;
    f1[i] = i * 50;
  }

  const rawEcat = buildSyntheticEcat73(nx, ny, nz, [f0, f1]);
  assert.equal(isEcat7Bytes(rawEcat), true);

  const parsed = readEcat7(rawEcat);
  assert.deepEqual(parsed.shape, [4, 4, 3, 2]);
  assert.equal(parsed.mainHeader.SW_VERSION, 73);
  assert.equal(parsed.mainHeader.ISOTOPE_NAME, "C-11");
  assert.equal(parsed.subheaders[0].FRAME_START_TIME, 0);
  assert.equal(parsed.subheaders[1].FRAME_START_TIME, 300);
  assert.equal(parsed.subheaders[0].FRAME_DURATION, 300);

  // Verify affine matches nibabel.ecat.EcatSubHeader.get_frame_affine()
  assert.ok(Math.abs(parsed.affine[0][0] - 2.0) < 1e-5);
  assert.ok(Math.abs(parsed.affine[2][2] - 2.5) < 1e-5);
  assert.ok(Math.abs(parsed.affine[0][3] - -3.0) < 1e-5);
  assert.ok(Math.abs(parsed.affine[2][3] - -2.5) < 1e-5);

  const nii = ecat7ToNiftiBytes(parsed, { compress: false });
  const decoded = readNiftiVoxels(nii.bytes);
  assert.deepEqual(decoded.header.dims, [4, 4, 3, 2]);
  assert.equal(decoded.header.qformCode, 1);
  assert.equal(decoded.header.sformCode, 1);
  assert.equal(decoded.header.xyztUnits, 10);

  // Voxel (0,0,0,t=0) after 3-axis flip comes from original (nx-1, ny-1, nz-1, t=0) = index 47
  // Original value = 4700 * 0.5 = 2350 (which is maxVal!), so rescaled = 32767, * 2.5 * (2350/32767) = 5875.0
  assert.ok(Math.abs(decoded.voxels[0] - 5875.0) < 1e-2);
  // Original (0,0,0,t=0) = 0 flips to (nx-1, ny-1, nz-1, t=0) = index 47
  assert.equal(decoded.voxels[vol - 1], 0);

  const { sidecar } = buildEcat7Sidecar(parsed, {
    niftiFilename: "sub-01_pet.nii.gz",
    utcTimestamps: true,
    overrides: { TracerName: "Raclopride", Units: "Bq/mL" },
  });
  assert.equal(sidecar.Manufacturer, "Siemens");
  assert.equal(sidecar.ManufacturersModelName, "HRRT");
  assert.equal(sidecar.TimeZero, "10:30:00");
  assert.equal(sidecar.ScanStart, 0);
  assert.deepEqual(sidecar.FrameTimesStart, [0, 300]);
  assert.deepEqual(sidecar.FrameDuration, [300, 300]);
  assert.equal(sidecar.ReconMethodName, "3D Ordered Subset Expectation Maximization Ordinary Poisson");
  assert.deepEqual(sidecar.ReconMethodParameterValues, [16, 6]);
});

test("convertBloodInputs converts PMOD .bld minutes & kBq/cc tables to BIDS _blood.tsv and _blood.json", () => {
  const wholeBld = [
    "sample-time[minutes]\twhole-blood[kBq/cc]",
    "0.5\t12.4",
    "1.0\t45.8",
    "5.0\t18.2",
  ].join("\n");
  const plasmaRatioBld = [
    "sample-time[minutes]\tplasma[kBq/cc]",
    "0.5\t1.2",
    "1.0\t1.1",
    "5.0\t1.05",
  ].join("\n");
  const parentBld = [
    "sample-time[minutes]\tparent-fraction",
    "0.5\t0.98",
    "1.0\t0.91",
    "5.0\t0.62",
  ].join("\n");

  const res = convertBloodInputs(
    [
      { name: "whole_blood.bld", text: wholeBld },
      { name: "plasma_whole_ratio.bld", text: plasmaRatioBld },
      { name: "parent_fraction.bld", text: parentBld },
    ],
    {
      recordingType: "manual",
      metaboliteMethod: "HPLC",
      dispersionCorrected: false,
      metaboliteRecoveryCorrectionApplied: false,
    },
  );

  assert.equal(res.valid, true);
  assert.equal(res.units, "kBq/mL");
  assert.deepEqual(res.columns, [
    "time",
    "whole_blood_radioactivity",
    "plasma_radioactivity",
    "metabolite_parent_fraction",
  ]);
  // 0.5 min = 30 s, plasma = 12.4 * 1.2 = 14.88
  assert.equal(res.rows[0][0], 30);
  assert.ok(Math.abs(Number(res.rows[0][2]) - 14.88) < 1e-6);
  assert.equal(res.json.WholeBloodAvail, true);
  assert.equal(res.json.PlasmaAvail, true);
  assert.equal(res.json.MetaboliteAvail, true);
  assert.equal(res.json.MetaboliteMethod, "HPLC");
  assert.ok(res.tsvText.startsWith("time\twhole_blood_radioactivity\tplasma_radioactivity\tmetabolite_parent_fraction\n"));
});

test("buildPetBidsZip packages BIDS PET dataset and summarizePetNifti computes 4D TAC stats", () => {
  const data = new Float32Array(2 * 2 * 2 * 2);
  data.fill(10, 0, 8);
  data.fill(30, 8, 16);
  const affine = [
    [2, 0, 0, -2],
    [0, 2, 0, -2],
    [0, 0, 2, -2],
    [0, 0, 0, 1],
  ];
  const nii = encodeNifti1Float32(data, [2, 2, 2, 2], affine);
  const sidecar = {
    FrameTimesStart: [0, 60],
    FrameDuration: [60, 120],
    Units: "Bq/mL",
  };
  const summary = summarizePetNifti(nii, sidecar);
  assert.deepEqual(summary.dims, [2, 2, 2, 2]);
  assert.equal(summary.frames.length, 2);
  assert.equal(summary.frames[0].midSec, 30);
  assert.equal(summary.frames[0].meanActivity, 10);
  assert.equal(summary.frames[1].midSec, 120);
  assert.equal(summary.frames[1].meanActivity, 30);

  const stem = buildBidsPetStem({ subject: "01", session: "baseline", tracer: "18F-FDG" });
  assert.equal(stem, "sub-01_ses-baseline_trc-18FFDG_pet");

  const zip = buildPetBidsZip({
    datasetName: "Test PET Study",
    subject: "01",
    session: "baseline",
    petStem: stem,
    niftiFilename: `${stem}.nii.gz`,
    niftiBytes: nii,
    sidecarJson: sidecar,
    blood: {
      recordingType: "manual",
      tsvText: "time\twhole_blood_radioactivity\n30\t12.5\n",
      json: { WholeBloodAvail: true },
    },
  });
  const unpacked = unzipSync(zip.zipBytes);
  assert.ok("dataset_description.json" in unpacked);
  assert.ok("README" in unpacked);
  assert.ok(`sub-01/ses-baseline/pet/${stem}.nii.gz` in unpacked);
  assert.ok(`sub-01/ses-baseline/pet/${stem}.json` in unpacked);
  assert.ok("sub-01/ses-baseline/pet/sub-01_ses-baseline_trc-18FFDG_recording-manual_blood.tsv" in unpacked);
  assert.ok("sub-01/ses-baseline/pet/sub-01_ses-baseline_trc-18FFDG_recording-manual_blood.json" in unpacked);
  const desc = JSON.parse(strFromU8(unpacked["dataset_description.json"]));
  assert.equal(desc.Name, "Test PET Study");
  assert.equal(desc.BIDSVersion, "1.10.0");

  // Also test checkPetBidsSidecar flags mismatched FrameTimesStart/FrameDuration
  const check = checkPetBidsSidecar({
    FrameTimesStart: [0, 60, 120],
    FrameDuration: [60, 60],
    TimeZero: "invalid-time",
  });
  assert.equal(check.valid, false);
  assert.ok(check.issues.some((i) => i.field === "FrameTimesStart"));
  assert.ok(check.issues.some((i) => i.field === "TimeZero"));
});

test("blood conversion preserves distinct fraction columns, zero baseline rows, and enforces BIDS 1.10 rules", () => {
  const bidsTsv = [
    "time\twhole_blood_radioactivity\tplasma_radioactivity\tmetabolite_parent_fraction\tmetabolite_polar_fraction\thplc_recovery_fractions\tsample_note",
    "0\t0\t0\t1\t0\t0.95\t0",
    "60\t14.5\t18.2\t0.8\t0.2\t0.95\t1",
  ].join("\n");

  const valid = convertBloodInputs(
    [{ name: "sub-01_recording-manual_blood.tsv", text: bidsTsv }],
    {
      recordingType: "manual",
      metaboliteMethod: "HPLC",
      dispersionCorrected: false,
      metaboliteRecoveryCorrectionApplied: false,
    },
  );
  assert.equal(valid.valid, true);
  assert.deepEqual(valid.columns, [
    "time",
    "whole_blood_radioactivity",
    "plasma_radioactivity",
    "metabolite_parent_fraction",
    "metabolite_polar_fraction",
    "hplc_recovery_fractions",
    "sample_note",
  ]);
  assert.equal(valid.rows.length, 2);
  // Zero baseline row is preserved and fraction columns never overwrite each other
  assert.equal(valid.rows[0][0], 0);
  assert.equal(valid.rows[0][1], 0);
  assert.equal(valid.rows[1][3], 0.8);
  assert.equal(valid.rows[1][4], 0.2);
  assert.equal(valid.rows[1][5], 0.95);
  assert.equal(valid.json.MetaboliteAvail, true);
  assert.equal(valid.json.MetaboliteMethod, "HPLC");

  // Duplicate canonical columns must throw instead of silently overwriting
  const duplicateTsv = "time\tparent-fraction\tmetabolite_parent_fraction\n60\t0.8\t0.7\n";
  assert.throws(
    () => convertBloodInputs([{ name: "dup.tsv", text: duplicateTsv }]),
    /Duplicate blood column/i,
  );

  // Missing MetaboliteMethod / MetaboliteRecoveryCorrectionApplied or HPLC without recovery column fails BIDS 1.10 checks
  const missingMeta = convertBloodInputs(
    [{ name: "sub-01_blood.tsv", text: "time\tmetabolite_parent_fraction\n60\t0.8\n" }],
    { recordingType: "manual" },
  );
  assert.equal(missingMeta.valid, false);
  assert.ok(missingMeta.issues.some((i) => i.field === "MetaboliteMethod" || i.message.includes("MetaboliteMethod")));
  assert.ok(
    missingMeta.issues.some(
      (i) => i.field === "MetaboliteRecoveryCorrectionApplied" || i.message.includes("MetaboliteRecoveryCorrectionApplied"),
    ),
  );

  const hplcNoRecovery = convertBloodInputs(
    [{ name: "sub-01_blood.tsv", text: "time\tmetabolite_parent_fraction\n60\t0.8\n" }],
    {
      recordingType: "manual",
      metaboliteMethod: "HPLC",
      dispersionCorrected: false,
      metaboliteRecoveryCorrectionApplied: true,
    },
  );
  assert.equal(hplcNoRecovery.valid, false);
  assert.ok(
    hplcNoRecovery.issues.some(
      (i) => i.field === "hplc_recovery_fractions" || i.message.includes("hplc_recovery_fractions"),
    ),
  );
});

test("DICOM fallback converts nested RadiopharmaceuticalInformationSequence units and computes CRC32 SeriesNumber", () => {
  const radioInfoSeq = wrapSeqItem(
    buildDicomElements([
      { group: 0x0018, elem: 0x1072, vr: "TM", value: "115500" }, // RadiopharmaceuticalStartTime (5 min before 12:00:00)
      { group: 0x0018, elem: 0x1073, vr: "TM", value: "115600" }, // RadiopharmaceuticalStopTime
      { group: 0x0018, elem: 0x1074, vr: "DS", value: "185000000" }, // RadionuclideTotalDose (185 MBq in Bq)
      { group: 0x0018, elem: 0x1075, vr: "DS", value: "6586.2" }, // RadionuclideHalfLife
      { group: 0x0018, elem: 0x0031, vr: "LO", value: "FDG" }, // Radiopharmaceutical
    ]),
  );

  // Notice: NO (0020,0011) SeriesNumber tag, matching real GE Advance JHU dataset;
  // top-level RadiopharmaceuticalStartTime/StopTime test signed offset conversion relative to TimeZero.
  const dcm = buildTestDicom([
    { group: 0x0008, elem: 0x0016, vr: "UI", value: "1.2.840.10008.5.1.4.1.1.128" },
    { group: 0x0008, elem: 0x0020, vr: "DA", value: "20240501" },
    { group: 0x0008, elem: 0x0031, vr: "TM", value: "120000" },
    { group: 0x0008, elem: 0x0060, vr: "CS", value: "PT" },
    { group: 0x0008, elem: 0x0070, vr: "LO", value: "GE MEDICAL SYSTEMS" },
    { group: 0x0018, elem: 0x1072, vr: "TM", value: "115500" },
    { group: 0x0018, elem: 0x1073, vr: "TM", value: "115600" },
    { group: 0x0018, elem: 0x1242, vr: "IS", value: "300000" }, // ActualFrameDuration = 300 s in ms
    { group: 0x0020, elem: 0x000e, vr: "UI", value: "1.2.840.113619.2.99.2.1525116993.656941" },
    { group: 0x0054, elem: 0x0016, vr: "SQ", value: radioInfoSeq },
    { group: 0x0054, elem: 0x1001, vr: "CS", value: "BQML" },
  ]);

  const parsed = parseDicomHeader(dcm, "ge_advance.dcm");
  assert.ok(parsed);
  assert.equal(parsed.SeriesNumber, undefined);
  assert.equal(parsed.radiopharmaceuticalInfo?.RadionuclideTotalDose, 185000000);
  assert.equal(parsed.radiopharmaceuticalInfo?.RadiopharmaceuticalStartTime, "115500");

  const enriched = enrichDcm2niixPetSidecar(
    {
      Modality: "PT",
      Unit: "BQML",
      ConversionSoftware: "dcm2niix",
    },
    [parsed],
    { niftiFrames: 1 },
  );

  assert.equal(enriched.sidecar.InjectedRadioactivity, 185);
  assert.equal(enriched.sidecar.InjectedRadioactivityUnits, "MBq");
  assert.deepEqual(enriched.sidecar.FrameDuration, [300]);
  assert.equal(enriched.sidecar.InjectionStart, -300);
  assert.equal(enriched.sidecar.InjectionEnd, -240);
  // Unsigned CRC32 of GE Advance JHU SeriesInstanceUID
  assert.equal(enriched.sidecar.SeriesNumber, 4174446040);

  // Reconstruction strings with >2-digit subsets and uppercase suffixes
  const bigSub = getReconMethod("OSEM 128s3i");
  assert.deepEqual(bigSub.ReconMethodParameterLabels, ["subsets", "iterations"]);
  assert.deepEqual(bigSub.ReconMethodParameterValues, [128, 3]);
  const upper = getReconMethod("PSF+TOF 3I21S");
  assert.deepEqual(upper.ReconMethodParameterValues, [21, 3]);
});

test("checkPetBidsSidecar enforces strict field types, clock ranges, conditional rules, and FDG n/a", () => {
  // Booleans for every mandatory field + out-of-range clock time must fail
  const bogus: Record<string, unknown> = {
    Manufacturer: true,
    ManufacturersModelName: true,
    Units: true,
    TracerName: true,
    TracerRadionuclide: true,
    InjectedRadioactivity: true,
    InjectedRadioactivityUnits: true,
    InjectedMass: true,
    InjectedMassUnits: true,
    SpecificRadioactivity: true,
    SpecificRadioactivityUnits: true,
    ModeOfAdministration: true,
    TimeZero: "99:99:99",
    ScanStart: true,
    InjectionStart: true,
    FrameTimesStart: true,
    FrameDuration: true,
    AcquisitionMode: true,
    ImageDecayCorrected: "yes",
    ImageDecayCorrectionTime: true,
    ReconMethodName: true,
    ReconMethodParameterLabels: true,
    ReconMethodParameterUnits: true,
    ReconMethodParameterValues: true,
    ReconFilterType: true,
    ReconFilterSize: true,
    AttenuationCorrection: true,
  };
  const badRes = checkPetBidsSidecar(bogus, 2);
  assert.equal(badRes.valid, false);
  assert.ok(badRes.issues.some((i) => i.field === "TimeZero"));
  assert.ok(badRes.issues.some((i) => i.field === "Manufacturer"));
  assert.ok(badRes.issues.some((i) => i.field === "ImageDecayCorrected"));

  // Valid FDG sidecar with permitted 'n/a' values and conditional infusion/filter check
  const fdgValid: Record<string, unknown> = {
    Manufacturer: "Siemens",
    ManufacturersModelName: "Biograph Vision",
    Units: "Bq/mL",
    TracerName: "FDG",
    TracerRadionuclide: "18Fluorine",
    InjectedRadioactivity: 185,
    InjectedRadioactivityUnits: "MBq",
    InjectedMass: "n/a",
    InjectedMassUnits: "n/a",
    SpecificRadioactivity: "n/a",
    SpecificRadioactivityUnits: "n/a",
    ModeOfAdministration: "bolus",
    TimeZero: "10:15:30.5",
    ScanStart: 0,
    InjectionStart: -60,
    FrameTimesStart: [0, 300],
    FrameDuration: [300, 300],
    AcquisitionMode: "list mode",
    ImageDecayCorrected: true,
    ImageDecayCorrectionTime: 0,
    ReconMethodName: "OSEM",
    ReconMethodParameterLabels: ["subsets", "iterations"],
    ReconMethodParameterUnits: ["none", "none"],
    ReconMethodParameterValues: [21, 3],
    ReconFilterType: "Gaussian",
    ReconFilterSize: 4,
    AttenuationCorrection: "CTAC",
  };
  const okRes = checkPetBidsSidecar(fdgValid, 2);
  assert.equal(okRes.valid, true);
  assert.equal(okRes.issues.length, 0);

  // Conditional infusion warning & reconstruction parameter alignment error
  const infusionMissing = checkPetBidsSidecar({ ...fdgValid, ModeOfAdministration: "infusion" }, 2);
  assert.ok(infusionMissing.issues.some((i) => i.field === "InfusionStart" || i.field === "InfusionSpeed"));
  const badReconLen = checkPetBidsSidecar({ ...fdgValid, ReconMethodParameterValues: [21] }, 2);
  assert.equal(badReconLen.valid, false);
  assert.ok(badReconLen.issues.some((i) => i.field === "ReconMethodParameterValues"));

  // Identifier scrubbing removes identifying keys on both DICOM and ECAT, and scrubs NIfTI free-text
  const ecatMeta: Record<string, unknown> = {
    ManufacturersModelName: "SN-98765",
    PatientName: "Jane Doe",
    InstitutionName: "Secret Hospital",
    StudyDescription: "Clinical PET",
    AccessionNumber: "ACC-42",
  };
  scrubPetExportMetadata(ecatMeta, "ecat7");
  assert.equal(ecatMeta.ManufacturersModelName, "Siemens ECAT");
  assert.equal(ecatMeta.PatientName, undefined);
  assert.equal(ecatMeta.InstitutionName, undefined);
  assert.equal(ecatMeta.StudyDescription, undefined);
  assert.equal(ecatMeta.AccessionNumber, undefined);

  const nii = encodeNifti1Float32(
    new Float32Array([1, 2, 3, 4]),
    [2, 2, 1],
    [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0],
      [0, 0, 0, 1],
    ],
  );
  // Write identifying text into NIfTI descrip (offset 148) and gzip it
  nii.set(strToU8("Patient Jane Doe"), 148);
  const gzNii = gzipSync(nii);
  const scrubbedGz = scrubNiftiBytes(gzNii);
  const scrubbedRaw = gunzipSync(scrubbedGz);
  assert.equal(strFromU8(scrubbedRaw.subarray(148, 164)).replace(/\0/g, ""), "");
  assert.deepEqual(Array.from(readNiftiVoxels(scrubbedGz).voxels), [1, 2, 3, 4]);
});

test("ECAT 7 handles midnight-crossing dose timing, fractional TimeZero, negative/float32/chained fixtures, zero rates, and integrity checks", () => {
  const nx = 2;
  const ny = 2;
  const nz = 2;
  const vol = nx * ny * nz;
  const f0 = new Int16Array([-200, -100, 0, 100, 200, 300, 400, 500]);
  const f1 = new Int16Array([-50, 0, 50, 100, 150, 200, 250, 300]);
  const raw = buildSyntheticEcat73(nx, ny, nz, [f0, f1]);
  const view = new DataView(raw.buffer);

  // Midnight-crossing: scan at 00:00:10 UTC, dose 20 s earlier at 23:59:50 UTC previous day
  const scanUnix = 1700006410; // 2023-11-15T00:00:10Z
  view.setInt32(62, scanUnix, false); // SCAN_START_TIME
  view.setInt32(454, scanUnix - 20, false); // DOSE_START_TIME

  // Set frame 0 rates to 0 and frame 1 rates to positive values
  const sh0 = (3 - 1) * 512;
  const sh1 = (5 - 1) * 512;
  view.setFloat32(sh0 + 240, 0, false); // PROMPT_RATE
  view.setFloat32(sh0 + 244, 0, false); // RANDOM_RATE
  view.setFloat32(sh0 + 248, 0, false); // SINGLES_RATE
  view.setFloat32(sh0 + 252, 0, false); // SCATTER_FRACTION
  view.setFloat32(sh1 + 240, 1200, false);
  view.setFloat32(sh1 + 244, 300, false);
  view.setFloat32(sh1 + 248, 5000, false);
  view.setFloat32(sh1 + 252, 0.25, false);

  const parsed = readEcat7(raw);
  const { sidecar } = buildEcat7Sidecar(parsed, { niftiFilename: "sub-01_pet.nii.gz" });
  assert.equal(sidecar.TimeZero, "00:00:10");
  assert.equal(sidecar.InjectionStart, -20);
  // Zero-valued rates must not be stripped (preserves per-frame index alignment)
  assert.deepEqual(sidecar.ScatterFraction, [0, 0.25]);
  assert.deepEqual(sidecar.PromptRate, [0, 1200]);

  // Fractional TimeZero override shifts ScanStart, InjectionStart, and FrameTimesStart
  const shifted = buildEcat7Sidecar(parsed, {
    niftiFilename: "sub-01_pet.nii.gz",
    overrides: { TimeZero: "00:00:12.5" },
  });
  assert.equal(shifted.sidecar.TimeZero, "00:00:12.5");
  assert.equal(shifted.sidecar.ScanStart, -2.5);
  assert.equal(shifted.sidecar.InjectionStart, -22.5);
  assert.deepEqual(shifted.sidecar.FrameTimesStart, [-2.5, 297.5]);

  // Negative-range int16 scaling preserves sign accurately
  const niiNeg = ecat7ToNiftiBytes(parsed, { compress: false });
  const decNeg = readNiftiVoxels(niiNeg.bytes);
  assert.ok(decNeg.voxels.some((v) => v < 0));

  // Singleton 1-frame ECAT exports as singleton 4D NIfTI (matching nibabel/pypet2bids)
  const singleRaw = buildSyntheticEcat73(nx, ny, nz, [f0]);
  const singleParsed = readEcat7(singleRaw);
  assert.deepEqual(singleParsed.shape, [2, 2, 2, 1]);
  const singleNii = ecat7ToNiftiBytes(singleParsed, { compress: false });
  assert.deepEqual(readNiftiVoxels(singleNii.bytes).header.dims, [2, 2, 2, 1]);

  // Float32 (DATA_TYPE = 5) ECAT frame decoding
  const f32Buf = new Uint8Array(6 * 512);
  f32Buf.set(singleRaw.subarray(0, 3 * 512), 0);
  const f32View = new DataView(f32Buf.buffer);
  f32View.setInt32(512 + 16 + 8, 4, false); // endBlock = 4 (1 data block holds 8 float32s = 32 bytes)
  const f32Sh = 2 * 512;
  f32View.setUint16(f32Sh + 0, 5, false); // DATA_TYPE = 5 (IEEE float32)
  for (let i = 0; i < vol; i += 1) {
    f32View.setFloat32(3 * 512 + i * 4, (i + 1) * 1.5, false);
  }
  const parsedF32 = readEcat7(f32Buf);
  assert.ok(Math.abs(parsedF32.frames[0][0] - 1.5) < 1e-5);
  const f32Nii = ecat7ToNiftiBytes(parsedF32, { compress: false });
  const decF32 = readNiftiVoxels(f32Nii.bytes);
  // Last voxel (12.0 raw) flips to index 0, scaled by SCALE_FACTOR (0.5) * ECAT_CALIBRATION_FACTOR (2.5) = 15.0
  assert.ok(Math.abs(decF32.voxels[0] - 15.0) < 1e-2);

  // Chained 2-block ECAT directory (frame 0 in block 2, frame 1 in block 7)
  const chained = new Uint8Array(8 * 512);
  chained.set(raw.subarray(0, raw.length), 0);
  const chView = new DataView(chained.buffer);
  // Block 2 (offset 512) has 1 entry (frame 0) and points nextDirBlock -> 8 (offset 7*512)
  chView.setInt32(512 + 4, 8, false);
  chView.setInt32(512 + 12, 1, false);
  // Clear second row of block 2
  chained.fill(0, 512 + 32, 512 + 48);
  // Block 8 (offset 7*512) points back to 2 (end) and holds frame 1 entry
  const dir2 = 7 * 512;
  chView.setInt32(dir2 + 4, 2, false);
  chView.setInt32(dir2 + 12, 1, false);
  chained.set(raw.subarray(512 + 32, 512 + 48), dir2 + 16);
  const chainedParsed = readEcat7(chained);
  assert.equal(chainedParsed.frames.length, 2);

  // Integrity failures: out-of-bounds endBlock, cyclic directory, NUM_FRAMES mismatch
  const badEnd = raw.slice();
  new DataView(badEnd.buffer).setInt32(512 + 16 + 8, 999, false);
  assert.throws(() => readEcat7(badEnd), /exceeds file size/i);

  const cyclic = raw.slice();
  new DataView(cyclic.buffer).setInt32(512 + 4, 9999, false);
  assert.throws(() => readEcat7(cyclic), /directory|bounds/i);

  const mismatchFrames = raw.slice();
  new DataView(mismatchFrames.buffer).setUint16(354, 5, false); // NUM_FRAMES = 5 != 2 entries
  assert.throws(() => readEcat7(mismatchFrames), /NUM_FRAMES/i);
});

test("assertZipWithinLimit blocks oversized archives pre-inflation and summarizePetNifti handles NaN and absent timing", () => {
  const zip = zipSync({ "payload.bin": new Uint8Array(4096).fill(65) }, { level: 9 });
  assert.throws(() => assertZipWithinLimit(zip, 1024), /exceeds/i);
  assert.equal(assertZipWithinLimit(zip, 8192), 4096);

  // 2 voxels = 10, 2 voxels = 30, 4 voxels = NaN -> finite mean must be 20 (not 10!)
  const voxels = new Float32Array([10, 10, 30, 30, Number.NaN, Number.NaN, Number.NaN, Number.NaN]);
  const nii = encodeNifti1Float32(voxels, [2, 2, 2], [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ]);
  const summary = summarizePetNifti(nii, {});
  assert.equal(summary.frames[0].meanActivity, 20);
  assert.equal(summary.frames[0].startSec, null);
  assert.equal(summary.frames[0].durationSec, null);
  assert.equal(summary.frames[0].midSec, null);
});

test("blood conversion converts mixed radioactivity units, keeps trailing empty cells & text columns, preserves imported flags, and scrubs PatientID", () => {
  // Whole blood in kBq/mL, plasma in Bq/mL (20000 Bq/mL = 20 kBq/mL), trailing empty cell, textual note
  const wholeTsv = "time\twhole_blood_radioactivity[kBq/mL]\tnote\n0\t0\tbaseline\n60\t15\t\n";
  const plasmaTsv = "time\tplasma_radioactivity[Bq/mL]\n0\t0\n60\t20000\n";
  const bloodJson = JSON.stringify({
    PatientID: "SECRET-42",
    StudyDate: "20240501",
    NestedMeta: { PatientID: "NESTED-SECRET", SourceFilename: "secret.bld" },
    WholeBloodAvail: true,
    PlasmaAvail: true,
    MetaboliteAvail: false,
    DispersionCorrected: true,
  });

  const res = convertBloodInputs(
    [
      { name: "whole.tsv", text: wholeTsv },
      { name: "plasma.tsv", text: plasmaTsv },
      { name: "sub-01_blood.json", text: bloodJson },
    ],
    { omitIdentifiers: true },
  );
  assert.equal(res.valid, true);
  assert.equal(res.rows.length, 2); // Trailing empty cell did NOT drop row 2
  assert.equal(res.units, "kBq/mL");
  assert.equal(res.rows[1][2], 20); // 20000 Bq/mL converted numerically to 20 kBq/mL
  assert.equal(res.rows[0][3], "baseline"); // Textual extra column preserved verbatim
  assert.ok(res.tsvText.includes("0\t0\t0\tbaseline\n60\t15\t20\tn/a\n"));
  assert.equal(res.json.DispersionCorrected, true); // Imported true NOT clobbered by default false
  assert.equal(res.json.PatientID, undefined);
  assert.equal(res.json.StudyDate, undefined);
  assert.equal((res.json.NestedMeta as Record<string, unknown>)?.PatientID, undefined);
  assert.equal((res.json.NestedMeta as Record<string, unknown>)?.SourceFilename, undefined);

  // Small SI conversion (100 Bq/mL -> 1e-7 GBq/mL) must not underflow to 0
  const gbqRes = convertBloodInputs([
    { name: "wb.tsv", text: "time\twhole_blood_radioactivity[GBq/mL]\n60\t0.001\n" },
    { name: "pl.tsv", text: "time\tplasma_radioactivity[Bq/mL]\n60\t100\n" },
  ]);
  assert.ok(Math.abs(Number(gbqRes.rows[0][2]) - 1e-7) < 1e-12);

  // Imported MetaboliteRecoveryCorrectionApplied: true without hplc_recovery_fractions must still fail
  const hplcImported = convertBloodInputs([
    { name: "m.tsv", text: "time\tmetabolite_parent_fraction\n60\t0.8\n" },
    {
      name: "m.json",
      text: JSON.stringify({
        MetaboliteAvail: true,
        MetaboliteMethod: "HPLC",
        MetaboliteRecoveryCorrectionApplied: true,
      }),
    },
  ]);
  assert.equal(hplcImported.valid, false);
  assert.ok(hplcImported.issues.some((i) => i.field === "hplc_recovery_fractions"));

  // Availability flag mismatch fails validation
  const badAvail = convertBloodInputs([
    { name: "wb.tsv", text: "time\twhole_blood_radioactivity\n60\t12\n" },
    { name: "wb.json", text: JSON.stringify({ WholeBloodAvail: false, PlasmaAvail: true }) },
  ]);
  assert.equal(badAvail.valid, false);
  assert.ok(badAvail.issues.some((i) => i.field === "WholeBloodAvail"));
  assert.ok(badAvail.issues.some((i) => i.field === "PlasmaAvail"));
});

test("DICOM TimeZero override shifts relative timing, BIDS 1.10 conditional PET checks fail strictly, and bounded ECAT gzip enforces limits", () => {
  // 12:00:00 scan with nested RadiopharmaceuticalStartTime (11:50:00) and TimeZero overridden to 11:55:00
  const nestedRp = wrapSeqItem(
    buildDicomElements([
      { group: 0x0018, elem: 0x1072, vr: "TM", value: "115000" }, // nested RadiopharmaceuticalStartTime
    ]),
  );
  const dcm = buildTestDicom([
    { group: 0x0008, elem: 0x0016, vr: "UI", value: "1.2.840.10008.5.1.4.1.1.128" },
    { group: 0x0008, elem: 0x0031, vr: "TM", value: "120000" },
    { group: 0x0008, elem: 0x0060, vr: "CS", value: "PT" },
    { group: 0x0008, elem: 0x0070, vr: "LO", value: "SIEMENS" },
    { group: 0x0020, elem: 0x000e, vr: "UI", value: "1.2.3.4" },
    { group: 0x0054, elem: 0x0016, vr: "SQ", value: nestedRp },
    { group: 0x0054, elem: 0x1001, vr: "CS", value: "BQML" },
  ]);
  const hdr = parseDicomHeader(dcm, "shift.dcm")!;
  const shifted = enrichDcm2niixPetSidecar(
    { Modality: "PT", Unit: "BQML", FrameTimesStart: [0, 60], FrameDuration: [60, 60] },
    [hdr],
    {
      niftiFrames: 2,
      omitIdentifiers: true,
      overrides: {
        TimeZero: "11:55:00",
        StudyID: "ST-99",
        SeriesDate: "20240501",
        FrameOfReferenceUID: "1.2.3.4.5.6",
        SourceFilename: "raw.dcm",
        Provenance: { PatientID: "NESTED-P1" },
      },
    },
  );
  assert.equal(shifted.sidecar.TimeZero, "11:55:00");
  assert.equal(shifted.sidecar.ScanStart, 300);
  assert.deepEqual(shifted.sidecar.FrameTimesStart, [300, 360]);
  assert.equal(shifted.sidecar.InjectionStart, -300); // 11:50:00 vs overridden 11:55:00
  assert.equal(shifted.sidecar.StudyID, undefined);
  assert.equal(shifted.sidecar.SeriesDate, undefined);
  assert.equal(shifted.sidecar.FrameOfReferenceUID, undefined);
  assert.equal(shifted.sidecar.SourceFilename, undefined);
  assert.equal((shifted.sidecar.Provenance as Record<string, unknown>)?.PatientID, undefined);

  // Strict BIDS 1.10 conditional PET checks
  const baseValid: Record<string, unknown> = {
    Manufacturer: "Siemens",
    ManufacturersModelName: "Biograph Vision",
    Units: "Bq/mL",
    TracerName: "FDG",
    TracerRadionuclide: "18Fluorine",
    InjectedRadioactivity: 185,
    InjectedRadioactivityUnits: "MBq",
    InjectedMass: "n/a",
    InjectedMassUnits: "n/a",
    SpecificRadioactivity: "n/a",
    SpecificRadioactivityUnits: "n/a",
    ModeOfAdministration: "bolus",
    TimeZero: "10:00:00",
    ScanStart: 0,
    InjectionStart: 0,
    FrameTimesStart: [0],
    FrameDuration: [300],
    AcquisitionMode: "list mode",
    ImageDecayCorrected: true,
    ImageDecayCorrectionTime: 0,
    ReconMethodName: "VPFX",
    ReconMethodParameterLabels: ["none", "none"],
    ReconFilterType: "none",
    AttenuationCorrection: "CTAC",
  };
  // ReconMethodParameterUnits is NOT required when ReconMethodParameterLabels contains "none"
  assert.equal(checkPetBidsSidecar(baseValid, 1).valid, true);

  // Missing ReconMethodParameterValues when real labels given -> invalid
  assert.equal(
    checkPetBidsSidecar(
      { ...baseValid, ReconMethodParameterLabels: ["subsets", "iterations"], ReconMethodParameterUnits: ["none", "none"] },
      1,
    ).valid,
    false,
  );
  // Missing ReconFilterSize when ReconFilterType is "Gaussian" or "n/a" (only "none" is exempt in BIDS 1.10) -> invalid
  assert.equal(
    checkPetBidsSidecar({ ...baseValid, ReconFilterType: "Gaussian" }, 1).valid,
    false,
  );
  assert.equal(
    checkPetBidsSidecar({ ...baseValid, ReconFilterType: "n/a" }, 1).valid,
    false,
  );
  // bolus-infusion missing all 5 required fields -> invalid with all 5 reported
  const biRes = checkPetBidsSidecar({ ...baseValid, ModeOfAdministration: "bolus-infusion" }, 1);
  assert.equal(biRes.valid, false);
  for (const f of ["InfusionRadioactivity", "InfusionStart", "InfusionSpeed", "InfusionSpeedUnits", "InjectedVolume"]) {
    assert.ok(biRes.issues.some((i) => i.field === f && i.severity === "error"), `expected error for ${f}`);
  }

  // Bounded ECAT gzip & header inspection (including rapid abort on 2 MiB zero-filled gzip bomb)
  const f0 = new Int16Array(8).fill(10);
  const rawEcat = buildSyntheticEcat73(2, 2, 2, [f0]);
  const gzEcat = gzipSync(rawEcat, { level: 9 });
  assert.equal(isEcat7Bytes(gzEcat), true);
  assert.throws(() => boundedGunzip(gzEcat, 512), /exceeds/i);
  const zeroBombGz = gzipSync(new Uint8Array(2 * 1024 * 1024), { level: 9 });
  assert.equal(isEcat7Bytes(zeroBombGz), false);
  const inspected = inspectEcat7Header(gzEcat);
  assert.equal(inspected.swVersion, 73);
  assert.deepEqual(inspected.shape, [2, 2, 2, 1]);
});
