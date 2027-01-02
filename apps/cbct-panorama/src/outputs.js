// Frozen-snapshot output artifact builders for CBCT Panorama:
// - cbct-panorama.png (synthetic curved panoramic PNG)
// - cbct-cross-sections.png (perpendicular buccal-lingual cross-section montage PNG)
// - cbct-panorama.nii.gz (curved panoramic NIfTI-1 volume)
// - cbct-panorama.csv (arch geometry & cross-section metrics CSV)
// - cbct-panorama.json (provenance & arch geometry JSON)
import {
  drawMprPolyline,
  drawSliceInPanel,
  renderMprSnapshotPng,
} from "@neurodesk/dental-core/mprViewer";
import { buildDentalOutputs } from "@neurodesk/dental-core/report";
import {
  buildPanoramaMetricsCsv,
  buildPanoramaProvenanceJson,
  computePanoramaDisplayWindow,
  derivePanoramaEndLabels,
  renderCrossSectionMontagePngBytes,
  renderPanoramaPngBytes,
} from "./core/panorama.js";

function buildAnnotatedPanoramaPngBrowser(reconstruction, { windowWidth, windowLevel, activeIndex }) {
  if (typeof document === "undefined") {
    return renderPanoramaPngBytes(reconstruction, { windowWidth, windowLevel, activeIndex });
  }
  const { panorama, crossSections, metrics } = reconstruction;
  const scale = panorama.width < 420 ? 2 : 1;
  const w = panorama.width * scale + 48;
  const h = panorama.height * scale + 64;

  const wl = computePanoramaDisplayWindow({
    windowWidth,
    windowLevel,
    slabMode: metrics.slabMode,
    slabThicknessMm: metrics.slabThicknessMm,
    stepMm: panorama.stepMm,
  });

  return renderMprSnapshotPng(w, h, (ctx, { palette }) => {
    const transform = drawSliceInPanel(
      ctx,
      {
        width: panorama.width,
        height: panorama.height,
        spacingX: panorama.stepMm,
        spacingY: panorama.stepMm,
        data: panorama.data,
      },
      { x: 0, y: 0, w, h },
      {
        windowWidth: wl.windowWidth,
        windowCenter: wl.windowCenter,
        title: `CBCT Panorama · ${metrics.slabMode.toUpperCase()} ${metrics.slabThicknessMm} mm · Arch ${metrics.totalArchLengthMm.toFixed(1)} mm`,
        colors: palette,
      },
    );

    const activeSec = crossSections[activeIndex] ?? crossSections[metrics.activeCrossSectionIndex];
    if (activeSec && panorama.totalLengthMm > 0) {
      const col = (activeSec.arcMm / panorama.totalLengthMm) * (panorama.width - 1);
      const [cx, topY] = transform.toCanvas(col, 0);
      const [, botY] = transform.toCanvas(col, panorama.height - 1);
      drawMprPolyline(ctx, [[cx, topY], [cx, botY]], palette.warn, { lineWidth: 2 });
    }

    const panoLabels = derivePanoramaEndLabels(panorama.samples);
    ctx.fillStyle = palette.muted;
    ctx.font = "600 11px Inter, system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(panoLabels.left, 10, h - 10);
    ctx.textAlign = "right";
    ctx.fillText(panoLabels.right, w - 10, h - 10);
  });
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
  const activeIdx = activeIndex ?? metrics.activeCrossSectionIndex;

  return renderMprSnapshotPng(outW, outH, (ctx, { palette }) => {
    ctx.fillStyle = palette.fg;
    ctx.font = "600 12px Inter, system-ui, sans-serif";
    ctx.fillText(
      `CBCT Cross-Sections (${metrics.crossSectionWidthMm}×${metrics.crossSectionHeightMm} mm · L left / B right)`,
      10,
      19,
    );

    for (let t = 0; t < selected.length; t++) {
      const sec = selected[t];
      const c = t % cols;
      const r = Math.floor(t / cols);
      drawSliceInPanel(
        ctx,
        {
          width: sec.widthPx,
          height: sec.heightPx,
          spacingX: sec.stepMm,
          spacingY: sec.stepMm,
          data: sec.data,
        },
        { x: c * tileW, y: headerH + r * tileH, w: tileW, h: tileH },
        {
          windowWidth,
          windowCenter: windowLevel,
          title: `#${sec.index + 1} · ${sec.arcMm.toFixed(1)} mm`,
          colors: sec.index === activeIdx ? { ...palette, border: palette.accent } : palette,
        },
      );
    }
  });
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

  const { files } = buildDentalOutputs([
    { role: "panorama_png", description: "Synthetic panoramic PNG", filename: "cbct-panorama.png", kind: "png", content: panoramaPngBytes },
    { role: "cross_sections_png", description: "Cross-section montage PNG", filename: "cbct-cross-sections.png", kind: "png", content: montagePngBytes },
    { role: "panorama_nifti", description: "Curved panoramic NIfTI-1 (.nii.gz)", filename: "cbct-panorama.nii.gz", kind: "nifti", content: panoramaNiftiGz },
    { role: "metrics_csv", description: "Arch geometry & metrics (CSV)", filename: "cbct-panorama.csv", kind: "csv", content: csvText },
    { role: "provenance_json", description: "Arch geometry & provenance (JSON)", filename: "cbct-panorama.json", kind: "json", content: record },
  ]);

  return { record, csvText, files };
}
