import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  anonymizeBidsTree,
  conversionOptions,
  formatConversionError,
  hasBidsSubject,
  resultRows,
  selectInitialPreviewRow,
  shortLabel,
} from "../src/config.js";

test("conversion options trim labels and coerce flags", () => {
  assert.deepEqual(conversionOptions({ subject: " 01 ", anonymize: 1 }), {
    subject: "01", session: "", anonymize: true, shiftDates: false, keepDerivatives: false,
  });
});

test("result rows list the ZIP first, then files by path; only NIfTI is viewable", () => {
  const tree = new Map([["sub-1/anat/sub-1_T1w.json", new Blob(["{}"])], ["sub-1/anat/sub-1_T1w.nii.gz", new Blob(["x"])]]);
  const rows = resultRows(tree, new File([], "bids.zip"));
  assert.deepEqual(Object.keys(rows), ["bids.zip", "sub-1/anat/sub-1_T1w.json", "sub-1/anat/sub-1_T1w.nii.gz"]);
  assert.deepEqual(Object.values(rows).map((row) => row.viewable), [false, false, true]);
  assert.equal(rows["sub-1/anat/sub-1_T1w.nii.gz"].file.name, "sub-1_T1w.nii.gz");
});

test("short labels keep the folder and drop entities the folders state", () => {
  assert.equal(shortLabel("sub-01/ses-1/anat/sub-01_ses-1_acq-tfl3_T1w.nii.gz"), "anat/acq-tfl3_T1w.nii.gz");
  assert.equal(shortLabel("sub-01/func/sub-01_task-rest_bold.json"), "func/task-rest_bold.json");
  assert.equal(shortLabel("README"), "README");
});

test("initial preview prefers anatomical T1w over BOLD, fieldmaps and derivatives", () => {
  const dataset = new File([], "bids.zip");
  const fullTree = new Map([
    ["study/dataset_description.json", new Blob(["{}"])],
    ["study/derivatives/scanner/sub-01_scout.nii.gz", new Blob(["s"])],
    ["study/sub-01/ses-1/fmap/sub-01_ses-1_epi.nii.gz", new Blob(["f"])],
    ["study/sub-01/ses-1/func/sub-01_ses-1_task-rest_bold.nii.gz", new Blob(["b"])],
    ["study/sub-01/ses-1/anat/sub-01_ses-1_T2w.nii.gz", new Blob(["2"])],
    ["study/sub-01/ses-1/anat/sub-01_ses-1_T1w.nii.gz", new Blob(["1"])],
  ]);
  assert.equal(
    selectInitialPreviewRow(resultRows(fullTree, dataset)),
    "study/sub-01/ses-1/anat/sub-01_ses-1_T1w.nii.gz",
  );

  const boldOnlyTree = new Map([
    ["study/derivatives/scanner/sub-01_scout.nii.gz", new Blob(["s"])],
    ["study/sub-01/func/sub-01_task-rest_bold.nii.gz", new Blob(["b"])],
  ]);
  assert.equal(
    selectInitialPreviewRow(resultRows(boldOnlyTree, dataset)),
    "study/sub-01/func/sub-01_task-rest_bold.nii.gz",
  );

  const metadataOnly = new Map([["README", new Blob(["readme"])]]);
  assert.equal(selectInitialPreviewRow(resultRows(metadataOnly, dataset)), null);
});

// @niivue/reproin is the reproin-rs v0.1.20261030 release tarball, pinned by URL and pnpm-lock integrity.
test("the released runtime bundles the published converter and keeps provenance", () => {
  const root = new URL(".", import.meta.resolve("@niivue/reproin"));
  assert.equal(JSON.parse(readFileSync(new URL("package.json", root), "utf8")).version, "0.1.20261030");
  // @niivue/dcm2niix 1.4.20261029, unchanged; only its worker keeps the hidden provenance file the post-pass needs.
  assert.equal(createHash("sha256").update(readFileSync(new URL("dcm2niix/dcm2niix.jpeg.wasm", root))).digest("hex"), "782c20d8e213c0ae14e0de9ae7164ac1e23a13bb8450528d36d8f832201ce178");
  assert.match(readFileSync(new URL("dcm2niix/worker.jpeg.js", root), "utf8"), /\.reproin_provenance\.tsv/);
});

test("anonymizeBidsTree strips identifying sidecar fields, provenance, participants demographics and scans.tsv timestamps while keeping sub-/ses- layout", async () => {
  const sidecar = '{"Modality":"MR","RepetitionTime":2.3,"PatientName":"Yamada^Tarou=\x1b$B;3ED\x1b(B","PatientID":"12","AcquisitionDateTime":"2019-03-14T14:22:33","InstitutionName":"Greenslopes Private","SeriesDescription":"T1 MPRAGE Yamada"}';
  const tree = new Map([
    [".reproin_provenance.tsv", new Blob(["StudyDescription\tPatientID\nBRAIN Li 12\t12\n"])],
    ["dataset_description.json", new Blob([JSON.stringify({ Name: "Study", BIDSVersion: "1.9.0" })])],
    ["participants.tsv", new Blob(["participant_id\tage\tsex\tgroup\nsub-01\t26\tM\tcontrol\n"])],
    ["sub-01/ses-01/anat/sub-01_ses-01_T1w.json", new Blob([sidecar])],
    ["sub-01/ses-01/anat/sub-01_ses-01_T1w.nii.gz", new Blob(["nifti"])],
    ["sub-01/ses-01/sub-01_ses-01_scans.tsv", new Blob(["filename\tacq_time\nanat/sub-01_ses-01_T1w.nii.gz\t2019-03-14T14:22:33\n"])],
  ]);
  const anonymized = await anonymizeBidsTree(tree);
  assert.equal(anonymized.has(".reproin_provenance.tsv"), false);
  assert.deepEqual([...anonymized.keys()], [...tree.keys()].filter((k) => k !== ".reproin_provenance.tsv"));
  assert.equal(hasBidsSubject(anonymized), true);
  assert.equal(hasBidsSubject(new Map([["Unknown/5_Head.nii.gz", new Blob(["x"])]])), false);
  assert.equal(hasBidsSubject(new Map([["derivatives/scanner/sub-01_scout.nii.gz", new Blob(["x"])]])), false);

  const savedSidecar = JSON.parse(await anonymized.get("sub-01/ses-01/anat/sub-01_ses-01_T1w.json").text());
  assert.deepEqual(savedSidecar, { Modality: "MR", RepetitionTime: 2.3 });
  const savedDesc = JSON.parse(await anonymized.get("dataset_description.json").text());
  assert.equal(savedDesc.Name, "Study");
  const savedParticipants = await anonymized.get("participants.tsv").text();
  assert.equal(savedParticipants, "participant_id\tage\tsex\tgroup\nsub-01\tn/a\tn/a\tcontrol\n");
  const savedScans = await anonymized.get("sub-01/ses-01/sub-01_ses-01_scans.tsv").text();
  assert.equal(savedScans, "filename\tacq_time\nanat/sub-01_ses-01_T1w.nii.gz\tn/a\n");

  // When shiftDates is enabled, shifted timestamps in scans.tsv are preserved.
  const shifted = await anonymizeBidsTree(tree, { shiftDates: true });
  assert.match(await shifted.get("sub-01/ses-01/sub-01_ses-01_scans.tsv").text(), /2019-03-14T14:22:33/);
});

test("formatConversionError maps WebAssembly traps to a readable message and keeps normal errors", () => {
  const mapped = formatConversionError(new Error("function signature mismatch"));
  assert.match(mapped, /could not decode this DICOM file/i);
  assert.doesNotMatch(mapped, /function signature mismatch/);
  assert.equal(formatConversionError(new Error("No DICOM files found")), "No DICOM files found");
});
