import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { writeNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { createAnalysis } from "../src/workspace.js";
import { orderVisitFiles } from "../src/tables.js";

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

async function flush(turns = 12) {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function mountDom(html) {
  const dom = new JSDOM(html, { url: "https://webapps.neurodesk.org/test-app/" });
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
  const cleanup = () => {
    window.dispatchEvent(new window.Event("pagehide"));
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
    dom.window.close();
  };
  return { window, cleanup };
}

test("4D scan field stacks multi-echo DICOM outputs and prefills echo times, while 3D field reports echo split", async () => {
  const html = `<!doctype html><html><body>
    <aside id="controls">
      <section id="inputSection">
        <div id="exampleControl"></div>
        <div class="nd-field"><div id="echoesSlot"></div><span id="echoesFiles" hidden></span></div>
        <span id="fileInfo" hidden></span>
      </section>
      <section id="taskSection">
        <input id="times" type="text" value="10,30,50,70" />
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
  const { window, cleanup } = mountDom(html);
  try {
    const $ = (id) => window.document.getElementById(id);
    const contract = {
      schemaVersion: 2,
      app: "t2-test",
      operations: {
        analyze: {
          title: "Fit T2",
          description: "Test",
          inputs: {
            echoes: { type: "neuro:volume", formats: ["nifti", "dicom"], description: "4D multi-echo spin echo", minimum: 1, maximum: 1 },
          },
          parameters: {
            times: { type: "string", default: "10,30,50,70", description: "Echo times (ms)" },
          },
          artifacts: {
            metrics: { type: "neuro:table", mediaType: "text/csv", minimum: 1, maximum: 1 },
            provenance: { type: "neuro:provenance", mediaType: "application/json", minimum: 1, maximum: 1 },
          },
        },
      },
    };
    const e1 = new File([makeNiftiBytes([3, 3, 2], 100)], "mese_e1.nii");
    const j1 = new File([JSON.stringify({ SeriesNumber: 5, EchoTime: 0.013 })], "mese_e1.json");
    const e2 = new File([makeNiftiBytes([3, 3, 2], 50)], "mese_e2.nii");
    const j2 = new File([JSON.stringify({ SeriesNumber: 5, EchoTime: 0.026 })], "mese_e2.json");
    const physio = new File(["1 2 3"], "mese_physio.tsv");

    const toolbar = window.document.createElement("div");
    toolbar.actions = window.document.createElement("div");
    toolbar.append(toolbar.actions);
    const log = window.document.createElement("div");
    log.log = () => {};

    createAnalysis({
      app: { id: "t2-test", title: "T2 Test" },
      contract,
      examples: [],
      readImageFiles: async () => [e2, j2, e1, j1, physio],
      makeWorker: () => ({ postMessage() {}, terminate() {} }),
      toolbar,
      info: { open: () => {} },
      log,
    });

    const input = window.document.querySelector('#echoesSlot input[type="file"]');
    Object.defineProperty(input, "files", { value: [new File(["dcm"], "im001")], configurable: true });
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
    await flush();

    assert.equal($("times").value, "13,26");
    assert.equal($("runButton").disabled, false);
    assert.match($("statusText").textContent, /2 echoes/);
  } finally {
    cleanup();
  }
});

test("multi-echo stacking prefills echoSpacingMs for uniform echoes and switches mode to vfa for FlipAngle series", async () => {
  const html = `<!doctype html><html><body>
    <aside id="controls">
      <section id="inputSection">
        <div id="exampleControl"></div>
        <div class="nd-field"><div id="imageSlot"></div><span id="imageFiles" hidden></span></div>
        <span id="fileInfo" hidden></span>
      </section>
      <section id="taskSection">
        <select id="mode"><option value="molli">MOLLI</option><option value="vfa">VFA</option><option value="ir">IR</option></select>
        <input id="flipAnglesDeg" type="text" value="" />
        <input id="trMs" type="number" value="20" />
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
  const { window, cleanup } = mountDom(html);
  try {
    const $ = (id) => window.document.getElementById(id);
    const contract = {
      schemaVersion: 2,
      app: "t1-test",
      operations: {
        analyze: {
          title: "Fit T1",
          description: "Test",
          inputs: {
            image: { type: "neuro:volume", formats: ["nifti", "dicom"], description: "4D T1-weighted MRI series", minimum: 1, maximum: 1 },
          },
          parameters: {
            mode: { type: "string", enum: ["molli", "vfa", "ir"], default: "molli", description: "Mode" },
            flipAnglesDeg: { type: "string", default: "", description: "Flip angles" },
            trMs: { type: "number", default: 20, minimum: 0.5, maximum: 5000, description: "TR" },
          },
          artifacts: {
            metrics: { type: "neuro:table", mediaType: "text/csv", minimum: 1, maximum: 1 },
            provenance: { type: "neuro:provenance", mediaType: "application/json", minimum: 1, maximum: 1 },
          },
        },
      },
    };
    const f1 = new File([makeNiftiBytes([3, 3, 2], 80)], "fa3.nii");
    const j1 = new File([JSON.stringify({ SeriesNumber: 1, FlipAngle: 3, RepetitionTimeExcitation: 0.008, RepetitionTime: 0.12 })], "fa3.json");
    const f2 = new File([makeNiftiBytes([3, 3, 2], 40)], "fa15.nii");
    const j2 = new File([JSON.stringify({ SeriesNumber: 1, FlipAngle: 15, RepetitionTime: 0.008 })], "fa15.json");
    const toolbar = window.document.createElement("div");
    toolbar.actions = window.document.createElement("div");
    toolbar.append(toolbar.actions);
    const log = window.document.createElement("div");
    log.log = () => {};

    createAnalysis({
      app: { id: "t1-test", title: "T1 Test" },
      contract,
      examples: [],
      readImageFiles: async () => [f2, j2, f1, j1],
      makeWorker: () => ({ postMessage() {}, terminate() {} }),
      toolbar,
      info: { open: () => {} },
      log,
    });
    const input = window.document.querySelector('#imageSlot input[type="file"]');
    Object.defineProperty(input, "files", { value: [new File(["dcm"], "im001")], configurable: true });
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
    await flush();

    assert.equal($("flipAnglesDeg").value, "3,15");
    assert.equal($("mode").value, "vfa");
    assert.equal($("trMs").value, "8");
  } finally {
    cleanup();
  }
});

test("minimum file count hint and orderFiles reorder controls work before running", async () => {
  const html = `<!doctype html><html><body>
    <aside id="controls">
      <section id="inputSection">
        <div id="exampleControl"></div>
        <div class="nd-field"><div id="tablesSlot"></div><p id="tablesFiles" hidden></p></div>
        <span id="fileInfo" hidden></span>
      </section>
      <section id="taskSection">
        <button id="runButton" type="button">Compare</button>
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
  const { window, cleanup } = mountDom(html);
  try {
    const $ = (id) => window.document.getElementById(id);
    const contract = {
      schemaVersion: 2,
      app: "ortho-test",
      operations: {
        analyze: {
          title: "Compare",
          description: "Test",
          inputs: {
            tables: { type: "neuro:table", formats: ["csv"], description: "Visit CSVs", minimum: 2, maximum: 10 },
          },
          parameters: {},
          artifacts: {
            metrics: { type: "neuro:table", mediaType: "text/csv", minimum: 1, maximum: 1 },
            provenance: { type: "neuro:provenance", mediaType: "application/json", minimum: 1, maximum: 1 },
          },
        },
      },
    };
    const posted = [];
    const toolbar = window.document.createElement("div");
    toolbar.actions = window.document.createElement("div");
    toolbar.append(toolbar.actions);
    const log = window.document.createElement("div");
    log.log = () => {};

    createAnalysis({
      app: { id: "ortho-test", title: "Ortho Test" },
      contract,
      examples: [],
      orderFiles: { tables: orderVisitFiles },
      makeWorker: () => ({
        postMessage(payload) {
          posted.push(payload);
        },
        terminate() {},
      }),
      toolbar,
      info: { open: () => {} },
      log,
    });

    const input = window.document.querySelector('#tablesSlot input[type="file"]');
    const f1 = new File(["id,value\na,1"], "only.csv");
    Object.defineProperty(input, "files", { value: [f1], configurable: true });
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
    await flush();

    assert.equal($("runButton").disabled, true);
    assert.match($("runButton").title, /at least 2 files/);
    assert.match($("tablesFiles").textContent, /at least 2 files/);

    const fAfter = new File(["id,value\na,3"], "after_ceph.csv");
    const fBefore = new File(["id,value\na,7"], "before_ceph.csv");
    Object.defineProperty(input, "files", { value: [fAfter, fBefore], configurable: true });
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
    await flush();

    assert.equal($("runButton").disabled, false);
    const labelsBeforeMove = [...$("tablesFiles").querySelectorAll(".nd-stage-label")].map((n) => n.textContent);
    assert.deepEqual(labelsBeforeMove, ["1. before_ceph.csv", "2. after_ceph.csv"]);

    // Click Move earlier on second file -> swaps to after_ceph.csv first and keeps keyboard focus on moved file
    const moveUp = $("tablesFiles").querySelector('button[aria-label="Move after_ceph.csv earlier"]');
    moveUp.focus();
    moveUp.click();
    await flush();

    const labelsAfterMove = [...$("tablesFiles").querySelectorAll(".nd-stage-label")].map((n) => n.textContent);
    assert.deepEqual(labelsAfterMove, ["1. after_ceph.csv", "2. before_ceph.csv"]);
    assert.equal(window.document.activeElement.tagName, "BUTTON");
    assert.match(window.document.activeElement.getAttribute("aria-label"), /^Move after_ceph\.csv /);

    $("runButton").click();
    await flush(4);
    assert.equal(posted.length, 1);
    assert.deepEqual(
      posted[0].inputs.tables.map((f) => f.name),
      ["after_ceph.csv", "before_ceph.csv"]
    );
    assert.deepEqual(posted[0].meta, { userOrderedRoles: ["tables"] });
  } finally {
    cleanup();
  }
});
