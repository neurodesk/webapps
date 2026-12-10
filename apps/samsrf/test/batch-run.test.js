import { test } from "node:test";
import assert from "node:assert/strict";
import { unzipSync } from "fflate";
import {
  BATCH_SUMMARY_FILE,
  assembleBatchZip,
  createFolderSink,
  createZipSink,
  runBatch,
} from "../src/batch-run.js";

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

test("createFolderSink writes per-job directories, skips already-saved jobs on resume, reads back for View, and pauses on write failure", async () => {
  const dir = createMockDirectoryHandle();
  // Pre-seed sub-01 as already saved from an earlier run.
  const preSub = await dir.getDirectoryHandle("sub-01", { create: true });
  const preHandle = await preSub.getFileHandle("lh_pRF_provenance.json", { create: true });
  const preW = await preHandle.createWritable();
  await preW.write(new TextEncoder().encode("{}"));
  await preW.close();

  const sink = createFolderSink(dir);
  const jobs = [makeFakeJob("sub-01"), makeFakeJob("sub-02"), makeFakeJob("sub-03")];
  const ran = [];

  const outcome = await runBatch(jobs, {
    sink,
    runJob: async (job) => {
      ran.push(job.id);
      return { files: fakeOutputFiles(job.id), seconds: 2.0, outName: "lh_pRF", lossless: { sha256: "abc" } };
    },
  });

  assert.equal(outcome.fatalError, null);
  assert.deepEqual(ran, ["sub-02", "sub-03"], "sub-01 skipped because provenance already exists");
  assert.deepEqual(jobs.map((j) => j.status), ["saved", "saved", "saved"]);
  assert.ok(dir._files.has(BATCH_SUMMARY_FILE));
  assert.equal(jobs[1].artifact.kind, "directory");
  assert.equal(jobs[1].artifact.blob, undefined, "no in-memory zip retained when saved to folder");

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
