import assert from "node:assert/strict";
import test from "node:test";
import {
  APP,
  formatLagHistogramTsv,
  formatRegressorsTsv,
  formatSummaryTsv,
  outputFileName,
  parseRegressorText,
  renderHistogramSvg,
  renderRegressorSvg,
  renderSpectrumSvg,
  stemName,
  validateRapidtideOptions,
} from "../src/config.js";

test("stemName and outputFileName build BIDS-style Rapidtide derivative names", () => {
  assert.equal(stemName("sub-01_task-rest_bold.nii.gz"), "sub-01_task-rest_bold");
  assert.equal(stemName("sub-01_bold.nii"), "sub-01_bold");
  assert.equal(
    outputFileName("sub-01_bold", "maxtime", "map.nii.gz"),
    "sub-01_bold_desc-maxtime_map.nii.gz",
  );
  assert.equal(APP.id, "rapidtide");
});

test("parseRegressorText parses single-column TSV/TXT and rejects ambiguous or constant files", () => {
  const withHeader = ["sLFO", ...Array.from({ length: 20 }, (_, i) => (i * 0.1).toFixed(2))].join("\n");
  const parsed = parseRegressorText(withHeader);
  assert.equal(parsed.length, 20);
  assert.ok(Math.abs(parsed[5] - 0.5) < 1e-12);

  assert.throws(() => parseRegressorText("0.1\n0.2\n0.3\n"), /at least 16/i);
  assert.throws(
    () => parseRegressorText(["0.1", "0.2", "bad_val", "0.4"].join("\n")),
    /Non-numeric value/i,
  );
  assert.throws(
    () => parseRegressorText(["time_s\tsignal", ...Array.from({ length: 20 }, (_, i) => `${i * 2}\t${Math.sin(i)}`)].join("\n")),
    /single numeric column/i,
  );
  assert.throws(
    () => parseRegressorText(Array.from({ length: 20 }, () => "1.5").join("\n")),
    /constant/i,
  );
});

test("validateRapidtideOptions enforces numeric bounds shared by UI and automation", () => {
  const ok = validateRapidtideOptions({
    trSec: 1.5,
    lagMinSec: -8,
    lagMaxSec: 8,
    filterBand: "lfo",
    passes: 2,
    despecklePasses: 1,
    spatialSigmaMm: 0,
    doDenoise: false,
  });
  assert.equal(ok.trSec, 1.5);
  assert.equal(ok.doDenoise, false);

  assert.throws(() => validateRapidtideOptions({ trSec: 0, lagMinSec: -5, lagMaxSec: 5 }), /positive TR/i);
  assert.throws(() => validateRapidtideOptions({ trSec: 2, lagMinSec: 5, lagMaxSec: -5 }), /Lag max/i);
  assert.throws(
    () => validateRapidtideOptions({ trSec: 2, lagMinSec: -5, lagMaxSec: 5, filterBand: "arb", lowerPassHz: 0.2, upperPassHz: 0.1 }),
    /Custom band/i,
  );
});

test("TSV formatters and SVG renderers emit valid structured outputs without hardcoded colors", () => {
  const timeSec = Float64Array.from([0, 2, 4, 6]);
  const passRegressors = [
    { pass: 0, label: "Initial probe", values: Float64Array.from([0.5, 1.0, -0.5, -1.0]) },
    { pass: 1, label: "Pass 1 refined", values: Float64Array.from([0.4, 1.1, -0.4, -1.1]) },
  ];
  const regTsv = formatRegressorsTsv(timeSec, passRegressors);
  assert.match(regTsv, /^time_s\tinitial_probe\tpass1_refined\n/);
  assert.equal(regTsv.trim().split("\n").length, 5);

  const hist = {
    centers: Float64Array.from([-2, 0, 2]),
    counts: Uint32Array.from([10, 45, 12]),
    peakLag: 0.05,
  };
  const histTsv = formatLagHistogramTsv(hist);
  assert.match(histTsv, /^lag_center_s\tvoxel_count\n/);
  assert.equal(histTsv.trim().split("\n").length, 4);

  const summaryTsv = formatSummaryTsv(
    {
      dims: [10, 10, 8, 60],
      trSec: 2,
      filterBand: "lfo",
      lowerPassHz: 0.01,
      upperPassHz: 0.15,
      corrWeighting: "phat",
      peakFitType: "gauss",
      passes: 3,
      regressorSource: "external",
      brainVoxels: 500,
      fittedVoxels: 490,
      fittedPct: 98.0,
      peakLagSec: 0.12,
      lag: { median: 0.1, iqr: 1.5 },
      corr: { median: 0.55, iqr: 0.2 },
      width: { median: 1.4 },
      r2: { median: 0.12 },
      varianceExplainedPct: 14.5,
    },
    [{ pass: 1, medianCorr: 0.55, medianLagSec: 0.1, refineVoxels: 200 }],
  );
  assert.match(summaryTsv, /run\tregressor_source\texternal/);
  assert.match(summaryTsv, /denoise\tvariance_explained_pct\t14\.50/);

  const svgs = [
    renderHistogramSvg(hist),
    renderRegressorSvg(timeSec, passRegressors),
    renderSpectrumSvg(
      { freqs: Float64Array.from([0, 0.05, 0.1]), power: Float64Array.from([0.1, 0.8, 0.2]) },
      { freqs: Float64Array.from([0, 0.05, 0.1]), power: Float64Array.from([0.05, 1.0, 0.15]) },
    ),
  ];
  for (const svg of svgs) {
    assert.match(svg, /<svg\b/);
    assert.doesNotMatch(svg, /#[0-9a-fA-F]{3,6}\b/);
  }
});
