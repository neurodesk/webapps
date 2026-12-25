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

test("anonymizeBidsTree rewrites subject/session labels, allowlists sidecars, scrubs scans/participants, flags unreadable JSON, and redacts logs", async () => {
  const uid = "1.2.840.9999.7719001.5";
  const cmrrUuid = "50cc7664-f743-42b0-89be-eb786be3ce7d";
  const sidecar = JSON.stringify({
    Modality: "MR",
    RepetitionTime: 2.3,
    EchoTime: 0.00298,
    IntendedFor: ["ses-20170823T131415/anat/sub-zqpid7719_ses-20170823T131415_T1w.nii.gz"],
    PatientName: "Yamada^Tarou=\x1b$B;3ED\x1b(B",
    PatientID: "ZQPID7719",
    AcquisitionDateTime: "2017-08-23T13:45:27",
    AcquisitionTime: "13:45:27.250000",
    InstitutionName: "Zqhospital",
    SeriesDescription: "T1 MPRAGE Zqlast",
    SeriesInstanceUID: uid,
    CMRRMeasurementUUID: cmrrUuid,
    WipMemBlock: `${cmrrUuid}||Sequence: v1`,
    UnknownVendorSecret: "ZQPRIVATE999",
  });
  const tree = new Map([
    [".reproin_provenance.tsv", new Blob([`StudyInstanceUID\tSeriesNumber\tProtocolName\tSeriesDescription\tStudyDescription\tOutputStem\tPatientAge\tPatientSex\tStudyDate\tStudyTime\tPatientID\n${uid}\t5\tZqlast_brain\tT1 MPRAGE\tZqstudydesc\tUnknown/5_Zqlast_brain\t067Y\tF\t20170823\t131415\tZQPID7719\n`])],
    ["dataset_description.json", new Blob([JSON.stringify({ Name: "Study", BIDSVersion: "1.9.0" })])],
    ["participants.json", new Blob([JSON.stringify({ age: { Description: "Age" } })])],
    ["participants.tsv", new Blob(["participant_id\tage\tsex\tgroup\nsub-zqpid7719\t67\tF\tcontrol\n"])],
    ["README", new Blob(["Imported sub-zqpid7719/ses-20170823T131415 and Unknown/5_Zqlast_brain.nii.gz\n"])],
    [".bidsignore", new Blob(["Unknown/5_Zqlast_brain.nii.gz\n"])],
    ["sub-zqpid7719/ses-20170823T131415/anat/sub-zqpid7719_ses-20170823T131415_T1w.json", new Blob([sidecar])],
    ["sub-zqpid7719/ses-20170823T131415/anat/sub-zqpid7719_ses-20170823T131415_T1w.nii.gz", new Blob(["nifti"])],
    ["sub-zqpid7719/ses-20170823T131415/fmap/sub-zqpid7719_ses-20170823T131415_epi.json", new Blob(["{corrupt json ZQPID7719"])],
    ["sub-zqpid7719/ses-20170823T131415/sub-zqpid7719_ses-20170823T131415_scans.tsv", new Blob(["filename\tacq_time\toperator\trandstr\nanat/sub-zqpid7719_ses-20170823T131415_T1w.nii.gz\t1925-01-01T13:45:27\tZqoper\tABCD1234\n"])],
    ["Unknown/5_Zqlast_brain.nii.gz", new Blob(["nifti2"])],
  ]);

  // Default anonymization (no typed subject/session): neutral sub-01/ses-01 everywhere.
  const { files: anonymized, unreadableSidecars, redactLogLine } = await anonymizeBidsTree(tree);
  assert.equal(anonymized.has(".reproin_provenance.tsv"), false);
  assert.equal(hasBidsSubject(anonymized), true);
  assert.equal(hasBidsSubject(new Map([["Unknown/series-01.nii.gz", new Blob(["x"])]])), false);
  assert.equal(hasBidsSubject(new Map([["derivatives/scanner/sub-01_scout.nii.gz", new Blob(["x"])]])), false);
  assert.deepEqual(unreadableSidecars, ["sub-01/ses-01/fmap/sub-01_ses-01_epi.json"]);
  assert.equal(anonymized.has("sub-01/ses-01/anat/sub-01_ses-01_T1w.json"), true);
  assert.equal(anonymized.has("Unknown/series-01.nii.gz"), true);

  const savedSidecar = JSON.parse(await anonymized.get("sub-01/ses-01/anat/sub-01_ses-01_T1w.json").text());
  assert.deepEqual(savedSidecar, {
    Modality: "MR",
    RepetitionTime: 2.3,
    EchoTime: 0.00298,
    IntendedFor: ["ses-01/anat/sub-01_ses-01_T1w.nii.gz"],
  });
  assert.equal(savedSidecar.CMRRMeasurementUUID, undefined);
  assert.equal(savedSidecar.WipMemBlock, undefined);
  assert.equal(savedSidecar.UnknownVendorSecret, undefined);
  assert.equal(await anonymized.get("sub-01/ses-01/fmap/sub-01_ses-01_epi.json").text(), "{}\n");
  assert.equal(
    await anonymized.get("participants.tsv").text(),
    "participant_id\tage\tsex\tgroup\nsub-01\tn/a\tn/a\tcontrol\n",
  );
  assert.equal(
    await anonymized.get("sub-01/ses-01/sub-01_ses-01_scans.tsv").text(),
    "filename\tacq_time\toperator\trandstr\nanat/sub-01_ses-01_T1w.nii.gz\tn/a\tn/a\tn/a\n",
  );

  // Exhaustive leak check across EVERY output path and EVERY file's bytes.
  const forbidden = [
    "zqpid7719", "zqlast", "zqhospital", "zqoper", "zqstudydesc", "zqprivate999",
    "20170823", "2017-08-23", "131415", "134527", "13:45:27", "abcd1234",
    uid, cmrrUuid, "yamada", "\u001b",
  ];
  for (const [path, blob] of anonymized) {
    const pathLower = path.toLowerCase();
    const contentLower = (await blob.text()).toLowerCase();
    for (const needle of forbidden) {
      assert.equal(pathLower.includes(needle), false, `path ${path} leaked ${needle}`);
      assert.equal(contentLower.includes(needle), false, `file ${path} leaked ${needle}`);
    }
  }

  // Typed subject/session labels are honored when provided.
  const typed = await anonymizeBidsTree(tree, { subject: "pilotA", session: "baseline" });
  assert.equal(typed.files.has("sub-pilotA/ses-baseline/anat/sub-pilotA_ses-baseline_T1w.nii.gz"), true);
  assert.match(await typed.files.get("participants.tsv").text(), /sub-pilotA\tn\/a\tn\/a\tcontrol/);

  // Console log redaction removes real UIDs, UUIDs, raw subject/session paths, and provenance secrets.
  const redacted = redactLogLine(
    `Convert 12 DICOM SeriesInstanceUID ${uid} ${cmrrUuid} as /output/sub-zqpid7719/ses-20170823T131415/anat/sub-zqpid7719_ses-20170823T131415_T1w (ZQPID7719 20170823)`,
  );
  assert.match(redacted, /sub-01\/ses-01/);
  assert.match(redacted, /\(anonymized\)/);
  for (const needle of [uid, cmrrUuid, "zqpid7719", "20170823", "131415"]) {
    assert.equal(redacted.toLowerCase().includes(needle), false, `log leaked ${needle}`);
  }
});

test("formatConversionError maps WebAssembly traps to a readable message and keeps normal errors", () => {
  const mapped = formatConversionError(new Error("function signature mismatch"));
  assert.match(mapped, /could not decode this DICOM file/i);
  assert.doesNotMatch(mapped, /function signature mismatch/);
  assert.equal(formatConversionError(new Error("No DICOM files found")), "No DICOM files found");
});
