import { test } from "node:test";
import assert from "node:assert/strict";
import { unzipSync } from "fflate";
import {
  BATCH_SUMMARY_FILE,
  assembleBatchZip,
  assertSafeOutputFilename,
  createFolderSink,
  createZipSink,
  expectedJobInputRecords,
  runBatch,
} from "../src/batch-run.js";
import { PROVENANCE_FORMAT } from "@neurodesk/samsrf";
import { sha256 } from "@neurodesk/webapp-components/file-io/hash";

function makeFakeJob(id, status = "queued") {
  return {
    id,
    participant: id,
    sessions: [],
    origin: "folder",
    inputs: { runs: [], partner: { runs: [] }, surfaces: {} },
    sources: { runs: "participant" },
    inputPaths: { runs: [`${id}/lh_run1.gii`] },
    renamed: [],
    problems: [],
    status,
    error: null,
    seconds: null,
    outName: null,
    outputs: null,
    losslessSha256: null,
    artifact: null,
  };
}

function fakeOutputFiles(jobId) {
  return [
    new File([new TextEncoder().encode(`map-${jobId}`)], "lh_pRF_r^2.gii", { type: "application/octet-stream" }),
    new File([JSON.stringify({ prefix: "lh_pRF", jobId })], "lh_pRF_provenance.json", { type: "application/json" }),
  ];
}

function createMockDirectoryHandle() {
  const dirs = new Map();
  const files = new Map();
  let failWrites = false;

  const makeFileHandle = (store, name) => ({
    kind: "file",
    name,
    async getFile() {
      const bytes = store.get(name);
      return new File([bytes], name, { type: "application/octet-stream" });
    },
    async createWritable() {
      if (failWrites) throw new Error("Permission denied");
      let buf = new Uint8Array(0);
      return {
        async write(data) {
          if (failWrites) throw new Error("Disk full");
          buf = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data);
        },
        async close() {
          store.set(name, buf);
        },
        async abort() {},
      };
    },
  });

  const makeDirHandle = (store) => ({
    kind: "directory",
    async getFileHandle(name, { create = false } = {}) {
      if (!create && !store.has(name)) throw new Error(`Not found: ${name}`);
      return makeFileHandle(store, name);
    },
    async removeEntry(name) {
      store.delete(name);
    },
    async *entries() {
      for (const name of store.keys()) {
        yield [name, makeFileHandle(store, name)];
      }
    },
  });

  const root = {
    kind: "directory",
    name: "batch-out",
    setFailWrites(flag) { failWrites = flag; },
    _dirs: dirs,
    _files: files,
    async getDirectoryHandle(name, { create = false } = {}) {
      if (!dirs.has(name)) {
        if (!create) throw new Error(`Missing dir ${name}`);
        dirs.set(name, new Map());
      }
      return makeDirHandle(dirs.get(name));
    },
    async getFileHandle(name, { create = false } = {}) {
      if (!create && !files.has(name)) throw new Error(`Missing file ${name}`);
      return makeFileHandle(files, name);
    },
  };
  return root;
}

test("runBatch executes strictly sequentially, isolates failures, and assembles flat batch ZIP with summary", async () => {
  const jobs = [makeFakeJob("sub-01"), makeFakeJob("sub-02"), makeFakeJob("sub-03")];
  let active = 0;
  let maxActive = 0;
  const order = [];
  const sink = createZipSink();

  const outcome = await runBatch(jobs, {
    sink,
    summaryMeta: { appVersion: "0.7.0", analysis: "prf", model: { Name: "pRF_Gaussian" }, normalise: true, average: true },
    runJob: async (job, { onProgress }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(job.id);
      onProgress?.(0.5, "Fitting…");
      await Promise.resolve();
      active -= 1;
      if (job.id === "sub-02") throw new Error("Vertex count mismatch");
      return { files: fakeOutputFiles(job.id), seconds: 1.5, outName: "lh_pRF", lossless: { sha256: `sha-${job.id}` } };
    },
  });

  assert.equal(maxActive, 1, "at most one job runs at a time");
  assert.deepEqual(order, ["sub-01", "sub-02", "sub-03"]);
  assert.equal(outcome.cancelled, false);
  assert.equal(outcome.fatalError, null);
  assert.equal(jobs[0].status, "done");
  assert.equal(jobs[1].status, "failed");
  assert.equal(jobs[1].error, "Vertex count mismatch");
  assert.equal(jobs[2].status, "done");
  assert.equal(outcome.summary.counts.completed, 2);
  assert.equal(outcome.summary.counts.failed, 1);

  // Per-job readJobFiles works for View, and assembleBatchZip writes <jobId>/<file> + batch_summary.json with no nested ZIPs.
  const sub1Files = await sink.readJobFiles(jobs[0]);
  assert.deepEqual(sub1Files.map((f) => f.name).sort(), ["lh_pRF_provenance.json", "lh_pRF_r^2.gii"]);

  const batchZipBlob = await assembleBatchZip(jobs, outcome.summaryText, (job) => sink.readJobFiles(job));
  const entries = unzipSync(new Uint8Array(await batchZipBlob.arrayBuffer()));
  assert.deepEqual(Object.keys(entries).sort(), [
    BATCH_SUMMARY_FILE,
    "sub-01/lh_pRF_provenance.json",
    "sub-01/lh_pRF_r^2.gii",
    "sub-03/lh_pRF_provenance.json",
    "sub-03/lh_pRF_r^2.gii",
  ]);
  const summary = JSON.parse(new TextDecoder().decode(entries[BATCH_SUMMARY_FILE]));
  assert.equal(summary.counts.completed, 2);
  assert.equal(summary.jobs[1].error, "Vertex count mismatch");
});

test("runBatch cancels cleanly and resumes remaining jobs without rerunning completed ones", async () => {
  const jobs = [makeFakeJob("sub-01"), makeFakeJob("sub-02"), makeFakeJob("sub-03")];
  const controller = new AbortController();
  const calls = [];
  const sink = createZipSink();

  const first = await runBatch(jobs, {
    sink,
    signal: controller.signal,
    runJob: async (job, { signal }) => {
      calls.push(job.id);
      if (job.id === "sub-02") {
        controller.abort();
        signal.throwIfAborted();
      }
      return { files: fakeOutputFiles(job.id), seconds: 1.0, outName: "lh_pRF", lossless: { sha256: null } };
    },
  });

  assert.equal(first.cancelled, true);
  assert.equal(jobs[0].status, "done");
  assert.equal(jobs[1].status, "cancelled");
  assert.equal(jobs[2].status, "queued");

  // Resume without rerunning sub-01
  const second = await runBatch(jobs, {
    sink,
    runJob: async (job) => {
      calls.push(job.id);
      return { files: fakeOutputFiles(job.id), seconds: 1.0, outName: "lh_pRF", lossless: { sha256: null } };
    },
  });

  assert.equal(second.cancelled, false);
  assert.deepEqual(calls, ["sub-01", "sub-02", "sub-02", "sub-03"]);
  assert.deepEqual(jobs.map((j) => j.status), ["done", "done", "done"]);
});

test("createFolderSink writes per-job directories, verifies full provenance + manifest before skipping, ignores stray files, and pauses on write failure", async () => {
  const dir = createMockDirectoryHandle();
  const runFile1 = new File([new TextEncoder().encode("run1")], "lh_run1.gii");
  const apsFile = new File([new TextEncoder().encode("aps")], "aps_Bars.mat");
  const model = { Name: "pRF", TR: 1 };

  const writeToSub = async (sub, name, content) => {
    const h = await sub.getFileHandle(name, { create: true });
    const w = await h.createWritable();
    await w.write(typeof content === "string" ? new TextEncoder().encode(content) : content);
    await w.close();
  };

  // Pre-seed sub-01 with a COMPLETE, matching provenance + full manifest + valid lossless sha256 + stray unrelated file.
  const preSub1 = await dir.getDirectoryHandle("sub-01", { create: true });
  const losslessBytes = new TextEncoder().encode("lossless-sub-01");
  const losslessDigest = await sha256(losslessBytes);
  const validProv = {
    format: PROVENANCE_FORMAT,
    analysis: "prf",
    prefix: "lh_pRF",
    model,
    options: { combine: "average", normalise: "zscore" },
    inputs: [
      { role: "run", name: "lh_run1.gii", bytes: 4 },
      { role: "apertures", name: "aps_Bars.mat", bytes: 3 },
    ],
    outputs: ["lh_pRF_r^2.gii"],
    lossless: { file: "lh_pRF_lossless.srf64", sha256: losslessDigest },
    wallTimeSeconds: 1.5,
  };
  await writeToSub(preSub1, "lh_pRF_provenance.json", JSON.stringify(validProv));
  await writeToSub(preSub1, "lh_pRF_r^2.gii", "map-sub-01");
  await writeToSub(preSub1, "lh_pRF_lossless.srf64", losslessBytes);
  await writeToSub(preSub1, "lh_pRF_model.json", JSON.stringify(model));
  await writeToSub(preSub1, "stray_notes.txt", "unrelated file must not be read or exported");

  // Pre-seed sub-02 with an EMPTY/forged provenance and zero maps — MUST NOT be skipped!
  const preSub2 = await dir.getDirectoryHandle("sub-02", { create: true });
  await writeToSub(preSub2, "lh_pRF_provenance.json", "{}");

  // Pre-seed sub-03 with a MISMATCHED model provenance — MUST NOT be skipped!
  const preSub3 = await dir.getDirectoryHandle("sub-03", { create: true });
  await writeToSub(preSub3, "lh_pRF_provenance.json", JSON.stringify({ ...validProv, model: { Name: "OtherModel", TR: 2 } }));
  await writeToSub(preSub3, "lh_pRF_r^2.gii", "stale");
  await writeToSub(preSub3, "lh_pRF_lossless.srf64", "stale");
  await writeToSub(preSub3, "lh_pRF_model.json", "{}");

  const sink = createFolderSink(dir);
  const jobs = [makeFakeJob("sub-01"), makeFakeJob("sub-02"), makeFakeJob("sub-03")];
  for (const job of jobs) {
    job.inputs = { runs: [runFile1], apertures: apsFile, partner: { runs: [] }, surfaces: {} };
  }
  const ran = [];

  const outcome = await runBatch(jobs, {
    sink,
    summaryMeta: { analysis: "prf", model, normalise: true, average: true },
    expectedSpecForJob: (job) => ({
      analysis: "prf",
      jobModel: model,
      normalise: true,
      average: true,
      inputRecords: expectedJobInputRecords(job.inputs, "prf", model),
    }),
    runJob: async (job) => {
      ran.push(job.id);
      return { files: fakeOutputFiles(job.id), seconds: 2.0, outName: "lh_pRF", lossless: { sha256: "abc" }, model };
    },
  });

  assert.equal(outcome.fatalError, null);
  assert.deepEqual(ran, ["sub-02", "sub-03"], "only sub-01 with full matching provenance + manifest is skipped");
  assert.deepEqual(jobs.map((j) => j.status), ["saved", "saved", "saved"]);
  assert.equal(jobs[0].artifact?.kind, "directory");
  assert.deepEqual(jobs[0].artifact.fileNames.sort(), [
    "lh_pRF_lossless.srf64",
    "lh_pRF_model.json",
    "lh_pRF_provenance.json",
    "lh_pRF_r^2.gii",
  ]);
  assert.ok(dir._files.has(BATCH_SUMMARY_FILE));
  assert.equal(jobs[1].artifact.kind, "directory");
  assert.equal(jobs[1].artifact.blob, undefined, "no in-memory zip retained when saved to folder");

  // readJobFiles for skipped sub-01 reads ONLY manifest files, ignoring stray_notes.txt.
  const readSkipped = await sink.readJobFiles(jobs[0]);
  assert.deepEqual(readSkipped.map((f) => f.name).sort(), [
    "lh_pRF_lossless.srf64",
    "lh_pRF_model.json",
    "lh_pRF_provenance.json",
    "lh_pRF_r^2.gii",
  ]);

  // readJobFiles for newly saved sub-02 also reads ONLY its saved manifest files.
  const readBack = await sink.readJobFiles(jobs[1]);
  assert.deepEqual(readBack.map((f) => f.name).sort(), ["lh_pRF_provenance.json", "lh_pRF_r^2.gii"]);

  // Fatal write error pauses queue instead of proceeding.
  dir.setFailWrites(true);
  const moreJobs = [makeFakeJob("sub-04"), makeFakeJob("sub-05")];
  const failedWrite = await runBatch(moreJobs, {
    sink,
    runJob: async (job) => ({ files: fakeOutputFiles(job.id), seconds: 1, outName: "lh_pRF", lossless: { sha256: null } }),
  });
  assert.ok(failedWrite.fatalError);
  assert.equal(moreJobs[0].status, "failed");
  assert.equal(moreJobs[1].status, "queued", "sub-05 left queued after fatal disk/permission error");
});

test("output filename safety, summary write isolation, and abort during final save", async () => {
  // 1. Unsafe output filenames are rejected by both sinks and ZIP assembly.
  assert.throws(() => assertSafeOutputFilename("../evil.gii"), /Unsafe output filename/);
  assert.throws(() => assertSafeOutputFilename("lh_foo/bar_r^2.gii"), /Unsafe output filename/);
  assert.throws(() => assertSafeOutputFilename(".hidden"), /Unsafe output filename/);

  const zipSink = createZipSink();
  const unsafeFile = new File([new TextEncoder().encode("x")], "lh_foo/bar_r^2.gii");
  await assert.rejects(() => zipSink.saveJob(makeFakeJob("sub-01"), [unsafeFile]), /Unsafe output filename/);

  const dir = createMockDirectoryHandle();
  const folderSink = createFolderSink(dir);
  await assert.rejects(() => folderSink.saveJob(makeFakeJob("sub-01"), [unsafeFile]), /Unsafe output filename/);

  // 2. Summary write failure does NOT mark an already-saved job as failed.
  const customSink = {
    ...createZipSink(),
    async writeSummary() {
      const err = new Error("Summary write denied");
      err.fatalSinkError = true;
      throw err;
    },
  };
  const j1 = makeFakeJob("sub-01");
  const j2 = makeFakeJob("sub-02");
  const summaryFail = await runBatch([j1, j2], {
    sink: customSink,
    runJob: async (job) => ({ files: fakeOutputFiles(job.id), seconds: 1, outName: "lh_pRF", lossless: { sha256: null } }),
  });
  assert.ok(summaryFail.fatalError);
  assert.equal(j1.status, "done", "saved job remains done even when batch_summary.json write fails");
  assert.equal(j2.status, "queued", "subsequent job paused on fatal summary write error");

  // 3. Abort fired during final job's saveJob preserves saved artifact AND sets cancelled: true.
  const controller = new AbortController();
  const abortingSink = {
    kind: "zip",
    async inspectSavedJob() { return null; },
    async saveJob(job, files) {
      controller.abort();
      return createZipSink().saveJob(job, files);
    },
    async writeSummary() {},
  };
  const jOnly = makeFakeJob("sub-01");
  const abortOut = await runBatch([jOnly], {
    sink: abortingSink,
    signal: controller.signal,
    runJob: async (job) => ({ files: fakeOutputFiles(job.id), seconds: 1, outName: "lh_pRF", lossless: { sha256: null } }),
  });
  assert.equal(jOnly.status, "done");
  assert.ok(jOnly.artifact?.blob);
  assert.equal(abortOut.cancelled, true);
  assert.equal(abortOut.summary.cancelled, true);

  // 4. Interrupted overwrite in folderSink removes prior provenance BEFORE writing maps, so resume never reuses mixed files.
  const partialDir = createMockDirectoryHandle();
  const model = { Name: "pRF", TR: 1, Param_Names: ["x0", "y0", "Sigma"] };
  const runFile = new File([new TextEncoder().encode("run1")], "lh_run1.gii");
  const apsFile = new File([new TextEncoder().encode("aps")], "aps_Bars.mat");
  const losslessOld = new TextEncoder().encode("lossless-old");
  const oldProv = {
    format: PROVENANCE_FORMAT,
    analysis: "prf",
    prefix: "lh_pRF",
    model,
    options: { combine: "average", normalise: "zscore" },
    inputs: [
      { role: "run", name: "lh_run1.gii", bytes: 4 },
      { role: "apertures", name: "aps_Bars.mat", bytes: 3 },
    ],
    outputs: ["lh_pRF_r^2.gii"],
    lossless: { file: "lh_pRF_lossless.srf64", sha256: await sha256(losslessOld) },
    wallTimeSeconds: 1,
  };
  const sub = await partialDir.getDirectoryHandle("sub-01", { create: true });
  for (const [name, content] of [
    ["lh_pRF_r^2.gii", new TextEncoder().encode("old-map")],
    ["lh_pRF_lossless.srf64", losslessOld],
    ["lh_pRF_model.json", new TextEncoder().encode(JSON.stringify(model))],
    ["lh_pRF_provenance.json", new TextEncoder().encode(JSON.stringify(oldProv))],
  ]) {
    const h = await sub.getFileHandle(name, { create: true });
    const w = await h.createWritable();
    await w.write(content);
    await w.close();
  }
  // Wrap root handle so writing lh_pRF_lossless.srf64 fails AFTER lh_pRF_r^2.gii is overwritten.
  const failingSubDir = {
    ...partialDir,
    async getDirectoryHandle(name, opts) {
      const inner = await partialDir.getDirectoryHandle(name, opts);
      return {
        ...inner,
        async getFileHandle(fname, fopts) {
          const fh = await inner.getFileHandle(fname, fopts);
          if (fname === "lh_pRF_lossless.srf64" && fopts?.create) {
            return {
              ...fh,
              async createWritable() {
                throw new Error("Disk full mid-overwrite");
              },
            };
          }
          return fh;
        },
      };
    },
  };
  const partialSink = createFolderSink(failingSubDir);
  const jobOverwrite = makeFakeJob("sub-01");
  jobOverwrite.inputs = { runs: [runFile], apertures: apsFile, partner: { runs: [] }, surfaces: {} };
  await assert.rejects(
    () => partialSink.saveJob(jobOverwrite, [
      new File([new TextEncoder().encode("new-map")], "lh_pRF_r^2.gii"),
      new File([new TextEncoder().encode("lossless-new")], "lh_pRF_lossless.srf64"),
      new File([JSON.stringify(model)], "lh_pRF_model.json"),
      new File([JSON.stringify(oldProv)], "lh_pRF_provenance.json"),
    ]),
    /Disk full mid-overwrite/,
  );
  // Prior provenance was invalidated BEFORE writing new-map, so inspectSavedJob MUST return null!
  const resumed = await createFolderSink(partialDir).inspectSavedJob(jobOverwrite, {
    analysis: "prf",
    jobModel: model,
    normalise: true,
    average: true,
    inputRecords: expectedJobInputRecords(jobOverwrite.inputs, "prf", model),
    seedFineFit: null,
  });
  assert.equal(resumed, null, "interrupted overwrite must not be accepted on resume");

  // 5. Seed-map byte size and mapping are compared strictly on resume.
  const seededJob = makeFakeJob("sub-01");
  seededJob.inputs = {
    runs: [runFile],
    apertures: apsFile,
    partner: { runs: [] },
    surfaces: {},
    seedSource: { label: "lh_Seed", vertices: 10 },
    seedMapping: { x0: { mode: "source", source: "x0", scale: 1 } },
  };
  const seededExpected = expectedJobInputRecords(seededJob.inputs, "prf", model);
  assert.deepEqual(seededExpected.find((r) => r.role === "seedMap"), {
    role: "seedMap",
    name: "lh_Seed",
    bytes: 4 * 10 * 8,
  });
});
