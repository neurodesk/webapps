// Structured HTML report renderer for Root Resorption (`#reportView`).
import { formatOpt, renderDentalReport } from '@neurodesk/dental-core/report';

export function renderRootResorptionReport(container, result) {
  const lead = result.calibrated
    ? `Linge & Linge (1983) crown-ratio correction · Calibrated T1 scale ${result.t1MmPerPx} mm/px`
    : 'Linge & Linge (1983) crown-ratio correction · Uncalibrated (scale-invariant % shortening only)';

  if (result.teeth.length === 0) {
    renderDentalReport(container, {
      leadFirst: true,
      lead,
      warnings: result.warnings,
      notes: 'Not measured — place Incisal, CEJ, and Root Apex landmarks on both T1 and T2 radiographs for at least one tooth.',
    });
    return;
  }

  renderDentalReport(container, {
    leadFirst: true,
    lead,
    warnings: result.warnings,
    tables: [
      {
        caption: 'External Apical Root Resorption (EARR) Report',
        headers: ['Tooth (FDI)', 'T2 Mag.', 'Shortening (%)', 'Shortening (mm)', 'Malmgren Grade'],
        numeric: [1, 2, 3],
        headerNumeric: true,
        rows: result.teeth.map((t) => [
          t.toothId,
          `${t.t2MagnificationRatio.toFixed(2)}× (CF ${t.correctionFactor.toFixed(3)})`,
          `${t.shorteningPct}%`,
          formatOpt(t.shorteningMm, 2, ' mm', 'Not calibrated'),
          t.malmgren.label,
        ]),
      },
    ],
  });
}
