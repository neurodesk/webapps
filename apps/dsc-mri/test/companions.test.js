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

test("dsc-mri keeps mask, AIF mask, and user TR on byte-identical re-pick, clears on different patient, and avoids async race", async () => {
  const dom = createDscDom();
  let trSec = "";
  let trUserEdited = false;
  const headerTrByName = { "patA_dsc.nii.gz": "1.5", "patB_dsc.nii.gz": "2.0", "patC_big.nii.gz": "1.8" };

  wireDscCompanions({
    roles: dom.roles,
    inputSection: dom.inputSection,
    log: { log: (m) => dom.logs.push(m) },
    getStatusEl: () => dom.statusEl,
    onPrimaryClear: () => {
      trUserEdited = false;
    },
    onPrimaryLoaded: (files, { replacedPrimary, samePrimary }) => {
      if (replacedPrimary && !samePrimary) {
        trUserEdited = false;
        trSec = headerTrByName[files[0].name] ?? trSec;
      } else if (!replacedPrimary && !trUserEdited) {
        trSec = headerTrByName[files[0].name] ?? trSec;
      }
    },
  });

  const patA = makeFakeFile("patA_dsc.nii.gz", "dsc-patient-A-grid-64x64x1");
  const patACopy = makeFakeFile("patA_dsc.nii.gz", "dsc-patient-A-grid-64x64x1");
  const patB = makeFakeFile("patB_dsc.nii.gz", "dsc-patient-B-grid-64x64x1");

  await dom.pick("image", patA);
  await dom.pick("mask", makeFakeFile("patA_mask.nii.gz", "maskA"));
  await dom.pick("aifMask", makeFakeFile("patA_aif.nii.gz", "aifA"));
  await settle();
  assert.equal(trSec, "1.5");

  // User edits TR and re-picks exact same scan -> keep masks and user TR
  trSec = "1.243";
  trUserEdited = true;
  await dom.pick("image", patACopy);
  await settle();
  assert.equal(dom.roles[1].filesInfo.hidden, false);
  assert.equal(dom.roles[2].filesInfo.hidden, false);
  assert.equal(trSec, "1.243");

  // User loads patient B (same byte size & grid, different bytes) -> clear both masks & apply B's TR
  await dom.pick("image", patB);
  await settle();
  assert.equal(dom.roles[1].filesInfo.hidden, true);
  assert.equal(dom.roles[2].filesInfo.hidden, true);
  assert.equal(trSec, "2.0");
  assert.ok(dom.logs.some((m) => m === "Cleared ROI mask, AIF mask (different file)."));
  assert.match(dom.statusEl.textContent, /Cleared ROI mask, AIF mask \(different file\)\./);
  assert.ok(dom.undoCalls.some((u) => u.role === "aifMask" && u.detail.restoreWithUndo === true));

  // Race: user picks patC_mask while slow patC_big is still reading -> patC_mask must stay loaded
  await dom.pick("mask", makeFakeFile("patB_mask.nii.gz", "maskB"));
  await settle();
  let finishSlowC;
  dom.pick("image", new Promise((res) => { finishSlowC = res; }));
  await settle();
  await dom.pick("mask", makeFakeFile("patC_mask.nii.gz", "maskC"));
  await settle();
  finishSlowC([makeFakeFile("patC_big.nii.gz", "dsc-patient-C-much-bigger-series")]);
  await settle();
  assert.equal(dom.roles[1].filesInfo.hidden, false);
  assert.equal(dom.roles[1].filesInfo.textContent, "patC_mask.nii.gz");
});
