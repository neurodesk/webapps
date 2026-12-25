import test from "node:test";
import assert from "node:assert/strict";
import { MYELIN_ROLE_LABELS, wireMyelinCompanions } from "../src/companion-wiring.js";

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

function createMyelinDom() {
  const inputSection = new EventTarget();
  const statusEl = { textContent: "Drag and drop files" };
  const logs = [];
  const roles = ["image", "b1map", "mask"].map((role) => {
    const field = new EventTarget();
    field.closest = (sel) => (sel === "nd-file-field" ? field : null);
    const input = new EventTarget();
    input.tagName = "INPUT";
    const filesInfo = { hidden: true, textContent: "" };
    const clearBtn = new EventTarget();
    clearBtn.click = () => {
      filesInfo.hidden = true;
      filesInfo.textContent = "";
      clearBtn.dispatchEvent(new Event("click"));
    };
    return {
      role,
      label: MYELIN_ROLE_LABELS[role],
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

  return { inputSection, statusEl, logs, roles, pick };
}

const settle = () => new Promise((r) => setTimeout(r, 25));

test("myelin-water preserves B1+ and ROI mask on identical primary re-pick, clears on different patient, and guards async mask picks", async () => {
  const dom = createMyelinDom();
  let syncCalls = 0;

  wireMyelinCompanions({
    roles: dom.roles,
    inputSection: dom.inputSection,
    log: { log: (m) => dom.logs.push(m) },
    getStatusEl: () => dom.statusEl,
    onAfterUpdate: () => {
      syncCalls += 1;
    },
  });

  const meseA = makeFakeFile("patA_mese.nii.gz", "mese-subject-A-32echo");
  const meseACopy = makeFakeFile("patA_mese.nii.gz", "mese-subject-A-32echo");
  const meseB = makeFakeFile("patB_mese.nii.gz", "mese-subject-B-32echo");

  await dom.pick("image", meseA);
  await dom.pick("b1map", makeFakeFile("patA_b1.nii.gz", "b1-A"));
  await dom.pick("mask", makeFakeFile("patA_mask.nii.gz", "mask-A"));
  await settle();

  // Keep path: identical bytes keep both B1+ and mask
  await dom.pick("image", meseACopy);
  await settle();
  assert.equal(dom.roles[1].filesInfo.hidden, false);
  assert.equal(dom.roles[2].filesInfo.hidden, false);
  assert.equal(dom.logs.length, 0);

  // Clear path: different patient clears both B1+ and mask with log & status
  await dom.pick("image", meseB);
  await settle();
  assert.equal(dom.roles[1].filesInfo.hidden, true);
  assert.equal(dom.roles[2].filesInfo.hidden, true);
  assert.ok(dom.logs.includes("Cleared B1+ map, ROI mask (different file)."));
  assert.match(dom.statusEl.textContent, /Cleared B1\+ map, ROI mask \(different file\)\./);
  assert.ok(syncCalls >= 3);

  // Race path: picking a fresh mask while a large primary is still loading leaves the fresh mask intact
  await dom.pick("mask", makeFakeFile("old_mask.nii.gz", "old"));
  await settle();
  let finishMeseC;
  dom.pick("image", new Promise((res) => { finishMeseC = res; }));
  await settle();
  await dom.pick("mask", makeFakeFile("new_mask.nii.gz", "new"));
  await settle();
  finishMeseC([makeFakeFile("patC_mese.nii.gz", "mese-subject-C-different")]);
  await settle();
  assert.equal(dom.roles[2].filesInfo.hidden, false);
  assert.equal(dom.roles[2].filesInfo.textContent, "new_mask.nii.gz");
});
