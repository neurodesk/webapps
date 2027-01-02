import test from "node:test";
import assert from "node:assert/strict";
import { bindPrimaryCompanionGuard, filesHaveSameBytes } from "../src/companions.js";

function makeFile(name, bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(bytes);
  return {
    name,
    size: buf.byteLength,
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

function makeHarness(roleDefs) {
  const inputSection = new EventTarget();
  const statusEl = { textContent: "Drag and drop files" };
  const logs = [];
  const undoEvents = [];
  const roles = roleDefs.map(({ role, label, isPrimary }) => {
    const field = new EventTarget();
    field.closest = (sel) => (sel === "nd-file-field" ? field : null);
    const input = new EventTarget();
    input.tagName = "INPUT";
    input.files = [];
    input.addEventListener("nd-files", (ev) => undoEvents.push({ role, detail: ev.detail }));
    const filesInfo = { hidden: true, textContent: "" };
    const clearBtn = new EventTarget();
    clearBtn.click = () => {
      filesInfo.hidden = true;
      filesInfo.textContent = "";
      clearBtn.dispatchEvent(new Event("click"));
    };
    return { role, label, isPrimary, input, field, filesInfo, clearBtn };
  });

  function pick(roleName, fileOrPromise) {
    const r = roles.find((x) => x.role === roleName);
    const promise =
      typeof fileOrPromise?.then === "function"
        ? fileOrPromise
        : Promise.resolve(Array.isArray(fileOrPromise) ? fileOrPromise : [fileOrPromise]);
    const ev = new CustomEvent("nd-files", { detail: { files: promise } });
    Object.defineProperty(ev, "target", { value: r.field });
    inputSection.dispatchEvent(ev);
    promise
      .then((files) => {
        if (Array.isArray(files) && files.length) {
          r.filesInfo.hidden = false;
          r.filesInfo.textContent = files[0].name;
          statusEl.textContent = `Loaded ${files[0].name}`;
        }
      })
      .catch(() => {});
    return promise;
  }

  return { inputSection, statusEl, logs, undoEvents, roles, pick };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 25));

test("filesHaveSameBytes distinguishes identical bytes from same-size different bytes and different lengths", async () => {
  const a1 = makeFile("scanA.nii.gz", new Uint8Array([1, 2, 3, 4, 5]));
  const a2 = makeFile("scanA_copy.nii.gz", new Uint8Array([1, 2, 3, 4, 5]));
  const bSameSize = makeFile("scanB.nii.gz", new Uint8Array([1, 2, 3, 4, 6]));
  const cDiffSize = makeFile("scanC.nii.gz", new Uint8Array([1, 2, 3]));

  assert.equal(await filesHaveSameBytes([a1], [a2]), true);
  assert.equal(await filesHaveSameBytes([a1], [bSameSize]), false);
  assert.equal(await filesHaveSameBytes([a1], [cDiffSize]), false);
  assert.equal(await filesHaveSameBytes([], [a1]), false);
  assert.equal(await filesHaveSameBytes([a1], [a1, a2]), false);
});

test("bindPrimaryCompanionGuard clears stale companions on different bytes, keeps on identical bytes, and respects async race", async () => {
  const h = makeHarness([
    { role: "primary", label: "primary scan", isPrimary: true },
    { role: "mask", label: "ROI mask", isPrimary: false },
  ]);
  const loadedEvents = [];
  bindPrimaryCompanionGuard({
    roles: h.roles,
    inputSection: h.inputSection,
    log: { log: (msg) => h.logs.push(msg) },
    getStatusEl: () => h.statusEl,
    onPrimaryLoaded: (_files, meta) => loadedEvents.push(meta),
  });

  const patA = makeFile("patA.nii.gz", "AAAA-patient-A-bytes");
  const patACopy = makeFile("patA.nii.gz", "AAAA-patient-A-bytes");
  const patBSameSize = makeFile("patB.nii.gz", "BBBB-patient-B-bytes");
  const maskA = makeFile("maskA.nii.gz", "mask-A");

  await h.pick("primary", patA);
  await h.pick("mask", maskA);
  await flush();
  assert.equal(h.roles[1].filesInfo.hidden, false);

  // Byte-identical re-pick keeps companion without clearing
  await h.pick("primary", patACopy);
  await flush();
  assert.equal(h.roles[1].filesInfo.hidden, false);
  assert.equal(h.logs.length, 0);
  assert.equal(loadedEvents.at(-1).samePrimary, true);

  // Same-size different bytes clears companion with Undo + status + log
  await h.pick("primary", patBSameSize);
  await flush();
  assert.equal(h.roles[1].filesInfo.hidden, true);
  assert.ok(h.logs.some((m) => /Cleared ROI mask \(different file\)\./.test(m)));
  assert.match(h.statusEl.textContent, /Cleared ROI mask \(different file\)\./);
  assert.ok(h.undoEvents.some((e) => e.role === "mask" && e.detail.restoreWithUndo === true));
  assert.equal(loadedEvents.at(-1).samePrimary, false);

  // Race: mask picked while slow primary C is still reading must survive
  const maskB = makeFile("maskB.nii.gz", "mask-B");
  await h.pick("mask", maskB);
  await flush();
  let resolveSlowPrimary;
  const slowPromise = new Promise((res) => {
    resolveSlowPrimary = res;
  });
  h.pick("primary", slowPromise);
  await flush();
  const maskC = makeFile("maskC.nii.gz", "mask-C");
  await h.pick("mask", maskC);
  await flush();
  resolveSlowPrimary([makeFile("patC_big.nii.gz", "CCCC-much-larger-patient-C-bytes")]);
  await flush();
  assert.equal(h.roles[1].filesInfo.hidden, false);
  assert.equal(h.roles[1].filesInfo.textContent, "maskC.nii.gz");
});

test("bindPrimaryCompanionGuard keeps companions when reading the new primary fails and stops appending notice after a cleared slot is refilled", async () => {
  const h = makeHarness([
    { role: "primary", label: "primary scan", isPrimary: true },
    { role: "mask", label: "ROI mask", isPrimary: false },
  ]);
  bindPrimaryCompanionGuard({
    roles: h.roles,
    inputSection: h.inputSection,
    log: { log: (msg) => h.logs.push(msg) },
    getStatusEl: () => h.statusEl,
  });

  const patA = makeFile("patA.nii.gz", "AAAA-patient-A-bytes");
  const maskA = makeFile("maskA.nii.gz", "mask-A");
  await h.pick("primary", patA);
  await h.pick("mask", maskA);
  await flush();

  // Rejected primary promise: old primary stays loaded, so companion must stay too
  const rejected = Promise.reject(new Error("corrupt primary"));
  rejected.catch(() => {});
  h.pick("primary", rejected).catch(() => {});
  await flush();
  assert.equal(h.roles[1].filesInfo.hidden, false);
  assert.equal(h.roles[1].filesInfo.textContent, "maskA.nii.gz");
  assert.equal(h.logs.length, 0);

  // Empty primary resolution while old primary stays visible -> keep companion
  await h.pick("primary", Promise.resolve([]));
  await flush();
  assert.equal(h.roles[1].filesInfo.hidden, false);
  assert.equal(h.logs.length, 0);

  // Empty primary resolution when slot actually empties the old primary -> clear companion
  const evEmpty = new CustomEvent("nd-files", { detail: { files: Promise.resolve([]) } });
  Object.defineProperty(evEmpty, "target", { value: h.roles[0].field });
  h.roles[0].filesInfo.hidden = false;
  h.inputSection.dispatchEvent(evEmpty);
  h.roles[0].filesInfo.hidden = true;
  await flush();
  assert.equal(h.roles[1].filesInfo.hidden, true);
  assert.ok(h.logs.some((m) => m === "Cleared ROI mask."));

  // Different filename with identical placeholder bytes (as in dummy-file smoke tests) clears companion
  await h.pick("primary", makeFile("subj_a.nii", new Uint8Array(352)));
  await h.pick("mask", makeFile("subj_a_mask.nii", new Uint8Array(352)));
  await flush();
  await h.pick("primary", makeFile("subj_b.nii", new Uint8Array(352)));
  await flush();
  assert.equal(h.roles[1].filesInfo.hidden, true);

  // Refilling a cleared slot must stop the cleared notice from being appended to the new mask's status
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><div id=\"statusText\">Ready</div>");
  const prevMO = globalThis.MutationObserver;
  const prevNode = globalThis.Node;
  globalThis.MutationObserver = dom.window.MutationObserver;
  globalThis.Node = dom.window.Node;
  try {
    const h2 = makeHarness([
      { role: "primary", label: "primary scan", isPrimary: true },
      { role: "mask", label: "ROI mask", isPrimary: false },
    ]);
    const statusEl = dom.window.document.getElementById("statusText");
    bindPrimaryCompanionGuard({
      roles: h2.roles,
      inputSection: h2.inputSection,
      log: { log: (msg) => h2.logs.push(msg) },
      getStatusEl: () => statusEl,
    });
    await h2.pick("primary", makeFile("patA.nii.gz", "AAAA-bytes"));
    await h2.pick("mask", makeFile("patA_mask.nii.gz", "mask-A"));
    await flush();

    // Primary B arrives while status is still "Reading..." (simulating async readScan)
    statusEl.textContent = "Reading primary scan";
    await h2.pick("primary", makeFile("patB.nii.gz", "BBBB-different"));
    statusEl.textContent = "Ready";
    await flush();
    assert.equal(h2.roles[1].filesInfo.hidden, true);
    assert.match(statusEl.textContent, /Cleared ROI mask \(different file\)\./);

    // User now loads patC_mask.nii.gz into the cleared mask slot; status must NOT re-append Cleared notice
    await h2.pick("mask", makeFile("patC_mask.nii.gz", "mask-C"));
    statusEl.textContent = "Loaded patC_mask.nii.gz";
    await flush();
    assert.equal(statusEl.textContent, "Loaded patC_mask.nii.gz");
  } finally {
    globalThis.MutationObserver = prevMO;
    globalThis.Node = prevNode;
  }
});

test("bindPrimaryCompanionGuard still reports restoreWithUndo when workspace example reset hides companion before primary resolves", async () => {
  const h = makeHarness([
    { role: "primary", label: "primary volume", isPrimary: true },
    { role: "secondary", label: "secondary volume", isPrimary: false },
  ]);
  const exampleSelector = {
    async onLoad(example, helpers) {
      await helpers.fetchFiles();
      h.roles[0].filesInfo.hidden = false;
      h.roles[0].filesInfo.textContent = "ex_tr1.nii.gz";
      h.roles[1].filesInfo.hidden = false;
      h.roles[1].filesInfo.textContent = "ex_tr2.nii.gz";
    },
  };
  bindPrimaryCompanionGuard({
    roles: h.roles,
    inputSection: h.inputSection,
    exampleSelector,
    log: { log: (msg) => h.logs.push(msg) },
    getStatusEl: () => h.statusEl,
  });

  const exTr1 = makeFile("ex_tr1.nii.gz", "example-tr1");
  const exTr2 = makeFile("ex_tr2.nii.gz", "example-tr2");
  await exampleSelector.onLoad(
    {
      files: [
        { role: "primary", name: "ex_tr1.nii.gz" },
        { role: "secondary", name: "ex_tr2.nii.gz" },
      ],
    },
    { fetchFiles: async () => [exTr1, exTr2] }
  );

  // Simulate page-drop of a new primary where workspace.js's beforeExample reset hides
  // secondaryFiles synchronously/in microtask 1 before companions.js's async IIFE resumes.
  const dropPromise = Promise.resolve([makeFile("subject_b_tr1.nii", new Uint8Array(352))]);
  const ev = new CustomEvent("nd-files", { detail: { files: dropPromise } });
  Object.defineProperty(ev, "target", { value: h.roles[0].field });
  h.inputSection.dispatchEvent(ev);
  dropPromise.then(() => {
    h.roles[1].filesInfo.hidden = true;
    h.roles[1].filesInfo.textContent = "";
    h.roles[0].filesInfo.textContent = "subject_b_tr1.nii";
  });
  await flush();

  assert.ok(
    h.undoEvents.some((e) => e.role === "secondary" && e.detail.restoreWithUndo === true && e.detail.files.length === 0)
  );
});

test("bindPrimaryCompanionGuard rapid A->B->B replacement still compares against verified A and gates Run until settled", async () => {
  const h = makeHarness([
    { role: "image", label: "DSC series", isPrimary: true },
    { role: "mask", label: "ROI mask", isPrimary: false },
  ]);
  h.inputSection.dataset = {};
  const runBtn = { disabled: false };
  let settledCount = 0;
  h.inputSection.addEventListener("nd-companion-validation-settled", () => {
    settledCount += 1;
  });

  const resolvers = [];
  const guard = bindPrimaryCompanionGuard({
    roles: h.roles,
    inputSection: h.inputSection,
    getStatusEl: () => h.statusEl,
    getRunButton: () => runBtn,
    log: { log: (msg) => h.logs.push(msg) },
    compareFiles: (prev, next) =>
      new Promise((resolve) => {
        resolvers.push({ prev, next, resolve });
      }),
  });

  const fileA = makeFile("scan.nii.gz", "patient-A-bytes");
  const fileB1 = makeFile("scan.nii.gz", "patient-B-bytes");
  const fileB2 = makeFile("scan.nii.gz", "patient-B-bytes");
  const maskA = makeFile("maskA.nii.gz", "mask-A");

  await h.pick("image", fileA);
  await h.pick("mask", maskA);
  await flush();
  assert.equal(h.roles[1].filesInfo.hidden, false);

  // First replacement: A -> B1 (delayed comparison)
  await h.pick("image", fileB1);
  await flush();
  assert.equal(resolvers.length, 1);
  assert.equal(resolvers[0].prev[0], fileA);
  assert.equal(resolvers[0].next[0], fileB1);
  assert.equal(guard.isValidationPending(), true);
  assert.equal(h.inputSection.dataset.companionValidationPending, "1");
  assert.equal(runBtn.disabled, true);

  // Second rapid replacement before first finishes: select B2 (same name/size/bytes as B1, different from A)
  await h.pick("image", fileB2);
  await flush();
  assert.equal(resolvers.length, 2);
  assert.equal(resolvers[1].prev[0], fileA);
  assert.equal(resolvers[1].next[0], fileB2);

  // Resolve superseded comparison 1 (ignored), then resolve comparison 2 as false (A !== B2)
  resolvers[0].resolve(false);
  await flush();
  assert.equal(guard.isValidationPending(), true);
  assert.equal(h.roles[1].filesInfo.hidden, false);

  resolvers[1].resolve(false);
  await guard.waitForValidation();
  await flush();
  assert.equal(guard.isValidationPending(), false);
  assert.equal(h.inputSection.dataset.companionValidationPending, undefined);
  assert.equal(h.roles[1].filesInfo.hidden, true);
  assert.ok(settledCount >= 1);
  guard.dispose();
});

test("bindPrimaryCompanionGuard clears stale companions conservatively when compareFiles throws", async () => {
  const h = makeHarness([
    { role: "image", label: "DSC series", isPrimary: true },
    { role: "mask", label: "ROI mask", isPrimary: false },
  ]);
  h.inputSection.dataset = {};
  const guard = bindPrimaryCompanionGuard({
    roles: h.roles,
    inputSection: h.inputSection,
    getStatusEl: () => h.statusEl,
    log: { log: (msg) => h.logs.push(msg) },
    compareFiles: async () => {
      throw new Error("digest failed");
    },
  });

  await h.pick("image", makeFile("scan.nii.gz", "patient-A"));
  await h.pick("mask", makeFile("maskA.nii.gz", "mask-A"));
  await flush();
  assert.equal(h.roles[1].filesInfo.hidden, false);

  await h.pick("image", makeFile("scan.nii.gz", "patient-A"));
  await guard.waitForValidation();
  await flush();
  assert.equal(h.roles[1].filesInfo.hidden, true);
  assert.equal(guard.isValidationPending(), false);
  guard.dispose();
});

test("bindPrimaryCompanionGuard ignores late-resolving file promises after newer pick or clear", async () => {
  const h = makeHarness([
    { role: "image", label: "DSC series", isPrimary: true },
    { role: "mask", label: "ROI mask", isPrimary: false },
  ]);
  const guard = bindPrimaryCompanionGuard({
    roles: h.roles,
    inputSection: h.inputSection,
    getStatusEl: () => h.statusEl,
  });

  // Reversed resolution: slowMask selected first, freshMask selected second and resolves first
  let resolveSlow;
  const slowPromise = new Promise((r) => {
    resolveSlow = r;
  });
  const slowMask = makeFile("slowMask.nii", "slow");
  const freshMask = makeFile("freshMask.nii", "fresh");
  h.pick("mask", slowPromise);
  await h.pick("mask", freshMask);
  await flush();
  const undoCountAfterFresh = h.undoEvents.filter((e) => e.role === "mask").length;

  resolveSlow([slowMask]);
  await flush();
  assert.equal(guard.getTrackedFiles(h.roles[1].input)[0], freshMask);
  const maskEventsAfterSlow = h.undoEvents.filter((e) => e.role === "mask");
  assert.equal(maskEventsAfterSlow.length, undoCountAfterFresh);
  assert.ok(!maskEventsAfterSlow.some((e) => e.detail.files?.[0] === slowMask));

  // Clear-while-pending: pendingMask selected then Clear clicked before promise resolves
  let resolveCleared;
  const clearedPromise = new Promise((r) => {
    resolveCleared = r;
  });
  const pendingMask = makeFile("pendingMask.nii", "pending");
  h.pick("mask", clearedPromise);
  h.roles[1].clearBtn.click();
  await flush();
  const countAfterClear = h.undoEvents.filter((e) => e.role === "mask").length;

  resolveCleared([pendingMask]);
  await flush();
  assert.deepEqual(guard.getTrackedFiles(h.roles[1].input), []);
  assert.equal(h.undoEvents.filter((e) => e.role === "mask").length, countAfterClear);
  guard.dispose();
});

test("bindPrimaryCompanionGuard refreshes companion snapshot on A->B(pending)->maskB->C and clears maskB for C", async () => {
  const h = makeHarness([
    { role: "image", label: "DSC series", isPrimary: true },
    { role: "mask", label: "ROI mask", isPrimary: false },
  ]);
  h.inputSection.dataset = {};
  const resolvers = [];
  const guard = bindPrimaryCompanionGuard({
    roles: h.roles,
    inputSection: h.inputSection,
    getStatusEl: () => h.statusEl,
    compareFiles: (prev, next) =>
      new Promise((resolve) => {
        resolvers.push({ prev, next, resolve });
      }),
  });

  const fileA = makeFile("scan.nii.gz", "patient-A");
  const fileB = makeFile("scan.nii.gz", "patient-B");
  const fileC = makeFile("scan.nii.gz", "patient-C");
  const maskA = makeFile("maskA.nii.gz", "mask-A");
  const maskB = makeFile("maskB.nii.gz", "mask-B");

  await h.pick("image", fileA);
  await h.pick("mask", maskA);
  await flush();

  // Start B (comparison pending), pick maskB for B, then replace with C
  await h.pick("image", fileB);
  await flush();
  await h.pick("mask", maskB);
  await flush();
  await h.pick("image", fileC);
  await flush();

  // Resolve superseded B comparison and all C comparisons as false (different bytes)
  for (const r of resolvers) r.resolve(false);
  await flush();
  for (const r of resolvers) r.resolve(false);
  await guard.waitForValidation();
  await flush();

  assert.equal(h.roles[1].filesInfo.hidden, true);
  assert.deepEqual(guard.getTrackedFiles(h.roles[1].input), []);
  guard.dispose();
});

test("bindPrimaryCompanionGuard assigns newly added companion during pending replacement to prevPrimaryFiles (A->B->maskB->A clears maskB)", async () => {
  const h = makeHarness([
    { role: "image", label: "DSC series", isPrimary: true },
    { role: "mask", label: "ROI mask", isPrimary: false },
  ]);
  h.inputSection.dataset = {};
  const resolvers = [];
  const guard = bindPrimaryCompanionGuard({
    roles: h.roles,
    inputSection: h.inputSection,
    getStatusEl: () => h.statusEl,
    compareFiles: (prev, next) =>
      new Promise((resolve) => {
        resolvers.push({ prev, next, resolve });
      }),
  });

  const fileA1 = makeFile("scan.nii.gz", "patient-A");
  const fileB = makeFile("scan.nii.gz", "patient-B");
  const fileA2 = makeFile("scan.nii.gz", "patient-A");
  const maskB = makeFile("maskB.nii.gz", "mask-B");

  // Start with A (no mask), start B (pending), pick maskB, then reselect byte-identical A
  await h.pick("image", fileA1);
  await flush();
  await h.pick("image", fileB);
  await flush();
  await h.pick("mask", maskB);
  await flush();
  await h.pick("image", fileA2);
  await flush();

  // Resolve comparisons: A1 vs A2 is true, but B vs A2 (owner of maskB) is false
  while (resolvers.length) {
    const r = resolvers.shift();
    const same =
      (r.prev[0] === fileA1 && r.next[0] === fileA2) ||
      (r.prev[0] === fileA2 && r.next[0] === fileA1);
    r.resolve(same);
    await flush();
  }
  await guard.waitForValidation();
  await flush();

  assert.equal(h.roles[1].filesInfo.hidden, true);
  assert.deepEqual(guard.getTrackedFiles(h.roles[1].input), []);
  guard.dispose();
});

test("bindPrimaryCompanionGuard preserves companion ownership across explicit primary Clear without breaking companion-first loads", async () => {
  const h = makeHarness([
    { role: "image", label: "DSC series", isPrimary: true },
    { role: "mask", label: "ROI mask", isPrimary: false },
  ]);
  h.inputSection.dataset = {};
  const guard = bindPrimaryCompanionGuard({
    roles: h.roles,
    inputSection: h.inputSection,
    getStatusEl: () => h.statusEl,
    clearCompanionsOnPrimaryClear: false,
  });

  // 1. Picking companion first (before any primary) and then picking primary A keeps the companion
  const maskPre = makeFile("pre_mask.nii.gz", "pre-mask");
  const fileA = makeFile("patA.nii.gz", "patient-A");
  await h.pick("mask", maskPre);
  await h.pick("image", fileA);
  await flush();
  assert.equal(h.roles[1].filesInfo.hidden, false);
  assert.equal(h.roles[1].filesInfo.textContent, "pre_mask.nii.gz");

  // 2. Explicit Clear on primary leaves mask visible, then loading different patient B clears it with restoreWithUndo
  h.roles[0].clearBtn.click();
  await flush();
  assert.equal(h.roles[1].filesInfo.hidden, false);

  const fileB = makeFile("patB.nii.gz", "patient-B");
  await h.pick("image", fileB);
  await guard.waitForValidation();
  await flush();
  assert.equal(h.roles[1].filesInfo.hidden, true);
  assert.deepEqual(guard.getTrackedFiles(h.roles[1].input), []);
  assert.ok(
    h.undoEvents.some((e) => e.role === "mask" && e.detail.restoreWithUndo === true && e.detail.files.length === 0)
  );
  guard.dispose();
});

test("bindPrimaryCompanionGuard with clearCompanionsOnPrimaryClear invokes onBeforePrimaryReplace and clears companions on primary Clear", async () => {
  const h = makeHarness([
    { role: "primary", label: "primary volume", isPrimary: true },
    { role: "secondary", label: "secondary volume", isPrimary: false },
    { role: "mask", label: "ROI mask", isPrimary: false },
  ]);
  let beforeReplaceCalls = 0;
  const guard = bindPrimaryCompanionGuard({
    roles: h.roles,
    inputSection: h.inputSection,
    log: { log: (msg) => h.logs.push(msg) },
    getStatusEl: () => h.statusEl,
    clearCompanionsOnPrimaryClear: true,
    syncUndoEmptyChange: true,
    onBeforePrimaryReplace: () => {
      beforeReplaceCalls += 1;
    },
  });

  const a1 = makeFile("patA_dam1.nii.gz", "dam-angle-1-patient-A");
  const a1Copy = makeFile("patA_dam1.nii.gz", "dam-angle-1-patient-A");
  const b1 = makeFile("patB_dam1.nii.gz", "dam-angle-1-patient-B");

  await h.pick("primary", a1);
  await h.pick("secondary", makeFile("patA_dam2.nii.gz", "dam-angle-2-patient-A"));
  await h.pick("mask", makeFile("patA_mask.nii.gz", "mask-A"));
  await flush();

  await h.pick("primary", a1Copy);
  await flush();
  assert.equal(h.roles[1].filesInfo.hidden, false);
  assert.equal(h.roles[2].filesInfo.hidden, false);

  await h.pick("primary", b1);
  await flush();
  assert.equal(h.roles[1].filesInfo.hidden, true);
  assert.equal(h.roles[2].filesInfo.hidden, true);
  assert.equal(beforeReplaceCalls, 2);
  assert.ok(h.logs.includes("Cleared secondary volume, ROI mask (different file)."));

  await h.pick("secondary", makeFile("patB_dam2.nii.gz", "dam-angle-2-patient-B"));
  await flush();
  assert.equal(h.roles[1].filesInfo.hidden, false);
  h.roles[0].clearBtn.click();
  assert.equal(h.roles[1].filesInfo.hidden, true);
  guard.dispose();
});
