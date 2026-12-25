// Run on compute server (src/remote-run.js): readiness against what the connected server offers,
// the form-to-spec mapping, and the engine's upload, follow, download and cancel paths, against
// the protocol's Node reference server (simulated histo2mri) on loopback and a mock client.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { writeTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import { createComputeClient, ComputeError } from "@neurodesk/webapp-components/compute";
import { startReferenceServer } from "../../../test-utils/compute-reference-server.mjs";
import { syntheticNifti } from "../../../test-utils/nifti-fixture.mjs";
import { readNpz } from "../src/npz.js";
import { readTransformGrid } from "../src/result.js";
import { HISTO2MRI_IMAGE, HISTO2MRI_VERSION, validateHisto2mriSpec } from "../src/remote-spec.js";
import { PREPROCESS_UNAVAILABLE, createRemoteEngine, preprocessReadiness, preprocessSpec, preprocessTool, remoteFileName, remoteParts, remoteRunReadiness, remoteSpec, remoteTool } from "../src/remote-run.js";

const INFO = {
  service: "neurodesk-compute",
  version: "1.0.0",
  protocol: 1,
  gpu: { available: false, name: null },
  tools: [{ id: "histo2mri", version: HISTO2MRI_VERSION, image: HISTO2MRI_IMAGE, commands: ["register"] }],
  limits: { maxUploadBytes: 1000, maxFiles: 8 },
};
const form = (overrides = {}) => ({
  mri: { name: "sub-01_T1w.nii.gz" },
  histology: { name: "sub-01_sample-A_desc-clean_BF.tif" },
  brainMask: { name: "sub-01_desc-brain_mask.nii.gz" },
  tissueMask: { name: "sub-01_sample-A_desc-tissue_mask.tif" },
  cleanslide: false,
  threshold: "240",
  profile: "default",
  ransacSampleSize: "5",
  pixelSize: { text: "4" },
  orientation: "coronal",
  rotation: "90",
  flip: "",
  ...overrides,
});
const TIFF_HEAD = new Uint8Array([0x49, 0x49, 0x2a, 0]);
const PNG_HEAD = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

test("the form maps to the protocol spec: no flip travels as none, the threshold only with cleanslide", () => {
  assert.deepEqual(remoteSpec(form()), {
    tool: "histo2mri",
    command: "register",
    options: { orientation: "coronal", pixelSizeUm: 4, rotation: 90, flip: "none", cleanslide: false, preprocessMri: false, profile: "default", ransacSampleSize: 5 },
  });
  const spec = remoteSpec(form({ flip: "xy", pixelSize: { text: "0.5 0.6" }, rotation: "-450", ransacSampleSize: "3", profile: "he-cblock" }));
  assert.deepEqual(spec.options.pixelSizeUm, [0.5, 0.6]);
  assert.equal(spec.options.flip, "xy");
  assert.equal(spec.options.rotation, -90);
  assert.equal(spec.options.ransacSampleSize, 3);
  assert.equal(spec.options.profile, "he-cblock");
  assert.ok(!("backgroundThreshold" in spec.options));
  const clean = remoteSpec(form({ cleanslide: true, threshold: "200", tissueMask: null }));
  assert.equal(clean.options.backgroundThreshold, 200);
  assert.equal(remoteSpec(form({ cleanslide: true, threshold: "auto" })).options.backgroundThreshold, "auto");
  assert.deepEqual(remoteParts(form({ cleanslide: true })), ["mri", "mri_mask", "histo"]);
  // Every spec the form makes is one the server accepts.
  validateHisto2mriSpec(spec, remoteParts(form()));
  validateHisto2mriSpec(clean, remoteParts(form({ cleanslide: true })));
  // Pixel size and mounting are never defaulted.
  assert.throws(() => remoteSpec(form({ flip: null })), /flip/);
  assert.throws(() => remoteSpec(form({ pixelSize: { text: "" } })), /pixel size/);
  assert.throws(() => remoteSpec(form({ rotation: "" })), /rotation/);
});

test("readiness names the compute route's own blockers, after the form's own errors", () => {
  const ok = remoteRunReadiness(form(), INFO, {});
  assert.equal(ok.ready, true);
  assert.equal(ok.spec.options.flip, "none");
  // The form's errors are not the compute route's: they are listed above the run buttons.
  const missing = remoteRunReadiness(form({ pixelSize: { text: "" } }), INFO);
  assert.deepEqual([missing.ready, missing.blocker], [false, false]);
  const unset = remoteRunReadiness(form({ flip: null }), INFO);
  assert.deepEqual([unset.ready, unset.blocker], [false, false]);
  const cases = [
    [form({ histology: { name: "section.png" } }), INFO, {}, /TIFF slides and masks/],
    [form({ tissueMask: { name: "mask.png" } }), INFO, {}, /TIFF slides and masks/],
    [form({ cleanslide: true, histology: { name: "raw.png" } }), INFO, {}, /TIFF slides and masks/],
    [form(), null, {}, /Connect to a compute server/],
    [form(), { ...INFO, tools: [] }, {}, /no histo2mri register tool/],
    [form(), { ...INFO, tools: [{ ...INFO.tools[0], commands: ["bids"] }] }, {}, /no histo2mri register tool/],
    [form(), INFO, { mri: { size: 600 }, histo: { size: 600 } }, /exceed the server's/],
    [form(), INFO, { histo: { head: PNG_HEAD } }, /not a TIFF/],
  ];
  for (const [state, info, files, reason] of cases) {
    const readiness = remoteRunReadiness(state, info, files);
    assert.equal(readiness.ready, false, String(reason));
    assert.equal(readiness.blocker, true, String(reason));
    assert.match(readiness.reason, reason);
    assert.ok(readiness.reason.length <= 90, readiness.reason);
  }
  // cleanslide makes its own mask: a loaded PNG mask does not block it, and is not sent.
  assert.equal(remoteRunReadiness(form({ cleanslide: true, tissueMask: { name: "mask.png" } }), INFO, { histo: { head: TIFF_HEAD } }).ready, true);
  assert.equal(remoteTool(INFO).image, HISTO2MRI_IMAGE);
  assert.equal(remoteTool(null), null);
});

test("output files are named after the section", () => {
  assert.equal(remoteFileName("sub-01_sample-A", "transform_grid.npz"), "sub-01_sample-A_transform_grid.npz");
  assert.equal(remoteFileName("sub-01_sample-A", "log.txt"), "sub-01_sample-A_remote_log.txt");
  assert.equal(remoteFileName("a b/c", "mri_on_histo.png"), "a_b_c_mri_on_histo.png");
});

// The reference server on loopback, paired as the page pairs.
let server;
let client;
before(async () => {
  server = await startReferenceServer({ token: "test-token", stageDelayMs: 5 });
  client = createComputeClient({ baseUrl: server.origin });
  await client.pair("test-token");
});
after(async () => {
  await server?.close();
});

const slide = () => {
  const data = new Uint8Array(48 * 32).map((_, i) => (i % 48) * 5);
  return new File([writeTiffStack({ width: 48, height: 32, data })], "section.tif", { type: "image/tiff" });
};
const parts = ({ mask = true } = {}) => ({
  mri: new File([syntheticNifti({ dims: [12, 10, 8], spacing: [1, 1, 1], value: (i) => i % 7 })], "mri.nii.gz"),
  mri_mask: new File([syntheticNifti({ dims: [12, 10, 8], spacing: [1, 1, 1], value: () => 1 })], "mask.nii.gz"),
  histo: slide(),
  ...(mask ? { histo_mask: slide() } : {}),
});

test("prepare refuses a slide that is not a TIFF, as the server would", async () => {
  const engine = createRemoteEngine({ client });
  const files = parts();
  files.histo = new File([PNG_HEAD, new Uint8Array(16)], "section.png", { type: "image/png" });
  await assert.rejects(engine.prepare(form(), files), /section\.png is not a TIFF/);
  await assert.rejects(engine.prepare(form(), { ...parts(), histo_mask: undefined }), /histo_mask/);
  // cleanslide sends the raw slide alone, whatever mask is loaded.
  const prepared = await engine.prepare(form({ cleanslide: true }), parts());
  assert.deepEqual(Object.keys(prepared.parts), ["mri", "mri_mask", "histo"]);
});

test("a job uploads, reports progress, and returns a version-5 grid and the server log", async () => {
  const info = await client.info();
  const engine = createRemoteEngine({ client, toolInfo: remoteTool(info) });
  const prepared = await engine.prepare(form({ flip: "x" }), parts());
  const events = [];
  const lines = [];
  const outcome = await engine.start(prepared, {
    sectionId: "sub-01_sample-A",
    onProgress: (event) => events.push(event),
    onLog: (line, level) => lines.push([level, line]),
  });
  assert.equal(engine.active, false);
  assert.equal(outcome.simulated, true);
  assert.equal(outcome.job.status, "succeeded");
  assert.equal(outcome.grid.name, "sub-01_sample-A_transform_grid.npz");
  assert.equal(outcome.log.name, "sub-01_sample-A_remote_log.txt");
  const grid = readTransformGrid(await readNpz(new Uint8Array(await outcome.grid.arrayBuffer())));
  assert.equal(grid.version, 5);
  assert.equal(grid.orientation, "coronal");
  const logText = await outcome.log.text();
  assert.match(logText, /--flip x/);
  assert.match(logText, /SIMULATED histo2mri/);
  assert.match(logText, /--save-roi-qc --verbose/);
  assert.equal(outcome.outputs.length, 11);
  for (const output of outcome.outputs) {
    assert.equal(output.file.name, `sub-01_sample-A_${output.name}`);
    assert.equal(output.file.type, "image/png");
    assert.equal(output.file.size, output.bytes);
  }
  // Upload, then the server's steps in order, then the downloads; never backwards.
  assert.equal(events[0].stage, "upload");
  assert.ok(events.some((event) => event.stage === "running" && /Fine patch matching/.test(event.message)));
  assert.equal(events.at(-1).stage, "download");
  assert.equal(events.at(-1).fraction, 1);
  for (let i = 1; i < events.length; i++) assert.ok(events[i].fraction >= events[i - 1].fraction, JSON.stringify(events.slice(i - 1, i + 1)));
  assert.ok(lines.some(([level, line]) => level === "info" && line.startsWith("Job ") && line.includes(HISTO2MRI_IMAGE)));
  assert.ok(lines.some(([level, line]) => level === "warning" && /SIMULATED/.test(line)));
});

test("a failed job rejects with the server's reason and leaves the engine idle", async () => {
  const engine = createRemoteEngine({ client });
  await fetch(`${server.origin}/__test/fail-next`, { method: "POST" });
  const lines = [];
  await assert.rejects(
    engine.start(await engine.prepare(form(), parts()), { onLog: (line, level) => lines.push([level, line]) }),
    (error) => error.message === "histo2mri exited with status 1" && error.code === "tool-failed" && error.job?.status === "failed",
  );
  assert.ok(lines.some(([level, line]) => level === "error" && /FAILED/.test(line)));
  assert.equal(engine.active, false);
});

test("a failed registration reports an empty in-plane filter", async () => {
  const engine = createRemoteEngine({
    client: {
      baseUrl: server.origin,
      submit: async () => ({ id: "in-plane", position: 0 }),
      async watch(_id, { onLog }) {
        onLog({ line: "INFO histo2mri.pipeline: Init DDF - in-plane filter: kept 0/6 (max in-plane 425.4 vox)" });
        const job = { status: "failed", error: { code: "tool-failed", message: "histo2mri exited with status 1" } };
        throw new ComputeError(job.error.code, job.error.message, { job });
      },
    },
  });
  await assert.rejects(engine.start(await engine.prepare(form(), parts())), /no matches passed the in-plane filter/);
  assert.equal(engine.active, false);
});

test("cancelling a running job stops it on the server", async () => {
  const slow = await startReferenceServer({ token: "slow", stageDelayMs: 200 });
  try {
    const slowClient = createComputeClient({ baseUrl: slow.origin });
    await slowClient.pair("slow");
    const engine = createRemoteEngine({ client: slowClient });
    const controller = new AbortController();
    let submitted = null;
    const running = engine.start(await engine.prepare(form(), parts()), {
      signal: controller.signal,
      onProgress: (event) => {
        if (event.stage === "running" && !controller.signal.aborted) controller.abort();
      },
      onSubmitted: (job) => (submitted = job),
    });
    await assert.rejects(running, { name: "AbortError" });
    assert.equal(engine.active, false);
    const job = await slowClient.job(submitted.id);
    assert.equal(job.status, "cancelled");
  } finally {
    await slow.close();
  }
});

// A client that records calls and holds the upload until it is aborted.
function mockClient({ holdUpload = false, outputs = [], fail = null } = {}) {
  const calls = [];
  return {
    calls,
    baseUrl: "http://127.0.0.1:9",
    async submit(spec, files, { signal }) {
      calls.push(["submit", Object.keys(files)]);
      if (holdUpload) {
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
      }
      return { id: "job-1", status: "queued", position: 1 };
    },
    async watch(id, handlers) {
      calls.push(["watch", id]);
      handlers.onStatus?.({ status: "queued", position: 1 });
      handlers.onStatus?.({ status: "running", position: 0 });
      handlers.onProgress?.({ fraction: 0.5, stage: "Fine patch matching" });
      if (fail) throw fail;
      return { id, status: "succeeded", simulated: false, outputs };
    },
    async cancel(id) {
      calls.push(["cancel", id]);
    },
    async output(id, name) {
      calls.push(["output", name]);
      return new Blob([name]);
    },
  };
}

test("cancelling during the upload aborts it without a server job", async () => {
  const fake = mockClient({ holdUpload: true });
  const engine = createRemoteEngine({ client: fake });
  const running = engine.start({ spec: remoteSpec(form()), parts: { mri: new Blob(["x"]) } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(engine.active, true);
  await engine.cancel();
  await assert.rejects(running, { name: "AbortError" });
  assert.deepEqual(fake.calls.map(([name]) => name), ["submit"]);
  assert.equal(engine.active, false);
});

test("light outputs are downloaded with the grid; heavy ones stay on the server until asked for", async () => {
  const fake = mockClient({
    outputs: [
      { name: "transform_grid.npz", bytes: 10, contentType: "application/octet-stream" },
      { name: "histo_in_mri_space.png", bytes: 10, contentType: "image/png" },
      { name: "clean_BF.tif", bytes: 500, contentType: "image/tiff" },
      { name: "log.txt", bytes: 10, contentType: "text/plain" },
    ],
  });
  const engine = createRemoteEngine({ client: fake, eagerDownloadBytes: 100 });
  const events = [];
  const outcome = await engine.start({ spec: remoteSpec(form()), parts: {} }, { sectionId: "s", onProgress: (event) => events.push(event) });
  assert.deepEqual(events.map((event) => event.stage), ["upload", "queued", "queued", "running", "running", "download", "download", "download"]);
  assert.equal(events.find((event) => event.stage === "queued").message, "Queued behind 1 job");
  assert.equal(await outcome.grid.text(), "transform_grid.npz");
  assert.equal(await outcome.log.text(), "log.txt");
  assert.deepEqual(outcome.outputs.map((output) => [output.fileName, Boolean(output.file)]), [["s_histo_in_mri_space.png", true], ["s_clean_BF.tif", false]]);
  assert.ok(!fake.calls.some(([name, what]) => name === "output" && what === "clean_BF.tif"));
  const later = await engine.download("job-1", outcome.outputs[1]);
  assert.equal(later.name, "s_clean_BF.tif");
  assert.equal(later.type, "image/tiff");
});

test("a job without its transform grid is an error, and a cancelled job is an AbortError", async () => {
  const missing = createRemoteEngine({ client: mockClient({ outputs: [{ name: "log.txt", bytes: 1 }] }) });
  await assert.rejects(missing.start({ spec: remoteSpec(form()), parts: {} }), /without transform_grid\.npz/);
  const stopped = createRemoteEngine({ client: mockClient({ fail: new ComputeError("cancelled", "The job was cancelled", { job: { status: "cancelled" } }) }) });
  await assert.rejects(stopped.start({ spec: remoteSpec(form()), parts: {} }), { name: "AbortError" });
  assert.throws(() => createRemoteEngine({ client: null }), /Connect to a compute server/);
});

// --preprocess-mri: the raw T1w goes without a brain mask; preprocess-mri prepares it alone.
const PREP_INFO = { ...INFO, tools: [{ ...INFO.tools[0], commands: ["register", "preprocess-mri"] }] };

test("preprocessMri sends the raw MRI without a brain mask and needs a server that prepares MRIs", () => {
  const prep = form({ preprocessMri: true, brainMask: null });
  const spec = remoteSpec(prep);
  assert.equal(spec.options.preprocessMri, true);
  assert.deepEqual(remoteParts(prep), ["mri", "histo", "histo_mask"]);
  assert.deepEqual(remoteParts({ ...prep, cleanslide: true }), ["mri", "histo"]);
  validateHisto2mriSpec(spec, remoteParts(prep));
  assert.equal(remoteRunReadiness(prep, PREP_INFO, {}).ready, true);
  const old = remoteRunReadiness(prep, INFO, {});
  assert.deepEqual([old.ready, old.blocker], [false, true]);
  assert.match(old.reason, /cannot preprocess the MRI/);
  assert.ok(old.reason.length <= 90, old.reason);
  // A loaded brain mask is not sent with --preprocess-mri.
  assert.deepEqual(remoteParts(form({ preprocessMri: true })), ["mri", "histo", "histo_mask"]);
});

test("standalone preprocess-mri readiness names what is missing", () => {
  const mri = { name: "sub-01_T1w.nii.gz", size: 100 };
  assert.equal(preprocessReadiness(mri, PREP_INFO).ready, true);
  assert.equal(preprocessReadiness(mri, INFO).reason, PREPROCESS_UNAVAILABLE);
  assert.equal(preprocessReadiness(mri, null).reason, PREPROCESS_UNAVAILABLE);
  assert.ok(PREPROCESS_UNAVAILABLE.length <= 90);
  assert.equal(preprocessReadiness(null, PREP_INFO).reason, "Load the raw MRI (NIfTI) first.");
  // Shown as a hint beside the loaded file, whose name can be of any length.
  assert.equal(preprocessReadiness({ name: `${"long-".repeat(30)}t1.mgz` }, PREP_INFO).reason, "Use a NIfTI MRI (.nii or .nii.gz).");
  assert.match(preprocessReadiness({ name: "t1.nii", size: 5000 }, PREP_INFO).reason, /upload limit/);
  assert.equal(preprocessTool(INFO), null);
  assert.equal(preprocessTool(PREP_INFO).id, "histo2mri");
  assert.deepEqual(preprocessSpec(), { tool: "histo2mri", command: "preprocess-mri", options: {} });
});

test("preprocess-mri returns the prepared MRI, mask and sidecar, whatever their size", async () => {
  const engine = createRemoteEngine({ client, eagerDownloadBytes: 1 });
  const { mri } = parts();
  const events = [];
  const outcome = await engine.start(engine.preparePreprocess(mri), { sectionId: "sub-01", onProgress: (event) => events.push(event) });
  assert.equal(outcome.grid, null);
  assert.equal(outcome.job.command, "preprocess-mri");
  const byName = Object.fromEntries(outcome.outputs.map((output) => [output.name, output]));
  for (const name of ["preproc_T1w.nii.gz", "brain_mask.nii.gz", "preproc_T1w.json"]) {
    assert.ok(byName[name].file, `${name} downloaded despite the 1-byte eager limit`);
    assert.equal(byName[name].file.name, `sub-01_${name}`);
  }
  assert.equal(byName["qc_00_mri_preproc.png"].file, null, "the QC figure follows the eager limit");
  const sidecar = JSON.parse(await byName["preproc_T1w.json"].file.text());
  assert.deepEqual(sidecar.Measurements.final_size, [12, 10, 8]);
  assert.ok(events.some((event) => /SynthSeg 2\.0/.test(event.message)));
  assert.match(await outcome.log.text(), /histo2mri preprocess-mri --mri/);
});

test("register with preprocessMri returns the grid on the prepared MRI and the prepared files", async () => {
  const engine = createRemoteEngine({ client, eagerDownloadBytes: 1 });
  const { mri_mask: _mask, ...files } = parts();
  const job = await engine.prepare(form({ preprocessMri: true, brainMask: null }), files);
  assert.deepEqual(Object.keys(job.parts), ["mri", "histo", "histo_mask"]);
  const outcome = await engine.start(job, { sectionId: "s" });
  const grid = readTransformGrid(await readNpz(new Uint8Array(await outcome.grid.arrayBuffer())));
  assert.equal(grid.mriSource, "section_T1w.nii.gz");
  const downloaded = outcome.outputs.filter((output) => output.file).map((output) => output.name);
  assert.deepEqual(downloaded, ["preproc_T1w.nii.gz", "brain_mask.nii.gz", "preproc_T1w.json"]);
  assert.match(await outcome.log.text(), /--preprocess-mri/);
  const missing = createRemoteEngine({ client: mockClient({ outputs: [{ name: "transform_grid.npz", bytes: 1 }, { name: "log.txt", bytes: 1 }] }) });
  await assert.rejects(missing.start({ spec: remoteSpec(form({ preprocessMri: true })), parts: {} }), /without preproc_T1w\.nii\.gz/);
});

test("a stalled cancel request is bounded by cancelGraceMs and never collects a completed job", async () => {
  const logs = [];
  let releaseWatch;
  const stallingClient = {
    baseUrl: "https://compute.example",
    async submit() {
      return { id: "job-stall", position: 0 };
    },
    watch(_id, _handlers, { signal }) {
      if (signal?.aborted) return Promise.reject(new DOMException("aborted", "AbortError"));
      return new Promise((resolve, reject) => {
        releaseWatch = resolve;
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
    },
    cancel(_id, { signal }) {
      if (signal?.aborted) return Promise.reject(new DOMException("aborted", "AbortError"));
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
    },
    output() {
      throw new Error("output should not be fetched after cancel");
    },
  };
  const engine = createRemoteEngine({ client: stallingClient, cancelGraceMs: 40 });
  const running = engine.start(
    { spec: preprocessSpec(), parts: { mri: new Blob(["mri"]) } },
    {
      onSubmitted: () => { void engine.cancel(); },
      onLog: (line, level) => logs.push({ line, level }),
    },
  );
  await assert.rejects(running, (error) => error?.name === "AbortError");
  assert.ok(logs.some((entry) => entry.level === "warning" && /timed out/i.test(entry.line)));
  assert.equal(engine.active, false);

  // If watch resolves after cancel() was requested, the run still aborts without downloading outputs.
  let triggerCancel;
  const racingClient = {
    baseUrl: "https://compute.example",
    async submit() {
      return { id: "job-race", position: 0 };
    },
    watch() {
      return new Promise((resolve) => {
        releaseWatch = resolve;
        queueMicrotask(() => triggerCancel());
      });
    },
    async cancel() {
      releaseWatch({ id: "job-race", outputs: [{ name: "log.txt", bytes: 1 }] });
    },
    output() {
      throw new Error("output should not be fetched when cancelling");
    },
  };
  const racing = createRemoteEngine({ client: racingClient, cancelGraceMs: 500 });
  triggerCancel = () => { void racing.cancel(); };
  await assert.rejects(
    racing.start({ spec: preprocessSpec(), parts: { mri: new Blob(["mri"]) } }),
    (error) => error?.name === "AbortError",
  );
});
