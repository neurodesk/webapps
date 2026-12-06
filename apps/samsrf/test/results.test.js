import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { zipSync } from "fflate";
import {
  buildAnalysisProvenance,
  buildMapFiles,
  createJob,
  exportGiis,
  losslessName,
  modelFileName,
  provenanceFileName,
  runJob,
  serializeModelJson,
  writeLossless,
} from "@neurodesk/samsrf/node";
import { matFile } from "../../../packages/samsrf/test/fixtures.js";
import { isOutputGiftiName, loadSavedResultEntries } from "../src/results.js";
import { readApertures } from "@neurodesk/samsrf/node";

function tinyRcBundle() {
  const ap = readApertures(matFile({ ApFrm: { dims: [2, 2, 16], data: Array.from({ length: 64 }, (_, i) => Number(i % 5 === 0)) } }), "mat");
  const apertures = ap.serialize();
  ap.free();
  const model = { Name: "SavedTest", TR: 1, Scaling_Factor: 1, Hrf: 1, Aperture_File: "ap" };
  const courses = Float64Array.from({ length: 48 }, (_, i) => Math.sin(i * 0.7));
  const spec = {
    kind: "rc",
    model: JSON.stringify(model),
    apertures,
    data: { volumes: 16, vertices: Uint32Array.of(0, 1, 2), courses, arithmeticReference: "current" },
    totalVertices: 3,
  };
  const job = createJob(spec);
  let merged;
  let prefix;
  try {
    merged = runJob(job, 1);
    prefix = `lh_${job.modelName}${job.outSuffix}`;
  } finally {
    job.free();
  }
  const giis = exportGiis(merged.maps, prefix);
  const losslessBytes = writeLossless(merged, { precision: "double" });
  const digest = createHash("sha256").update(losslessBytes).digest("hex");
  const modelBytes = new TextEncoder().encode(serializeModelJson(model));
  const provenance = buildAnalysisProvenance({
    interface: "web",
    version: "0.7.20261124",
    core: "0.1.0",
    analysis: "rc",
    prefix,
    model,
    precision: "double",
    exportConvention: "samsrf-10.4",
    arithmeticReference: "current",
    options: { hemisphere: "lh", normalise: "zscore", combine: "average" },
    inputs: [{ role: "run", name: "lh_run.gii", bytes: 100 }],
    vertices: 3,
    analysedVertices: 3,
    maps: merged.maps.values,
    mapFiles: buildMapFiles(prefix, merged.maps.values, giis),
    outputs: giis.map((g) => g.name),
    lossless: { file: losslessName(prefix), sha256: digest },
    wallTimeSeconds: 0.2,
  });
  const provBytes = new TextEncoder().encode(`${JSON.stringify(provenance, null, 2)}\n`);
  const files = {
    ...Object.fromEntries(giis.map(({ name, bytes }) => [name, bytes])),
    [losslessName(prefix)]: losslessBytes,
    [modelFileName(prefix)]: modelBytes,
    [provenanceFileName(prefix)]: provBytes,
  };
  return { prefix, model, giis, losslessBytes, files, zipBytes: zipSync(files) };
}

test("isOutputGiftiName distinguishes exported SamSrf maps from functional runs", () => {
  assert.equal(isOutputGiftiName("lh_pRF_Gaussian_r^2.gii"), true);
  assert.equal(isOutputGiftiName("lh_pRF_Gaussian_pol.gii"), true);
  assert.equal(isOutputGiftiName("lh_CF_Rcp_vx.gii"), true);
  assert.equal(isOutputGiftiName("lh_pRF_white_sigma.gii"), true);
  assert.equal(isOutputGiftiName("lh_uBars1.gii"), false);
  assert.equal(isOutputGiftiName("lh_run_sigma.gii"), false);
  assert.equal(isOutputGiftiName("lh_benson.gii"), false);
});

test("loadSavedResultEntries loads a ZIP archive, verifies checksums, and supports scalar GIfTI fallback", async () => {
  const bundle = tinyRcBundle();
  const fromZip = await loadSavedResultEntries([{ name: `${bundle.prefix}_maps.zip`, bytes: bundle.zipBytes }]);
  assert.equal(fromZip.analysis, "rc");
  assert.equal(fromZip.outName, bundle.prefix);
  assert.equal(fromZip.hemisphere, "lh");
  assert.equal(fromZip.vertexCount, 3);
  assert.equal(fromZip.mapsPrecision, "float64");
  assert.equal(fromZip.integrityVerified, true);
  assert.deepEqual(fromZip.model, bundle.model);
  assert.ok(fromZip.maps.has("R^2"));
  assert.ok(fromZip.maps.has("Polar"));

  // Standalone lossless-only load synthesizes viewable/downloadable GIfTI entries for every map row.
  const losslessOnly = await loadSavedResultEntries([{ name: losslessName(bundle.prefix), bytes: bundle.losslessBytes }]);
  assert.equal(losslessOnly.analysis, "rc");
  assert.ok(losslessOnly.entries.some((entry) => entry.name.endsWith("_r^2.gii")));
  assert.ok(losslessOnly.entries.some((entry) => entry.name.endsWith("_pol.gii")));
  assert.ok(losslessOnly.mapOf.size >= 5);

  // Loose scalar GIfTI fallback (float32) preserves supplied Polar/Eccentricity.
  const fromGiis = await loadSavedResultEntries(bundle.giis);
  assert.equal(fromGiis.mapsPrecision, "float32");
  assert.equal(fromGiis.vertexCount, 3);
  assert.ok(fromGiis.maps.has("R^2"));
  assert.ok(fromGiis.merged.maps.values.includes("Polar"));

  // Duplicate basenames in a ZIP archive are rejected instead of silently overwritten.
  const dupZip = zipSync({ "a/lh_x_r^2.gii": bundle.giis[0].bytes, "b/lh_x_r^2.gii": bundle.giis[0].bytes });
  await assert.rejects(loadSavedResultEntries([{ name: "dup.zip", bytes: dupZip }]), /Duplicate result file/);

  // A 2D functional matrix GIfTI (single DataArray with Dim0 x Dim1) is rejected as a scalar map.
  const func2d = new TextEncoder().encode([
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<GIFTI Version="1.0" NumberOfDataArrays="1">',
    '<DataArray Intent="NIFTI_INTENT_TIME_SERIES" DataType="NIFTI_TYPE_FLOAT32" ArrayIndexingOrder="RowMajorOrder" Dimensionality="2" Dim0="3" Dim1="4" Encoding="ASCII" Endian="LittleEndian">',
    "<Data>1 2 3 4 5 6 7 8 9 10 11 12</Data>",
    "</DataArray>",
    "</GIFTI>",
  ].join("\n"));
  await assert.rejects(loadSavedResultEntries([{ name: "lh_bad_r^2.gii", bytes: func2d }]), /1D scalar map/);

  // Tampered lossless checksum is rejected.
  const bad = new Uint8Array(bundle.losslessBytes);
  bad[bad.length - 1] ^= 0xff;
  await assert.rejects(
    loadSavedResultEntries([
      { name: losslessName(bundle.prefix), bytes: bad },
      { name: provenanceFileName(bundle.prefix), bytes: bundle.files[provenanceFileName(bundle.prefix)] },
    ]),
    /SHA-256 differs/,
  );

  // Conflicting prefixes are rejected.
  await assert.rejects(
    loadSavedResultEntries([
      { name: "lh_a_r^2.gii", bytes: bundle.giis[0].bytes },
      { name: "lh_b_x0.gii", bytes: bundle.giis[0].bytes },
    ]),
    /multiple prefixes/,
  );
});
