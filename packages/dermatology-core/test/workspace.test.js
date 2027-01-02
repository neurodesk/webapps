// Offline unit tests for @neurodesk/dermatology-core/workspace:
// worker RPC helpers (runWorkerTask, createPersistentWorker), zoom controls,
// and mountDermWorkspace view/status/operation-lock lifecycle under JSDOM.
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  createPersistentWorker,
  createZoomActionGroup,
  mountDermWorkspace,
  runWorkerTask,
} from "../src/workspace.js";

class MockWorker {
  constructor(handler) {
    this.handler = handler;
    this.terminated = false;
    this.onmessage = null;
    this.onerror = null;
    this.onmessageerror = null;
  }

  postMessage(message) {
    queueMicrotask(() => {
      if (this.terminated) return;
      this.handler(message, this);
    });
  }

  terminate() {
    this.terminated = true;
  }
}

test("runWorkerTask forwards progress, resolves results, handles keepAlive, and aborts cleanly", async () => {
  const progressEvents = [];
  let created = null;
  const result = await runWorkerTask(
    () => {
      created = new MockWorker((msg, w) => {
        w.onmessage({ data: { type: "progress", id: msg.id, value: 0.5, message: "Halfway" } });
        w.onmessage({ data: { type: "done", id: msg.id, value: 42 } });
      });
      return created;
    },
    { id: 7, type: "compute" },
    {
      matchId: 7,
      onProgress: (value, message) => progressEvents.push([value, message]),
    },
  );
  assert.equal(result.value, 42);
  assert.equal(created.terminated, true);
  assert.deepEqual(progressEvents, [[0.5, "Halfway"]]);

  const alive = await runWorkerTask(
    () => new MockWorker((msg, w) => w.onmessage({ data: { type: "done", id: msg.id, ok: true } })),
    { id: 1 },
    { keepAlive: true, matchId: 1 },
  );
  assert.equal(alive.ok, true);
  assert.equal(alive.worker.terminated, false);
  alive.worker.terminate();

  const ac = new AbortController();
  let abortedWorker = null;
  const promise = runWorkerTask(
    () => {
      abortedWorker = new MockWorker(() => {});
      return abortedWorker;
    },
    { id: 2 },
    { signal: ac.signal },
  );
  ac.abort();
  await assert.rejects(promise, (err) => err.name === "AbortError");
  assert.equal(abortedWorker.terminated, true);
});

test("createPersistentWorker reuses worker across calls and recreates cleanly after errors", async () => {
  let spawns = 0;
  let failNext = false;
  const logs = [];
  const client = createPersistentWorker(
    () => {
      spawns += 1;
      return new MockWorker((msg, w) => {
        w.onmessage({ data: { type: "log", message: `spawn-${spawns}` } });
        if (failNext) {
          failNext = false;
          w.onmessage({ data: { type: "error", id: msg.id, message: "boom" } });
          return;
        }
        w.onmessage({ data: { type: "result", id: msg.id, result: msg.x * 2 } });
      });
    },
    { onLog: (m) => logs.push(m) },
  );

  assert.equal(await client.call({ x: 3 }), 6);
  assert.equal(await client.call({ x: 5 }), 10);
  assert.equal(spawns, 1);

  failNext = true;
  await assert.rejects(client.call({ x: 7 }), /boom/);
  assert.equal(await client.call({ x: 8 }), 16);
  assert.equal(spawns, 2);
  assert.deepEqual(logs, ["spawn-1", "spawn-1", "spawn-1", "spawn-2"]);
  client.stop();
});

test("mountDermWorkspace wires toolbar views, status logging, operation locks, and zoom controls", () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <header id="controls">
      <details id="inputSection" open><div id="exampleControl"></div><label id="dropZone"><input id="imageInput" type="file" /></label><p id="fileInfo" hidden></p></details>
      <details id="outputSection"><div id="resultList"></div></details>
      <button id="aboutBtn" hidden>About</button>
      <button id="privacyBtn" hidden>Privacy</button>
    </header>
    <main id="viewer">
      <div class="nd-viewer-canvas-wrapper">
        <canvas id="canvas"></canvas>
        <p id="emptyState"></p>
        <section id="report" hidden></section>
      </div>
      <div class="nd-viewer-info"><span id="location"></span></div>
    </main>
    <footer id="status">
      <span id="statusText">Drag and drop files</span>
      <span id="elapsed"></span>
      <progress id="progress" max="1" value="0"></progress>
      <button id="cancelButton" hidden>×</button>
    </footer>
    <template id="aboutContent"><p>About text</p></template>
    <template id="privacyContent"><p>Privacy text</p></template>
  </body></html>`);

  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    CustomEvent: globalThis.CustomEvent,
    Event: globalThis.Event,
    DOMException: globalThis.DOMException,
    getComputedStyle: globalThis.getComputedStyle,
    customElements: globalThis.customElements,
    Node: globalThis.Node,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    CustomEvent: dom.window.CustomEvent,
    Event: dom.window.Event,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    customElements: dom.window.customElements,
    Node: dom.window.Node,
  });

  try {
    const canvas = dom.window.document.getElementById("canvas");
    canvas.getContext = () => ({ clearRect() {}, drawImage() {} });
    canvas.getBoundingClientRect = () => ({ width: 400, height: 300, left: 0, top: 0 });

    const zoomGroup = createZoomActionGroup(dom.window.document);
    assert.equal(zoomGroup.querySelectorAll("button").length, 3);

    // Lightweight stub toolbar & console so mountDermWorkspace works cleanly in JSDOM.
    const toolbarEl = dom.window.document.createElement("div");
    toolbarEl.append(zoomGroup);
    let activeTab = "image";
    toolbarEl.setActive = (id) => {
      activeTab = id;
    };
    const logged = [];
    const logEl = dom.window.document.createElement("div");
    logEl.log = (msg, level, channel) => logged.push({ msg, level, channel });
    const infoStub = { open() {} };

    let hasResult = false;
    const busyStates = [];
    const derm = mountDermWorkspace({
      app: { id: "demo-derm", title: "Demo Derm" },
      toolbar: toolbarEl,
      log: logEl,
      info: infoStub,
      initialView: "image",
      enableZoom: true,
      inputMode: "custom",
      canView: (id) => (id === "report" && !hasResult ? "Run first" : true),
      getCanvasImageSize: () => ({ width: 200, height: 100 }),
      onBusyChange: (busy) => busyStates.push(busy),
      doc: dom.window.document,
    });

    // Guard blocks switching to report before a result exists.
    assert.equal(derm.setView("report"), false);
    assert.equal(activeTab, "image");
    assert.equal(dom.window.document.getElementById("statusText").textContent, "Run first");

    // Once result exists, report view activates and hides canvas.
    hasResult = true;
    assert.equal(derm.setView("report"), true);
    assert.equal(activeTab, "report");
    assert.equal(dom.window.document.getElementById("report").hidden, false);
    assert.equal(canvas.hidden, true);
    assert.equal(derm.setView("image"), true);
    assert.equal(canvas.hidden, false);

    // Zoom controls clamp to [1, 8] and update button states.
    derm.zoom.set(2);
    assert.equal(derm.zoom.get(), 2);
    assert.equal(dom.window.document.getElementById("zoomResetButton").textContent, "200%");
    assert.equal(dom.window.document.getElementById("zoomOutButton").disabled, false);
    derm.zoom.reset();
    assert.equal(derm.zoom.get(), 1);
    assert.equal(dom.window.document.getElementById("zoomOutButton").disabled, true);

    // Operation lock prevents concurrent runs and cancels via #cancelButton.
    const op = derm.beginOperation("Running…", undefined, { kind: "run", cancellable: true });
    assert.equal(derm.isRunning(), true);
    assert.throws(() => derm.beginOperation("Second", undefined, { kind: "run" }), /Wait for the current operation/);
    dom.window.document.getElementById("cancelButton").click();
    assert.equal(op.signal.aborted, true);
    derm.finishOperation(op);
    assert.equal(derm.isBusy(), false);
    assert.deepEqual(busyStates, [true, false]);
    assert.ok(logged.some((entry) => entry.msg === "Running…" && entry.channel === "technical"));
  } finally {
    Object.assign(globalThis, prevGlobals);
    dom.window.close();
  }
});
