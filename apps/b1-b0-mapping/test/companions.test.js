import test from "node:test";
import assert from "node:assert/strict";
import { B1B0_ROLE_LABELS, wireB1B0Companions } from "../src/companion-wiring.js";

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

function createB1B0Dom() {
  const inputSection = new EventTarget();
  const statusEl = { textContent: "Drag and drop files" };
  const logs = [];
  const roles = ["primary", "secondary", "magnitude", "mask"].map((role) => {
    const field = new EventTarget();
    field.closest = (sel) => (sel === "nd-file-field" ? field : null);
    const input = new EventTarget();
    input.tagName = "INPUT";
    input.files = [];
    const filesInfo = { hidden: true, textContent: "" };
    const clearBtn = new EventTarget();
    clearBtn.click = () => {
      filesInfo.hidden = true;
      filesInfo.textContent = "";
      clearBtn.dispatchEvent(new Event("click"));
    };
    return {
      role,
      label: B1B0_ROLE_LABELS[role],
      isPrimary: role === "primary",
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

test("b1-b0-mapping keeps paired secondary image only on identical primary bytes, clears on different subject, and clears companions on primary Clear", async () => {
  const dom = createB1B0Dom();
  let beforeReplaceCalls = 0;

  wireB1B0Companions({
    roles: dom.roles,
    inputSection: dom.inputSection,
    log: { log: (m) => dom.logs.push(m) },
    getStatusEl: () => dom.statusEl,
    onBeforePrimaryReplace: () => {
      beforeReplaceCalls += 1;
    },
  });

  const dam1A = makeFakeFile("patA_dam1.nii.gz", "dam-angle-1-patient-A");
  const dam1ACopy = makeFakeFile("patA_dam1.nii.gz", "dam-angle-1-patient-A");
  const dam1B = makeFakeFile("patB_dam1.nii.gz", "dam-angle-1-patient-B");

  await dom.pick("primary", dam1A);
  await dom.pick("secondary", makeFakeFile("patA_dam2.nii.gz", "dam-angle-2-patient-A"));
  await dom.pick("mask", makeFakeFile("patA_mask.nii.gz", "mask-A"));
  await settle();

  // Keep path: re-picking byte-identical first flip angle keeps paired secondary & mask
  await dom.pick("primary", dam1ACopy);
  await settle();
  assert.equal(dom.roles[1].filesInfo.hidden, false);
  assert.equal(dom.roles[3].filesInfo.hidden, false);
  assert.equal(dom.logs.length, 0);

  // Clear path: patient B first flip angle MUST clear patient A's paired secondary image and mask
  await dom.pick("primary", dam1B);
  await settle();
  assert.equal(dom.roles[1].filesInfo.hidden, true);
  assert.equal(dom.roles[3].filesInfo.hidden, true);
  assert.equal(beforeReplaceCalls, 2);
  assert.ok(dom.logs.includes("Cleared secondary volume, ROI mask (different file)."));
  assert.match(dom.statusEl.textContent, /Cleared secondary volume, ROI mask \(different file\)\./);

  // Explicit primary Clear clears companions too
  await dom.pick("secondary", makeFakeFile("patB_dam2.nii.gz", "dam-angle-2-patient-B"));
  await settle();
  assert.equal(dom.roles[1].filesInfo.hidden, false);
  dom.roles[0].clearBtn.click();
  assert.equal(dom.roles[1].filesInfo.hidden, true);
});
