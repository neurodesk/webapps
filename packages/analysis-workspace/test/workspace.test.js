import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { writeNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti-volume";
import { createAnalysis } from "../src/workspace.js";
import { volume } from "../src/volume.js";

function makeNiftiBytes(dims, fillValue, version) {
  const data = new Float32Array(dims[0] * dims[1] * dims[2]);
  data.fill(fillValue);
  return writeNiftiVolume(
    {
      dims,
      version,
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

function setupWorkspaceHarness(options = {}) {
  const {
    twoRequired = false,
    metricsViewable = true,
    extraImageResult = false,
    corruptExampleImage = false,
  } = options;
  const secondRole = twoRequired ? "label" : "mask";
  const html = `<!doctype html><html><body>
    <aside id="controls">
      <section id="inputSection">
        <div id="exampleControl"></div>
        <div class="nd-field"><div id="imageSlot"></div><span id="imageFiles" hidden></span><button id="imageClear" hidden>Clear</button></div>
        <div class="nd-field"><div id="${secondRole}Slot"></div><span id="${secondRole}Files" hidden></span><button id="${secondRole}Clear" hidden>Clear</button></div>
        <span id="fileInfo" hidden></span>
      </section>
      <section id="taskSection">
        <input id="tr" type="number" value="10" />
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

  const scanBytes = makeNiftiBytes([4, 4, 3], 120);
  const maskBytes = makeNiftiBytes([4, 4, 3], 1);
  const contract = {
    schemaVersion: 2,
    app: "test-app",
    appVersion: "0.1.20260401",
    operations: {
      analyze: {
        title: "Extract metrics",
        description: "Test analysis",
        inputs: twoRequired
          ? {
              image: { type: "neuro:volume", formats: ["nifti"], description: "Control scan", minimum: 1, maximum: 1 },
              label: { type: "neuro:volume", formats: ["nifti"], description: "Label scan", minimum: 1, maximum: 1 },
            }
          : {
              image: { type: "neuro:volume", formats: corruptExampleImage ? ["tiff"] : ["nifti"], description: "Scan", minimum: 1, maximum: 1 },
              mask: { type: "neuro:label-map", formats: ["nifti"], description: "Optional mask", minimum: 0, maximum: 1 },
            },
        parameters: {
          tr: { type: "number", default: 10, minimum: 1, maximum: 5000, description: "TR" },
        },
        artifacts: {
          metrics: { type: "neuro:table", mediaType: "text/csv", minimum: 1, maximum: 1 },
          ...(extraImageResult ? { map: { type: "neuro:volume", mediaType: "application/octet-stream", minimum: 1, maximum: 1 } } : {}),
          provenance: { type: "neuro:provenance", mediaType: "application/json", minimum: 1, maximum: 1 },
        },
      },
    },
  };

  if (options.echoInput) {
    const operation = contract.operations.analyze;
    operation.inputs.image = options.echoInput;
    operation.inputs.mask.source = "files";
    operation.parameters.echoTimesMs = { type: "string", default: "" };
    window.document.querySelector("#taskSection").insertAdjacentHTML("afterbegin", '<input id="echoTimesMs">');
  }

  const examples = [
    {
      id: "sample",
      label: "Sample with companion",
      files: corruptExampleImage
        ? [{ name: "broken.tif", role: "image", url: "https://example.test/broken.tif" }]
        : [
            { name: "scan.nii", role: "image", url: "https://example.test/scan.nii" },
            { name: `${secondRole}.nii`, role: secondRole, url: `https://example.test/${secondRole}.nii` },
          ],
      automation: { parameters: { tr: 50 } },
    },
  ];

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    CustomEvent: globalThis.CustomEvent,
    Option: globalThis.Option,
    ResizeObserver: globalThis.ResizeObserver,
    devicePixelRatio: globalThis.devicePixelRatio,
    fetch: globalThis.fetch,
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
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("automation.json")) {
      return new Response(JSON.stringify(contract), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("scan.nii")) return new Response(scanBytes, { status: 200 });
    if (url.endsWith("mask.nii")) return new Response(maskBytes, { status: 200 });
    return new Response("not found", { status: 404 });
  };

  const toolbar = window.document.createElement("div");
  toolbar.actions = window.document.createElement("div");
  toolbar.append(toolbar.actions);
  const log = window.document.createElement("div");
  log.log = () => {};
  const info = { open: () => {} };

  const pendingWorkers = [];
  const makeWorker = () => {
    const worker = {
      terminated: false,
      onmessage: null,
      onerror: null,
      postMessage(payload) {
        this.payload = payload;
        pendingWorkers.push(this);
      },
      terminate() {
        this.terminated = true;
      },
      resolveMetrics() {
        const csvFile = new File(["region,mean\nROI,42\n"], "test-app_metrics.csv", { type: "text/csv" });
        const provFile = new File(["{}\n"], "test-app_provenance.json", { type: "application/json" });
        const mapFile = new File([scanBytes], "test-app_map.nii", { type: "application/octet-stream" });
        this.onmessage?.({
          data: {
            note: "Done",
            provenance: { app: "test-app" },
            results: {
              metrics: {
                file: csvFile,
                description: "Metrics",
                viewable: metricsViewable,
                table: metricsViewable ? { title: "Metrics", columns: ["region", "mean"], rows: [["ROI", 42]] } : undefined,
              },
              ...(extraImageResult
                ? {
                    map: {
                      file: mapFile,
                      description: "Output map",
                      viewable: true,
                      preview: {
                        dims: [4, 4, 3],
                        data: new Float32Array(48).fill(10),
                        initial: 1,
                        label: "Output map",
                        displayMin: 0,
                        displayMax: 20,
                      },
                    },
                  }
                : {}),
              provenance: {
                file: provFile,
                description: "Run settings",
                viewable: false,
              },
            },
          },
        });
      },
    };
    return worker;
  };

  createAnalysis({
    app: { id: "test-app", title: "Test App" },
    contract,
    examples,
    companionRoles: options.companionRoles,
    readImageFiles: options.readImageFiles ?? (async (files) => files),
    makeWorker,
    toolbar,
    info,
    log,
  });

  const loadExample = async () => {
    const selector = window.document.querySelector("#exampleControl nd-example-selector");
    await selector.onLoad(examples[0], {
      fetchFiles: async () =>
        corruptExampleImage
          ? [new File([new Uint8Array([1, 2, 3, 4])], "broken.tif", { type: "image/tiff" })]
          : [
              new File([scanBytes], "scan.nii", { type: "application/octet-stream" }),
              new File([maskBytes], `${secondRole}.nii`, { type: "application/octet-stream" }),
            ],
      assertCurrent: () => {},
    });
    await flush();
  };

  const uploadFile = async (role, file) => {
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

  return { window, toolbar, pendingWorkers, scanBytes, loadExample, uploadFile, cleanup };
}

test("a readable NIfTI-2 scan stays available with a preview note until replaced", async () => {
  const { window, uploadFile, scanBytes, cleanup } = setupWorkspaceHarness();
  try {
    const $ = (id) => window.document.getElementById(id);
    const file = new File([makeNiftiBytes([4, 4, 3], 12, 2)], "subject.nii");
    assert.equal((await volume(file)).data[0], 12);
    await uploadFile("image", file);
    assert.match($("statusText").textContent, /preview.*NIfTI-1/i);
    assert.equal($("runButton").disabled, false);
    assert.equal($("gl1").hidden, true);
    await uploadFile("image", new File([scanBytes], "replacement.nii"));
    assert.equal($("gl1").hidden, false);
    assert.equal($("statusText").textContent, "Loaded replacement.nii");
  } finally {
    cleanup();
  }
});

test("clearing an optional companion keeps primary scan and example settings, while clearing primary resets them", async () => {
  const { window, loadExample, cleanup } = setupWorkspaceHarness();
  try {
    const $ = (id) => window.document.getElementById(id);
    await loadExample();

    assert.equal($("tr").value, "50");
    assert.equal($("runButton").disabled, false);
    assert.equal($("gl1").hidden, false);
    assert.match($("location").textContent, /mask\.nii/);

    // Clear optional companion mask -> primary scan, TR=50, Run button, and input preview stay intact
    $("maskClear").click();
    await flush();

    assert.equal($("imageFiles").textContent, "scan.nii");
    assert.equal($("maskFiles").hidden, true);
    assert.equal($("fileInfo").textContent, "1 file selected");
    assert.equal($("tr").value, "50");
    assert.equal($("runButton").disabled, false);
    assert.equal($("statusText").textContent, "Ready");
    assert.equal($("gl1").hidden, false);
    assert.doesNotMatch($("location").textContent, /mask\.nii/);

    // Clear primary scan -> restores pre-example parameter default (TR=10) and disables Run
    $("imageClear").click();
    await flush();

    assert.equal($("tr").value, "10");
    assert.equal($("runButton").disabled, true);
    assert.equal($("statusText").textContent, "Drag and drop files");
  } finally {
    cleanup();
  }
});

test("run keeps live input preview visible, avoids Inputs ready while busy, and offers Input preview in resultSelector", async () => {
  const { window, toolbar, pendingWorkers, loadExample, cleanup } = setupWorkspaceHarness();
  try {
    const $ = (id) => window.document.getElementById(id);
    const resultSelector = toolbar.actions.querySelector("select");
    await loadExample();

    assert.equal($("gl1").hidden, false);
    assert.equal($("emptyState").hidden, true);

    // Start analysis: input preview must stay visible and emptyState must say Analysing…
    $("runButton").click();
    await flush(4);

    assert.equal(pendingWorkers.length, 1);
    assert.equal($("gl1").hidden, false);
    assert.equal($("emptyState").hidden, true);
    assert.equal($("emptyState").textContent, "Analysing…");

    // Finish run: single-table output still gets 2 options (Metrics + Input preview)
    pendingWorkers[0].resolveMetrics();
    await flush();

    assert.equal(resultSelector.hidden, false);
    assert.deepEqual(
      [...resultSelector.options].map((o) => [o.value, o.textContent]),
      [
        ["metrics", "Metrics"],
        ["__input__", "Input preview"],
      ]
    );
    assert.equal($("report").hidden, false);
    assert.equal($("gl1").hidden, true);
    assert.equal($("outputSection").open, true);

    // Toggle to Input preview without losing results or downloads
    resultSelector.value = "__input__";
    resultSelector.onchange();
    await flush();

    assert.equal($("gl1").hidden, false);
    assert.equal($("report").hidden, true);
    assert.equal($("outputSection").open, true);
    assert.equal($("resultList").querySelectorAll(".nd-download-btn").length, 2);

    // Toggle back to Metrics result
    resultSelector.value = "metrics";
    resultSelector.onchange();
    await flush();

    assert.equal($("report").hidden, false);
    assert.equal($("gl1").hidden, true);

    // Re-running from a result view clears stale report and displays input preview while busy
    $("runButton").click();
    await flush();

    assert.equal(pendingWorkers.length, 2);
    assert.equal($("report").hidden, true);
    assert.equal($("gl1").hidden, false);
    assert.equal($("emptyState").textContent, "Analysing…");
  } finally {
    cleanup();
  }
});

test("personal upload after example resets all sample files and settings even when secondary required input is uploaded first", async () => {
  const { window, scanBytes, loadExample, uploadFile, cleanup } = setupWorkspaceHarness({ twoRequired: true });
  try {
    const $ = (id) => window.document.getElementById(id);
    await loadExample();

    assert.equal($("tr").value, "50");
    assert.equal($("runButton").disabled, false);

    // Upload personal secondary required scan first -> must clear sample control scan and restore default TR=10
    await uploadFile("label", new File([scanBytes], "my_label.nii", { type: "application/octet-stream" }));

    assert.equal($("tr").value, "10");
    assert.equal($("imageFiles").hidden, true);
    assert.equal($("labelFiles").textContent, "my_label.nii");
    assert.equal($("runButton").disabled, true);

    // Upload personal primary scan second -> must keep my_label.nii and enable Run
    await uploadFile("image", new File([scanBytes], "my_control.nii", { type: "application/octet-stream" }));

    assert.equal($("imageFiles").textContent, "my_control.nii");
    assert.equal($("labelFiles").textContent, "my_label.nii");
    assert.equal($("runButton").disabled, false);

    // Clearing a required input after reloading example also restores pre-example settings
    await loadExample();
    assert.equal($("tr").value, "50");
    $("labelClear").click();
    await flush();
    assert.equal($("tr").value, "10");
    assert.equal($("imageFiles").hidden, true);
    assert.equal($("runButton").disabled, true);
  } finally {
    cleanup();
  }
});

test("resultSelector reverts when Input preview fails to decode and run falls back to first viewable result when metrics is not viewable", async () => {
  {
    const { window, toolbar, pendingWorkers, loadExample, cleanup } = setupWorkspaceHarness({ corruptExampleImage: true });
    try {
      const $ = (id) => window.document.getElementById(id);
      const resultSelector = toolbar.actions.querySelector("select");
      await loadExample();

      $("runButton").click();
      await flush(4);
      pendingWorkers[0].resolveMetrics();
      await flush();

      assert.equal(resultSelector.value, "metrics");
      assert.equal($("report").hidden, false);

      // Selecting Input preview on an undecodable TIFF keeps metrics visible and reverts the selector
      resultSelector.value = "__input__";
      resultSelector.onchange();
      await flush();

      assert.equal(resultSelector.value, "metrics");
      assert.equal($("report").hidden, false);
    } finally {
      cleanup();
    }
  }

  {
    const { window, toolbar, pendingWorkers, loadExample, cleanup } = setupWorkspaceHarness({
      metricsViewable: false,
      extraImageResult: true,
    });
    try {
      const $ = (id) => window.document.getElementById(id);
      const resultSelector = toolbar.actions.querySelector("select");
      await loadExample();

      $("runButton").click();
      await flush(4);
      pendingWorkers[0].resolveMetrics();
      await flush();

      assert.equal(resultSelector.value, "map");
      assert.equal($("gl1").hidden, false);
      assert.equal($("report").hidden, true);
      assert.match($("location").textContent, /^Plane 2 \/ 3/);
    } finally {
      cleanup();
    }
  }
});

test("browser automation converts split DICOM echoes to one ordered 4D scan with echo times", async () => {
  const { readFile } = await import("node:fs/promises");
  const contract = JSON.parse(await readFile(new URL("../../../apps/r2star-iron/automation.json", import.meta.url)));
  const { pendingWorkers, cleanup } = setupWorkspaceHarness({
    echoInput: contract.operations.analyze.inputs.image,
    readImageFiles: async (files) => {
      assert.equal(files.length, 3);
      return [30, 10, 20].flatMap((ms) => [
        new File([makeNiftiBytes([4, 4, 3], 40 - ms)], ms + ".nii"),
        new File([JSON.stringify({ EchoTime: ms / 1000, SeriesNumber: 4 })], ms + ".json"),
      ]);
    },
  });
  try {
    const api = globalThis.neurodeskAutomation;
    await api.adopt("image", [1, 2, 3].map((i) => new File(["slice"], i + ".dcm")));
    const { runId } = await api.dispatch("start", { operation: "analyze" });
    await flush();
    const state = await api.dispatch("snapshot", { runId });
    assert.equal(pendingWorkers.length, 1, JSON.stringify(state.error));
    const [worker] = pendingWorkers;
    assert.equal(worker.payload.parameters.echoTimesMs, "10,20,30");
    const images = worker.payload.inputs.image;
    assert.equal(images.length, 1);
    const view = new DataView(await images[0].arrayBuffer());
    assert.equal(view.getInt16(48, true), 3);
    assert.equal(view.getFloat32(view.getFloat32(108, true), true), 30);
    worker.resolveMetrics();
    await flush();
    assert.equal((await api.dispatch("snapshot", { runId })).state, "succeeded");
  } finally {
    cleanup();
  }
});

test("replacing an example companion sends only the latest mask with the original scan and settings", async () => {
  const { window, scanBytes, loadExample, uploadFile, pendingWorkers, cleanup } =
    setupWorkspaceHarness({ companionRoles: ["mask"] });
  try {
    await loadExample();
    await uploadFile("mask", new File([scanBytes], "mask.nii"));
    const replacement = new File([makeNiftiBytes([4, 4, 3], 2)], "mask.nii");
    await uploadFile("mask", replacement);
    window.document.getElementById("runButton").click();
    await flush();
    assert.equal(pendingWorkers.length, 1);
    const { inputs, parameters } = pendingWorkers[0].payload;
    assert.equal(inputs.image[0].name, "scan.nii");
    assert.equal(inputs.mask.length, 1);
    assert.equal(inputs.mask[0], replacement);
    assert.equal(parameters.tr, 50);
    pendingWorkers[0].resolveMetrics();
    await flush();
  } finally {
    cleanup();
  }
});
