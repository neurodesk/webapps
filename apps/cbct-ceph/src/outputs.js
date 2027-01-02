// Frozen-snapshot output artifact builders for CBCT-to-Ceph:
// - cbct-ceph-annotated.png (synthesized cephalogram with orientation labels and 50 mm midsagittal scale bar)
// - cbct-ceph-raw.png (unannotated grayscale DRR PNG ready for downstream 2D cephalometry apps)
// - cbct-ceph-report.json (projection geometry, magnification, calibration, Euler angles, provenance, citations)
// - cbct-ceph-metrics.csv (tabular geometry & calibration summary)
import { renderMprSnapshotPng } from "@neurodesk/dental-core/mprViewer";
import { buildDentalOutputs } from "@neurodesk/dental-core/report";
import {
  buildCephMetricsCsv,
  buildCephReportJson,
  renderAnnotatedCephPngHeadless,
} from "./core/cbctCeph.js";
import { drawAnnotatedCephCanvas } from "./viewer.js";

function buildAnnotatedCephPngBrowser(synthesis) {
  if (typeof document === "undefined") {
    return renderAnnotatedCephPngHeadless(synthesis);
  }
  const scale = synthesis.width < 420 ? 2 : 1;
  const padX = 48;
  const padTop = 52;
  const padBot = 62;
  const outW = Math.max(420, synthesis.width * scale + padX * 2);
  const outH = Math.max(360, synthesis.height * scale + padTop + padBot);

  return renderMprSnapshotPng(outW, outH, (ctx, { width, height, palette }) => {
    drawAnnotatedCephCanvas(ctx, synthesis, { x: 0, y: 0, w: width, h: height }, {
      annotated: true,
      zoom: 1,
      panX: 0,
      panY: 0,
      palette,
    });
  });
}

/**
 * Build all 4 frozen-snapshot output files at Run completion.
 */
export function buildOutputFiles(
  synthesis,
  { inputName = "", inputSha256 = "", isVerifiedPhantom = false, warnings = [] } = {},
) {
  const annotatedPngBytes = buildAnnotatedCephPngBrowser(synthesis);
  const rawPngBytes = new Uint8Array(synthesis.pngBytes);
  const record = buildCephReportJson(synthesis, {
    inputName,
    inputSha256,
    isVerifiedPhantom,
    warnings,
  });
  const csvText = buildCephMetricsCsv(synthesis, { inputName });

  const { files } = buildDentalOutputs([
    {
      role: "annotated_png",
      description: "Annotated cephalogram PNG",
      filename: "cbct-ceph-annotated.png",
      kind: "png",
      content: annotatedPngBytes,
    },
    {
      role: "raw_png",
      description: "Raw DRR PNG (unannotated)",
      filename: "cbct-ceph-raw.png",
      kind: "png",
      content: rawPngBytes,
    },
    {
      role: "report_json",
      description: "Geometry & provenance (JSON)",
      filename: "cbct-ceph-report.json",
      kind: "json",
      content: record,
    },
    {
      role: "metrics_csv",
      description: "Geometry summary (CSV)",
      filename: "cbct-ceph-metrics.csv",
      kind: "csv",
      content: csvText,
    },
  ]);

  return { record, csvText, files };
}
