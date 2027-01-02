// Structured HTML report renderer for Ceph AI (`#reportView`).
import { formatOpt, renderDentalReport } from '@neurodesk/dental-core/report';

function fmtVal(value, unit) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'Not measured';
  return formatOpt(value, 1, unit === '°' ? '°' : ` ${unit}`, 'Not measured');
}

export function renderCephAiReport(container, result, runMeta = {}) {
  const calLabel = result.calibrated ? `Calibrated (${result.mmPerPixel} mm/px)` : 'Uncalibrated (angular only)';
  const timing = runMeta.inferenceMs ? ` · ${runMeta.inferenceMs} ms (${runMeta.backend || 'wasm'})` : '';

  const measureRows = result.measurements.map((m) => [
    m.domain,
    m.label,
    fmtVal(m.value, m.unit),
    m.norm,
    m.interpretation,
  ]);

  const landmarkRows = Object.values(result.landmarks).map((lm) => [
    lm.symbol,
    lm.name,
    String(lm.x),
    String(lm.y),
    String(lm.confidence),
    lm.refined ? 'Refined' : lm.lowConfidence ? 'Low conf — verify' : 'Detected',
  ]);

  renderDentalReport(container, {
    disclaimer: 'Research and educational use only — not a medical device. Visually verify all AI-detected landmarks (drag markers on the tracing view to refine).',
    lead: `Model: ${result.model.architecture} · ${calLabel} · Facing ${result.facingDirection}${timing}`,
    banners: (result.warnings || []).map((text) => ({ text, kind: 'warning' })),
    tables: [
      {
        caption: 'Automatic 29-Landmark Cephalometric Analysis',
        headers: ['Domain', 'Measurement', 'Value', 'Norm', 'Interpretation'],
        rows: measureRows,
        numeric: [2],
        headerNumeric: true,
      },
      {
        caption: 'Detected CEPHA29 Landmarks (29 Points)',
        headers: ['Symbol', 'Anatomical Landmark', 'X (px)', 'Y (px)', 'Peak Conf.', 'Status'],
        rows: landmarkRows,
        numeric: [2, 3, 4],
        headerNumeric: true,
      },
    ],
    notes: 'Drag any detected marker in the Tracing view to refine coordinates and recompute Steiner, Tweed, and McNamara measurements.',
  });
}
