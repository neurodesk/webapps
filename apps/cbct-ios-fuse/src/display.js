// Structured HTML report renderer for CBCT-IOS Fuse (`#reportView`).
import { formatOpt, renderDentalReport } from '@neurodesk/dental-core/report';

const fmtMm = (val) => formatOpt(val, 3, ' mm', 'Not measured');

export function renderFusionReport(container, result) {
  const rows = [
    ['Paired fiducials', `${result.fiducials.pairedCount} pairs`],
    ['Initial fiducial RMS (FRE)', fmtMm(result.fiducials.initialFreMm)],
    ['Final fiducial RMS (FRE)', fmtMm(result.fiducials.finalFreMm)],
    ['Surface-to-CBCT RMS', fmtMm(result.surfaceDiscrepancy.rmsMm)],
    ['Surface median / P95', `${fmtMm(result.surfaceDiscrepancy.medianMm)} / ${fmtMm(result.surfaceDiscrepancy.p95Mm)}`],
    ['ICP iterations / converged', result.icp ? `${result.icp.iterations} (${result.icp.converged ? 'Yes' : 'No'})` : 'Skipped'],
    ['Rotation (Yaw / Pitch / Roll)', `${result.transform.yawDeg}° / ${result.transform.pitchDeg}° / ${result.transform.rollDeg}°`],
    ['Translation (X / Y / Z)', `${result.transform.txMm} / ${result.transform.tyMm} / ${result.transform.tzMm} mm`],
    ['Translation magnitude', fmtMm(result.transform.translationNormMm)],
  ];

  renderDentalReport(container, {
    leadFirst: true,
    lead: `CBCT-IOS Rigid Registration · Mode: ${result.options.effectiveMode} · CBCT isosurface: ${result.cbctIsoSummary.triangleCount.toLocaleString()} triangles @ ${result.cbctIsoSummary.thresholdHu} HU`,
    warnings: result.warnings || [],
    tables: [
      {
        caption: 'CBCT-IOS Rigid Registration Summary',
        headers: ['Metric', 'Value'],
        rows,
        numeric: [1],
        headerNumeric: true,
      },
    ],
    notes: 'Rigid Horn/ICP registration in CBCT RAS mm coordinates. Visually inspect the fused IOS contour overlay across axial, coronal, and sagittal planes. Research and educational tool only.',
  });
}
