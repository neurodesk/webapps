import assert from "node:assert/strict";
import test from "node:test";
import { APP, SUBFIELD_LABELS, buildSubfieldColormap, subjectPrefixFromFilename } from "../src/config.js";

test("APP config exposes hippunfold metadata and 9-entry subfield colormap", () => {
  assert.equal(APP.id, "hippunfold");
  assert.equal(APP.title, "HippUnfold");
  assert.equal(APP.upstreamVersion, "2.4.1");
  assert.equal(SUBFIELD_LABELS.length, 9);

  const cmap = buildSubfieldColormap();
  assert.equal(cmap.R.length, 9);
  assert.equal(cmap.labels[1], "Sub");
  assert.equal(cmap.labels[6], "DG");
  assert.equal(cmap.labels[8], "Cyst");
});

test("subjectPrefixFromFilename extracts BIDS subject prefix cleanly", () => {
  assert.equal(subjectPrefixFromFilename("sub-1425_T1w.nii.gz"), "sub-1425");
  assert.equal(subjectPrefixFromFilename("sub-001_ses-01_T2w.nii"), "sub-001");
  assert.equal(subjectPrefixFromFilename("brain scan.nii.gz"), "brain_scan");
});
