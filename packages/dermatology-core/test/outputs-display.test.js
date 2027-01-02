// Offline unit tests for @neurodesk/dermatology-core/outputs and @neurodesk/dermatology-core/display.
import assert from "node:assert/strict";
import test from "node:test";
import { decode as decodePng } from "fast-png";
import { JSDOM } from "jsdom";
import {
  buildProvenance,
  csvCell,
  encodeMaskPng,
  encodeRgbaPng,
  escapeXml,
  formatCsv,
  formatFixed,
  formatNumber,
  formatPercent,
  formatSigned,
  outputStem,
  provenanceJson,
  sanitizeCsvText,
} from "../src/outputs.js";
import {
  buildColorRampLut,
  buildTable,
  imagePixel,
  isMaskBoundary,
  maskToGrayscale,
  renderReport,
  sampleColorRamp,
} from "../src/display.js";

test("CSV, filename stem, numeric formatters, provenance, and PNG encoders behave consistently", () => {
  assert.equal(outputStem("ISIC_0000022.jpg"), "ISIC_0000022");
  assert.equal(outputStem("lesion.PNG"), "lesion");
  assert.equal(outputStem("", { fallback: "fallback" }), "fallback");

  assert.equal(sanitizeCsvText("=SUM(A1:A2)"), "'=SUM(A1:A2)");
  assert.equal(sanitizeCsvText("plain.png"), "plain.png");

  assert.equal(csvCell("hello, \"world\""), '"hello, ""world"""');
  assert.equal(csvCell(1.23456789, { precision: 7 }), "1.234568");
  assert.equal(csvCell(Number.NaN), "");
  assert.equal(csvCell(null), "");

  const csv = formatCsv(
    ["name", "val"],
    [["=cmd", 3.5]],
    { sanitizeFormula: true, preamble: "# note" },
  );
  assert.equal(csv, "# note\nname,val\n'=cmd,3.5\n");

  assert.equal(formatFixed(3.14159, 2), "3.14");
  assert.equal(formatFixed(null, 2), "");
  assert.equal(formatNumber(null, 2), "—");
  assert.equal(formatSigned(1.25, 1), "+1.3");
  assert.equal(formatSigned(-0.5, 1), "-0.5");
  assert.equal(formatPercent(25.44, 1), "25.4%");
  assert.equal(escapeXml('<a & "b">'), "&lt;a &amp; &quot;b&quot;&gt;");

  const record = buildProvenance({ app: "dermoscope", version: "0.2.20261230", timestamp: true, ok: true });
  assert.equal(record.app, "dermoscope");
  assert.match(record.timestamp, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(provenanceJson(record).endsWith("\n"));

  const rgba = new Uint8ClampedArray([10, 20, 30, 255, 40, 50, 60, 128]);
  const pngBytes = encodeRgbaPng(rgba, 2, 1);
  assert.equal(pngBytes.byteOffset, 0);
  assert.equal(pngBytes.byteLength, pngBytes.buffer.byteLength);
  const decoded = decodePng(pngBytes);
  assert.equal(decoded.width, 2);
  assert.equal(decoded.channels, 4);
  assert.equal(decoded.data[0], 10);

  const maskBytes = encodeMaskPng(new Uint8Array([0, 1, 1, 0]), 2, 2);
  const decodedMask = decodePng(maskBytes);
  assert.equal(decodedMask.channels, 1);
  assert.deepEqual([...decodedMask.data], [0, 255, 255, 0]);
});

test("display color ramps, boundary detection, and DOM table/report builders produce valid design-system markup", () => {
  const stops = [
    [0, 0, 0, 0],
    [10, 100, 200, 50],
  ];
  assert.deepEqual(sampleColorRamp(stops, 5, { max: 10 }), [50, 100, 25]);
  assert.deepEqual(sampleColorRamp(stops, -3, { max: 10 }), [0, 0, 0]);
  assert.deepEqual(sampleColorRamp(stops, 20, { max: 10 }), [100, 200, 50]);

  const lut = buildColorRampLut(stops, { size: 3, max: 10 });
  assert.deepEqual([...lut], [0, 0, 0, 50, 100, 25, 100, 200, 50]);

  const mask = new Uint8Array([
    1, 1, 1,
    1, 1, 1,
    1, 1, 1,
  ]);
  assert.equal(isMaskBoundary(mask, 0, 0, 3, 3), true);
  assert.equal(isMaskBoundary(mask, 1, 1, 3, 3), false);
  assert.deepEqual([...maskToGrayscale(new Uint8Array([0, 1]))], [0, 255]);
  assert.deepEqual(imagePixel(2.9, 1.1, 4, 4), [2, 1]);
  assert.equal(imagePixel(4, 1, 4, 4), null);

  const dom = new JSDOM("<!doctype html><html><body><section id='report'></section></body></html>");
  const { document } = dom.window;
  const container = document.getElementById("report");

  const table = buildTable(
    "Metrics",
    ["Name", "Value"],
    [{ cells: ["Area", "42"], flag: "summary" }, ["Ratio", "1.5"]],
    { doc: document, numericCols: [1] },
  );
  assert.equal(table.className, "nd-table-scroll");
  assert.equal(table.querySelector("caption").textContent, "Metrics");
  assert.equal(table.querySelector("tbody tr").dataset.flag, "summary");
  assert.equal(table.querySelectorAll("td.nd-numeric").length, 2);

  renderReport(container, [
    { kind: "message", tone: "warning", text: "Research only" },
    { kind: "lead", text: "Summary headline" },
    { kind: "table", caption: "T", headers: ["A"], rows: [["1"]], numericCols: [0] },
    {
      kind: "figure",
      caption: "Chart",
      svg: '<svg class="nd-chart" viewBox="0 0 10 10"></svg>',
      legendItems: [{ fill: "#dc2626", text: "Red" }],
    },
    { kind: "notes", text: "Footer notes" },
  ]);
  assert.equal(container.querySelector(".nd-report-stack") !== null, true);
  assert.equal(container.querySelector(".nd-message.warning").textContent, "Research only");
  assert.equal(container.querySelector(".nd-report-lead").textContent, "Summary headline");
  assert.equal(container.querySelector(".nd-chart-figure svg.nd-chart") !== null, true);
  assert.equal(container.querySelector(".nd-chart-legend li").textContent, "Red");
  assert.equal(container.querySelector(".nd-report-notes").textContent, "Footer notes");

  renderReport(container, null);
  assert.equal(container.children.length, 0);
  dom.window.close();
});
