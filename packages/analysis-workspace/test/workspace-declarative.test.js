import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { writeNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { createAnalysis } from "../src/workspace.js";

function makeNiftiBytes(dims, fillValue) {
  const data = new Float32Array(dims[0] * dims[1] * dims[2]).fill(fillValue);
  return writeNiftiVolume(
    {
      dims,
      affine: [
        [1, 0, 0, 0],
        [0, 1, 0, 0],
        [0, 0, 1, 0],
        [0, 0, 0, 1],
      ],
      data,
    },
    "vol"
  );
}

async function flush(turns = 10) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function createHarness(overrides = {}) {
  const html = `<!doctype html><html><body>
    <aside id="controls">
      <section id="inputSection">
        <div id="exampleControl"></div>
        <div class="nd-field"><div id="imageSlot"></div><span id="imageFiles" hidden></span><button id="imageClear" hidden>Clear</button></div>
        <div class="nd-field"><div id="maskSlot"></div><span id="maskFiles" hidden></span><button id="maskClear" hidden>Clear</button></div>
        <span id="fileInfo" hidden></span>
      </section>
      <section id="taskSection">
        <div class="nd-field">
          <select id="model">
            <option value="mono">Mono</option>
            <option value="trunc">Trunc</option>
          </select>
        </div>
        <div class="nd-field"><input id="echoTimesMs" type="text" value="" /></div>
        <div class="nd-field"><input id="maskThresholdPct" type="number" value="15" /></div>
        <div class="nd-field"><input id="minEchoes" type="number" value="3" /></div>
        <div id="extraPanel"></div>
        <button id="runButton" type="button">Run</button>
      </section>
      <details id="outputSection"><div id="resultList"></div></details>
      <button id="aboutBtn" type="button">About</button>
      <button id="privacyBtn" type="button">Privacy</button>
      <div id="aboutContent"></div>
      <div id="privacyContent"></div>
    </aside>
    <main id="viewer">
      <div id="emptyState"></div>
      <canvas id="gl1" hidden></canvas>
      <input id="plane" type="range" hidden />
      <span id="location"></span>
      <div id="report" hidden></div>
    </main>
    <footer id="status">
      <span id="statusText"></span>
      <progress id="progress" max="100" value="0"></progress>
      <span id="elapsed"></span>
      <button id="cancelButton" type="button" hidden disabled>×</button>
    </footer>
  </body></html>`;

  const dom = new JSDOM(html, { url: "https://webapps.neurodesk.org/decl-test/" });
  const { window } = dom;
  window.matchMedia = () => ({ matches: false });
  const origCreate = window.document.createElement.bind(window.document);
  window.document.createElement = (tag, options) => {
    const node = origCreate(tag, options);
    if (String(tag).toLowerCase() === "canvas") {
      node.getContext = () => ({
        createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: () => {},
        drawImage: () => {},
        clearRect: () => {},
      });
    }
    return node;
  };
  const gl1 = window.document.getElementById("gl1");
  Object.defineProperty(gl1, "clientWidth", { value: 320, configurable: true });
  Object.defineProperty(gl1, "clientHeight", { value: 240, configurable: true });
  gl1.getContext = () => ({ drawImage: () => {}, clearRect: () => {} });

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    CustomEvent: globalThis.CustomEvent,
    Option: globalThis.Option,
    ResizeObserver: globalThis.ResizeObserver,
    devicePixelRatio: globalThis.devicePixelRatio,
  };
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.HTMLInputElement = window.HTMLInputElement;
  globalThis.CustomEvent = window.CustomEvent;
  globalThis.Option = window.Option;
  globalThis.devicePixelRatio = 1;
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };

  const scanA = makeNiftiBytes([3, 3, 2], 100);
  const scanB = makeNiftiBytes([3, 3, 2], 200);
  const maskBytes = makeNiftiBytes([3, 3, 2], 1);

  const contract = {
    schemaVersion: 2,
    app: "decl-test",
    operations: {
      analyze: {
        title: "Fit map",
        description: "Declarative workspace test",
        inputs: {
          image: { type: "neuro:volume", formats: ["nifti"], description: "4D scan", minimum: 1, maximum: 1 },
          mask: { type: "neuro:label-map", formats: ["nifti"], description: "ROI mask", minimum: 0, maximum: 1 },
        },
        parameters: {
          model: { type: "string", enum: ["mono", "trunc"], default: "mono" },
          echoTimesMs: { type: "string", default: "" },
          maskThresholdPct: { type: "number", default: 15, minimum: 0, maximum: 100 },
          minEchoes: { type: "number", default: 3, minimum: 2, maximum: 16 },
        },
        artifacts: {
          metrics: { type: "neuro:table", mediaType: "text/csv", minimum: 1, maximum: 1 },
          provenance: { type: "neuro:provenance", mediaType: "application/json", minimum: 1, maximum: 1 },
        },
      },
    },
  };

  const examples = [
    {
      id: "ex1",
      label: "Example 1",
      files: [
        { name: "scan_a.nii", role: "image", url: "https://example.test/scan_a.nii" },
        { name: "mask_a.nii", role: "mask", url: "https://example.test/mask_a.nii" },
      ],
      automation: { parameters: { model: "trunc", echoTimesMs: "5,10,15", minEchoes: 4 } },
    },
  ];

  const toolbar = window.document.createElement("div");
  toolbar.actions = window.document.createElement("div");
  toolbar.append(toolbar.actions);
  const log = window.document.createElement("div");
  log.log = () => {};

  const posted = [];
  const workers = [];
  createAnalysis({
    app: { id: "decl-test", title: "Declarative Test" },
    contract,
    examples,
    readImageFiles: async (files) => files,
    roleConfig: { mask: { kind: "mask" } },
    visibleWhen: {
      maskThresholdPct: ({ hasInput }) => !hasInput("mask"),
      minEchoes: ({ params }) => params.model === "trunc",
      extraPanel: ({ params }) => params.model === "trunc",
    },
    canRun: ({ params }) => Boolean(params.echoTimesMs.trim()) || "Enter echo times",
    companions: {
      primaryRoles: ["image"],
      preserveExampleOnCompanionEdit: true,
      clearCompanionsOnPrimaryClear: true,
      offerUndoOnPrimaryReplace: true,
      undoParameters: true,
      resetParametersOnPrimaryChange: { echoTimesMs: "", model: "mono" },
    },
    makeWorker: () => {
      const worker = {
        onmessage: null,
        onerror: null,
        postMessage(payload) {
          posted.push(payload);
          workers.push(worker);
        },
        terminate() {},
        finish() {
          this.onmessage?.({
            data: {
              note: "Complete",
              provenance: {},
              results: {
                metrics: {
                  file: new File(["a,b\n1,2\n"], "metrics.csv", { type: "text/csv" }),
                  description: "Metrics",
                  viewable: true,
                  table: { title: "Metrics", columns: ["a", "b"], rows: [["1", "2"]] },
                },
              },
            },
          });
        },
      };
      return worker;
    },
    toolbar,
    info: { open: () => {} },
    log,
    ...overrides,
  });

  const $ = (id) => window.document.getElementById(id);
  const loadExample = async () => {
    const selector = window.document.querySelector("#exampleControl nd-example-selector");
    await selector.onLoad(examples[0], {
      fetchFiles: async () => [
        new File([scanA], "scan_a.nii"),
        new File([maskBytes], "mask_a.nii"),
      ],
      assertCurrent: () => {},
    });
    await flush();
  };

  const pickFile = async (role, file) => {
    const input = window.document.querySelector(`#${role}Slot input[type="file"]`);
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
    await flush();
  };

  const cleanup = () => {
    window.dispatchEvent(new window.Event("pagehide"));
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
    dom.window.close();
  };

  return { window, $, posted, workers, scanA, scanB, maskBytes, loadExample, pickFile, cleanup };
}

test("visibleWhen, roleConfig, canRun, and automatic activeParameters filtering work without MutationObservers", async () => {
  const { window, $, posted, workers, loadExample, cleanup } = createHarness();
  try {
    // mask field carries kind="mask" natively from roleConfig.
    const maskInput = window.document.querySelector('#maskSlot input[type="file"]');
    assert.equal(maskInput.dataset.neurodeskInput, "mask");

    // Initial mono mode hides minEchoes and extraPanel; maskThresholdPct is visible.
    assert.equal($("minEchoes").closest(".nd-field").hidden, true);
    assert.equal($("extraPanel").hidden, true);
    assert.equal($("maskThresholdPct").closest(".nd-field").hidden, false);

    // Loading example switches model to trunc and supplies mask -> hides maskThresholdPct, shows minEchoes & extraPanel.
    await loadExample();
    assert.equal($("maskThresholdPct").closest(".nd-field").hidden, true);
    assert.equal($("minEchoes").closest(".nd-field").hidden, false);
    assert.equal($("extraPanel").hidden, false);
    assert.equal($("runButton").disabled, false);

    // Blanking echoTimesMs disables Run via canRun without needing any observer.
    $("echoTimesMs").value = "";
    $("taskSection").dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.equal($("runButton").disabled, true);
    assert.equal($("runButton").title, "Enter echo times");

    // Restoring echoTimesMs and switching to mono hides minEchoes and excludes it from worker payload.
    $("echoTimesMs").value = "5,10,15";
    $("model").value = "mono";
    $("taskSection").dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.equal($("minEchoes").closest(".nd-field").hidden, true);
    assert.equal($("runButton").disabled, false);

    $("runButton").click();
    await flush();
    assert.equal(posted.length, 1);
    assert.equal("minEchoes" in posted[0].parameters, false);
    assert.equal("maskThresholdPct" in posted[0].parameters, false);
    workers[0].finish();
    await flush();
  } finally {
    cleanup();
  }
});

test("built-in companions preserves example on mask clear, clears companions & resets params on primary replace, and restores params on Undo", async () => {
  const { window, $, scanB, loadExample, pickFile, cleanup } = createHarness();
  try {
    const slotDropEvents = [];
    const ndFilesEvents = [];
    const imageInput = window.document.querySelector('#imageSlot input[type="file"]');
    const maskInput = window.document.querySelector('#maskSlot input[type="file"]');
    imageInput.addEventListener("nd-slot-drop", (e) => slotDropEvents.push(e.detail));
    maskInput.addEventListener("nd-files", (e) => ndFilesEvents.push(e.detail));

    await loadExample();
    assert.equal($("echoTimesMs").value, "5,10,15");
    assert.equal($("model").value, "trunc");

    // Clearing optional companion mask preserves loaded example scan and parameters without DataTransfer replay.
    $("maskClear").click();
    await flush();
    assert.equal($("imageFiles").textContent, "scan_a.nii");
    assert.equal($("maskFiles").hidden, true);
    assert.equal($("echoTimesMs").value, "5,10,15");
    assert.equal($("maskThresholdPct").closest(".nd-field").hidden, false);

    // Reload example, then replace primary with personal scan -> clears mask with restoreWithUndo, resets echoTimesMs & model, emits nd-slot-drop.
    await loadExample();
    slotDropEvents.length = 0;
    ndFilesEvents.length = 0;

    await pickFile("image", new File([scanB], "scan_b.nii"));
    assert.equal($("maskFiles").hidden, true);
    assert.equal($("echoTimesMs").value, "");
    assert.equal($("model").value, "mono");
    assert.equal($("runButton").disabled, true);
    assert.equal(slotDropEvents.length, 1);
    assert.equal(slotDropEvents[0].previousFiles[0].name, "scan_a.nii");
    assert.ok(ndFilesEvents.some((d) => d.files.length === 0 && d.restoreWithUndo === true));

    // Clicking a simulated .nd-status-undo button restores the snapshotted parameters.
    const undoBtn = window.document.createElement("button");
    undoBtn.className = "nd-status-undo";
    $("status").append(undoBtn);
    undoBtn.click();
    await flush();
    assert.equal($("echoTimesMs").value, "5,10,15");
    assert.equal($("model").value, "trunc");
  } finally {
    cleanup();
  }
});

test("declarative resultTransfers renders transfer actions without app-id hardcoding", async () => {
  const { $, workers, loadExample, cleanup } = createHarness({
    resultTransfers: ({ inputs }) => [
      { target: "radiomics", title: "Radiomics", files: [inputs.image[0], inputs.mask[0]] },
    ],
  });
  try {
    await loadExample();
    $("runButton").click();
    await flush();
    workers[0].finish();
    await flush();
    const transferBtn = document.querySelector('[data-transfer-target="radiomics"]');
    assert.ok(transferBtn, "declarative resultTransfers button is rendered");
    assert.equal(transferBtn.textContent, "Open in Radiomics");
  } finally {
    cleanup();
  }
});
