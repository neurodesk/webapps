import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { BUNDLES_72 } from "@neurodesk/tractseg";
import { APP, buildBundleColormap, buildEndingsColormap, subjectPrefixFromFilename } from "../src/config.js";
import { buildOutputs } from "../src/outputs.js";

const automation = JSON.parse(readFileSync(new URL("../automation.json", import.meta.url), "utf8"));

test("tractseg config derives clean subject prefixes and colormaps", () => {
  assert.equal(APP.id, "tractseg");
  assert.equal(subjectPrefixFromFilename("sub-001_peaks.nii.gz"), "sub-001");
  assert.equal(subjectPrefixFromFilename("sub-01_dir-AP_dwi.nii.gz"), "sub-01_dir-AP");
  assert.equal(subjectPrefixFromFilename(""), "subject");

  const bundleCmap = buildBundleColormap();
  assert.equal(bundleCmap.labels.length, 73);
  assert.equal(bundleCmap.A[0], 0);

  const endingsCmap = buildEndingsColormap();
  assert.equal(endingsCmap.labels.length, 145);
  assert.equal(endingsCmap.A[0], 0);
});

test("buildOutputs emits a valid WebMCP artifacts array with non-reserved QC report ID and full provenance", async () => {
  const dims = [4, 4, 4, 72];
  const nxyz = 64;
  const binary4d = new Uint8Array(nxyz * 72);
  binary4d[0] = 1;
  const combinedLabels = new Uint8Array(nxyz);
  combinedLabels[0] = 1;
  const bundleStats = BUNDLES_72.map((name, index) => ({
    index,
    name,
    voxels: index === 0 ? 1 : 0,
    volumeMm3: index === 0 ? 8 : 0,
    volumeMl: index === 0 ? 0.008 : 0,
  }));
  const affine = [
    [-2, 0, 0, 4],
    [0, 2, 0, -4],
    [0, 0, 2, -4],
    [0, 0, 0, 1],
  ];

  const built = buildOutputs(
    {
      task: "tract_segmentation",
      inputMode: "peaks",
      names: BUNDLES_72,
      dims,
      affine,
      binary4d,
      probs4d: null,
      combinedLabels,
      bundleStats,
      computedPeaks: null,
      detectedCount: 1,
      totalSegmentedVoxels: 1,
      backendUsed: "WASM",
      accumulatorMode: "uint16-scale-60000",
      elapsedSeconds: 1.25,
      parameters: { threshold: 0.5, singleOrientation: true, postprocess: true, bundleSpecificPostprocessing: true },
      modelMeta: { id: "model_bundles_v3_fp16", filename: "models/tractseg-bundles-v3-fp16.onnx", sha256: "abc" },
      maskMeta: { source: "none", filename: null },
    },
    "sub-01",
  );

  // Must be an array (required by app-automation.js) and never use reserved id "report"
  assert.ok(Array.isArray(built.artifacts), "artifacts must be an array");
  const declaredRoles = automation.operations.segment.artifacts;
  const seenIds = new Set();
  for (const art of built.artifacts) {
    assert.ok(Object.hasOwn(declaredRoles, art.role), `Undeclared role: ${art.role}`);
    const id = art.id ?? art.role;
    assert.notEqual(id, "report", "Artifact ID must not collide with reserved automation report ID");
    assert.ok(!seenIds.has(id), `Duplicate artifact ID: ${id}`);
    seenIds.add(id);
    assert.ok(art.file instanceof File && art.file.size > 0);
  }
  const qc = built.artifacts.find((a) => a.role === "report");
  assert.equal(qc?.id, "qc");
  const parsedReport = JSON.parse(await qc.file.text());
  assert.equal(parsedReport.parameters.threshold, 0.5);
  assert.equal(parsedReport.model.sha256, "abc");
  assert.equal(parsedReport.mask.source, "none");
  assert.equal(parsedReport.accumulatorMode, "uint16-scale-60000");
});
