import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { parseNiftiHeader } from "@neurodesk/webapp-components/file-io/nifti";
import {
  anonymizeBidsTree,
  conversionOptions,
  createAnonymizedLogRedactor,
  formatConversionError,
  hasBidsSubject,
  resultRows,
  selectInitialPreviewRow,
  shortLabel,
} from "../src/config.js";

function makeNiftiGz({ descrip = "", auxFile = "", dbName = "", intentName = "", extensionText = "" } = {}) {
  const voxOffset = extensionText ? 368 : 352;
  const voxels = new Uint8Array([11, 22, 33, 44, 55, 66, 77, 88]);
  const bytes = new Uint8Array(voxOffset + voxels.length);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  view.setInt16(40, 3, true);
  view.setInt16(42, 2, true);
  view.setInt16(44, 2, true);
  view.setInt16(46, 2, true);
  view.setInt16(70, 2, true); // DT_UINT8
  view.setInt16(72, 8, true);
  view.setFloat32(80, 1.5, true);
  view.setFloat32(84, 1.5, true);
  view.setFloat32(88, 2.0, true);
  view.setFloat32(108, voxOffset, true);
  view.setFloat32(112, 1, true);
  view.setInt16(254, 1, true); // sform_code
  view.setFloat32(280, 1.5, true);
  view.setFloat32(296, 1.5, true);
  view.setFloat32(312, 2.0, true);
  bytes.set(Buffer.from("n+1\0", "ascii"), 344);
  if (dbName) bytes.set(Buffer.from(dbName, "latin1").subarray(0, 18), 14);
  if (descrip) bytes.set(Buffer.from(descrip, "latin1").subarray(0, 80), 148);
  if (auxFile) bytes.set(Buffer.from(auxFile, "latin1").subarray(0, 24), 228);
  if (intentName) bytes.set(Buffer.from(intentName, "latin1").subarray(0, 16), 328);
  if (extensionText) {
    bytes[348] = 1;
    bytes.set(Buffer.from(extensionText, "latin1").subarray(0, voxOffset - 352), 352);
  }
  bytes.set(voxels, voxOffset);
  return { raw: bytes, gz: gzipSync(bytes), voxOffset, voxels };
}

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
  const nifti1 = makeNiftiGz({
    descrip: "TE=3;Time=134527.250",
    auxFile: "Zqimgcomment",
    dbName: "ZQPID7719",
    intentName: "Zqlast",
    extensionText: "Zqextsecret",
  });
  const nifti2 = makeNiftiGz({ descrip: "TE=2.3;Time=131415.000", auxFile: "Zqimgcomment" });
  const tree = new Map([
    [".reproin_provenance.tsv", new Blob([`StudyInstanceUID\tSeriesNumber\tProtocolName\tSeriesDescription\tStudyDescription\tOutputStem\tPatientAge\tPatientSex\tStudyDate\tStudyTime\tPatientID\n${uid}\t5\tZqlast_brain\tT1 MPRAGE\tZqstudydesc\tUnknown/5_Zqlast_brain\t067Y\tF\t20170823\t131415\tZQPID7719\n`])],
    ["dataset_description.json", new Blob([JSON.stringify({ Name: "Study", BIDSVersion: "1.9.0" })])],
    ["participants.json", new Blob([JSON.stringify({ age: { Description: "Age" } })])],
    ["participants.tsv", new Blob(["participant_id\tage\tsex\tgroup\nsub-zqpid7719\t67\tF\tcontrol\n"])],
    ["README", new Blob(["Imported sub-zqpid7719/ses-20170823T131415 and Unknown/5_Zqlast_brain.nii.gz\n"])],
    [".bidsignore", new Blob(["Unknown/5_Zqlast_brain.nii.gz\n"])],
    ["sub-zqpid7719/ses-20170823T131415/anat/sub-zqpid7719_ses-20170823T131415_T1w.json", new Blob([sidecar])],
    ["sub-zqpid7719/ses-20170823T131415/anat/sub-zqpid7719_ses-20170823T131415_T1w.nii.gz", new Blob([nifti1.gz])],
    ["sub-zqpid7719/ses-20170823T131415/fmap/sub-zqpid7719_ses-20170823T131415_epi.json", new Blob(["{corrupt json ZQPID7719"])],
    ["sub-zqpid7719/ses-20170823T131415/sub-zqpid7719_ses-20170823T131415_scans.tsv", new Blob(["filename\tacq_time\toperator\trandstr\nanat/sub-zqpid7719_ses-20170823T131415_T1w.nii.gz\t1925-01-01T13:45:27\tZqoper\tABCD1234\n"])],
    ["Unknown/5_Zqlast_brain.nii.gz", new Blob([nifti2.gz])],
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

  // Decompressed NIfTI keeps identical geometry, affine and voxels while zeroing all header text & extensions.
  const scrubbedGz = Buffer.from(await anonymized.get("sub-01/ses-01/anat/sub-01_ses-01_T1w.nii.gz").arrayBuffer());
  const scrubbedNii = gunzipSync(scrubbedGz);
  assert.deepEqual([...scrubbedNii.subarray(nifti1.voxOffset)], [...nifti1.voxels]);
  assert.deepEqual(parseNiftiHeader(scrubbedNii).affine, parseNiftiHeader(nifti1.raw).affine);
  assert.deepEqual(parseNiftiHeader(scrubbedNii).dims, parseNiftiHeader(nifti1.raw).dims);
  assert.equal(scrubbedNii.subarray(4, 39).every((b) => b === 0), true);
  assert.equal(scrubbedNii.subarray(148, 252).every((b) => b === 0), true);
  assert.equal(scrubbedNii.subarray(328, 344).every((b) => b === 0), true);
  assert.equal(scrubbedNii.subarray(348, nifti1.voxOffset).every((b) => b === 0), true);

  // Exhaustive leak check across EVERY output path and EVERY decompressed file's bytes (including .nii.gz).
  const forbidden = [
    "zqpid7719", "zqlast", "zqhospital", "zqoper", "zqstudydesc", "zqprivate999",
    "zqimgcomment", "zqextsecret",
    "20170823", "2017-08-23", "131415", "134527", "13:45:27", "abcd1234",
    uid, cmrrUuid, "yamada", "\u001b",
  ];
  for (const [path, blob] of anonymized) {
    const pathLower = path.toLowerCase();
    const rawBytes = Buffer.from(await blob.arrayBuffer());
    const contentLower = (path.endsWith(".gz") ? gunzipSync(rawBytes) : rawBytes).toString("latin1").toLowerCase();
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

test("anonymizeBidsTree strips provenance IDs and dates from free-text entities with collision disambiguation, preserves short IDs with warnings, rewrites Unknown stems first, and redacts input filenames in logs", async () => {
  const niftiA = makeNiftiGz({ descrip: "TE=3;Time=134527.250" });
  const niftiB = makeNiftiGz({ descrip: "TE=4;Time=134527.250" });
  const niftiDwi = makeNiftiGz({ descrip: "TE=70;Time=134527.250" });
  const niftiUnk = makeNiftiGz({ descrip: "TE=2;Time=134527.250" });

  // Case 1: PatientID=PAT1234 and StudyDate=20220805 inside acq- entities, causing a collision
  // between acq-PAT1234 and acq-20220805, plus companion bval/bvec, scans.tsv, IntendedFor,
  // and an Unknown/ file containing both sub-pat1234 and the study date 20220805.
  const tree = new Map([
    [".reproin_provenance.tsv", new Blob([
      "StudyInstanceUID\tPatientID\tStudyDate\tStudyTime\tProtocolName\tOutputStem\n"
      + "1.2.840.9999.100\tPAT1234\t20220805\t134527\tanat-T1w_acq-PAT1234\tsub-PAT1234_acq-PAT1234_T1w\n"
      + "1.2.840.9999.100\tPAT1234\t20220805\t134527\tanat-T1w_acq-20220805\tsub-PAT1234_acq-20220805_T1w\n",
    ])],
    ["sub-PAT1234/anat/sub-PAT1234_acq-PAT1234_run-01_T1w.nii.gz", new Blob([niftiA.gz])],
    ["sub-PAT1234/anat/sub-PAT1234_acq-PAT1234_run-01_T1w.json", new Blob([JSON.stringify({ Modality: "MR", RepetitionTime: 2.3 })])],
    ["sub-PAT1234/anat/sub-PAT1234_acq-20220805_run-01_T1w.nii.gz", new Blob([niftiB.gz])],
    ["sub-PAT1234/anat/sub-PAT1234_acq-20220805_run-01_T1w.json", new Blob([JSON.stringify({ Modality: "MR", RepetitionTime: 2.5 })])],
    ["sub-PAT1234/dwi/sub-PAT1234_acq-dir20220805_dwi.nii.gz", new Blob([niftiDwi.gz])],
    ["sub-PAT1234/dwi/sub-PAT1234_acq-dir20220805_dwi.json", new Blob([JSON.stringify({ Modality: "MR" })])],
    ["sub-PAT1234/dwi/sub-PAT1234_acq-dir20220805_dwi.bval", new Blob(["0 1000\n"])],
    ["sub-PAT1234/dwi/sub-PAT1234_acq-dir20220805_dwi.bvec", new Blob(["0 1\n0 0\n0 0\n"])],
    ["sub-PAT1234/fmap/sub-PAT1234_epi.json", new Blob([JSON.stringify({
      Modality: "MR",
      IntendedFor: [
        "anat/sub-PAT1234_acq-PAT1234_run-01_T1w.nii.gz",
        "anat/sub-PAT1234_acq-20220805_run-01_T1w.nii.gz",
        "dwi/sub-PAT1234_acq-dir20220805_dwi.nii.gz",
      ],
    })])],
    ["sub-PAT1234/sub-PAT1234_scans.tsv", new Blob([
      "filename\tacq_time\n"
      + "anat/sub-PAT1234_acq-PAT1234_run-01_T1w.nii.gz\t2022-08-05T13:45:27\n"
      + "anat/sub-PAT1234_acq-20220805_run-01_T1w.nii.gz\t2022-08-05T13:46:27\n"
      + "dwi/sub-PAT1234_acq-dir20220805_dwi.nii.gz\t2022-08-05T13:47:27\n",
    ])],
    ["Unknown/1_localizer_sub-PAT1234_20220805.nii.gz", new Blob([niftiUnk.gz])],
    ["Unknown/1_localizer_sub-PAT1234_20220805.json", new Blob([JSON.stringify({ Modality: "MR" })])],
    [".bidsignore", new Blob(["Unknown/1_localizer_sub-PAT1234_20220805.nii.gz\nUnknown/1_localizer_sub-PAT1234_20220805.json\n"])],
  ]);

  const res = await anonymizeBidsTree(tree, { inputNames: ["Smith_Alice2.dcm"] });
  assert.deepEqual(res.shortIdWarnings, []);
  // Both colliding T1w scans survive under distinct BIDS names with paired JSONs, and run-01 / T1w stay intact.
  assert.equal(res.files.has("sub-01/anat/sub-01_acq-anon_run-01_T1w.nii.gz"), true);
  assert.equal(res.files.has("sub-01/anat/sub-01_acq-anon_run-01_T1w.json"), true);
  assert.equal(res.files.has("sub-01/anat/sub-01_acq-anon2_run-01_T1w.nii.gz"), true);
  assert.equal(res.files.has("sub-01/anat/sub-01_acq-anon2_run-01_T1w.json"), true);
  // All 4 DWI companions share the exact same rewritten stem.
  for (const ext of [".nii.gz", ".json", ".bval", ".bvec"]) {
    assert.equal(res.files.has(`sub-01/dwi/sub-01_acq-dir_dwi${ext}`), true, `missing dwi${ext}`);
  }
  // Unknown/ stem was rewritten BEFORE sub- rewriting so the date is gone from paths and .bidsignore.
  assert.equal(res.files.has("Unknown/series-01.nii.gz"), true);
  assert.equal(res.files.has("Unknown/series-01.json"), true);
  assert.equal(await res.files.get(".bidsignore").text(), "Unknown/series-01.nii.gz\nUnknown/series-01.json\n");

  const scansText = await res.files.get("sub-01/sub-01_scans.tsv").text();
  assert.match(scansText, /anat\/sub-01_acq-anon_run-01_T1w\.nii\.gz\tn\/a/);
  assert.match(scansText, /anat\/sub-01_acq-anon2_run-01_T1w\.nii\.gz\tn\/a/);
  assert.match(scansText, /dwi\/sub-01_acq-dir_dwi\.nii\.gz\tn\/a/);

  const fmapJson = JSON.parse(await res.files.get("sub-01/fmap/sub-01_epi.json").text());
  assert.deepEqual(fmapJson.IntendedFor, [
    "anat/sub-01_acq-anon2_run-01_T1w.nii.gz",
    "anat/sub-01_acq-anon_run-01_T1w.nii.gz",
    "dwi/sub-01_acq-dir_dwi.nii.gz",
  ]);

  // Verify neither PAT1234 nor 20220805 survives anywhere in paths or decompressed bytes.
  for (const [path, blob] of res.files) {
    const rawBytes = Buffer.from(await blob.arrayBuffer());
    const body = (path.endsWith(".gz") ? gunzipSync(rawBytes) : rawBytes).toString("latin1").toLowerCase();
    for (const needle of ["pat1234", "20220805"]) {
      assert.equal(path.toLowerCase().includes(needle), false, `path ${path} leaked ${needle}`);
      assert.equal(body.includes(needle), false, `file ${path} leaked ${needle}`);
    }
  }

  // Case 2: Short PatientID "01" does not alter run-01 or sub-01, and flags only free-text matches.
  const short01Tree = new Map([
    [".reproin_provenance.tsv", new Blob(["StudyInstanceUID\tPatientID\n1.2.3.4\t01\n"])],
    ["sub-01/anat/sub-01_run-01_T1w.json", new Blob([JSON.stringify({ Modality: "MR" })])],
    ["sub-01/anat/sub-01_acq-scan01_T1w.json", new Blob([JSON.stringify({ Modality: "MR" })])],
  ]);
  const short01 = await anonymizeBidsTree(short01Tree);
  assert.equal(short01.files.has("sub-01/anat/sub-01_run-01_T1w.json"), true);
  assert.equal(short01.files.has("sub-01/anat/sub-01_acq-scan01_T1w.json"), true);
  assert.deepEqual(short01.shortIdWarnings, ["sub-01/anat/sub-01_acq-scan01_T1w.json"]);

  // Case 3: Short PatientID "T1" never alters T1w suffix or acq-T1mprage, and warns only on the free-text entity.
  const shortT1Tree = new Map([
    [".reproin_provenance.tsv", new Blob(["StudyInstanceUID\tPatientID\n1.2.3.5\tT1\n"])],
    ["sub-T1/anat/sub-T1_T1w.json", new Blob([JSON.stringify({ Modality: "MR" })])],
    ["sub-T1/anat/sub-T1_acq-T1mprage_T1w.json", new Blob([JSON.stringify({ Modality: "MR" })])],
  ]);
  const shortT1 = await anonymizeBidsTree(shortT1Tree);
  assert.equal(shortT1.files.has("sub-01/anat/sub-01_T1w.json"), true);
  assert.equal(shortT1.files.has("sub-01/anat/sub-01_acq-T1mprage_T1w.json"), true);
  assert.deepEqual(shortT1.shortIdWarnings, ["sub-01/anat/sub-01_acq-T1mprage_T1w.json"]);

  // Case 4: Both normal and failure-path log redactors scrub /input/<filename> and raw filenames.
  const warnLine = "Warning: File not large enough to store image data: /input/Smith_Alice2.dcm (Smith_Alice2.dcm)";
  const redactedNormal = res.redactLogLine(warnLine);
  assert.equal(redactedNormal.includes("Smith_Alice2"), false, redactedNormal);
  assert.match(redactedNormal, /\/input\/\(anonymized\)/);

  const fallbackRedactor = createAnonymizedLogRedactor({ inputNames: ["Smith_Alice2.dcm"] });
  const redactedFail = fallbackRedactor(`${warnLine} 1.2.840.9999.7719.5`);
  assert.equal(redactedFail.includes("Smith_Alice2"), false, redactedFail);
  assert.equal(redactedFail.includes("1.2.840.9999.7719.5"), false, redactedFail);
  assert.match(redactedFail, /\/input\/\(anonymized\)/);

  // Case 5: 2–3 character PatientIDs are redacted in logs as whole words only without cutting other words.
  const shortLogTree = new Map([
    [".reproin_provenance.tsv", new Blob(["StudyInstanceUID\tPatientID\n1.2.3.9\tAB1\n"])],
    ["sub-AB1/anat/sub-AB1_T1w.json", new Blob([JSON.stringify({ Modality: "MR" })])],
  ]);
  const shortLogRes = await anonymizeBidsTree(shortLogTree);
  assert.equal(shortLogRes.redactLogLine("Patient AB1 study converted"), "Patient (anonymized) study converted");
  assert.equal(shortLogRes.redactLogLine("Series KAB10 and AB1X kept, AB1 removed"), "Series KAB10 and AB1X kept, (anonymized) removed");
  assert.equal(shortLogRes.redactLogLine("Convert sub-AB1/anat/sub-AB1_T1w"), "Convert sub-01/anat/sub-01_T1w");
});

test("anonymizeBidsTree rewrites multi-subject, multi-session, typed and overlapping labels in a single pass so every reference points to an existing file", async () => {
  const nifti = makeNiftiGz({ descrip: "TE=3;Time=134527.250" });

  // Helper: verify every IntendedFor, scans.tsv, participants.tsv and .bidsignore target exists in files.
  const assertAllReferencesResolve = async (files) => {
    const participants = new Set();
    if (files.has("participants.tsv")) {
      const lines = (await files.get("participants.tsv").text()).trim().split(/\r?\n/).slice(1);
      for (const line of lines) participants.add(line.split("\t")[0]);
    }
    for (const [path, blob] of files) {
      const subMatch = /^sub-[^/]+/.exec(path);
      const sesMatch = /^sub-[^/]+\/ses-[^/]+/.exec(path);
      if (path.endsWith("_scans.tsv")) {
        const prefix = sesMatch ? sesMatch[0] : subMatch[0];
        const rows = (await blob.text()).trim().split(/\r?\n/).slice(1);
        for (const row of rows) {
          const target = `${prefix}/${row.split("\t")[0]}`;
          assert.equal(files.has(target), true, `${path} references missing file ${target}`);
        }
      } else if (path.endsWith(".json") && path.includes("/fmap/")) {
        const parsed = JSON.parse(await blob.text());
        const refs = Array.isArray(parsed.IntendedFor)
          ? parsed.IntendedFor
          : parsed.IntendedFor ? [parsed.IntendedFor] : [];
        for (const ref of refs) {
          const target = ref.startsWith("bids::") ? ref.slice("bids::".length) : `${subMatch[0]}/${ref}`;
          assert.equal(files.has(target), true, `${path} IntendedFor references missing file ${target}`);
        }
      } else if (path === ".bidsignore") {
        for (const line of (await blob.text()).trim().split(/\r?\n/).filter(Boolean)) {
          assert.equal(files.has(line), true, `.bidsignore references missing file ${line}`);
        }
      }
      if (subMatch && participants.size) {
        assert.equal(participants.has(subMatch[0]), true, `${subMatch[0]} missing from participants.tsv`);
      }
    }
  };

  // Multi-subject 02, 03, 10 -> 01, 02, 03 (no double-renaming of 03 -> 02 -> 01).
  const multiSubTree = new Map([
    ["participants.tsv", new Blob(["participant_id\tage\tsex\nsub-02\t30\tM\nsub-03\t31\tF\nsub-10\t32\tM\n"])],
    ["README", new Blob(["Subjects sub-02, sub-03, sub-10\n"])],
  ]);
  for (const id of ["02", "03", "10"]) {
    multiSubTree.set(`sub-${id}/anat/sub-${id}_T1w.nii.gz`, new Blob([nifti.gz]));
    multiSubTree.set(`sub-${id}/anat/sub-${id}_T1w.json`, new Blob([JSON.stringify({ Modality: "MR" })]));
    multiSubTree.set(`sub-${id}/fmap/sub-${id}_epi.json`, new Blob([JSON.stringify({
      Modality: "MR",
      IntendedFor: [`anat/sub-${id}_T1w.nii.gz`, `bids::sub-${id}/anat/sub-${id}_T1w.nii.gz`],
    })]));
    multiSubTree.set(`sub-${id}/sub-${id}_scans.tsv`, new Blob([`filename\tacq_time\nanat/sub-${id}_T1w.nii.gz\t2022-08-05T10:00:00\n`]));
  }
  const multiSub = await anonymizeBidsTree(multiSubTree);
  await assertAllReferencesResolve(multiSub.files);
  assert.deepEqual(
    JSON.parse(await multiSub.files.get("sub-02/fmap/sub-02_epi.json").text()).IntendedFor,
    ["anat/sub-02_T1w.nii.gz", "bids::sub-02/anat/sub-02_T1w.nii.gz"],
  );
  assert.match(await multiSub.files.get("sub-03/sub-03_scans.tsv").text(), /^filename\tacq_time\nanat\/sub-03_T1w\.nii\.gz\tn\/a\n$/);
  assert.equal(await multiSub.files.get("README").text(), "Subjects sub-01, sub-02, sub-03\n");

  // Multi-session ses-02, ses-03 -> ses-01, ses-02 (no double-renaming of ses-03 -> ses-02 -> ses-01).
  const multiSesTree = new Map([
    ["participants.tsv", new Blob(["participant_id\tage\nsub-02\t30\n"])],
  ]);
  for (const ses of ["02", "03"]) {
    multiSesTree.set(`sub-02/ses-${ses}/anat/sub-02_ses-${ses}_T1w.nii.gz`, new Blob([nifti.gz]));
    multiSesTree.set(`sub-02/ses-${ses}/fmap/sub-02_ses-${ses}_epi.json`, new Blob([JSON.stringify({
      Modality: "MR",
      IntendedFor: `ses-${ses}/anat/sub-02_ses-${ses}_T1w.nii.gz`,
    })]));
    multiSesTree.set(`sub-02/ses-${ses}/sub-02_ses-${ses}_scans.tsv`, new Blob([`filename\tacq_time\nanat/sub-02_ses-${ses}_T1w.nii.gz\t2022-08-05T10:00:00\n`]));
  }
  const multiSes = await anonymizeBidsTree(multiSesTree);
  await assertAllReferencesResolve(multiSes.files);
  assert.equal(
    JSON.parse(await multiSes.files.get("sub-01/ses-02/fmap/sub-01_ses-02_epi.json").text()).IntendedFor,
    "ses-02/anat/sub-01_ses-02_T1w.nii.gz",
  );
  assert.match(await multiSes.files.get("sub-01/ses-02/sub-01_ses-02_scans.tsv").text(), /anat\/sub-01_ses-02_T1w\.nii\.gz\tn\/a/);

  // Typed subject label and swapping/overlapping labels (raw 02 -> 01, raw A -> 02).
  const swapTree = new Map([
    ["participants.tsv", new Blob(["participant_id\tage\nsub-02\t30\nsub-A\t31\n"])],
    ["sub-02/anat/sub-02_T1w.nii.gz", new Blob([nifti.gz])],
    ["sub-02/fmap/sub-02_epi.json", new Blob([JSON.stringify({ Modality: "MR", IntendedFor: ["anat/sub-02_T1w.nii.gz"] })])],
    ["sub-02/sub-02_scans.tsv", new Blob(["filename\tacq_time\nanat/sub-02_T1w.nii.gz\t2022-08-05T10:00:00\n"])],
    ["sub-A/anat/sub-A_T1w.nii.gz", new Blob([nifti.gz])],
    ["sub-A/fmap/sub-A_epi.json", new Blob([JSON.stringify({ Modality: "MR", IntendedFor: ["anat/sub-A_T1w.nii.gz", "bids::sub-A/anat/sub-A_T1w.nii.gz"] })])],
    ["sub-A/sub-A_scans.tsv", new Blob(["filename\tacq_time\nanat/sub-A_T1w.nii.gz\t2022-08-05T11:00:00\n"])],
  ]);
  const swapDefault = await anonymizeBidsTree(swapTree);
  await assertAllReferencesResolve(swapDefault.files);
  assert.deepEqual(
    JSON.parse(await swapDefault.files.get("sub-02/fmap/sub-02_epi.json").text()).IntendedFor,
    ["anat/sub-02_T1w.nii.gz", "bids::sub-02/anat/sub-02_T1w.nii.gz"],
  );
  const swapTyped = await anonymizeBidsTree(swapTree, { subject: "study" });
  await assertAllReferencesResolve(swapTyped.files);
  assert.deepEqual(
    JSON.parse(await swapTyped.files.get("sub-study02/fmap/sub-study02_epi.json").text()).IntendedFor,
    ["anat/sub-study02_T1w.nii.gz", "bids::sub-study02/anat/sub-study02_T1w.nii.gz"],
  );
});
