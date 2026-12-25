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
    promise.then((files) => {
      if (Array.isArray(files) && files.length) {
        r.filesInfo.hidden = false;
        r.filesInfo.textContent = files[0].name;
        statusEl.textContent = `Loaded ${files[0].name}`;
      }
    });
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
