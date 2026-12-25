import test from "node:test";
import assert from "node:assert/strict";
import { DSC_ROLE_LABELS, wireDscCompanions } from "../src/companion-wiring.js";

function makeFakeFile(name, text) {
  const bytes = new TextEncoder().encode(text);
  return {
    name,
    size: bytes.byteLength,
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  };
}

function createDscDom() {
  const inputSection = new EventTarget();
  const statusEl = { textContent: "Drag and drop files" };
  const logs = [];
  const undoCalls = [];
  const roles = ["image", "mask", "aifMask"].map((role) => {
    const field = new EventTarget();
    field.closest = (sel) => (sel === "nd-file-field" ? field : null);
    const input = new EventTarget();
    input.tagName = "INPUT";
    input.files = [];
    input.addEventListener("nd-files", (ev) => undoCalls.push({ role, detail: ev.detail }));
    const filesInfo = { hidden: true, textContent: "" };
    const clearBtn = new EventTarget();
    clearBtn.click = () => {
      filesInfo.hidden = true;
      filesInfo.textContent = "";
      clearBtn.dispatchEvent(new Event("click"));
    };
    return {
      role,
      label: DSC_ROLE_LABELS[role],
      isPrimary: role === "image",
      input,
      field,
      filesInfo,
      clearBtn,
    };
  });

  function pick(role, filesOrPromise) {
    const entry = roles.find((r) => r.role === role);
    const promise =
      typeof filesOrPromise?.then === "function"
        ? filesOrPromise
        : Promise.resolve([filesOrPromise]);
    const ev = new CustomEvent("nd-files", { detail: { files: promise } });
    Object.defineProperty(ev, "target", { value: entry.field });
    inputSection.dispatchEvent(ev);
    promise.then((files) => {
      entry.filesInfo.hidden = false;
      entry.filesInfo.textContent = files[0].name;
      statusEl.textContent = `Loaded ${files[0].name}`;
    });
    return promise;
  }

  return { inputSection, statusEl, logs, undoCalls, roles, pick };
}

const settle = () => new Promise((r) => setTimeout(r, 25));

test("dsc-mri keeps mask/TR on byte-identical re-pick, blanks stale TR on different scan, guards async TR races, and restores settings on Undo", async () => {
  const dom = createDscDom();
  const trSecEl = new EventTarget();
  trSecEl.value = "";
  const teMsEl = new EventTarget();
  teMsEl.value = "";
  const taskSection = new EventTarget();
  const statusContainer = new EventTarget();
  statusContainer.querySelector = () => null;
  const undoBtn = new EventTarget();
  undoBtn.closest = (sel) => (sel === ".nd-status-undo" ? undoBtn : null);

  const editTr = (val) => {
    trSecEl.value = val;
    trSecEl.dispatchEvent(new Event("input"));
    taskSection.dispatchEvent(new Event("input"));
  };

  let headerResolvers = {};
  const headerTrByName = {
    "patA_dsc.nii.gz": 1.5,
    "patB_missing_tr.nii.gz": null,
    "patC_dsc.nii.gz": 1.8,
  };

  const guard = wireDscCompanions({
    roles: dom.roles,
    inputSection: dom.inputSection,
    log: { log: (m) => dom.logs.push(m) },
    getStatusEl: () => dom.statusEl,
    trSecEl,
    taskSection,
    statusContainer,
    captureParams: () => ({ teMs: teMsEl.value, trSec: trSecEl.value }),
    restoreParams: (snap) => {
      teMsEl.value = snap.teMs;
      trSecEl.value = snap.trSec;
    },
    readHeaderTrSec: (file) => {
      if (headerResolvers[file.name]) {
        return new Promise((resolve) => {
          headerResolvers[file.name].push(resolve);
        });
      }
      return Promise.resolve(headerTrByName[file.name] ?? null);
    },
  });

  const patA = makeFakeFile("patA_dsc.nii.gz", "dsc-patient-A-grid-64x64x1");
  const patACopy = makeFakeFile("patA_dsc.nii.gz", "dsc-patient-A-grid-64x64x1");
  const patBMissing = makeFakeFile("patB_missing_tr.nii.gz", "dsc-patient-B-grid-64x64x1");

  await dom.pick("image", patA);
  await dom.pick("mask", makeFakeFile("patA_mask.nii.gz", "maskA"));
  await dom.pick("aifMask", makeFakeFile("patA_aif.nii.gz", "aifA"));
  await settle();
  assert.equal(trSecEl.value, "1.5");

  // User edits TR and re-picks exact same scan -> keep masks and user TR
  teMsEl.value = "45";
  editTr("1.243");
  await dom.pick("image", patACopy);
  await settle();
  assert.equal(dom.roles[1].filesInfo.hidden, false);
  assert.equal(dom.roles[2].filesInfo.hidden, false);
  assert.equal(trSecEl.value, "1.243");

  // Replace with different patient whose header has missing/invalid TR -> clear masks AND blank stale TR
  await dom.pick("image", patBMissing);
  await settle();
  assert.equal(dom.roles[1].filesInfo.hidden, true);
  assert.equal(dom.roles[2].filesInfo.hidden, true);
  assert.equal(trSecEl.value, "");
  assert.ok(dom.logs.some((m) => m === "Cleared ROI mask, AIF mask (different file)."));
  assert.match(dom.statusEl.textContent, /Cleared ROI mask, AIF mask \(different file\)\./);
  assert.ok(dom.undoCalls.some((u) => u.role === "aifMask" && u.detail.restoreWithUndo === true));

  // Click Undo -> restores previous TR (1.243) and TE (45) even when Undo reloads patA (header TR 1.5)
  const undoEv = new Event("click");
  Object.defineProperty(undoEv, "target", { value: undoBtn });
  statusContainer.dispatchEvent(undoEv);
  await dom.pick("image", patA);
  await settle();
  assert.equal(teMsEl.value, "45");
  assert.equal(trSecEl.value, "1.243");

  // Delayed header read for slowB must NOT overwrite user edit made after reading began
  headerResolvers["slowB.nii.gz"] = [];
  await dom.pick("image", makeFakeFile("slowB.nii.gz", "slow-B-bytes"));
  await settle();
  assert.equal(trSecEl.value, "");
  assert.equal(headerResolvers["slowB.nii.gz"].length, 1);
  editTr("2.25");
  headerResolvers["slowB.nii.gz"][0](1.11);
  await settle();
  assert.equal(trSecEl.value, "2.25");

  // Delayed header read for slowB2 must NOT overwrite subsequent scan patC's TR
  headerResolvers["slowB2.nii.gz"] = [];
  await dom.pick("image", makeFakeFile("slowB2.nii.gz", "slow-B2-bytes"));
  await settle();
  assert.equal(headerResolvers["slowB2.nii.gz"].length, 1);
  await dom.pick("image", makeFakeFile("patC_dsc.nii.gz", "patC-bytes"));
  await settle();
  assert.equal(trSecEl.value, "1.8");
  headerResolvers["slowB2.nii.gz"][0](0.99);
  await settle();
  assert.equal(trSecEl.value, "1.8");

  // Race: user picks patC_mask while slow patD_big is still reading -> patC_mask must stay loaded
  await dom.pick("mask", makeFakeFile("patC_mask_old.nii.gz", "maskOld"));
  await settle();
  let finishSlowD;
  dom.pick(
    "image",
    new Promise((res) => {
      finishSlowD = res;
    })
  );
  await settle();
  await dom.pick("mask", makeFakeFile("patD_mask.nii.gz", "maskD"));
  await settle();
  finishSlowD([makeFakeFile("patD_big.nii.gz", "dsc-patient-D-much-bigger-series")]);
  await settle();
  assert.equal(dom.roles[1].filesInfo.hidden, false);
  assert.equal(dom.roles[1].filesInfo.textContent, "patD_mask.nii.gz");

  // Explicit Clear blanks TR and retains ownership of masks so a subsequent different scan clears them
  editTr("1.243");
  await dom.pick("mask", makeFakeFile("patD_clear_mask.nii.gz", "maskD2"));
  await settle();
  dom.roles[0].clearBtn.click();
  await settle();
  assert.equal(trSecEl.value, "");
  assert.equal(dom.roles[1].filesInfo.hidden, false);
  await dom.pick("image", patBMissing);
  await settle();
  assert.equal(trSecEl.value, "");
  assert.equal(dom.roles[1].filesInfo.hidden, true);
  guard.dispose();
});

test("dsc-mri populates B header TR when A->B(pending)->C(rejected) leaves B loaded", async () => {
  const dom = createDscDom();
  const trSecEl = new EventTarget();
  trSecEl.value = "";
  const compareResolvers = [];
  const headerTrByName = { "scan.nii.gz": 1.6 };
  const fileA = makeFakeFile("scan.nii.gz", "patient-A-bytes");
  const fileB = makeFakeFile("scan.nii.gz", "patient-B-bytes");

  const guard = wireDscCompanions({
    roles: dom.roles,
    inputSection: dom.inputSection,
    getStatusEl: () => dom.statusEl,
    trSecEl,
    readHeaderTrSec: (file) => Promise.resolve(file === fileA ? 1.243 : headerTrByName[file.name] ?? null),
    compareFiles: (prev, next) =>
      new Promise((resolve) => {
        compareResolvers.push({ prev, next, resolve });
      }),
  });

  await dom.pick("image", fileA);
  await settle();
  assert.equal(trSecEl.value, "1.243");

  // Select B (same name/size, comparison pending), then C whose promise rejects before B finishes
  await dom.pick("image", fileB);
  await settle();
  const rejectC = Promise.reject(new Error("unreadable C"));
  rejectC.catch(() => {});
  const ev = new CustomEvent("nd-files", { detail: { files: rejectC } });
  Object.defineProperty(ev, "target", { value: dom.roles[0].field });
  dom.inputSection.dispatchEvent(ev);
  await settle();

  for (const r of compareResolvers) r.resolve(false);
  await guard.waitForValidation();
  await settle();
  assert.equal(trSecEl.value, "1.6");
  guard.dispose();
});

test("dsc-mri Clear keeps masks and owner: companion-first works, same file keeps masks, different file releases with Undo", async () => {
  const dom = createDscDom();
  const guard = wireDscCompanions({
    roles: dom.roles,
    inputSection: dom.inputSection,
    log: { log: (m) => dom.logs.push(m) },
    getStatusEl: () => dom.statusEl,
  });

  // 1. Companion-first then primary A keeps both masks
  const fileA1 = makeFakeFile("patA.nii.gz", "dsc-pat-A");
  const fileA2 = makeFakeFile("patA.nii.gz", "dsc-pat-A");
  const fileB = makeFakeFile("patB.nii.gz", "dsc-pat-B");
  await dom.pick("mask", makeFakeFile("pre_mask.nii.gz", "m1"));
  await dom.pick("aifMask", makeFakeFile("pre_aif.nii.gz", "a1"));
  await dom.pick("image", fileA1);
  await settle();
  assert.equal(dom.roles[1].filesInfo.hidden, false);
  assert.equal(dom.roles[2].filesInfo.hidden, false);

  // 2. Explicit Clear keeps masks, then re-loading byte-identical A keeps masks
  dom.roles[0].clearBtn.click();
  await settle();
  assert.equal(dom.roles[1].filesInfo.hidden, false);
  assert.equal(dom.roles[2].filesInfo.hidden, false);
  await dom.pick("image", fileA2);
  await guard.waitForValidation();
  await settle();
  assert.equal(dom.roles[1].filesInfo.hidden, false);
  assert.equal(dom.roles[2].filesInfo.hidden, false);

  // 3. Explicit Clear keeps masks, then loading different patient B clears both with restoreWithUndo
  dom.roles[0].clearBtn.click();
  await settle();
  assert.equal(dom.roles[1].filesInfo.hidden, false);
  assert.equal(dom.roles[2].filesInfo.hidden, false);
  dom.undoCalls.length = 0;
  await dom.pick("image", fileB);
  await guard.waitForValidation();
  await settle();
  assert.equal(dom.roles[1].filesInfo.hidden, true);
  assert.equal(dom.roles[2].filesInfo.hidden, true);
  assert.ok(dom.undoCalls.some((u) => u.role === "mask" && u.detail.restoreWithUndo === true));
  assert.ok(dom.undoCalls.some((u) => u.role === "aifMask" && u.detail.restoreWithUndo === true));
  guard.dispose();
});
