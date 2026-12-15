#!/usr/bin/env node
// Cross-software numerical validation (MRtrix3, NiBabel, DIPY, trx-python) and
// computational performance benchmarks (10k, 100k, 500k streamlines) for TractStudio.
//
// Usage: node apps/tractstudio/scripts/validate-external.mjs

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseTck, writeTck } from "../src/io/tck.js";
import { parseTrk, writeTrk } from "../src/io/trk.js";
import { parseTrx, writeTrx } from "../src/io/trx.js";
import { createTractogram, extractSubsetData } from "../src/tractogram/model.js";
import { generateSyntheticNifti, generateSyntheticTractogram } from "../src/tractogram/synthetic.js";
import { SegmentSpatialIndex } from "../src/geometry/spatial-index.js";
import { computeAllStreamlineMetrics } from "../src/geometry/metrics.js";
import { selectStreamlinesInSphere } from "../src/selection/brush.js";
import { EditHistory, replayEditHistory } from "../src/editing/history.js";
import { runQuickBundles } from "../src/clustering/quickbundles.js";
import { sampleScalarAlongTract } from "../src/tractometry/quantify.js";
import { REVIEW_STATE } from "../src/config.js";

const tmpBase = process.env.TMPDIR || "/scratch20/alazak/tmp";
const workDir = mkdtempSync(join(tmpBase, "tractstudio-validation-"));

try {
  console.log("=== 1. Bidirectional Cross-Software Validation (MRtrix3 / NiBabel / DIPY / trx-python) ===");
  const synth = generateSyntheticTractogram({ callosalCount: 12, cstCount: 12, arcuateCount: 10, includeAnomalies: true });
  const vol = generateSyntheticNifti();

  const tract = createTractogram({
    name: "validation.tck",
    format: "tck",
    vertices: synth.vertices,
    offsets: synth.offsets,
    sha256: "b".repeat(64),
    dpv: synth.dpv,
    dps: synth.dps,
    groups: synth.groups,
    weights: synth.weights,
  });

  // Simulate non-destructive manual refinement: reject the 4 synthetic anomalies.
  const history = new EditHistory({
    sourceId: tract.id,
    sourceName: tract.name,
    sourceFormat: tract.format,
    sourceSha256: tract.sha256,
    streamlineCount: tract.streamlineCount,
  });
  const rejectIds = Object.values(synth.anomalyIds);
  history.applyClassification(tract, rejectIds, REVIEW_STATE.REJECTED, {
    operation: "reject-anomalies",
    selectionMode: "manual",
  });

  const retainedIds = Uint32Array.from(
    Array.from({ length: tract.streamlineCount }, (_, i) => i).filter((i) => tract.reviewState[i] !== REVIEW_STATE.REJECTED),
  );
  const sub = extractSubsetData(tract, retainedIds);
  const tckPath = join(workDir, "refined.tck");
  const trkPath = join(workDir, "refined.trk");
  const trxPath = join(workDir, "refined.trx");
  const niiPath = join(workDir, "scalar.nii");
  const histPath = join(workDir, "history.json");

  writeFileSync(tckPath, writeTck({ vertices: sub.vertices, offsets: sub.offsets }));
  writeFileSync(trkPath, writeTrk({ vertices: sub.vertices, offsets: sub.offsets, dpv: sub.dpv, dps: sub.dps, referenceVolume: vol }));
  writeFileSync(trxPath, writeTrx({ vertices: sub.vertices, offsets: sub.offsets, dpv: sub.dpv, dps: sub.dps, referenceVolume: vol }));
  writeFileSync(niiPath, vol.bytes);
  writeFileSync(histPath, JSON.stringify(history.toJSON(tract), null, 2));

  // Verify MRtrix3 tckinfo and tckconvert (TCK -> TCK re-encode -> parse in TractStudio).
  const tckInfoOut = execFileSync("tckinfo", ["-count", tckPath], { encoding: "utf8" });
  assert.match(tckInfoOut, new RegExp(`actual count in file:\\s*${retainedIds.length}`));
  const mrtrixRewrittenPath = join(workDir, "mrtrix_rewritten.tck");
  execFileSync("tckconvert", ["-force", tckPath, mrtrixRewrittenPath], { stdio: "pipe" });
  const parsedFromMrtrix = parseTck(readFileSync(mrtrixRewrittenPath));
  assert.equal(parsedFromMrtrix.offsets.length - 1, retainedIds.length);

  // Verify NiBabel + DIPY + trx-python (including LPS oblique TRK created BY NiBabel and parsed BY TractStudio!).
  const nibGeneratedTrkPath = join(workDir, "nibabel_oblique_lps.trk");
  const pyScript = `
import json, nibabel as nib, numpy as np
from dipy.tracking.streamline import length as dipy_length
from trx import trx_file_memmap as tmm

tck = nib.streamlines.load("${tckPath}")
trk = nib.streamlines.load("${trkPath}")
trx = tmm.load("${trxPath}")
img = nib.load("${niiPath}")

assert len(tck.streamlines) == ${retainedIds.length}
assert len(trk.streamlines) == ${retainedIds.length}
assert len(trx.streamlines) == ${retainedIds.length}

max_trk_err = float(np.max(np.abs(trk.streamlines._data - tck.streamlines._data)))
max_trx_err = float(np.max(np.abs(trx.streamlines._data - tck.streamlines._data)))
assert max_trk_err < 1e-4, f"TRK coord diff {max_trk_err}"
assert max_trx_err < 1e-6, f"TRX coord diff {max_trx_err}"

dipy_lens = [float(l) for l in dipy_length(tck.streamlines)]

# Reverse direction: write an oblique non-isotropic LPS TRK directly with NiBabel and verify TractStudio parses it identically!
header = nib.streamlines.trk.TrkFile.create_empty_header()
header["dimensions"] = np.array(img.shape[:3], dtype=np.int16)
header["voxel_sizes"] = np.array(img.header.get_zooms()[:3], dtype=np.float32)
header["voxel_to_rasmm"] = img.affine.astype(np.float32)
header["voxel_order"] = b"LPS"
tg = nib.streamlines.Tractogram(tck.streamlines, affine_to_rasmm=np.eye(4))
nib.streamlines.save(tg, "${nibGeneratedTrkPath}", header=header)

print(json.dumps({
  "streamlines": len(tck.streamlines),
  "max_trk_err_mm": max_trk_err,
  "max_trx_err_mm": max_trx_err,
  "dipy_lengths": dipy_lens[:5],
  "mean_dipy_length": float(np.mean(dipy_lens)),
}))
`;
  const pyOut = JSON.parse(execFileSync("python3", ["-c", pyScript], { encoding: "utf8" }));

  // Parse the NiBabel-authored oblique LPS TRK in TractStudio and verify coordinate parity < 1e-4 mm!
  const parsedNibTrk = parseTrk(readFileSync(nibGeneratedTrkPath));
  assert.equal(parsedNibTrk.offsets.length - 1, retainedIds.length);
  let maxReverseTrkErr = 0;
  for (let i = 0; i < sub.vertices.length; i += 1) {
    maxReverseTrkErr = Math.max(maxReverseTrkErr, Math.abs(parsedNibTrk.vertices[i] - sub.vertices[i]));
  }
  assert.ok(maxReverseTrkErr < 1e-4, `Reverse NiBabel LPS TRK parse error too high: ${maxReverseTrkErr}`);

  // Compare TractStudio lengths against DIPY lengths.
  const subTract = createTractogram({ name: "sub.tck", format: "tck", vertices: sub.vertices, offsets: sub.offsets });
  const tsMetrics = computeAllStreamlineMetrics(subTract);
  let maxLenDiff = 0;
  for (let i = 0; i < pyOut.dipy_lengths.length; i += 1) {
    maxLenDiff = Math.max(maxLenDiff, Math.abs(tsMetrics.lengthMm[i] - pyOut.dipy_lengths[i]));
  }
  assert.ok(maxLenDiff < 1e-4, `DIPY vs TractStudio length mismatch: ${maxLenDiff}`);

  // Verify history replay reproduces exact reviewState.
  const fresh = createTractogram({
    name: "validation.tck",
    format: "tck",
    vertices: synth.vertices,
    offsets: synth.offsets,
    sha256: "b".repeat(64),
  });
  replayEditHistory(fresh, JSON.parse(readFileSync(histPath, "utf8")));
  assert.deepEqual(Array.from(fresh.reviewState), Array.from(tract.reviewState));

  console.log("  MRtrix3 tckinfo + tckconvert: PASS");
  console.log(`  NiBabel TRK export max RAS err: ${pyOut.max_trk_err_mm.toExponential(2)} mm`);
  console.log(`  NiBabel LPS oblique TRK import max RAS err: ${maxReverseTrkErr.toExponential(2)} mm`);
  console.log(`  trx-python TRX export max RAS err: ${pyOut.max_trx_err_mm.toExponential(2)} mm`);
  console.log(`  DIPY vs TractStudio streamline length max diff: ${maxLenDiff.toExponential(2)} mm`);
  console.log("  Deterministic JSON provenance replay: PASS");

  console.log("\n=== 2. Performance Benchmarks (10k, 100k, 500k streamlines, 20 pts/streamline) ===");
  const ptsPerStreamline = 20;
  const volForBench = generateSyntheticNifti({ dims: [32, 32, 32] });

  for (const nStreamlines of [10_000, 100_000, 500_000]) {
    const totalVerts = nStreamlines * ptsPerStreamline;
    const verts = new Float32Array(totalVerts * 3);
    const offs = new Uint32Array(nStreamlines + 1);
    for (let s = 0; s < nStreamlines; s += 1) {
      offs[s] = s * ptsPerStreamline;
      const yOff = ((s % 100) - 50) * 0.8;
      const zOff = (Math.floor(s / 100) % 100 - 50) * 0.8;
      for (let k = 0; k < ptsPerStreamline; k += 1) {
        const base = (s * ptsPerStreamline + k) * 3;
        const t = k / (ptsPerStreamline - 1);
        verts[base] = -35 + t * 70;
        verts[base + 1] = yOff + Math.sin(t * Math.PI) * 5;
        verts[base + 2] = zOff + Math.cos(t * Math.PI) * 5;
      }
    }
    offs[nStreamlines] = totalVerts;

    const t0 = performance.now();
    const tckBytes = writeTck({ vertices: verts, offsets: offs });
    const exportMs = performance.now() - t0;

    const t1 = performance.now();
    const parsed = parseTck(tckBytes);
    const parseMs = performance.now() - t1;

    const t2 = performance.now();
    const benchTract = createTractogram({ name: `bench_${nStreamlines}.tck`, format: "tck", vertices: parsed.vertices, offsets: parsed.offsets });
    const index = new SegmentSpatialIndex(benchTract.vertices, benchTract.offsets, benchTract.bounds);
    const indexMs = performance.now() - t2;

    const t3 = performance.now();
    const brushHits = selectStreamlinesInSphere(benchTract, [0, 0, 0], 10, { spatialIndex: index });
    const brushMs = performance.now() - t3;

    let clusterMs = null;
    let sampleMs = null;
    if (nStreamlines <= 100_000) {
      const sampleIds = Uint32Array.from({ length: Math.min(10_000, nStreamlines) }, (_, i) => i);
      const t4 = performance.now();
      runQuickBundles(benchTract, sampleIds, { thresholdMm: 15, numPoints: 12 });
      clusterMs = performance.now() - t4;

      const t5 = performance.now();
      sampleScalarAlongTract(benchTract, sampleIds, { ...volForBench, name: "bench.nii" }, { numNodes: 50 });
      sampleMs = performance.now() - t5;
    }

    const heapMb = (process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(1);
    console.log(
      `  N=${nStreamlines.toLocaleString().padStart(7)} | parse ${parseMs.toFixed(0).padStart(4)}ms | index ${indexMs.toFixed(0).padStart(5)}ms | brush(r=10mm) ${brushMs.toFixed(1).padStart(5)}ms (${brushHits.length} hits) | export ${exportMs.toFixed(0).padStart(4)}ms${clusterMs !== null ? ` | QB(10k) ${clusterMs.toFixed(0)}ms | sample(10k) ${sampleMs.toFixed(0)}ms` : ""} | heap ${heapMb}MB`,
    );
  }
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
