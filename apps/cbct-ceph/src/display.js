// Structured HTML report renderer for `#report` (.nd-viewer-report).
import { DENTAL_DISCLAIMER, renderDentalReport } from "@neurodesk/dental-core/report";
import { CITATIONS } from "./config.js";

export function renderCephReport(container, run) {
  const { synthesis, inputName, record } = run;

  const geometryText = synthesis.geometryLabel.includes("×")
    ? synthesis.geometryLabel
    : `${synthesis.geometryLabel} (${synthesis.magnificationFactor.toFixed(4)}×)`;

  const geomRows = [
    ["View", synthesis.viewLabel],
    ["Projection geometry", synthesis.geometryLabel],
    ["Projection mode", synthesis.modeLabel],
    ["Output dimensions", `${synthesis.width} × ${synthesis.height} px`],
    ["Magnification factor (midsagittal)", `${synthesis.magnificationFactor.toFixed(4)}×`],
    ["Detector pixel pitch", `${synthesis.detectorMmPerPx.toFixed(4)} mm/px`],
    ["Midsagittal pixel pitch", `${synthesis.midplaneMmPerPx.toFixed(4)} mm/px`],
    ["Midsagittal calibration", `${(1 / synthesis.midplaneMmPerPx).toFixed(4)} px/mm`],
    [
      "Source-to-midplane distance",
      synthesis.sourceToMidplaneMm !== null ? `${synthesis.sourceToMidplaneMm} mm` : "N/A (orthogonal)",
    ],
    [
      "Midplane-to-detector distance",
      synthesis.midplaneToDetectorMm !== null ? `${synthesis.midplaneToDetectorMm} mm` : "N/A (orthogonal)",
    ],
    [
      "50 mm midsagittal scale bar",
      `${synthesis.scaleBar.bar50MmPx.toFixed(2)} px (${synthesis.scaleBar.bar10MmPx.toFixed(2)} px per 10 mm tick)`,
    ],
    [
      "Euler reorientation (yaw / pitch / roll)",
      `${synthesis.reorientationDeg.yaw.toFixed(2)}° / ${synthesis.reorientationDeg.pitch.toFixed(2)}° / ${synthesis.reorientationDeg.roll.toFixed(2)}°`,
    ],
    ["Half-skull slab overlap", `${synthesis.slabOverlapMm} mm`],
    ["Display gamma / polarity", `γ = ${synthesis.gamma.toFixed(2)} · ${synthesis.invertPolarity ? "Inverted" : "Standard"}`],
    [
      "Orientation labels",
      `L: ${synthesis.orientationLabels.left} · R: ${synthesis.orientationLabels.right} · T: ${synthesis.orientationLabels.top} · B: ${synthesis.orientationLabels.bottom}`,
    ],
    [
      "Attenuation dynamic range",
      `raw [${synthesis.dynamicRange.min}, ${synthesis.dynamicRange.max}] · window [${synthesis.dynamicRange.windowMin}, ${synthesis.dynamicRange.windowMax}]`,
    ],
    ["Input CBCT dimensions", `${synthesis.volumeInfo.dims.join(" × ")} voxels`],
    [
      "Input CBCT spacing",
      `${synthesis.volumeInfo.spacingMm.map((v) => v.toFixed(3)).join(" × ")} mm (${synthesis.volumeInfo.affineSource})`,
    ],
    [
      "Frankfort demo landmarks",
      record.results.isVerifiedPhantom ? "Verified synthetic skull phantom" : "Not auto-applied (user scan)",
    ],
  ];

  renderDentalReport(container, {
    disclaimer: DENTAL_DISCLAIMER,
    lead: `${synthesis.viewLabel} · ${geometryText} · ${synthesis.modeLabel} · ${synthesis.width}×${synthesis.height} px · midsagittal ${synthesis.midplaneMmPerPx.toFixed(4)} mm/px`,
    banners: [
      {
        kind: "info",
        text: `${synthesis.scaleBar.calibrationNote} Export cbct-ceph-raw.png for downstream import into ceph-tracer, pa-ceph, cvm-staging, or soft-profile (${(1 / synthesis.midplaneMmPerPx).toFixed(4)} px/mm at patient midsagittal plane).`,
      },
    ],
    tables: [
      {
        caption: `CBCT-to-Ceph projection geometry & calibration (${inputName})`,
        headers: ["Parameter", "Value"],
        rows: geomRows,
        numeric: [1],
        headerNumeric: true,
      },
    ],
    notes: `Citations: ${CITATIONS.map((c) => c.reference).join(" ")} ${DENTAL_DISCLAIMER}`,
  });
}
