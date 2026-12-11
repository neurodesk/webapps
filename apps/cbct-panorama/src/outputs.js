// Frozen-snapshot output artifact builders for CBCT Panorama:
// - cbct-panorama.png (synthetic curved panoramic PNG)
// - cbct-cross-sections.png (perpendicular buccal-lingual cross-section montage PNG)
// - cbct-panorama.nii.gz (curved panoramic NIfTI-1 volume)
// - cbct-panorama.csv (arch geometry & cross-section metrics CSV)
// - cbct-panorama.json (provenance & arch geometry JSON)
import {
  canvasToPngBytes,
  drawSliceInPanel,
  resolveThemeCanvasColors,
} from "@neurodesk/dental-core/mprViewer";
import {
  buildPanoramaMetricsCsv,
  buildPanoramaProvenanceJson,
  computePanoramaDisplayWindow,
  derivePanoramaEndLabels,
  renderCrossSectionMontagePngBytes,
  renderPanoramaPngBytes,
} from "./core/panorama.js";

function exportPalette() {
  return resolveThemeCanvasColors();
}

function buildAnnotatedPanoramaPngBrowser(reconstruction, { windowWidth, windowLevel, activeIndex }) {
  if (typeof document === "undefined") {
    return renderPanoramaPngBytes(reconstruction, { windowWidth, windowLevel, activeIndex });
  }
  const { panorama, crossSections, metrics } = reconstruction;
  const scale = panorama.width < 420 ? 2 : 1;
  const padX = 24;
  const padTop = 36;
  const padBot = 28;
  const w = panorama.width * scale + padX * 2;
  const h = panorama.height * scale + padTop + padBot;
  const offscreen = document.createElement("canvas");
  offscreen.width = w;
  offscreen.height = h;
  const ctx = offscreen.getContext("2d");

  const wl = computePanoramaDisplayWindow({
    windowWidth,
    windowLevel,
    slabMode: metrics.slabMode,
    slabThicknessMm: metrics.slabThicknessMm,
    stepMm: panorama.stepMm,
  });

  const sliceObj = {
    width: panorama.width,
    height: panorama.height,
    spacingX: panorama.stepMm,
    spacingY: panorama.stepMm,
    data: panorama.data,
  };
  const palette = exportPalette();
  const transform = drawSliceInPanel(ctx, sliceObj, { x: 0, y: 0, w, h }, {
    windowWidth: wl.windowWidth,
    windowCenter: wl.windowCenter,
    title: `CBCT Panorama · ${metrics.slabMode.toUpperCase()} ${metrics.slabThicknessMm} mm · Arch ${metrics.totalArchLengthMm.toFixed(1)} mm`,
    colors: palette,
  });

  const activeSec = crossSections[activeIndex] ?? crossSections[metrics.activeCrossSectionIndex];
  if (activeSec && panorama.totalLengthMm > 0) {
    const col = (activeSec.arcMm / panorama.totalLengthMm) * (panorama.width - 1);
    const [cx, topY] = transform.toCanvas(col, 0);
    const [, botY] = transform.toCanvas(col, panorama.height - 1);
    ctx.strokeStyle = palette.warn;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx, topY);
    ctx.lineTo(cx, botY);
    ctx.stroke();
  }

  const panoLabels = derivePanoramaEndLabels(panorama.samples);
  ctx.fillStyle = palette.muted;
  ctx.font = "600 11px Inter, system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.fillText(panoLabels.left, 10, h - 10);
  ctx.textAlign = "right";
  ctx.fillText(panoLabels.right, w - 10, h - 10);

  return canvasToPngBytes(offscreen);
}

function buildAnnotatedMontagePngBrowser(reconstruction, { windowWidth, windowLevel, activeIndex }) {
  if (typeof document === "undefined") {
    return renderCrossSectionMontagePngBytes(reconstruction, { windowWidth, windowLevel, activeIndex });
  }
  const { crossSections, metrics } = reconstruction;
  if (!crossSections.length) {
    return renderCrossSectionMontagePngBytes(reconstruction, { windowWidth, windowLevel, activeIndex });
  }
  const maxTiles = 24;
  const selected = [];
  if (crossSections.length <= maxTiles) {
    for (let i = 0; i < crossSections.length; i++) selected.push(crossSections[i]);
  } else {
    for (let k = 0; k < maxTiles; k++) {
      const idx = Math.round((k / (maxTiles - 1)) * (crossSections.length - 1));
      selected.push(crossSections[idx]);
    }
  }

  const cols = Math.min(selected.length, 4);
  const rows = Math.ceil(selected.length / cols);
  const tileW = 160;
  const tileH = 176;
  const headerH = 30;
  const outW = cols * tileW;
  const outH = headerH + rows * tileH;
  const offscreen = document.createElement("canvas");
  offscreen.width = outW;
  offscreen.height = outH;
  const ctx = offscreen.getContext("2d");

  const palette = exportPalette();
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, outW, outH);
  ctx.fillStyle = palette.fg;
  ctx.font = "600 12px Inter, system-ui, sans-serif";
  ctx.fillText(
    `CBCT Cross-Sections (${metrics.crossSectionWidthMm}×${metrics.crossSectionHeightMm} mm · L left / B right)`,
    10,
    19,
  );

  const activeIdx = activeIndex ?? metrics.activeCrossSectionIndex;
  for (let t = 0; t < selected.length; t++) {
    const sec = selected[t];
    const c = t % cols;
    const r = Math.floor(t / cols);
    const rect = { x: c * tileW, y: headerH + r * tileH, w: tileW, h: tileH };
    drawSliceInPanel(
      ctx,
      {
        width: sec.widthPx,
        height: sec.heightPx,
        spacingX: sec.stepMm,
        spacingY: sec.stepMm,
        data: sec.data,
      },
      rect,
      {
        windowWidth,
        windowCenter: windowLevel,
        title: `#${sec.index + 1} · ${sec.arcMm.toFixed(1)} mm`,
        colors:
          sec.index === activeIdx
            ? { ...palette, border: palette.accent }
            : palette,
      },
    );
  }

  return canvasToPngBytes(offscreen);
}

/**
 * Build all 5 frozen-snapshot output files for a completed panoramic run.
 */
export function buildOutputFiles(
  reconstruction,
  panoramaNiftiGz,
  {
    inputName,
    inputSha256,
    isReferencePhantom,
    windowWidth,
    windowLevel,
    warnings = [],
  },
) {
  const activeIndex = reconstruction.metrics.activeCrossSectionIndex;
  const panoramaPngBytes = buildAnnotatedPanoramaPngBrowser(reconstruction, {
    windowWidth,
    windowLevel,
    activeIndex,
  });
  const montagePngBytes = buildAnnotatedMontagePngBrowser(reconstruction, {
    windowWidth,
    windowLevel,
    activeIndex,
  });
  const csvText = buildPanoramaMetricsCsv(reconstruction, { inputName });
  const record = buildPanoramaProvenanceJson(reconstruction, {
    inputName,
    inputSha256,
    isReferencePhantom,
    activeIndex,
    warnings,
  });

  const panoramaPngFile = new File([panoramaPngBytes], "cbct-panorama.png", {
    type: "image/png",
  });
  const montagePngFile = new File([montagePngBytes], "cbct-cross-sections.png", {
    type: "image/png",
  });
  const panoramaNiftiFile = new File([panoramaNiftiGz], "cbct-panorama.nii.gz", {
    type: "application/gzip",
  });
  const csvFile = new File([csvText], "cbct-panorama.csv", {
    type: "text/csv;charset=utf-8",
  });
  const jsonFile = new File([`${JSON.stringify(record, null, 2)}\n`], "cbct-panorama.json", {
    type: "application/json",
  });

  return {
    record,
    csvText,
    files: {
      panorama_png: {
        description: "Synthetic panoramic PNG",
        file: panoramaPngFile,
      },
      cross_sections_png: {
        description: "Cross-section montage PNG",
        file: montagePngFile,
      },
      panorama_nifti: {
        description: "Curved panoramic NIfTI-1 (.nii.gz)",
        file: panoramaNiftiFile,
      },
      metrics_csv: {
        description: "Arch geometry & metrics (CSV)",
        file: csvFile,
      },
      provenance_json: {
        description: "Arch geometry & provenance (JSON)",
        file: jsonFile,
      },
    },
  };
}
