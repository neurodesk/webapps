import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import test from "node:test";
import h5wasm from "h5wasm";
import { designButterworthSos, sosFiltFilt } from "@neurodesk/math-fit/filter";
import {
  analyzeFnirs,
  applyBeerLambertLaw,
  applyShortChannelRegression,
  applyTddr,
  buildEventsCsv,
  buildHrfCurvesCsv,
  buildMetricsCsv,
  computeScalpCouplingIndex,
  projectMontage2D,
  roundHalfToEven,
} from "../src/core/index.js";

let synCounter = 0;

async function buildSyntheticSnirfBytes({
  nSamples = 400,
  fs = 10,
  t0 = 0,
  useUniformTimePair = false,
  timeUnit = "s",
  lengthUnit = "m",
  wavelengths = [760, 850],
  dataType = 1,
  includeShort = true,
  is2DOnly = false,
  includeLandmarks = true,
  includeEvents = true,
  duplicateStim = false,
  zeroWavelengthActual = false,
  bigIntIndices = false,
  timeGapAt = null,
  injectStepAt = null,
  injectNonPositive = false,
  flatLongChannel = false,
  corruptAllChannels = false,
  includePiiMeta = true,
  stimName = 'Task, "A"',
} = {}) {
  const mod = await h5wasm.ready;
  const vpath = `/test_syn_${++synCounter}_${Date.now()}.snirf`;
  const f = new h5wasm.File(vpath, "w");
  try {
    f.create_dataset({ name: "formatVersion", data: "1.1" });
    const nirs = f.create_group("nirs");
    const meta = nirs.create_group("metaDataTags");
    meta.create_dataset({ name: "LengthUnit", data: lengthUnit });
    meta.create_dataset({ name: "TimeUnit", data: timeUnit });
    if (includePiiMeta) {
      meta.create_dataset({ name: "SubjectID", data: "SECRET_PATIENT_999" });
      meta.create_dataset({ name: "DateOfBirth", data: "1985-04-12" });
      meta.create_dataset({ name: "sex", data: "F" });
      meta.create_dataset({ name: "MeasurementDate", data: "2026-06-01" });
      meta.create_dataset({ name: "MeasurementTime", data: "14:22:10Z" });
    }

    const scaleTime = timeUnit === "ms" ? 1000 : 1;
    const tSec = new Float64Array(nSamples);
    for (let i = 0; i < nSamples; i += 1) {
      tSec[i] = t0 + i / fs + (timeGapAt !== null && i >= timeGapAt ? 2.5 : 0);
    }

    // Build all (source, detector, wavelength) tuples for each pair
    const dets = includeShort ? [1, 2] : [2];
    const pairSpecs = [];
    for (const detIdx of dets) {
      for (let wi = 1; wi <= wavelengths.length; wi += 1) {
        pairSpecs.push([1, detIdx, wi]);
      }
    }
    const nMeas = pairSpecs.length;
    const ts = new Float64Array(nSamples * nMeas);

    for (let i = 0; i < nSamples; i += 1) {
      const t = tSec[i];
      const cardiac = 0.006 * Math.sin(2 * Math.PI * 1.1 * t);
      const sys = 0.012 * Math.sin(2 * Math.PI * 0.12 * t);
      // Smooth neural pulse after t = 12 s and t = 25 s
      let neural = 0;
      for (const on of [12, 25]) {
        const dt = t - on;
        if (dt > 0 && dt < 12) neural += Math.exp(-0.5 * ((dt - 5) / 1.8) ** 2);
      }
      const step = injectStepAt !== null && i >= injectStepAt ? 0.2 : 0;

      for (let c = 0; c < nMeas; c += 1) {
        const [, detIdx, wlIdx] = pairSpecs[c];
        const isShortPair = detIdx === 1;
        if (flatLongChannel && !isShortPair) {
          ts[i * nMeas + c] = 1000;
          continue;
        }
        let od = (isShortPair ? sys : 0.7 * sys) + (corruptAllChannels ? (wlIdx === 1 ? cardiac : -cardiac) : cardiac);
        if (!isShortPair) {
          od += wlIdx === 1 ? -0.002 * neural + step : 0.005 * neural + step;
        }
        let intensity = 1000 * Math.exp(-od);
        if (injectNonPositive && i === 10 && c === 0) intensity = -5;
        ts[i * nMeas + c] = intensity;
      }
    }

    const d1 = nirs.create_group("data1");
    d1.create_dataset({ name: "dataTimeSeries", data: ts, shape: [nSamples, nMeas], dtype: "<f8" });
    if (useUniformTimePair) {
      d1.create_dataset({ name: "time", data: new Float64Array([t0 * scaleTime, (1 / fs) * scaleTime]), shape: [2], dtype: "<f8" });
    } else {
      const tOut = new Float64Array(nSamples);
      for (let i = 0; i < nSamples; i += 1) tOut[i] = tSec[i] * scaleTime;
      d1.create_dataset({ name: "time", data: tOut, shape: [nSamples], dtype: "<f8" });
    }

    for (let c = 0; c < nMeas; c += 1) {
      const [si, di, wi] = pairSpecs[c];
      const ml = d1.create_group(`measurementList${c + 1}`);
      if (bigIntIndices) {
        ml.create_dataset({ name: "sourceIndex", data: BigInt64Array.from([BigInt(si)]), shape: [1], dtype: "<q" });
        ml.create_dataset({ name: "detectorIndex", data: BigInt64Array.from([BigInt(di)]), shape: [1], dtype: "<q" });
        ml.create_dataset({ name: "wavelengthIndex", data: BigInt64Array.from([BigInt(wi)]), shape: [1], dtype: "<q" });
        ml.create_dataset({ name: "dataType", data: BigInt64Array.from([BigInt(dataType)]), shape: [1], dtype: "<q" });
      } else {
        ml.create_dataset({ name: "sourceIndex", data: si, dtype: "<i4" });
        ml.create_dataset({ name: "detectorIndex", data: di, dtype: "<i4" });
        ml.create_dataset({ name: "wavelengthIndex", data: wi, dtype: "<i4" });
        ml.create_dataset({ name: "dataType", data: dataType, dtype: "<i4" });
      }
      if (zeroWavelengthActual) {
        ml.create_dataset({ name: "wavelengthActual", data: 0.0, dtype: "<f8" });
      }
    }

    const pr = nirs.create_group("probe");
    pr.create_dataset({ name: "wavelengths", data: new Float64Array(wavelengths), shape: [wavelengths.length], dtype: "<f8" });
    pr.create_dataset({ name: "sourceLabels", data: ["S1"] });
    pr.create_dataset({ name: "detectorLabels", data: ["D1", "D2"] });
    const unitScale = lengthUnit === "mm" ? 1000 : lengthUnit === "cm" ? 100 : 1;
    if (is2DOnly) {
      pr.create_dataset({ name: "sourcePos2D", data: new Float64Array([0, 0]), shape: [1, 2], dtype: "<f8" });
      pr.create_dataset({
        name: "detectorPos2D",
        data: new Float64Array([0.008 * unitScale, 0, 0.03 * unitScale, 0]),
        shape: [2, 2],
        dtype: "<f8",
      });
    } else {
      pr.create_dataset({ name: "sourcePos3D", data: new Float64Array([0, 0, 0.1 * unitScale]), shape: [1, 3], dtype: "<f8" });
      pr.create_dataset({
        name: "detectorPos3D",
        data: new Float64Array([0.008 * unitScale, 0, 0.1 * unitScale, 0.03 * unitScale, 0, 0.1 * unitScale]),
        shape: [2, 3],
        dtype: "<f8",
      });
    }
    if (includeLandmarks) {
      pr.create_dataset({ name: "landmarkLabels", data: ["LPA", "NASION", "RPA"] });
      pr.create_dataset({
        name: "landmarkPos3D",
        data: new Float64Array([-0.08 * unitScale, 0, 0, 0, 0.11 * unitScale, 0, 0.08 * unitScale, 0, 0]),
        shape: [3, 3],
        dtype: "<f8",
      });
    }

    if (includeEvents) {
      const evData = new Float64Array([
        t0 + 12, 3, 1,
        t0 + 25, 3, 0,
        t0 + 30, 3, -1,
      ]);
      const st1 = nirs.create_group("stim1");
      st1.create_dataset({ name: "name", data: stimName });
      st1.create_dataset({ name: "data", data: evData, shape: [3, 3], dtype: "<f8" });
      if (duplicateStim) {
        const st01 = nirs.create_group("stim01");
        st01.create_dataset({ name: "name", data: stimName });
        st01.create_dataset({ name: "data", data: evData, shape: [3, 3], dtype: "<f8" });
      }
    }
    f.close();
    return new Uint8Array(mod.FS.readFile(vpath));
  } finally {
    try {
      mod.FS.unlink(vpath);
    } catch {
      // ignore
    }
  }
}

test("parseSnirf + analyzeFnirs supports gzip, BigInt indices, uniform [t0, dt], ms units, deduped stims, and strips PII", async () => {
  const snirf = await buildSyntheticSnirfBytes({
    useUniformTimePair: true,
    timeUnit: "ms",
    bigIntIndices: true,
    zeroWavelengthActual: true,
    duplicateStim: true,
    injectStepAt: 180,
    includePiiMeta: true,
  });
  const gz = new Uint8Array(gzipSync(snirf));
  const res = await analyzeFnirs(gz, { epochStartSec: -2, epochEndSec: 10, taskWindowStartSec: 2, taskWindowEndSec: 8 });

  assert.equal(res.summary.totalPairs, 2);
  assert.equal(res.summary.shortPairs, 1);
  assert.equal(res.summary.longPairs, 1);
  assert.equal(res.summary.goodPairs, 2);
  assert.equal(res.summary.scrApplied, true);
  assert.equal(res.summary.mbllAvailable, true);
  assert.equal(res.summary.hrfAvailable, true);
  assert.equal(res.channels[1].shortChannelUsed, "S1_D1");
  // Signed stimulus preserved in events export (all 3 rows after deduplicating stim01), negative excluded from averaging (2 kept)
  assert.equal(res.events.length, 3);
  assert.equal(res.summary.activeTrials, 2);
  assert.ok(res.warnings.some((w) => /Deduplicated/.test(w)));

  // Privacy invariant: PII strings must NEVER leak into summary, CSVs, or serialized provenance
  const serialized =
    JSON.stringify(res.summary) + buildMetricsCsv(res) + buildHrfCurvesCsv(res) + buildEventsCsv(res.events);
  assert.ok(!serialized.includes("SECRET_PATIENT_999"));
  assert.ok(!serialized.includes("1985-04-12"));
  assert.ok(!serialized.includes("2026-06-01"));
  assert.ok(!serialized.includes("14:22:10Z"));
  // CSV quoting for commas and quotes in free-text condition names
  assert.ok(buildEventsCsv(res.events).includes('"Task, ""A"""'));
});

test("geometry guard withholds MBLL on 2D-only or implausible scale under auto, and restores it with explicit lengthUnit", async () => {
  const twoD = await buildSyntheticSnirfBytes({ is2DOnly: true, includeLandmarks: false });
  const r2d = await analyzeFnirs(twoD);
  assert.equal(r2d.summary.mbllAvailable, false);
  assert.equal(r2d.summary.hrfAvailable, false);
  assert.equal(r2d.montage.mode, "probe-layout");
  assert.equal(r2d.odAfterTddr.length, 2);

  // Explicit override unlocks MBLL
  const r2dOverride = await analyzeFnirs(twoD, { lengthUnit: "m", epochStartSec: -2, epochEndSec: 10 });
  assert.equal(r2dOverride.summary.mbllAvailable, true);

  // Mislabelled mm unit with cm-scale values (~0.03 mm separation) refused under auto
  const badUnit = await buildSyntheticSnirfBytes({ lengthUnit: "m" });
  const rBad = await analyzeFnirs(badUnit, { lengthUnit: "mm" });
  assert.equal(rBad.summary.mbllAvailable, false);
  assert.ok(rBad.warnings.some((w) => /outside plausible physical bounds/.test(w)));
});

test("degenerate channel sets: no short channels, no events, all-bad QC, and non-positive intensity recovery", async () => {
  const noShort = await buildSyntheticSnirfBytes({ includeShort: false, includeEvents: false, injectNonPositive: true });
  const r1 = await analyzeFnirs(noShort);
  assert.equal(r1.summary.scrApplied, false);
  assert.equal(r1.summary.hrfAvailable, false);
  assert.equal(buildHrfCurvesCsv(r1), null);
  assert.equal(buildEventsCsv(r1.events), null);
  assert.ok(r1.warnings.some((w) => /Non-positive CW intensities/.test(w)));
  assert.ok(r1.warnings.some((w) => /No short-separation/.test(w)));

  // All channels anti-correlated at cardiac band -> SCI < 0 -> all bad QC, grand average stays null (never falls back to bad)
  const allBad = await buildSyntheticSnirfBytes({ corruptAllChannels: true });
  const rBad = await analyzeFnirs(allBad, { epochStartSec: -2, epochEndSec: 10 });
  assert.equal(rBad.summary.goodLongPairs, 0);
  assert.equal(rBad.hrf.resultsByCondition['Task, "A"'].grandAverage, null);
  assert.equal(rBad.summary.topChannelId, null);
});

test("rejects non-uniform gaps, non-CW dataType, ill-conditioned wavelength pairs, and too-short bandpass series", async () => {
  const gapped = await buildSyntheticSnirfBytes({ timeGapAt: 100 });
  await assert.rejects(() => analyzeFnirs(gapped), /non-uniform sampling gaps/i);

  const nonCw = await buildSyntheticSnirfBytes({ dataType: 99999 });
  await assert.rejects(() => analyzeFnirs(nonCw), /Unsupported SNIRF dataType/i);

  const collinear = await buildSyntheticSnirfBytes({ wavelengths: [800, 800.0001] });
  await assert.rejects(() => analyzeFnirs(collinear), /Ill-conditioned MBLL/i);

  const tooShort = await buildSyntheticSnirfBytes({ nSamples: 20, fs: 10 });
  await assert.rejects(() => analyzeFnirs(tooShort), /too short for order-4 Butterworth/i);
});

test("roundHalfToEven matches NumPy ties-to-even for positive and negative half-integers", () => {
  assert.equal(roundHalfToEven(0.5), 0);
  assert.equal(roundHalfToEven(1.5), 2);
  assert.equal(roundHalfToEven(2.5), 2);
  assert.equal(roundHalfToEven(-0.5), 0);
  assert.equal(roundHalfToEven(-1.5), -2);
  assert.equal(roundHalfToEven(-2.5), -2);
  assert.equal(roundHalfToEven(12.5), 12);
});

test("projectMontage2D is invariant under rigid 3D head rotations and handles degenerate fiducials", () => {
  const baseLandmarks = [
    { label: "LPA", pos: [-0.08, 0, 0] },
    { label: "RPA", pos: [0.08, 0, 0] },
    { label: "NASION", pos: [0, 0.11, 0] },
  ];
  const baseSources = [{ index: 1, label: "S1", pos: [-0.05, 0.02, 0.09] }];
  const baseDetectors = [{ index: 1, label: "D1", pos: [0.05, -0.02, 0.09] }];
  const basePairs = [{ id: "S1_D1", sourcePos: baseSources[0].pos, detectorPos: baseDetectors[0].pos, midpoint: [0, 0, 0.09] }];

  // Apply arbitrary 3D rotation around Z (37 deg) + X (21 deg) + translation
  const az = (37 * Math.PI) / 180;
  const ax = (21 * Math.PI) / 180;
  const rot = ([x, y, z]) => {
    const x1 = x * Math.cos(az) - y * Math.sin(az);
    const y1 = x * Math.sin(az) + y * Math.cos(az);
    const z1 = z;
    const y2 = y1 * Math.cos(ax) - z1 * Math.sin(ax);
    const z2 = y1 * Math.sin(ax) + z1 * Math.cos(ax);
    return [x1 + 0.3, y2 - 0.5, z2 + 0.2];
  };

  const m1 = projectMontage2D({ sources: baseSources, detectors: baseDetectors, pairs: basePairs, landmarks: baseLandmarks, is3D: true });
  const m2 = projectMontage2D({
    sources: baseSources.map((s) => ({ ...s, pos: rot(s.pos) })),
    detectors: baseDetectors.map((d) => ({ ...d, pos: rot(d.pos) })),
    pairs: basePairs.map((p) => ({ ...p, sourcePos: rot(p.sourcePos), detectorPos: rot(p.detectorPos), midpoint: rot(p.midpoint) })),
    landmarks: baseLandmarks.map((l) => ({ ...l, pos: rot(l.pos) })),
    is3D: true,
  });
  assert.equal(m1.mode, "scalp-head");
  assert.equal(m2.mode, "scalp-head");
  assert.ok(Math.abs(m1.sources[0].xy[0] - m2.sources[0].xy[0]) < 1e-12);
  assert.ok(Math.abs(m1.sources[0].xy[1] - m2.sources[0].xy[1]) < 1e-12);

  // Degenerate collinear landmarks -> clean probe-layout fallback
  const degen = projectMontage2D({
    sources: baseSources,
    detectors: baseDetectors,
    pairs: basePairs,
    landmarks: [
      { label: "LPA", pos: [-0.08, 0, 0] },
      { label: "RPA", pos: [0.08, 0, 0] },
      { label: "NASION", pos: [0.02, 0, 0] },
    ],
    is3D: true,
  });
  assert.equal(degen.mode, "probe-layout");
});

test("short-channel regression matches wavelengths strictly (never cross-regresses 850 nm against 760 nm)", () => {
  const n = 200;
  const s760 = new Float64Array(n);
  const s850 = new Float64Array(n);
  const l760 = new Float64Array(n);
  const l850 = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    s760[i] = Math.sin(0.1 * i);
    s850[i] = Math.cos(0.1 * i);
    l760[i] = 2.0 * s760[i];
    l850[i] = 3.0 * s850[i];
  }
  const pairs = [
    { id: "S1_D1", distanceMm: 8, midpoint: [0, 0, 0.1], wavelengthIndices: [1, 2] },
    { id: "S1_D2", distanceMm: 30, midpoint: [0.01, 0, 0.1], wavelengthIndices: [1, 2] },
  ];
  const res = applyShortChannelRegression(
    [
      [s760, s850],
      [l760, l850],
    ],
    pairs,
    ["good", "good"],
    [false, false],
    { shortChannelMaxMm: 15 }
  );
  let maxResid760 = 0;
  let maxResid850 = 0;
  for (let i = 0; i < n; i += 1) {
    maxResid760 = Math.max(maxResid760, Math.abs(res.odPairs[1][0][i]));
    maxResid850 = Math.max(maxResid850, Math.abs(res.odPairs[1][1][i]));
  }
  assert.ok(maxResid760 < 1e-13);
  assert.ok(maxResid850 < 1e-13);
});

test("offline CC0 oracle fixture matches live MNE-Python v1.9.0 MBLL, TDDR, SCI, and SciPy bandpass to machine precision", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/fnirs-oracle-reference.json", import.meta.url), "utf8")
  );
  const sl = fixture.cc0_tddr_mbll_slice;

  // 1. Exact MBLL parity on real CC0 ds005963 S13_D18 post-SCR optical density
  const pairs = [{ id: "S13_D18", distanceM: sl.distanceM, wavelengthsNm: sl.wavelengthsNm }];
  const mbll = applyBeerLambertLaw(
    [[Float64Array.from(sl.od_post_scr_200_760), Float64Array.from(sl.od_post_scr_200_850)]],
    pairs,
    [false],
    { ppf: 6.0 }
  );
  let maxHboErr = 0;
  let maxHbrErr = 0;
  for (let i = 0; i < sl.mne_haemo_hbo_200_uM.length; i += 1) {
    maxHboErr = Math.max(maxHboErr, Math.abs(mbll.hbo[0][i] - sl.mne_haemo_hbo_200_uM[i]));
    maxHbrErr = Math.max(maxHbrErr, Math.abs(mbll.hbr[0][i] - sl.mne_haemo_hbr_200_uM[i]));
  }
  assert.ok(maxHboErr < 1e-12, `MBLL HbO error ${maxHboErr}`);
  assert.ok(maxHbrErr < 1e-12, `MBLL HbR error ${maxHbrErr}`);

  // 2. Exact TDDR parity against MNE _TDDR run on the identical 200-sample CC0 excerpt
  const tddrOut = applyTddr(
    [[Float64Array.from(sl.od760_400.slice(0, 200)), Float64Array.from(sl.od850_400.slice(0, 200))]],
    [false],
    sl.sfreq
  );
  let maxTddrErr = 0;
  for (let i = 0; i < 200; i += 1) {
    maxTddrErr = Math.max(
      maxTddrErr,
      Math.abs(tddrOut[0][0][i] - sl.mne_tddr_slice200_760[i]),
      Math.abs(tddrOut[0][1][i] - sl.mne_tddr_slice200_850[i])
    );
  }
  assert.ok(maxTddrErr < 1e-11, `TDDR slice error ${maxTddrErr}`);

  // 3. Exact Butter4 SCI parity against SciPy on the 400-sample CC0 excerpt
  const sciRes = computeScalpCouplingIndex(
    [[Float64Array.from(sl.od760_400), Float64Array.from(sl.od850_400)]],
    [true],
    [false],
    sl.sfreq
  );
  const sciErr = Math.abs(sciRes.sciValues[0] - sl.scipy_sci_slice400);
  assert.ok(sciErr < 1e-12, `SCI slice error ${sciErr}`);

  // 4. Exact Butter4 hemodynamic bandpass parity against SciPy on the 400-sample excerpt
  const sos = designButterworthSos({ order: 4, highpassHz: 0.01, lowpassHz: 0.2, fs: sl.sfreq });
  const bpHbo = sosFiltFilt(sos, Float64Array.from(sl.mne_haemo_hbo_400_uM));
  const bpHbr = sosFiltFilt(sos, Float64Array.from(sl.mne_haemo_hbr_400_uM));
  let maxBpErr = 0;
  for (let i = 0; i < 400; i += 1) {
    maxBpErr = Math.max(
      maxBpErr,
      Math.abs(bpHbo[i] - sl.scipy_bp_hbo_400_uM[i]),
      Math.abs(bpHbr[i] - sl.scipy_bp_hbr_400_uM[i])
    );
  }
  assert.ok(maxBpErr < 1e-11, `Bandpass slice error ${maxBpErr}`);

  // 5. Frozen dataset summaries are finite and internally consistent
  assert.equal(fixture.motor_ds005963_summary.goodPairs, 60);
  assert.equal(fixture.audio_ds005964_summary.goodPairs, 30);
});

test("low-sfreq recordings mark unavailable SCI as unchecked and flat positive-intensity channels as bad", async () => {
  const snirf = await buildSyntheticSnirfBytes({
    nSamples: 120,
    fs: 2.0,
    includeShort: true,
    flatLongChannel: true,
    includeEvents: true,
  });
  const res = await analyzeFnirs(snirf, {
    highpassHz: 0.01,
    lowpassHz: 0.2,
    epochStartSec: -2,
    epochEndSec: 10,
    taskWindowStartSec: 2,
    taskWindowEndSec: 8,
  });
  const shortCh = res.channels.find((c) => c.isShort);
  const longCh = res.channels.find((c) => !c.isShort);
  assert.equal(shortCh.qcStatus, "unchecked");
  assert.equal(shortCh.qcReason, "sci_unavailable");
  assert.equal(longCh.qcStatus, "bad");
  assert.equal(longCh.qcReason, "flat_signal");
  assert.equal(res.summary.goodPairs, 0);
  assert.equal(res.summary.uncheckedPairs, 1);
  const condData = res.hrf.resultsByCondition[res.activeCondition];
  assert.equal(condData.grandAverage, null);
});

test("multi-wavelength SNIRF selects wavelengths bracketing the 800 nm isosbestic point with a warning", async () => {
  const snirf = await buildSyntheticSnirfBytes({
    wavelengths: [690, 760, 850],
    includeShort: false,
  });
  const res = await analyzeFnirs(snirf, { epochStartSec: -2, epochEndSec: 10 });
  assert.deepEqual(res.channels[0].wavelengthsNm, [690, 850]);
  assert.ok(res.warnings.some((w) => /Detected 3 wavelengths.*selected 690 nm and 850 nm/i.test(w)));
});

test("CSV exports neutralize spreadsheet formula prefixes while keeping negative numbers intact, and unit warnings never echo raw tags", async () => {
  const snirf = await buildSyntheticSnirfBytes({
    lengthUnit: "SECRET_UNIT_TAG",
    timeUnit: "SECRET_TIME_TAG",
    stimName: "=HYPERLINK(\"http://evil\")",
    includeShort: true,
  });
  const res = await analyzeFnirs(snirf, { epochStartSec: -2, epochEndSec: 10, taskWindowStartSec: 2, taskWindowEndSec: 8 });
  const joinedWarn = res.warnings.join("\n");
  assert.ok(!joinedWarn.includes("SECRET_UNIT_TAG"));
  assert.ok(!joinedWarn.includes("SECRET_TIME_TAG"));

  const metricsCsv = buildMetricsCsv(res);
  const eventsCsv = buildEventsCsv(res.events);
  const hrfCsv = buildHrfCurvesCsv(res);
  assert.ok(eventsCsv.includes(`"'=HYPERLINK(""http://evil"")"`));
  assert.ok(metricsCsv.includes(`"'=HYPERLINK(""http://evil"")"`));
  assert.ok(hrfCsv.includes(`"'=HYPERLINK(""http://evil"")"`));
  // Negative numeric values (e.g. time_s = -2.000000) must NOT be prefixed with an apostrophe
  assert.ok(hrfCsv.includes(",-2.000000,"));
  assert.ok(!hrfCsv.includes(",'-2.000000,"));

  // Unconditional bandpass validation rejects highpass >= lowpass even when geometry is untrusted (2D-only)
  const snirf2d = await buildSyntheticSnirfBytes({ is2DOnly: true });
  await assert.rejects(
    analyzeFnirs(snirf2d, { highpassHz: 0.3, lowpassHz: 0.1 }),
    /High-pass cutoff.*below low-pass cutoff/i
  );

  // Condition named "Interest" must not be mistakenly matched by /^(control|rest|baseline)$/i
  const snirfInterest = await buildSyntheticSnirfBytes({ stimName: "Interest" });
  const resInt = await analyzeFnirs(snirfInterest, {
    epochStartSec: -2,
    epochEndSec: 10,
    taskWindowStartSec: 20,
    taskWindowEndSec: 25,
  });
  assert.equal(resInt.activeCondition, "Interest");
  assert.ok(resInt.warnings.some((w) => /Task summary window.*outside|no samples inside epoch/i.test(w)));
});
