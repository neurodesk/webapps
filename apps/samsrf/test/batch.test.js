import { test } from "node:test";
import assert from "node:assert/strict";
import { pairHemisphereRuns } from "@neurodesk/samsrf/bilateral";
import { buildModel } from "../src/models.js";
import { emptyInputs } from "../src/inputs.js";
import {
  createManualBatchJob,
  describeBatchJob,
  isIgnoredBatchPath,
  isMultiParticipantBatch,
  jobInputSignature,
  planBatch,
  renameForCombinedSession,
  revalidateBatchJobs,
} from "../src/batch.js";

function fakeFile(relPath, content = "x", sizeOverride = null) {
  const name = relPath.split("/").pop();
  const body = typeof content === "string" ? new TextEncoder().encode(content) : content;
  const file = new File([body], name, { type: "application/octet-stream", lastModified: 1700000000000 });
  Object.defineProperty(file, "webkitRelativePath", { value: relPath, configurable: true });
  if (sizeOverride !== null) {
    Object.defineProperty(file, "size", { value: sizeOverride, configurable: true });
  }
  return file;
}

test("planBatch discovers flat, multi-session (1/2/3 ses), and BIDS-like layouts while ignoring sidecars and outputs", () => {
  const model = buildModel("gaussian");
  const files = [
    // Study-level shared files & BIDS metadata that must be ignored
    fakeFile("study/dataset_description.json", "{}"),
    fakeFile("study/participants.tsv", "participant_id\n"),
    fakeFile("study/README.md", "# Study"),
    fakeFile("study/.DS_Store", ""),
    fakeFile("study/aps_Bars.mat", "aps"),
    fakeFile("study/model.json", JSON.stringify(model)),
    fakeFile("study/derivatives/old/sub-01/lh_old.gii", "ignored"),
    // sub-01: 1 unsessioned participant with BIDS func/anat + sourcedata freesurfer + sidecar + old output
    fakeFile("study/sub-01/func/lh_run1.gii", "r1"),
    fakeFile("study/sub-01/func/sub-01_task-prf_run-01_bold.json", "{}"),
    fakeFile("study/sub-01/func/lh_pRF_Gaussian_r^2.gii", "old-output"),
    fakeFile("study/sub-01/anat/sub-01_T1w.nii.gz", "anat"),
    fakeFile("study/sourcedata/freesurfer/sub-01/surf/lh.inflated", "surf1"),
    fakeFile("study/sourcedata/freesurfer/sub-01/label/lh.V1.label", "roi1"),
    // sub-02: 2 sessions
    fakeFile("study/sub-02/ses-01/func/lh_run1.gii", "s2-1"),
    fakeFile("study/sub-02/ses-02/func/lh_run2.gii", "s2-2"),
    fakeFile("study/sub-02/surf/lh.inflated", "surf2"),
    // sub-03: 3 sessions
    fakeFile("study/sub-03/ses-01/lh_run1.gii", "s3-1"),
    fakeFile("study/sub-03/ses-02/lh_run1.gii", "s3-2"),
    fakeFile("study/sub-03/ses-03/lh_run1.gii", "s3-3"),
  ];

  assert.equal(isMultiParticipantBatch(files), true);

  // Per-session mode (default): 1 + 2 + 3 = 6 jobs
  const perSes = planBatch(files, { sessionMode: "per-session", analysis: "prf", model });
  assert.equal(perSes.hasSessions, true);
  assert.equal(perSes.participantCount, 3);
  assert.equal(perSes.studyModelFile?.name, "model.json");
  assert.deepEqual(perSes.jobs.map((j) => j.id), [
    "sub-01",
    "sub-02_ses-01",
    "sub-02_ses-02",
    "sub-03_ses-01",
    "sub-03_ses-02",
    "sub-03_ses-03",
  ]);
  for (const job of perSes.jobs) {
    assert.equal(job.status, "queued", `${job.id}: ${job.problems.join("; ")}`);
    assert.equal(job.inputs.apertures?.name, "aps_Bars.mat");
    assert.equal(job.sources.apertures, "study");
  }
  // sub-01 inherited FreeSurfer surface & ROI from sourcedata/freesurfer/sub-01
  assert.equal(perSes.jobs[0].inputs.surfaces.inflated?.name, "lh.inflated");
  assert.equal(perSes.jobs[0].inputs.roi?.name, "lh.V1.label");
  assert.equal(perSes.jobs[1].inputs.surfaces.inflated?.name, "lh.inflated");

  // Combine-sessions mode: 3 participant jobs, sub-03 pools all 3 sessions with collision-safe names
  const combined = planBatch(files, { sessionMode: "combine-sessions", analysis: "prf", model });
  assert.deepEqual(combined.jobs.map((j) => j.id), ["sub-01", "sub-02", "sub-03"]);
  assert.equal(combined.jobs[0].inputs.runs.length, 1);
  assert.equal(combined.jobs[1].inputs.runs.length, 2);
  assert.equal(combined.jobs[2].inputs.runs.length, 3);
  assert.equal(combined.jobs[2].renamed.length, 3);
  assert.equal(new Set(combined.jobs[2].inputs.runs.map((f) => f.name)).size, 3);
  assert.ok(describeBatchJob(combined.jobs[2]).includes("3 runs"));
});

test("planBatch supports non-BIDS participant and multi-session folders, run filters, and Data fallback", () => {
  const model = buildModel("gaussian");
  const files = [
    fakeFile("cohort/P01/day1/lh_task-prf_run1.gii", "a"),
    fakeFile("cohort/P01/day1/lh_task-rest_run1.gii", "rest"),
    fakeFile("cohort/P01/day2/lh_task-prf_run1.gii", "b"),
    fakeFile("cohort/P02/lh_task-prf_run1.gii", "c"),
  ];
  // No apertures in folder -> initially blocked, then resolved via revalidateBatchJobs once Data provides apertures.
  const planned = planBatch(files, { sessionMode: "per-session", runFilter: "task-prf", analysis: "prf", model });
  assert.deepEqual(planned.jobs.map((j) => j.id), ["P01_day1", "P01_day2", "P02"]);
  assert.equal(planned.jobs[0].inputs.runs.length, 1, "rest run filtered out");
  assert.equal(planned.jobs[0].status, "blocked");
  assert.match(planned.jobs[0].problems[0], /apertures/i);

  const dataInputs = { ...emptyInputs(), apertures: fakeFile("aps_Bars.mat", "aps") };
  const revalidated = revalidateBatchJobs(planned.jobs, { analysis: "prf", model, dataInputs });
  for (const job of revalidated) {
    assert.equal(job.status, "queued");
    assert.equal(job.inputs.apertures?.name, "aps_Bars.mat");
    assert.equal(job.sources.apertures, "data");
  }
});

test("combined bilateral sessions pair strictly within each session and reject missing RH or differing apertures", async () => {
  const model = buildModel("gaussian");
  // Identical basenames across ses-01 and ses-02 with distinguishable payloads, shuffled order
  const bilateralFiles = [
    fakeFile("study/aps_Bars.mat", "aps"),
    fakeFile("study/sub-01/ses-02/rh_run1.gii", "s2-rh"),
    fakeFile("study/sub-01/ses-01/lh_run1.gii", "s1-lh"),
    fakeFile("study/sub-01/ses-02/lh_run1.gii", "s2-lh"),
    fakeFile("study/sub-01/ses-01/rh_run1.gii", "s1-rh"),
    // BIDS hemi-L / hemi-R naming in sub-02
    fakeFile("study/sub-02/ses-01/sub-02_hemi-R_bold.func.gii", "b1-rh"),
    fakeFile("study/sub-02/ses-01/sub-02_hemi-L_bold.func.gii", "b1-lh"),
    fakeFile("study/sub-02/ses-02/sub-02_hemi-L_bold.func.gii", "b2-lh"),
    fakeFile("study/sub-02/ses-02/sub-02_hemi-R_bold.func.gii", "b2-rh"),
  ];
  const combined = planBatch(bilateralFiles, { sessionMode: "combine-sessions", analysis: "prf", model });
  assert.equal(combined.jobs.length, 2);

  for (const job of combined.jobs) {
    assert.equal(job.status, "queued", `${job.id}: ${job.problems.join("; ")}`);
    // Engine re-runs pairHemisphereRuns: verify exact 1:1 pairing and payload preservation.
    const paired = pairHemisphereRuns(job.inputs.runs, job.inputs.partner.runs);
    assert.equal(paired.lh.length, 2);
    assert.equal(paired.rh.length, 2);
    if (job.id === "sub-01") {
      assert.equal(await paired.lh[0].text(), "s1-lh");
      assert.equal(await paired.rh[0].text(), "s1-rh");
      assert.equal(await paired.lh[1].text(), "s2-lh");
      assert.equal(await paired.rh[1].text(), "s2-rh");
    } else {
      assert.equal(await paired.lh[0].text(), "b1-lh");
      assert.equal(await paired.rh[0].text(), "b1-rh");
      assert.equal(await paired.lh[1].text(), "b2-lh");
      assert.equal(await paired.rh[1].text(), "b2-rh");
    }
  }

  // Removing ses-01 RH must block sub-01 rather than stealing ses-02 RH.
  const missingRh = bilateralFiles.filter((f) => f.webkitRelativePath !== "study/sub-01/ses-01/rh_run1.gii");
  const badPair = planBatch(missingRh, { sessionMode: "combine-sessions", analysis: "prf", model });
  assert.equal(badPair.jobs[0].status, "blocked");
  assert.match(badPair.jobs[0].problems.join(" "), /hemisphere/i);

  // Differing apertures across sessions blocks combine-sessions, succeeds per-session.
  const diffAps = [
    fakeFile("study/sub-01/ses-01/lh_run1.gii", "r1"),
    fakeFile("study/sub-01/ses-01/aps_A.mat", "aaa"),
    fakeFile("study/sub-01/ses-02/lh_run1.gii", "r2"),
    fakeFile("study/sub-01/ses-02/aps_B.mat", "bbbb"),
  ];
  const combDiff = planBatch(diffAps, { sessionMode: "combine-sessions", analysis: "prf", model });
  assert.equal(combDiff.jobs[0].status, "blocked");
  assert.match(combDiff.jobs[0].problems.join(" "), /Sessions differ in apertures/);
  const perDiff = planBatch(diffAps, { sessionMode: "per-session", analysis: "prf", model });
  assert.equal(perDiff.jobs[0].status, "queued");
  assert.equal(perDiff.jobs[1].status, "queued");
});

test("single participant is not auto-routed as batch, per-job sort errors are isolated, and manual snapshots stay isolated", () => {
  const model = buildModel("gaussian");
  const singleSub = [
    fakeFile("sub-01/aps_Bars.mat", "aps"),
    fakeFile("sub-01/ses-01/lh_run1.gii", "r1"),
    fakeFile("sub-01/ses-02/lh_run2.gii", "r2"),
  ];
  assert.equal(isMultiParticipantBatch(singleSub), false);

  // Ambiguous ROI inside sub-02 blocks only sub-02, not sub-01.
  const oneBad = [
    fakeFile("study/aps_Bars.mat", "aps"),
    fakeFile("study/sub-01/lh_run1.gii", "r1"),
    fakeFile("study/sub-02/lh_run1.gii", "r2"),
    fakeFile("study/sub-02/lh.V1.label", "l1"),
    fakeFile("study/sub-02/lh.V2.label", "l2"),
  ];
  const planned = planBatch(oneBad, { analysis: "prf", model });
  assert.equal(planned.jobs[0].status, "queued");
  assert.equal(planned.jobs[1].status, "blocked");
  assert.match(planned.jobs[1].problems.join(" "), /ambiguous/i);

  // Manual snapshot is isolated from later mutations of inputs.
  const liveInputs = {
    ...emptyInputs(),
    runs: [fakeFile("sub-09/lh_run1.gii", "r9")],
    apertures: fakeFile("aps_Bars.mat", "aps"),
  };
  const manual = createManualBatchJob(liveInputs, { analysis: "prf", model });
  assert.equal(manual.id, "sub-09");
  assert.equal(manual.status, "queued");
  liveInputs.runs.push(fakeFile("sub-09/lh_run2.gii", "r9b"));
  liveInputs.apertures = null;
  assert.equal(manual.inputs.runs.length, 1);
  assert.equal(manual.inputs.apertures?.name, "aps_Bars.mat");

  // renameForCombinedSession preserves volumetric extension cleanly.
  const volRenamed = renameForCombinedSession(fakeFile("sub-01/ses-01/bold.nii.gz", "nii"), 0, 0);
  assert.equal(volRenamed.name, "s01_r001_bold.nii.gz");
});

test("batch signatures survive rediscovery but invalidate results for a changed run", () => {
  const model = buildModel("gaussian");
  function signature(content, hash, reverse = false) {
    const run = fakeFile("study/sub-01/lh_run1.gii", content);
    const files = [fakeFile("study/aps_Bars.mat", "aps"), run];
    const { jobs } = planBatch(reverse ? files.reverse() : files, { analysis: "prf", model });
    assert.equal(jobs[0].status, "queued");
    return jobInputSignature(jobs[0], hash ? new Map([[run, hash]]) : null);
  }

  // Paths and modification times stay fixed, including for new File instances.
  assert.equal(signature("r1", "hash-a"), signature("r1", "hash-a", true));
  assert.notEqual(signature("r1"), signature("longer run"));
  assert.notEqual(signature("r1", "hash-a"), signature("r2", "hash-b"));
});

test("review regressions: equal-sized distinct aux files, single-subject subfolders, root-prefixed provenance, runFilter before session inference, and per-file niftiErrors", () => {
  const model = buildModel("gaussian");

  // 1. Combine-sessions blocks distinct equal-sized per-session apertures unless SHA-256 hashes match.
  const aps1 = fakeFile("study/sub-01/ses-01/aps_Bars.mat", "AAAA");
  const aps2 = fakeFile("study/sub-01/ses-02/aps_Bars.mat", "BBBB");
  const equalSizeFiles = [
    fakeFile("study/sub-01/ses-01/lh_run1.gii", "r1"),
    aps1,
    fakeFile("study/sub-01/ses-02/lh_run1.gii", "r2"),
    aps2,
  ];
  const unhashed = planBatch(equalSizeFiles, { sessionMode: "combine-sessions", analysis: "prf", model });
  assert.equal(unhashed.jobs[0].status, "blocked");
  assert.match(unhashed.jobs[0].problems.join(" "), /Sessions differ in apertures/);

  const diffHashes = new Map([[aps1, "hash-a"], [aps2, "hash-b"]]);
  const hashedDiff = planBatch(equalSizeFiles, { sessionMode: "combine-sessions", analysis: "prf", model, fileHashes: diffHashes });
  assert.equal(hashedDiff.jobs[0].status, "blocked");

  const sameHashes = new Map([[aps1, "hash-same"], [aps2, "hash-same"]]);
  const hashedSame = planBatch(equalSizeFiles, { sessionMode: "combine-sessions", analysis: "prf", model, fileHashes: sameHashes });
  assert.equal(hashedSame.jobs[0].status, "queued");
  assert.equal(hashedSame.jobs[0].inputs.runs.length, 2);

  // 2. Single-subject folders with lh/rh or run1/run2 subfolders are NOT auto-routed as multi-participant batch.
  const singleBilateralSubdirs = [
    fakeFile("X001/aps_Bars.mat", "aps"),
    fakeFile("X001/lh/lh_run1.gii", "l1"),
    fakeFile("X001/rh/rh_run1.gii", "r1"),
  ];
  assert.equal(isMultiParticipantBatch(singleBilateralSubdirs), false);

  const singleRunSubdirs = [
    fakeFile("X001/aps_Bars.mat", "aps"),
    fakeFile("X001/run1/lh_run1.gii", "r1"),
    fakeFile("X001/run2/lh_run2.gii", "r2"),
  ];
  assert.equal(isMultiParticipantBatch(singleRunSubdirs), false);

  // Explicit sub-* participants DO auto-route as batch.
  const twoExplicitSubs = [
    fakeFile("study/aps_Bars.mat", "aps"),
    fakeFile("study/sub-01/lh_run1.gii", "r1"),
    fakeFile("study/sub-02/lh_run1.gii", "r2"),
  ];
  assert.equal(isMultiParticipantBatch(twoExplicitSubs), true);

  // 3. Root-prefixed provenanceResultNamesByDir excludes custom outputs & companion model sidecars.
  const customOutFiles = [
    fakeFile("study/aps_Bars.mat", "aps"),
    fakeFile("study/sub-01/lh_run1.gii", "r1"),
    fakeFile("study/sub-01/lh_CustomFit_customparam.gii", "out"),
    fakeFile("study/sub-01/lh_CustomFit_model.json", '{"Name":"CustomFit"}'),
    fakeFile("study/sub-01/lh_CustomFit_provenance.json", "{}"),
  ];
  const provByDir = new Map([
    ["study/sub-01", new Set(["lh_CustomFit_customparam.gii", "lh_CustomFit_model.json", "lh_CustomFit_provenance.json"])],
  ]);
  const customPlan = planBatch(customOutFiles, { analysis: "prf", model, provenanceResultNamesByDir: provByDir });
  assert.equal(customPlan.jobs.length, 1);
  assert.equal(customPlan.jobs[0].status, "queued");
  assert.deepEqual(customPlan.jobs[0].inputs.runs.map((f) => f.name), ["lh_run1.gii"]);
  assert.equal(customPlan.studyModelFile, null);

  // 4. Non-BIDS 2-day session boundaries stay intact when runFilter removes day-2 runs.
  const nonBidsTwoDay = [
    fakeFile("study/P01/day1/lh_task-prf_run1.gii", "r1"),
    fakeFile("study/P01/day1/aps_Day1.mat", "a1"),
    fakeFile("study/P01/day2/lh_task-other_run1.gii", "r2"),
    fakeFile("study/P01/day2/aps_Day2.mat", "a2"),
  ];
  const filteredPlan = planBatch(nonBidsTwoDay, { analysis: "prf", model, runFilter: "task-prf" });
  assert.equal(filteredPlan.jobs.length, 1);
  assert.equal(filteredPlan.jobs[0].id, "P01_day1");
  assert.equal(filteredPlan.jobs[0].inputs.apertures?.name, "aps_Day1.mat");
  assert.equal(filteredPlan.jobs[0].status, "queued");

  // 5. Per-file niftiErrors block only the owning participant while healthy participants stay queued.
  const badNii = fakeFile("study/sub-02/func/sub-02_bold.nii.gz", "corrupt");
  const niftiErrPlan = planBatch([
    fakeFile("study/aps_Bars.mat", "aps"),
    fakeFile("study/sub-01/lh_run1.gii", "r1"),
    fakeFile("study/derivatives/corrupt.nii.gz", "ignored"),
    badNii,
  ], {
    analysis: "prf",
    model,
    niftiErrors: new Map([[badNii, "sub-02_bold.nii.gz: corrupt header"]]),
  });
  assert.equal(isIgnoredBatchPath("study/derivatives/corrupt.nii.gz"), true);
  assert.equal(isIgnoredBatchPath("study/sourcedata/freesurfer/sub-01/lh.inflated"), false);
  assert.equal(isIgnoredBatchPath("study/sourcedata/raw/sub-01.nii.gz"), true);
  assert.equal(niftiErrPlan.jobs.length, 2);
  assert.equal(niftiErrPlan.jobs[0].id, "sub-01");
  assert.equal(niftiErrPlan.jobs[0].status, "queued");
  assert.equal(niftiErrPlan.jobs[1].id, "sub-02");
  assert.equal(niftiErrPlan.jobs[1].status, "blocked");
  assert.match(niftiErrPlan.jobs[1].problems.join(" "), /corrupt header/);

  // 6. Model names with path separators or leading dot block jobs.
  const badModelPlan = planBatch(twoExplicitSubs, { analysis: "prf", model: { ...model, Name: "../evil" } });
  assert.equal(badModelPlan.jobs[0].status, "blocked");
  assert.match(badModelPlan.jobs[0].problems.join(" "), /path separators/i);
  const dotModelPlan = planBatch(twoExplicitSubs, { analysis: "prf", model: { ...model, Name: ".hidden" } });
  assert.equal(dotModelPlan.jobs[0].status, "blocked");
  assert.match(dotModelPlan.jobs[0].problems.join(" "), /dot/i);

  // 7. Selecting derivatives/ itself keeps it ignored even after root stripping.
  const derivRootPlan = planBatch([
    fakeFile("derivatives/aps_Bars.mat", "aps"),
    fakeFile("derivatives/sub-01/lh_run1.gii", "r1"),
    fakeFile("derivatives/sub-02/lh_run1.gii", "r2"),
  ], { analysis: "prf", model });
  assert.equal(derivRootPlan.jobs.length, 0);

  // 8. Orphaned hemisphere-prefixed *_model.json sidecars are never picked up as studyModelFile.
  const orphanModelFile = fakeFile("study/sub-01/lh_OldFit_model.json", '{"Name":"OldFit","Prf_Function":"x"}');
  const orphanPlan = planBatch([
    fakeFile("study/aps_Bars.mat", "aps"),
    fakeFile("study/sub-01/lh_run1.gii", "r1"),
    orphanModelFile,
  ], { analysis: "prf", model, modelFiles: new Set([orphanModelFile]) });
  assert.equal(orphanPlan.studyModelFile, null);
});
