import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { buildFieldReportNodes } from "../src/report.js";

test("Field illumination report keeps the chart legend inside its <figure>", () => {
  const { document } = new JSDOM("<!doctype html><body><section id='report'></section></body>").window;
  const field = {
    uniformity: 45,
    fieldUniformity: 72.5,
    centeringAccuracy: 88.2,
    referencePixels: 120,
    saturatedPixels: 0,
    points: [
      { name: "Reference", x: 32, y: 32, intensity: 250, relative: 1, distanceToCentre: 0 },
    ],
    profiles: {
      horizontal: [0.5, 0.8, 1, 0.8, 0.5],
      vertical: [0.6, 0.9, 1, 0.9, 0.6],
      diagonalTlBr: [0.4, 0.7, 1, 0.7, 0.4],
      diagonalTrBl: [0.45, 0.75, 1, 0.75, 0.45],
    },
  };
  const nodes = buildFieldReportNodes(
    { field, settings: { blur: true, step: 10, referenceZone: true } },
    document,
  );
  const report = document.getElementById("report");
  report.replaceChildren(...nodes);

  const figure = report.querySelector("figure.nd-chart-figure");
  assert.ok(figure, "expected chart figure in field report");
  const legends = report.querySelectorAll("ul.nd-chart-legend");
  assert.equal(legends.length, 1);
  assert.equal(legends[0].parentElement, figure, "legend must remain nested inside <figure>");
  assert.equal(report.querySelector(":scope > ul.nd-chart-legend"), null, "legend must not be detached as a direct child of #report");
});
