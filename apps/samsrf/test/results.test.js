import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { zipSync } from "fflate";
import {
  buildAnalysisProvenance,
  buildMapFiles,
  createJob,
  exportGiis,
  exportNiis,
  losslessName,
  modelFileName,
  provenanceFileName,
  readApertures,
  runJob,
  serializeModelJson,
  writeFloat32Nifti,
  writeLossless,
} from "@neurodesk/samsrf/node";
import { giftiRun, matFile } from "../../../packages/samsrf/test/fixtures.js";
import { splitMaps } from "@neurodesk/samsrf/bilateral";
import {
  createJob as createEngineJob,
  mergeShards as mergeEngineShards,
  prepareSpec,
  runShard as runEngineShard,
} from "../src/engine.js";
import { isOutputGiftiName, isOutputMapName, loadSavedResultEntries } from "../src/results.js";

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

test("isOutputMapName and loadSavedResultEntries support volumetric 3D NIfTI outputs and lossless volume geometry", async () => {
  assert.equal(isOutputMapName("vol_pRF_Gaussian_r^2.nii"), true);
  assert.equal(isOutputMapName("vol_pRF_Gaussian_pol.nii.gz"), true);
  assert.equal(isOutputMapName("sub-01_bold.nii.gz"), false);
  assert.equal(isOutputMapName("v1_mask.nii.gz"), false);

  const ap = readApertures(matFile({ ApFrm: { dims: [2, 2, 16], data: Array.from({ length: 64 }, (_, i) => Number(i % 5 === 0)) } }), "mat");
  const apertures = ap.serialize();
  ap.free();
  const model = { Name: "VolSaved", TR: 1, Scaling_Factor: 1, Hrf: 1, Aperture_File: "ap" };
  const volume = {
    dims: [2, 2, 1],
    pixdim: [2, 2, 2],
    affine: [[-2, 0, 0, 4], [0, 2, 0, -2], [0, 0, 2, 0], [0, 0, 0, 1]],
    sformCode: 1,
    qformCode: 0,
    xyztUnits: 10,
  };
  const courses = Float64Array.from({ length: 4 * 16 }, (_, i) => Math.sin(i * 0.5));
  const spec = {
    kind: "rc",
    model: JSON.stringify(model),
    apertures,
    data: { volumes: 16, vertices: Uint32Array.of(0, 1, 2, 3), courses, arithmeticReference: "current" },
    totalVertices: 4,
  };
  const job = createJob(spec);
  let merged;
  let prefix;
  try {
    merged = runJob(job, 1);
    prefix = `vol_${job.modelName}${job.outSuffix}`;
  } finally {
    job.free();
  }
  const niis = exportNiis(merged.maps, prefix, volume);
  const losslessBytes = writeLossless(merged, { precision: "double", volume });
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
    options: { hemisphere: "vol", normalise: "zscore", combine: "average" },
    inputs: [{ role: "run", name: "bold.nii.gz", bytes: 100 }],
    vertices: 4,
    analysedVertices: 4,
    maps: merged.maps.values,
    mapFiles: buildMapFiles(prefix, merged.maps.values, niis, ".nii"),
    outputs: niis.map((n) => n.name),
    lossless: { file: losslessName(prefix), sha256: digest },
    wallTimeSeconds: 0.2,
    space: "volume",
    volume,
  });
  const provBytes = new TextEncoder().encode(`${JSON.stringify(provenance, null, 2)}\n`);
  const zipBytes = zipSync({
    ...Object.fromEntries(niis.map(({ name, bytes }) => [name, bytes])),
    [losslessName(prefix)]: losslessBytes,
    [modelFileName(prefix)]: modelBytes,
    [provenanceFileName(prefix)]: provBytes,
  });

  // Full volumetric ZIP reload.
  const fromZip = await loadSavedResultEntries([{ name: `${prefix}_maps.zip`, bytes: zipBytes }]);
  assert.equal(fromZip.space, "volume");
  assert.equal(fromZip.hemisphere, "vol");
  assert.deepEqual(fromZip.volume.dims, [2, 2, 1]);
  assert.equal(fromZip.mapsPrecision, "float64");
  assert.equal(fromZip.integrityVerified, true);

  // Standalone volumetric lossless reload synthesizes .nii entries and recovers volume geometry.
  const losslessOnly = await loadSavedResultEntries([{ name: losslessName(prefix), bytes: losslessBytes }]);
  assert.equal(losslessOnly.space, "volume");
  assert.deepEqual(losslessOnly.volume.dims, [2, 2, 1]);
  assert.ok(losslessOnly.entries.some((entry) => entry.name.endsWith("_r^2.nii")));
  assert.ok(losslessOnly.entries.some((entry) => entry.name.endsWith("_pol.nii")));

  // Loose 3D .nii scalar fallback.
  const fromNiis = await loadSavedResultEntries(niis);
  assert.equal(fromNiis.space, "volume");
  assert.equal(fromNiis.mapsPrecision, "float32");
  assert.equal(fromNiis.vertexCount, 4);
  assert.deepEqual(fromNiis.volume.dims, [2, 2, 1]);

  // Mismatched affine between loose 3D .nii maps is rejected.
  const flipped = { ...volume, affine: [[2, 0, 0, 4], [0, 2, 0, -2], [0, 0, 2, 0], [0, 0, 0, 1]] };
  await assert.rejects(
    loadSavedResultEntries([
      niis[0],
      { name: `${prefix}_x0.nii`, bytes: writeFloat32Nifti(new Float32Array(4), flipped) },
    ]),
    /volume grid .* differs/,
  );

  // Upstream MATLAB samsrf_mat2vol filename with space ("Noise Ceiling") is recognised and loaded.
  assert.equal(isOutputMapName(`${prefix}_Noise Ceiling.nii`), true);
  const withNoiseCeiling = await loadSavedResultEntries([
    niis[0],
    { name: `${prefix}_Noise Ceiling.nii`, bytes: writeFloat32Nifti(new Float32Array(4).fill(0.8), volume) },
  ]);
  assert.ok(withNoiseCeiling.maps.has("Noise Ceiling"));

  // Contradictory provenance.volume vs scalar .nii map affine is rejected.
  const badProv = { ...provenance, volume: flipped };
  const badProvBytes = new TextEncoder().encode(`${JSON.stringify(badProv, null, 2)}\n`);
  await assert.rejects(
    loadSavedResultEntries([niis[0], { name: provenanceFileName(prefix), bytes: badProvBytes }]),
    /does not match/,
  );

  // Volumetric lossless file missing volume geometry metadata without accompanying .nii maps is rejected clearly.
  const losslessNoVol = writeLossless(merged, { precision: "double" });
  await assert.rejects(
    loadSavedResultEntries([{ name: losslessName(prefix), bytes: losslessNoVol }]),
    /missing volume geometry metadata/,
  );

  // Arbitrary non-SamSrf NIfTI volumes (e.g. an anatomical T1w scan) are rejected when dropped alone as saved results.
  await assert.rejects(
    loadSavedResultEntries([{ name: "sub-01_T1w.nii", bytes: writeFloat32Nifti(new Float32Array(4), volume) }]),
    /No SamSrf NIfTI result maps found/,
  );
});

test("loadSavedResultEntries supports bilateral ZIP archives, split lossless synthesis, and paired loose lh/rh GIfTIs", async () => {
  const ap = readApertures(matFile({ ApFrm: { dims: [2, 2, 16], data: Array.from({ length: 64 }, (_, i) => Number(i % 5 === 0)) } }), "mat");
  const apertures = ap.serialize();
  ap.free();
  const model = { Name: "BiSaved", TR: 1, Scaling_Factor: 1, Hrf: 1, Aperture_File: "ap" };
  const nvertLh = 3;
  const nvertRh = 2;
  const total = nvertLh + nvertRh;
  const courses = Float64Array.from({ length: total * 16 }, (_, i) => Math.sin(i * 0.4 + 0.1));
  const spec = {
    kind: "rc",
    model: JSON.stringify(model),
    apertures,
    data: { volumes: 16, vertices: Uint32Array.of(0, 1, 2, 3, 4), courses, arithmeticReference: "current" },
    totalVertices: total,
  };
  const job = createJob(spec);
  let merged;
  let stem;
  try {
    merged = runJob(job, 1);
    stem = `${job.modelName}${job.outSuffix}`;
  } finally {
    job.free();
  }
  const biPrefix = `bi_${stem}`;
  const { lh, rh } = splitMaps(merged.maps, nvertLh);
  const lhGiis = exportGiis(lh, `lh_${stem}`);
  const rhGiis = exportGiis(rh, `rh_${stem}`);
  const splitGiis = [...lhGiis, ...rhGiis];
  const losslessBytes = writeLossless(merged, { precision: "double" });
  const digest = createHash("sha256").update(losslessBytes).digest("hex");
  const modelBytes = new TextEncoder().encode(serializeModelJson(model));
  const mapFiles = {
    ...Object.fromEntries(Object.entries(buildMapFiles(`lh_${stem}`, merged.maps.values, lhGiis)).map(([k, v]) => [`lh:${k}`, v])),
    ...Object.fromEntries(Object.entries(buildMapFiles(`rh_${stem}`, merged.maps.values, rhGiis)).map(([k, v]) => [`rh:${k}`, v])),
  };
  const provenance = buildAnalysisProvenance({
    interface: "web",
    version: "0.8.20261207",
    core: "0.1.0",
    analysis: "rc",
    prefix: biPrefix,
    model,
    precision: "double",
    exportConvention: "samsrf-10.4",
    arithmeticReference: "current",
    options: { hemisphere: "bi", nvertLh, normalise: "zscore", combine: "average" },
    inputs: [{ role: "run", name: "lh_r1.gii", bytes: 10 }, { role: "run", name: "rh_r1.gii", bytes: 10 }],
    vertices: total,
    analysedVertices: total,
    maps: merged.maps.values,
    mapFiles,
    outputs: splitGiis.map((g) => g.name),
    lossless: { file: losslessName(biPrefix), sha256: digest },
    wallTimeSeconds: 0.1,
  });
  const provBytes = new TextEncoder().encode(`${JSON.stringify(provenance, null, 2)}\n`);
  const zipBytes = zipSync({
    ...Object.fromEntries(splitGiis.map(({ name, bytes }) => [name, bytes])),
    [losslessName(biPrefix)]: losslessBytes,
    [modelFileName(biPrefix)]: modelBytes,
    [provenanceFileName(biPrefix)]: provBytes,
  });

  // 1. Bilateral ZIP reload keeps nvertLh and split GIfTIs.
  const fromZip = await loadSavedResultEntries([{ name: `${biPrefix}_maps.zip`, bytes: zipBytes }]);
  assert.equal(fromZip.hemisphere, "bi");
  assert.equal(fromZip.nvertLh, nvertLh);
  assert.equal(fromZip.vertexCount, total);
  assert.equal(fromZip.integrityVerified, true);

  // 2. Lossless + provenance synthesizes both lh_* and rh_* GIfTIs.
  const losslessAndProv = await loadSavedResultEntries([
    { name: losslessName(biPrefix), bytes: losslessBytes },
    { name: provenanceFileName(biPrefix), bytes: provBytes },
  ]);
  assert.equal(losslessAndProv.hemisphere, "bi");
  assert.equal(losslessAndProv.nvertLh, nvertLh);
  assert.ok(losslessAndProv.entries.some((e) => e.name.startsWith("lh_") && e.name.endsWith("_r^2.gii")));
  assert.ok(losslessAndProv.entries.some((e) => e.name.startsWith("rh_") && e.name.endsWith("_r^2.gii")));

  // 3. Loose paired lh_* + rh_* GIfTIs concatenate into bilateral result with unequal LH/RH vertex counts.
  const fromLoose = await loadSavedResultEntries(splitGiis);
  assert.equal(fromLoose.hemisphere, "bi");
  assert.equal(fromLoose.nvertLh, nvertLh);
  assert.equal(fromLoose.vertexCount, total);
  assert.equal(fromLoose.outName, biPrefix);

  // 4. Missing one hemisphere's map row is rejected clearly.
  await assert.rejects(
    loadSavedResultEntries([...lhGiis, rhGiis[0]]),
    /missing the RH/,
  );

  // 5. Mixing lh_*_lossless.bin with rh_* GIfTIs is rejected as mixed prefixes.
  await assert.rejects(
    loadSavedResultEntries([
      { name: "lh_BiSaved_Rcp_lossless.bin", bytes: losslessBytes },
      rhGiis[0],
    ]),
    /multiple prefixes/,
  );

  // 6. Unprefixed surface result keeps hemisphere "srf" (not null).
  const unprefixed = await loadSavedResultEntries([{ name: "custom_r^2.gii", bytes: lhGiis[0].bytes }]);
  assert.equal(unprefixed.hemisphere, "srf");
});

test("bilateral engine mergeShards round-trips custom Param_Names and enforces bilateral ROI rules", async () => {
  const apBytes = matFile({ ApFrm: { dims: [2, 2, 16], data: Array.from({ length: 64 }, (_, i) => Number(i % 5 === 0)) } });
  const lhRun = giftiRun([
    Array.from({ length: 16 }, (_, t) => Math.sin(t * 0.5) + 2),
    Array.from({ length: 16 }, (_, t) => Math.cos(t * 0.4) + 2),
    Array.from({ length: 16 }, (_, t) => Math.sin(t * 0.7) + 2),
  ]);
  const rhRun = giftiRun([
    Array.from({ length: 16 }, (_, t) => Math.cos(t * 0.5) + 2),
    Array.from({ length: 16 }, (_, t) => Math.sin(t * 0.3) + 2),
  ]);
  const model = {
    Name: "CustomBi",
    TR: 1,
    Scaling_Factor: 1,
    Hrf: 0,
    Aperture_File: "aps",
    Prf_Function: "@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)",
    Param_Names: ["x0", "y0", "CustomWidth"],
    Scaled_Param: [1, 1, 1],
    Only_Positive: [0, 0, 1],
    Param1: [-0.4, 0.4],
    Param2: [-0.4, 0.4],
    Param3: [0.4],
    Coarse_Fit_Only: true,
  };
  const baseInputs = {
    analysis: "prf",
    model,
    runs: [{ name: "lh_r1.gii", bytes: lhRun }],
    partnerRuns: [{ name: "rh_r1.gii", bytes: rhRun }],
    apertures: { name: "aps.mat", bytes: apBytes },
    roi: null,
    partnerRoi: null,
    surfaces: {},
    normalise: true,
    average: true,
  };

  // Lone rh.V1.label must be rejected in prepareSpec (prevents RH-local indices mapping to LH data on replay).
  const rhOnlyLabel = new TextEncoder().encode("#!ascii\n1\n0 0 0 0 0\n");
  await assert.rejects(
    prepareSpec({ ...baseInputs, roi: { name: "rh.V1.label", bytes: rhOnlyLabel } }, { requireGeometry: false }),
    /requires both lh and rh ROI labels/,
  );

  // Unprefixed combined ROI selecting only LH vertices (empty RH side) succeeds cleanly.
  const lhOnlyCombined = new TextEncoder().encode("#!ascii\n2\n0 0 0 0 0\n2 0 0 0 0\n");
  const lhOnlyPrep = await prepareSpec({ ...baseInputs, roi: { name: "combined_roi.label", bytes: lhOnlyCombined } }, { requireGeometry: false });
  assert.equal(lhOnlyPrep.nvertLh, 3);
  assert.deepEqual([...lhOnlyPrep.spec.roi], [0, 2]);

  // Real engine mergeShards writes both lh:* and rh:* mapFiles and round-trips CustomWidth loose with & without provenance.
  const engineJob = await createEngineJob(baseInputs);
  const shard = await runEngineShard(engineJob, 0, engineJob.units);
  const out = await mergeEngineShards(engineJob, [shard]);
  assert.equal(out.nvertLh, 3);
  assert.ok(out.mapFiles["lh:CustomWidth"]);
  assert.ok(out.mapFiles["rh:CustomWidth"]);
  const prov = buildAnalysisProvenance({
    interface: "web",
    version: "0.8.20261207",
    core: out.coreVersion,
    analysis: "prf",
    prefix: out.outName,
    model,
    precision: out.precision,
    exportConvention: out.exportConvention,
    arithmeticReference: out.arithmeticReference,
    options: out.options,
    inputs: out.inputs,
    vertices: out.vertexCount,
    analysedVertices: out.analysedVertices,
    maps: out.rawMaps,
    mapFiles: out.mapFiles,
    outputs: out.files.map((f) => f.name),
    lossless: { file: out.lossless.name, sha256: null },
    wallTimeSeconds: 0.1,
  });
  const provBytes = new TextEncoder().encode(`${JSON.stringify(prov, null, 2)}\n`);
  const giiEntries = out.files.map(({ name, bytes }) => ({ name, bytes }));

  const looseWithProv = await loadSavedResultEntries([...giiEntries, { name: provenanceFileName(out.outName), bytes: provBytes }]);
  assert.equal(looseWithProv.hemisphere, "bi");
  assert.equal(looseWithProv.nvertLh, 3);
  assert.ok(looseWithProv.maps.has("CustomWidth"));

  const looseNoProv = await loadSavedResultEntries(giiEntries);
  assert.equal(looseNoProv.hemisphere, "bi");
  assert.equal(looseNoProv.nvertLh, 3);
  assert.ok(looseNoProv.maps.has("customwidth") || looseNoProv.maps.has("CustomWidth"));
});

test("loadSavedResultEntries resolves thresholdRow to nR^2 then R^2 then null while keeping raw r2", async () => {
  const withNorm = exportGiis({
    values: ["R^2", "nR^2", "x0"],
    vertices: 3,
    data: Float64Array.of(0.06, 0.5, 0.3, 0.25, 0.05, 1.4, 1, 2, 3),
  }, "lh_pRF_Gaussian");
  const loadedNorm = await loadSavedResultEntries(withNorm.map(({ name, bytes }) => ({ name, bytes })));
  assert.equal(loadedNorm.r2, "R^2");
  assert.equal(loadedNorm.thresholdRow, "nR^2");

  // Prefixed loose-map aliases (e.g. *_nr2.gii, *_r2.gii) resolve to nR^2 and R^2.
  const aliased = withNorm.map(({ name, bytes }) => ({
    name: name.replace(/_nr\^2\.gii$/i, "_nr2.gii").replace(/_r\^2\.gii$/i, "_r2.gii"),
    bytes,
  }));
  assert.equal(isOutputMapName("lh_pRF_Gaussian_nr2.gii"), true);
  assert.equal(isOutputMapName("lh_pRF_Gaussian_r2.gii"), true);
  const loadedAliased = await loadSavedResultEntries(aliased);
  assert.equal(loadedAliased.r2, "R^2");
  assert.equal(loadedAliased.thresholdRow, "nR^2");

  const onlyRaw = exportGiis({
    values: ["R^2", "x0"],
    vertices: 3,
    data: Float64Array.of(0.4, 0.5, 0.05, 1, 2, 3),
  }, "lh_pRF_Rcp");
  const loadedRaw = await loadSavedResultEntries(onlyRaw.map(({ name, bytes }) => ({ name, bytes })));
  assert.equal(loadedRaw.r2, "R^2");
  assert.equal(loadedRaw.thresholdRow, "R^2");

  const noQuality = exportGiis({
    values: ["x0", "y0"],
    vertices: 3,
    data: Float64Array.of(1, 2, 3, 4, 5, 6),
  }, "lh_pRF_Loose");
  const loadedNone = await loadSavedResultEntries(noQuality.map(({ name, bytes }) => ({ name, bytes })));
  assert.equal(loadedNone.r2, null);
  assert.equal(loadedNone.thresholdRow, null);
});
