// Frozen-snapshot output artifact builders for CBCT-to-Ceph:
// - cbct-ceph-annotated.png (synthesized cephalogram with orientation labels and 50 mm midsagittal scale bar)
// - cbct-ceph-raw.png (unannotated grayscale DRR PNG ready for downstream 2D cephalometry apps)
// - cbct-ceph-report.json (projection geometry, magnification, calibration, Euler angles, provenance, citations)
// - cbct-ceph-metrics.csv (tabular geometry & calibration summary)
import {
  canvasToPngBytes,
  resolveThemeCanvasColors,
} from "@neurodesk/dental-core/mprViewer";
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

  const offscreen = document.createElement("canvas");
  offscreen.width = outW;
  offscreen.height = outH;
  const ctx = offscreen.getContext("2d");
  const palette = resolveThemeCanvasColors();

  drawAnnotatedCephCanvas(ctx, synthesis, { x: 0, y: 0, w: outW, h: outH }, {
    annotated: true,
    zoom: 1,
    panX: 0,
    panY: 0,
    palette,
  });

  return canvasToPngBytes(offscreen);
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

  const annotatedPngFile = new File([annotatedPngBytes], "cbct-ceph-annotated.png", {
    type: "image/png",
  });
  const rawPngFile = new File([rawPngBytes], "cbct-ceph-raw.png", {
    type: "image/png",
  });
  const reportJsonFile = new File(
    [`${JSON.stringify(record, null, 2)}\n`],
    "cbct-ceph-report.json",
    { type: "application/json" },
  );
  const metricsCsvFile = new File([csvText], "cbct-ceph-metrics.csv", {
    type: "text/csv;charset=utf-8",
  });

  return {
    record,
    csvText,
    files: {
      annotated_png: {
        description: "Annotated cephalogram PNG",
        file: annotatedPngFile,
      },
      raw_png: {
        description: "Raw DRR PNG (unannotated)",
        file: rawPngFile,
      },
      report_json: {
        description: "Geometry & provenance (JSON)",
        file: reportJsonFile,
      },
      metrics_csv: {
        description: "Geometry summary (CSV)",
        file: metricsCsvFile,
      },
    },
  };
}
