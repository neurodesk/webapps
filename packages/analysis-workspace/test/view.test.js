import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { showReport, showSlices } from "../src/view.js";

function withDom(fn) {
  const dom = new JSDOM("<!doctype html><body><div id='report'></div></body>", {
    url: "https://webapps.neurodesk.org/test/",
  });
  const { window } = dom;
  window.matchMedia = () => ({ matches: false });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Option: globalThis.Option,
    ResizeObserver: globalThis.ResizeObserver,
    devicePixelRatio: globalThis.devicePixelRatio,
  };
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.Option = window.Option;
  globalThis.devicePixelRatio = 1;
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  try {
    return fn(window);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
    dom.window.close();
  }
}

test("showReport right-aligns numeric column headers alongside their cells", () => {
  withDom((window) => {
    const report = window.document.getElementById("report");
    showReport(
      report,
      {
        title: "Summary",
        columns: ["compartment", "valid_voxels", "t1rho_median_ms", "notes"],
        rows: [
          ["Global", 412, 42.5, "ok"],
          ["Deep", 180, null, "sparse"],
        ],
      },
      null,
      null
    );
    const headers = [...report.querySelectorAll("thead th")];
    assert.deepEqual(
      headers.map((th) => th.classList.contains("nd-numeric")),
      [false, true, true, false]
    );
    const secondRowCells = [...report.querySelectorAll("tbody tr")[1].querySelectorAll("td")];
    assert.deepEqual(
      secondRowCells.map((td) => td.classList.contains("nd-numeric")),
      [false, true, true, false]
    );
  });
});

test("graph maps strictly monotonic numeric line labels to true x-coordinates without overlapping ticks", () => {
  withDom((window) => {
    const report = window.document.getElementById("report");
    showReport(
      report,
      {
        title: "Cartilage Decay",
        columns: ["tsl_ms", "signal"],
        rows: [[0, 100]],
        plots: [
          {
            title: "Decay vs TSL",
            kind: "line",
            labels: ["0 ms", "4 ms", "8 ms", "16 ms", "32 ms", "64 ms", "128 ms"],
            values: [100, 91, 82, 68, 46, 21, 5],
          },
          {
            title: "Descending CEST Z-Spectrum",
            kind: "line",
            labels: ["5 ppm", "3 ppm", "0 ppm", "-3 ppm", "-5 ppm"],
            values: [0.98, 0.85, 0.1, 0.88, 0.99],
          },
          {
            title: "Diffusion Attenuation",
            kind: "line",
            labels: ["b=0", "b=50", "b=500", "b=1000"],
            values: [1.0, 0.92, 0.55, 0.3],
          },
        ],
      },
      null,
      null
    );

    const getCircles = () => [...report.querySelectorAll("svg circle")].map((c) => Number(c.getAttribute("cx")));
    const getXTicks = () =>
      [...report.querySelectorAll('svg text[y="119"]')].map((t) => ({
        x: Number(t.getAttribute("x")),
        text: t.textContent,
      }));

    // 1. Exponentially spaced TSL times: 64 ms must sit halfway between 0 ms and 128 ms, 4 ms at 4/128
    const tslX = getCircles();
    assert.equal(tslX.length, 7);
    const ratio4 = (tslX[1] - tslX[0]) / (tslX[6] - tslX[0]);
    const ratio64 = (tslX[5] - tslX[0]) / (tslX[6] - tslX[0]);
    assert.ok(Math.abs(ratio4 - 4 / 128) < 1e-6, `expected 4/128 ratio, got ${ratio4}`);
    assert.ok(Math.abs(ratio64 - 0.5) < 1e-6, `expected 0.5 ratio, got ${ratio64}`);

    const tslTicks = getXTicks();
    assert.equal(tslTicks[0].text, "0 ms");
    assert.equal(tslTicks[tslTicks.length - 1].text, "128 ms");
    assert.equal(new Set(tslTicks.map((t) => t.text)).size, tslTicks.length);
    for (let i = 1; i < tslTicks.length; i++) {
      assert.ok(tslTicks[i].x - tslTicks[i - 1].x >= 55.9, `ticks ${tslTicks[i - 1].text} and ${tslTicks[i].text} overlap`);
    }

    // 2. Descending CEST offsets preserve left-to-right descending order with proportional spacing
    const plotSelect = report.querySelector("select");
    plotSelect.selectedIndex = 1;
    plotSelect.onchange();
    const cestX = getCircles();
    assert.equal(cestX.length, 5);
    assert.ok(Math.abs((cestX[2] - cestX[0]) / (cestX[4] - cestX[0]) - 0.5) < 1e-6);
    assert.ok(Math.abs((cestX[1] - cestX[0]) / (cestX[4] - cestX[0]) - 0.2) < 1e-6);

    // 3. Prefixed b-values (b=0 .. b=1000) use true numeric spacing
    plotSelect.selectedIndex = 2;
    plotSelect.onchange();
    const dwiX = getCircles();
    assert.ok(Math.abs((dwiX[2] - dwiX[0]) / (dwiX[3] - dwiX[0]) - 0.5) < 1e-6);
  });
});

test("graph deduplicates and centers grouped x-axis ticks for repeated category labels", () => {
  withDom((window) => {
    const report = window.document.getElementById("report");
    const visits = ["8", "10", "12", "14"];
    const labels = visits.flatMap((v) => Array(5).fill(v));
    const values = labels.map((_, i) => 10 + i);
    showReport(
      report,
      { title: "Cohort", columns: ["visit", "val"], rows: [["8", 10]] },
      null,
      { title: "Sorted observations by visit", values, labels }
    );
    const ticks = [...report.querySelectorAll('svg text[y="119"]')];
    assert.deepEqual(
      ticks.map((t) => t.textContent),
      ["8", "10", "12", "14"]
    );
    const rects = [...report.querySelectorAll("svg rect")];
    const barCenter = (idx) => Number(rects[idx].getAttribute("x")) + Number(rects[idx].getAttribute("width")) / 2;
    for (let g = 0; g < visits.length; g++) {
      const expectedCenter = (barCenter(g * 5) + barCenter(g * 5 + 4)) / 2;
      assert.ok(Math.abs(Number(ticks[g].getAttribute("x")) - expectedCenter) < 1e-4);
    }
  });
});

test("showSlices defaults to robust windowing, non-empty slice selection, and crisp label colors", () => {
  withDom((window) => {
    const renderedImages = [];
    const origCreate = window.document.createElement.bind(window.document);
    window.document.createElement = (tag) => {
      const node = origCreate(tag);
      if (tag === "canvas") {
        node.getContext = () => ({
          createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
          putImageData: (img) => renderedImages.push(new Uint8ClampedArray(img.data)),
          drawImage: () => {},
        });
      }
      return node;
    };

    const makeCanvas = () => {
      const c = window.document.createElement("canvas");
      Object.defineProperty(c, "clientWidth", { value: 200 });
      Object.defineProperty(c, "clientHeight", { value: 200 });
      return c;
    };
    const slider = window.document.createElement("input");
    slider.type = "range";
    const loc = window.document.createElement("span");

    // 1. Scalar volume with extreme outlier on slice 0 and tissue on slice 3 (no explicit displayMin/Max)
    const scalar = new Float32Array(4 * 4 * 5);
    scalar[0] = 1e5;
    for (let i = 0; i < 16; i++) scalar[3 * 16 + i] = 10;
    const stopScalar = showSlices(makeCanvas(), slider, loc, { dims: [4, 4, 5], data: scalar, labels: false });
    assert.equal(slider.valueAsNumber, 3);
    const scalarPixels = renderedImages.at(-1);
    assert.ok(scalarPixels[0] >= 250, `expected tissue intensity preserved near 255, got ${scalarPixels[0]}`);
    stopScalar();

    // 2. Label map with integer labels 1, 2 and small float 0.05 renders bright clamped color for 0.05
    const labelData = new Float32Array([0, 1, 2, 0.05]);
    const stopLabels = showSlices(makeCanvas(), slider, loc, { dims: [2, 2, 1], data: labelData, labels: true });
    const lp = renderedImages.at(-1);
    // Pixel 0 (v=0) is black; Pixel 1 (v=1) and Pixel 3 (v=0.05 -> code=1) match exact label-1 RGB
    assert.deepEqual([...lp.slice(0, 3)], [0, 0, 0]);
    assert.deepEqual([...lp.slice(4, 7)], [64 + 97, 64 + 53, 64 + 149]);
    assert.deepEqual([...lp.slice(8, 11)], [64 + ((2 * 97) % 192), 64 + ((2 * 53) % 192), 64 + ((2 * 149) % 192)]);
    assert.deepEqual([...lp.slice(12, 15)], [64 + 97, 64 + 53, 64 + 149]);
    stopLabels();
  });
});
