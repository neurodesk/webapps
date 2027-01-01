import assert from "node:assert/strict";
import test from "node:test";
import manifest from "../../../models/hippunfold.manifest.json" with { type: "json" };
import { APP, buildSubfieldColormap, subjectPrefixFromFilename } from "../src/config.js";

test("the subfield colormap covers each model class and leaves background transparent", () => {
  const cmap = buildSubfieldColormap();
  assert.equal(APP.upstreamVersion, manifest.upstream_version);
  const networks = manifest.assets.filter((asset) => asset.model);
  assert.ok(networks.length > 0);
  for (const network of networks) {
    assert.equal(cmap.labels.length, network.num_classes, network.filename);
  }
  assert.deepEqual(cmap.I.map((id) => cmap.labels[id]), [
    "Background", "Sub", "CA1", "CA2", "CA3", "CA4", "DG", "SRLM", "Cyst",
  ]);
  assert.equal(cmap.A[0], 0);
  for (const id of cmap.I.slice(1)) {
    assert.ok(cmap.A[id] > 0, cmap.labels[id]);
  }
});

test("subjectPrefixFromFilename extracts BIDS subject prefix cleanly", () => {
  assert.equal(subjectPrefixFromFilename("sub-1425_T1w.nii.gz"), "sub-1425");
  assert.equal(subjectPrefixFromFilename("sub-001_ses-01_T2w.nii"), "sub-001");
  assert.equal(subjectPrefixFromFilename("brain scan.nii.gz"), "brain_scan");
});
