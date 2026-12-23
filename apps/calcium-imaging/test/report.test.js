import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { buildTraceReportNodes } from "../src/report.js";

test("Traces report renders ΔF/F per ROI once in figcaption without duplicating the SVG header", () => {
  const { document } = new JSDOM("<!doctype html><body><div id='traceReport'></div></body>").window;
  const cells = [
    { id: 1, dff: Float64Array.from([0, 0.2, 0.5, 0.1]), undefinedSamples: 0 },
    { id: 2, dff: Float64Array.from([0, 0.1, 0.3, 0.05]), undefinedSamples: 0 },
  ];
  const shifts = [[0, 0], [0.5, -0.2], [0.1, 0.4], [-0.3, 0.2]];
  const nodes = buildTraceReportNodes({ cells, frames: 4, frameRate: 10, motion: "rigid", shifts }, document);
  const report = document.getElementById("traceReport");
  report.replaceChildren(...nodes);

  const figures = [...report.querySelectorAll("figure")];
  assert.equal(figures.length, 2);

  const traceFig = figures[0];
  assert.equal(traceFig.querySelector("figcaption").textContent, "ΔF/F per ROI");
  const svgTexts = [...traceFig.querySelectorAll("svg > text")].map((el) => el.textContent.trim());
  assert.equal(svgTexts.filter((t) => t === "ΔF/F per ROI").length, 0);
  // Accessible SVG <title> remains intact for screen readers.
  assert.equal(traceFig.querySelector("svg > title").textContent, "ΔF/F per ROI");

  // Rigid shifts keeps its distinct descriptive SVG subtitle ("Rigid shift (px): y solid, x dashed").
  const shiftFig = figures[1];
  assert.equal(shiftFig.querySelector("figcaption").textContent, "Rigid shifts");
  const shiftTexts = [...shiftFig.querySelectorAll("svg > text")].map((el) => el.textContent.trim());
  assert.ok(shiftTexts.some((t) => t.startsWith("Rigid shift (px):")));
});
