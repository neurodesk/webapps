import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_PREVIEW_BYTES,
  MAX_PREVIEW_VOXELS,
  canPreviewReco,
  createPreviewController,
} from "../src/preview.js";

function makeReco(overrides = {}) {
  return {
    scanId: 6,
    recoId: 1,
    convertible: true,
    estimatedBytes: 3_538_944,
    totalVoxels: 384 * 384 * 12,
    ...overrides,
  };
}

test("canPreviewReco accepts normal convertible scans and rejects unconvertible or oversize scans", () => {
  assert.deepEqual(canPreviewReco(makeReco()), { ok: true, reason: null });
  assert.equal(canPreviewReco(null).ok, false);

  const unsupported = canPreviewReco(makeReco({ convertible: false, error: "Unsupported word type" }));
  assert.equal(unsupported.ok, false);
  assert.match(unsupported.reason, /Unsupported word type/);

  const tooManyBytes = canPreviewReco(makeReco({ estimatedBytes: MAX_PREVIEW_BYTES + 1 }));
  assert.equal(tooManyBytes.ok, false);
  assert.match(tooManyBytes.reason, /Convert to NIfTI/);

  const tooManyVoxels = canPreviewReco(makeReco({ totalVoxels: MAX_PREVIEW_VOXELS + 1 }));
  assert.equal(tooManyVoxels.ok, false);
  assert.match(tooManyVoxels.reason, /Convert to NIfTI/);
});

test("createPreviewController clears stale volume immediately, coalesces rapid switches, and discards stale worker results", async () => {
  const events = [];
  const gates = new Map();
  let activeViewerFile = "scan6_reco1.nii";

  const controller = createPreviewController({
    clearViewer: (message) => {
      activeViewerFile = null;
      events.push(`clear:${message}`);
    },
    convertForPreview: async ({ reco, slicePackIndex = 0, space = "subject_ras" }) => {
      const key = `${reco.scanId}:${slicePackIndex}:${space}`;
      events.push(`convert-start:${key}`);
      let release;
      const promise = new Promise((resolve) => {
        release = resolve;
      });
      gates.set(key, release);
      await promise;
      return { name: `scan${reco.scanId}_pack${slicePackIndex}_${space}.nii` };
    },
    showFile: async (file) => {
      activeViewerFile = file.name;
      events.push(`show:${file.name}`);
    },
  });

  // Switching from Scan 6 -> Scan 3 clears stale Scan 6 immediately before worker responds
  const pScan3 = controller.request({ reco: makeReco({ scanId: 3 }), slicePackIndex: 0, space: "subject_ras" });
  assert.equal(activeViewerFile, null);
  assert.equal(events[0], "clear:Previewing scan 3…");
  assert.equal(events[1], "convert-start:3:0:subject_ras");

  // Rapidly switching Scan 3 -> Scan 8 -> Scan 10 (scanner space) while Scan 3 is still decoding
  const pScan8 = controller.request({ reco: makeReco({ scanId: 8 }), slicePackIndex: 0, space: "subject_ras" });
  const pScan10 = controller.request({ reco: makeReco({ scanId: 10 }), slicePackIndex: 0, space: "scanner" });

  // Scan 8 was superseded before ever hitting the worker
  assert.deepEqual(await pScan8, { status: "stale" });
  assert.equal(gates.has("8:0:subject_ras"), false);

  // Release stale Scan 3 worker result -> must NOT overwrite viewer
  gates.get("3:0:subject_ras")();
  assert.deepEqual(await pScan3, { status: "stale" });
  assert.equal(activeViewerFile, null);

  // Now Scan 10 runs and renders
  await Promise.resolve();
  assert.equal(gates.has("10:0:scanner"), true);
  gates.get("10:0:scanner")();
  const res10 = await pScan10;
  assert.equal(res10.status, "shown");
  assert.equal(activeViewerFile, "scan10_pack0_scanner.nii");
  assert.equal(events.filter((e) => e.startsWith("show:")).length, 1);

  // Switching to an oversize/unpreviewable scan immediately clears Scan 10 and leaves viewer blank
  const skipped = await controller.request({
    reco: makeReco({ scanId: 12, estimatedBytes: MAX_PREVIEW_BYTES + 1024 }),
  });
  assert.equal(skipped.status, "skipped");
  assert.equal(activeViewerFile, null);
});

test("createPreviewController cancelPending prevents in-flight preview from overwriting conversion and handles errors/aborts cleanly", async () => {
  const shown = [];
  const warnings = [];
  const cleared = [];
  let releaseConvert;

  const controller = createPreviewController({
    clearViewer: (msg) => cleared.push(msg),
    showFile: async (file) => shown.push(file.name),
    onWarning: (err) => warnings.push(err.message),
    convertForPreview: async ({ reco }) => {
      if (reco.scanId === 99) throw new Error("Corrupt 2dseq payload");
      if (reco.scanId === 77) throw new DOMException("Cancelled", "AbortError");
      await new Promise((resolve) => {
        releaseConvert = resolve;
      });
      return { name: `scan${reco.scanId}.nii` };
    },
  });

  // Start preview for Scan 6, then simulate Convert to NIfTI calling cancelPending()
  const pendingPreview = controller.request({ reco: makeReco({ scanId: 6 }) });
  const clearCountBeforeCancel = cleared.length;
  controller.cancelPending();
  assert.equal(cleared.length, clearCountBeforeCancel);
  releaseConvert();
  assert.deepEqual(await pendingPreview, { status: "stale" });
  assert.deepEqual(shown, []);

  // Non-abort worker failure logs warning and clears viewer without rejecting
  const errResult = await controller.request({ reco: makeReco({ scanId: 99 }) });
  assert.equal(errResult.status, "error");
  assert.deepEqual(warnings, ["Corrupt 2dseq payload"]);
  assert.match(cleared.at(-1), /Preview unavailable/);

  // Abort during loadStudy (propagateAbort: true) rejects with AbortError so loadStudy reports cancellation
  await assert.rejects(
    controller.request({ reco: makeReco({ scanId: 77 }), propagateAbort: true }),
    { name: "AbortError" },
  );
});

test("createPreviewController aborts stuck in-flight preview on cancelPending/invalidate so subsequent previews never deadlock", async () => {
  const started = [];
  const abortedScans = [];
  const shown = [];
  const cleared = [];

  const controller = createPreviewController({
    clearViewer: (msg) => cleared.push(msg),
    showFile: async (file) => shown.push(file.name),
    convertForPreview: ({ reco }, { signal }) => {
      started.push(reco.scanId);
      signal.addEventListener("abort", () => abortedScans.push(reco.scanId), { once: true });
      // Simulate an abandoned/terminated worker promise that never manually settles
      if (reco.scanId === 3 || reco.scanId === 8) {
        return new Promise(() => {});
      }
      return Promise.resolve({ name: `scan${reco.scanId}.nii` });
    },
  });

  // 1. Scan switch -> worker terminated / loadStudy calls cancelPending() while original promise never settles
  const stuckPreview = controller.request({ reco: makeReco({ scanId: 3 }) });
  assert.deepEqual(started, [3]);
  controller.cancelPending();
  assert.deepEqual(abortedScans, [3]);

  // Immediately starting a new preview (simulating new loadStudy() auto-preview) must resolve cleanly
  const newStudyPreview = controller.request({ reco: makeReco({ scanId: 6 }) });
  assert.deepEqual(await stuckPreview, { status: "stale" });
  const studyRes = await newStudyPreview;
  assert.equal(studyRes.status, "shown");
  assert.equal(studyRes.file.name, "scan6.nii");
  assert.deepEqual(started, [3, 6]);
  assert.deepEqual(shown, ["scan6.nii"]);

  // 2. Scan switch -> cancelPending() (Convert + Cancel) -> next scan switch previews cleanly
  const switchedPreview = controller.request({ reco: makeReco({ scanId: 8 }) });
  assert.deepEqual(started, [3, 6, 8]);
  controller.cancelPending();
  assert.deepEqual(abortedScans, [3, 8]);
  assert.deepEqual(await switchedPreview, { status: "stale" });

  const nextScanRes = await controller.request({ reco: makeReco({ scanId: 10 }) });
  assert.equal(nextScanRes.status, "shown");
  assert.equal(nextScanRes.file.name, "scan10.nii");
  assert.deepEqual(shown, ["scan6.nii", "scan10.nii"]);

  // 3. invalidate() also aborts a never-settling preview and clears the viewer before the next preview
  const stuckBeforeInvalidate = controller.request({ reco: makeReco({ scanId: 3 }) });
  await controller.invalidate("No convertible scans.");
  assert.deepEqual(await stuckBeforeInvalidate, { status: "stale" });
  assert.equal(cleared.at(-1), "No convertible scans.");
  const afterInvalidate = await controller.request({ reco: makeReco({ scanId: 12 }) });
  assert.equal(afterInvalidate.status, "shown");
  assert.equal(afterInvalidate.file.name, "scan12.nii");
});

test("createPreviewController returns status error and replaces loading message when showFile fails", async () => {
  const cleared = [];
  const warnings = [];
  let releasePending;

  const controller = createPreviewController({
    clearViewer: (msg) => cleared.push(msg),
    convertForPreview: async ({ reco }) => {
      if (reco.scanId === 3) {
        await new Promise((resolve) => {
          releasePending = resolve;
        });
      }
      return { name: `scan${reco.scanId}.nii` };
    },
    showFile: async () => {
      throw new Error("WebGL context unavailable");
    },
    onWarning: (err) => warnings.push(err.message),
  });

  const result = await controller.request({ reco: makeReco({ scanId: 6 }) });
  assert.equal(result.status, "error");
  assert.equal(result.error.message, "WebGL context unavailable");
  assert.deepEqual(warnings, ["WebGL context unavailable"]);
  assert.equal(cleared[0], "Previewing scan 6…");
  assert.match(cleared.at(-1), /Preview unavailable/);
  assert.equal(controller.active, false);

  // Generation and active flag advance when a newer scan preview starts and drop on cancelPending
  const genBefore = controller.generation;
  const pendingReq = controller.request({ reco: makeReco({ scanId: 3 }) });
  assert.equal(controller.generation, genBefore + 1);
  assert.equal(controller.active, true);
  controller.cancelPending();
  assert.equal(controller.generation, genBefore + 2);
  assert.equal(controller.active, false);
  releasePending();
  assert.deepEqual(await pendingReq, { status: "stale" });
});

test("cancelling a preview during showFile aborts its render signal and never publishes the cancelled scan", async () => {
  const volumes = [];
  let releaseLoad;
  let showSignals = [];

  const controller = createPreviewController({
    clearViewer: () => {
      volumes.length = 0;
    },
    convertForPreview: async ({ reco }) => ({ name: `scan${reco.scanId}.nii` }),
    showFile: async (file, { signal }) => {
      showSignals.push(signal);
      if (file.name === "scan6.nii") {
        await new Promise((resolve) => {
          releaseLoad = resolve;
        });
      }
      if (signal?.aborted) return;
      volumes.push(file.name);
    },
  });

  const cancelledReq = controller.request({ reco: makeReco({ scanId: 6 }) });
  // Wait for showFile to start
  while (!releaseLoad) await new Promise((resolve) => setTimeout(resolve, 1));
  controller.cancelPending();
  assert.equal(showSignals[0].aborted, true);
  releaseLoad();
  assert.deepEqual(await cancelledReq, { status: "stale" });
  assert.deepEqual(volumes, []);

  // Subsequent preview still renders cleanly
  const nextReq = await controller.request({ reco: makeReco({ scanId: 9 }) });
  assert.equal(nextReq.status, "shown");
  assert.deepEqual(volumes, ["scan9.nii"]);
});
